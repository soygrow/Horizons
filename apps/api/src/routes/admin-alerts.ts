/**
 * 后台「待确认」API：站主告警的读取与处理。
 *
 * 这张表是「自动化不许替人下榜」的落点。发布脚本和每日巡检只往这里写，
 * 摘条目的三个动作全部在这个路由里：
 *
 *   keep     保留（30 天内同类不再提醒）
 *   ignore   忽略（永久，除非状态变化重新插入）
 *   delist   确认下榜 —— 真的删 board_listed / details / release_items，
 *            写 board_changes 留痕，然后派发一次构建
 *
 * 为什么 delist 要单独走这里、而不是让发布脚本自己删：删行必须留痕（谁删的、
 * 什么时候、什么理由），并且必须有且只有一条路径。散落在脚本里迟早出现
 * 「榜单少了一条，没人知道是谁删的」。
 *
 * 鉴权与 CSRF 由 admin.ts 的 `admin.use("*")` 统一兜住。
 */
import { Hono } from "hono";
import type { Board } from "@horizons/shared";
import type { Env } from "../env";
import { dispatchWorkflow, ghConfig } from "../lib/github";
import { resolveListedVersion } from "../lib/versions";

export const adminAlerts = new Hono<{ Bindings: Env }>();

interface AlertRow {
  id: number;
  board: string;
  item_key: string;
  kind: string;
  level: string;
  title: string;
  detail: string | null;
  status: string;
  hits: number;
  first_seen_at: number;
  last_seen_at: number;
  notified_at: number | null;
  resolved_at: number | null;
}

/** 只放行这几个动作，别让 body 里的任意字符串进到分支里 */
const ACTIONS = ["delist", "keep", "ignore"] as const;
type Action = (typeof ACTIONS)[number];

adminAlerts.get("/", async (c) => {
  const status = c.req.query("status") ?? "pending";
  const level = c.req.query("level");
  const limit = Math.min(Number(c.req.query("limit") ?? 120) || 120, 300);

  const where = ["status = ?"];
  const params: unknown[] = [status];
  if (level === "warn" || level === "critical" || level === "info") {
    where.push("level = ?");
    params.push(level);
  }

  try {
    /*
     * 排序就是「该先看哪条」：紧急 → 警告 → 提示，同级按最近出现。
     * 不做分页：待办超过 120 条说明系统性问题，翻页没有意义，
     * 那种情况该修的是产生告警的那条链路。
     */
    const res = await c.env.DB.prepare(
      `SELECT id, board, item_key, kind, level, title, detail, status, hits,
              first_seen_at, last_seen_at, notified_at, resolved_at
         FROM admin_alerts
        WHERE ${where.join(" AND ")}
        ORDER BY CASE level WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END,
                 last_seen_at DESC
        LIMIT ?`,
    )
      .bind(...params, limit)
      .all<AlertRow>();

    const counts = await c.env.DB.prepare(
      `SELECT
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'pending' AND level = 'critical' THEN 1 ELSE 0 END) AS critical,
         SUM(CASE WHEN status = 'pending' AND level = 'warn' THEN 1 ELSE 0 END) AS warn
       FROM admin_alerts`,
    ).first<{ pending: number | null; critical: number | null; warn: number | null }>();

    return c.json({
      rows: (res.results ?? []).map((r) => ({
        ...r,
        detail: safeJson(r.detail),
      })),
      counts: {
        pending: counts?.pending ?? 0,
        critical: counts?.critical ?? 0,
        warn: counts?.warn ?? 0,
      },
    });
  } catch (e) {
    // 迁移没应用时后台不该整个 500 —— 其它 tab 还得能用
    if (/no such table/i.test(String(e))) {
      return c.json({ rows: [], counts: { pending: 0, critical: 0, warn: 0 }, migrated: false });
    }
    throw e;
  }
});

/** 顶栏红点：只要一个数字，别为了它拉 120 行（每行最大 2KB 的 detail） */
adminAlerts.get("/count", async (c) => {
  try {
    const row = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM admin_alerts WHERE status = 'pending' AND level IN ('warn','critical')`,
    ).first<{ n: number | null }>();
    return c.json({ pending: row?.n ?? 0 });
  } catch {
    return c.json({ pending: 0 });
  }
});

adminAlerts.post("/:id/resolve", async (c) => {
  const id = Number.parseInt(c.req.param("id"), 10);
  if (!Number.isFinite(id) || id <= 0) return c.json({ error: "bad_id" }, 400);

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = body.action;
  if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
    return c.json({ error: "bad_action", allowed: ACTIONS }, 400);
  }
  const act = action as Action;

  const alert = await c.env.DB.prepare(
    `SELECT id, board, item_key, kind, level, title, detail, status, hits,
            first_seen_at, last_seen_at, notified_at, resolved_at
       FROM admin_alerts WHERE id = ?`,
  )
    .bind(id)
    .first<AlertRow>();
  if (!alert) return c.json({ error: "not_found" }, 404);
  if (alert.status !== "pending") return c.json({ error: "already_resolved", status: alert.status }, 409);

  const now = Date.now();
  const actor = c.req.header("x-admin-actor")?.slice(0, 60) ?? "admin";

  /* ---------------------------- 保留 / 忽略 ---------------------------- */

  if (act === "keep" || act === "ignore") {
    await c.env.DB.prepare(
      `UPDATE admin_alerts SET status = ?, resolved_at = ?, resolved_by = ? WHERE id = ?`,
    )
      .bind(act === "keep" ? "kept" : "ignored", now, actor, id)
      .run();
    return c.json({ ok: true, action: act, id });
  }

  /* ------------------------------ 确认下榜 ------------------------------ */

  if (!alert.board) {
    // 全局事件（配额、任务失败）没有「条目」可摘，只能保留或忽略
    return c.json({ error: "not_an_item" }, 400);
  }

  const found = await resolveListedVersion(c.env.DB, alert.board as Board, null);
  if (!found.version) return c.json({ error: "no_current_version" }, 409);

  const reason =
    typeof body.reason === "string" && body.reason.trim()
      ? body.reason.trim().slice(0, 80)
      : `后台确认下榜（${alert.kind}）`;

  await c.env.DB.batch([
    c.env.DB.prepare(
      `DELETE FROM board_listed_details WHERE version = ? AND board = ? AND item_key = ?`,
    ).bind(found.version, alert.board, alert.item_key),
    c.env.DB.prepare(`DELETE FROM board_listed WHERE version = ? AND board = ? AND item_key = ?`).bind(
      found.version,
      alert.board,
      alert.item_key,
    ),
    c.env.DB.prepare(
      `DELETE FROM board_release_items WHERE version = ? AND board = ? AND item_key = ?`,
    ).bind(found.version, alert.board, alert.item_key),
    c.env.DB.prepare(
      `INSERT INTO board_changes (version, board, item_key, action, diff, applied, actor, created_at)
       VALUES (?, ?, ?, 'drop', ?, 1, ?, ?)`,
    ).bind(found.version, alert.board, alert.item_key, JSON.stringify({ reason, alertId: id }), actor, now),
    c.env.DB.prepare(
      `UPDATE admin_alerts SET status = 'delisted', resolved_at = ?, resolved_by = ? WHERE id = ?`,
    ).bind(now, actor, id),
  ]);

  /*
   * 站点是静态产物，删行之后必须重建才看得到效果。派发要等 GitHub 建 run
   * （1~11 秒），用 waitUntil 让它跑在响应之后：失败了也只影响「是否立刻可见」，
   * 不影响下榜本身已经落库。
   */
  const cfg = ghConfig(c.env);
  if (cfg) {
    c.executionCtx.waitUntil(
      dispatchWorkflow(cfg, "deploy-site.yml", { reason: `下榜 ${alert.item_key}` }).catch(
        () => undefined,
      ),
    );
  }

  return c.json({ ok: true, action: "delist", version: found.version, rebuild: Boolean(cfg) });
});

function safeJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
