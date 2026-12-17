/**
 * 站主告警：落库 + 钉钉推送。
 *
 * 设计前提：**自动化不许替人做「下榜」这个决定**。所以发布/巡检发现异常时
 * 只做两件事 —— 写一条 `admin_alerts`，然后叫你。摘条目要回后台点。
 *
 * 三条不能颠倒的顺序：
 *
 * 1. **先发钉钉，再落库**。D1 免费版每天 10 万行写入，采集 + 发布 + 富化点几轮
 *    就能用光（12-17 那天连一条 INSERT 都写不进去）。如果反过来，最需要通知的
 *    时候恰好一条都发不出去。落库失败只 warn。
 * 2. **发送失败不影响主流程**。告警通道自己挂了，不该把发布也带下水 ——
 *    调用方拿到 false 自己决定，这里绝不抛错。
 * 3. **同一件事只提醒一次**。UNIQUE(board,item_key,kind) + notified_at 节流，
 *    不然巡检每天跑一遍，手机就被同一条刷屏了。
 *
 * 两个级别两种节奏：
 *   - critical：立即发，24 小时内不重复（站点 404、仓库被删、条目凭空消失）
 *   - warn/info：不发，攒到每日 09:00 的汇总里一次性推（本期采集缺失）
 */
import type { D1Client } from "../admin/d1-client";
import { createD1Client, d1Configured } from "../admin/d1-client";
import { postText } from "./notify";

/** 后台待办页。告警消息里的深链必须落到能操作的地方，不是首页。 */
export const ADMIN_URL = "https://horizons.tools/admin#alerts";

export type AlertLevel = "info" | "warn" | "critical";

export type AlertKind =
  | "data_missing" // 在榜条目本期没采到数据（已豁免保留）
  | "site_down" // 工具站首页 404/410
  | "repo_gone" // GitHub 仓库 404（删库/改名）
  | "featured_gone" // 首页精选指向的条目不在了
  | "drop_request" // 在榜条目从新版本里消失，且没人点过下榜
  | "board_shrink" // 榜单条数环比骤降
  | "job_failed" // 采集/发布 workflow 失败
  | "quota"; // D1 写入配额用尽

export const KIND_LABEL: Record<AlertKind, string> = {
  data_missing: "本期无数据",
  site_down: "站点打不开",
  repo_gone: "仓库已失效",
  featured_gone: "精选失效",
  drop_request: "条目消失",
  board_shrink: "榜单缩水",
  job_failed: "任务失败",
  quota: "写入配额",
};

export interface AlertInput {
  /** 哪个榜：tools / github / featured；全局事件留空 */
  board?: string;
  /** 唯一键：域名、owner/repo、版本号 */
  itemKey: string;
  kind: AlertKind;
  level?: AlertLevel;
  /** 一句话说清「发生了什么」，会出现在消息里 */
  title: string;
  /** 证据，JSON 存库；消息里只挑关键几项 */
  detail?: Record<string, unknown>;
}

/** 一条消息里最多列几条，超出的只报数量（钉钉 18000 字节够，但人看不完） */
const MAX_PER_MESSAGE = 8;

/** critical 的重发间隔：同一件事 24 小时内只吵一次 */
const REPEAT_MS = 24 * 60 * 60 * 1000;

const UPSERT = `
INSERT INTO admin_alerts
  (board, item_key, kind, level, title, detail, status, hits, first_seen_at, last_seen_at)
VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?)
ON CONFLICT (board, item_key, kind) DO UPDATE SET
  last_seen_at = excluded.last_seen_at,
  hits         = admin_alerts.hits + 1,
  level        = excluded.level,
  title        = excluded.title,
  detail       = excluded.detail
`;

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
  last_seen_at: number;
  notified_at: number | null;
}

function webhook(): { url: string; secret?: string } | null {
  const url = process.env.ALERT_WEBHOOK?.trim();
  if (!url) return null;
  return { url, secret: process.env.ALERT_WEBHOOK_SECRET?.trim() || undefined };
}

/**
 * 直接发一条（不落库）。
 *
 * 用于「发完就结束」的场景：workflow 失败、发布被闸门拦下。这类事件本身就带
 * 日志链接，不需要后台待办，也不需要 30 天后还能翻出来。
 *
 * 未配置 webhook 时**不算错误**：本地跑脚本、新克隆的仓库都不该因此中断。
 */
export async function sendAlert(title: string, lines: string[] = []): Promise<boolean> {
  const hook = webhook();
  if (!hook) {
    console.log("[alert] 未配置 ALERT_WEBHOOK，跳过推送：", title);
    return false;
  }
  const text = [`【Horizons】${title}`, ...(lines.length ? ["", ...lines] : [])].join("\n");
  try {
    await postText(hook.url, text, hook.secret);
    return true;
  } catch (e) {
    console.warn(`[alert] 推送失败（不影响主流程）：${e instanceof Error ? e.message : e}`);
    return false;
  }
}

/** 证据里的关键几项，挑出来放在消息里 —— 「上次访问 5,746」比一堆 JSON 有用 */
function evidenceLines(row: AlertRow): string[] {
  if (!row.detail) return [];
  let detail: Record<string, unknown>;
  try {
    detail = JSON.parse(row.detail) as Record<string, unknown>;
  } catch {
    return [];
  }
  const pick: Array<[string, string]> = [
    ["httpStatus", "HTTP 状态"],
    ["lastVisits", "上次月访问"],
    ["lastRank", "上次名次"],
    ["lastDataAt", "上次数据"],
    ["days", "连续天数"],
    ["count", "涉及条数"],
    ["reason", "原因"],
  ];
  const out: string[] = [];
  for (const [key, label] of pick) {
    const value = detail[key];
    if (value === undefined || value === null || value === "") continue;
    out.push(`${label} ${typeof value === "number" ? value.toLocaleString("zh-CN") : String(value)}`);
  }
  return out;
}

/** 一条告警的文本块（列表里的一条） */
export function alertText(row: AlertRow, index?: number): string {
  const head = `${index !== undefined ? `${index + 1}. ` : ""}${row.item_key}`;
  const board = row.board ? `（${row.board}）` : "";
  const hits = row.hits > 1 ? ` · 连续 ${row.hits} 次` : "";
  const parts = [`${head}${board} · ${KIND_LABEL[row.kind as AlertKind] ?? row.kind}${hits}`, `   ${row.title}`];
  const evidence = evidenceLines(row);
  if (evidence.length) parts.push(`   ${evidence.join(" / ")}`);
  return parts.join("\n");
}

/**
 * 写入告警。`notify` 为 false 时只落库不发（发布脚本内部批量收集用）。
 *
 * 返回每个输入的去重后 id，调用方一般不需要。
 */
export async function raiseAlerts(
  inputs: readonly AlertInput[],
  opts: { client?: D1Client; notify?: boolean } = {},
): Promise<{ written: number; notified: number }> {
  if (!inputs.length) return { written: 0, notified: 0 };

  const now = Date.now();
  const stamp = new Date(now).toISOString().slice(0, 16).replace("T", " ");
  const normalized = inputs.map((i) => ({
    board: i.board ?? "",
    itemKey: i.itemKey.toLowerCase(),
    kind: i.kind,
    level: i.level ?? "warn",
    title: i.title.slice(0, 200),
    detail: i.detail ? JSON.stringify(i.detail) : null,
  }));

  /* ---------- 先发（critical 立即），再尽力落库 ---------- */

  const urgent = normalized.filter((n) => n.level === "critical");
  let notified = 0;
  const pushedKeys = new Set<string>();

  if (opts.notify !== false && urgent.length) {
    /*
     * 发送前先查一次同样的告警是否在 24h 内已经推过。查询失败（没配 D1 /
     * 配额耗尽）就当「没推过」—— 宁可重复一次，也别漏掉出事的第一时间。
     */
    let recent = new Set<string>();
    if (d1Configured()) {
      try {
        const client = opts.client ?? createD1Client();
        const rows = await client.query<{ board: string; item_key: string; kind: string }>(
          `SELECT board, item_key, kind FROM admin_alerts WHERE notified_at IS NOT NULL AND notified_at > ?`,
          [now - REPEAT_MS],
        );
        recent = new Set(rows.results.map((r) => `${r.board}|${r.item_key}|${r.kind}`));
      } catch {
        // 查不到就照发，见上面的取舍
      }
    }

    const fresh = urgent.filter((u) => !recent.has(`${u.board}|${u.itemKey}|${u.kind}`));
    if (fresh.length) {
      const lines: string[] = [];
      for (const [i, u] of fresh.slice(0, MAX_PER_MESSAGE).entries()) {
        lines.push(
          `${i + 1}. ${u.itemKey}${u.board ? `（${u.board}）` : ""} · ${KIND_LABEL[u.kind]}`,
          `   ${u.title}`,
        );
      }
      if (fresh.length > MAX_PER_MESSAGE) lines.push(`…另有 ${fresh.length - MAX_PER_MESSAGE} 条`);
      lines.push("", `处理：${ADMIN_URL}`);

      const level = fresh.some((f) => f.level === "critical") ? "需要你决定" : "提示";
      const ok = await sendAlert(`${level} · ${fresh.length} 个异常（${stamp}）`, lines);
      if (ok) {
        notified = fresh.length;
        for (const f of fresh) pushedKeys.add(`${f.board}|${f.itemKey}|${f.kind}`);
      }
    }
  }

  /* ---------- 落库 ---------- */

  let written = 0;
  if (!d1Configured()) {
    console.warn("[alert] 没有 D1 凭据，告警只推了钉钉、未落库（后台待办里看不到）");
  } else {
    try {
      const client = opts.client ?? createD1Client();
      // 一条 UPSERT 摊平一整批，避免每 1180 条站点各起一次子进程
      await client.batch(
        normalized.map((n) => ({
          sql: UPSERT,
          params: [n.board, n.itemKey, n.kind, n.level, n.title, n.detail, now, now],
        })),
      );
      written = normalized.length;

      // 推过的记下时间，24h 内不再重复
      if (pushedKeys.size) {
        for (const key of pushedKeys) {
          const [board, itemKey, kind] = key.split("|");
          await client.query(
            `UPDATE admin_alerts SET notified_at = ? WHERE board = ? AND item_key = ? AND kind = ?`,
            [now, board, itemKey, kind],
          );
        }
      }
    } catch (e) {
      /*
       * 配额耗尽是最可能的失败原因，而它本身就是一条该通知的事。
       * 但别在这里递归调用 sendAlert —— 落库失败一天能触发几百次。
       */
      console.warn(`[alert] 落库失败（告警仍已推送）：${e instanceof Error ? e.message : e}`);
    }
  }

  return { written, notified };
}

/**
 * 每日汇总：把攒着的 warn/info 一次推出去。
 *
 * CI 里每天 09:00 跑一次。没有任何待办时**不发消息** —— 一条「今日无异常」
 * 只会训练人忽略这个通道。
 */
export async function flushAlerts(
  opts: { client?: D1Client; dry?: boolean } = {},
): Promise<{ pending: number; sent: boolean }> {
  if (!d1Configured()) {
    console.warn("[alert] 没有 D1 凭据，无法读取待办");
    return { pending: 0, sent: false };
  }

  const now = Date.now();
  let rows: AlertRow[] = [];
  try {
    const client = opts.client ?? createD1Client();
    const res = await client.query<AlertRow>(
      `SELECT id, board, item_key, kind, level, title, detail, status, hits, last_seen_at, notified_at
         FROM admin_alerts
        WHERE status = 'pending'
          AND (notified_at IS NULL OR notified_at < ?)
        ORDER BY CASE level WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, last_seen_at DESC
        LIMIT 200`,
      [now - REPEAT_MS],
    );
    rows = res.results;
  } catch (e) {
    console.warn(`[alert] 读取待办失败：${e instanceof Error ? e.message : e}`);
    return { pending: 0, sent: false };
  }

  if (!rows.length) {
    console.log("[alert] 没有待办，不发消息");
    return { pending: 0, sent: false };
  }

  const shown = rows.slice(0, MAX_PER_MESSAGE);
  const blocks = shown.map((r, i) => alertText(r, i));
  const rest = rows.length - shown.length;
  const lines = [...blocks];
  if (rest > 0) lines.push(`…另有 ${rest} 条，见后台`);
  lines.push("", `处理：${ADMIN_URL}`, "（保留 / 确认下榜 / 忽略，都在这个页面点）");

  const critical = rows.filter((r) => r.level === "critical").length;
  const head = critical ? `待确认 · ${rows.length} 条（${critical} 条紧急）` : `待确认 · ${rows.length} 条`;

  if (opts.dry) {
    console.log(`[alert] dry-run，将发送：\n${head}\n\n${lines.join("\n")}`);
    return { pending: rows.length, sent: false };
  }

  const ok = await sendAlert(head, lines);
  if (!ok) return { pending: rows.length, sent: false };

  try {
    const client = opts.client ?? createD1Client();
    await client.batch(
      rows.map((r) => ({
        sql: `UPDATE admin_alerts SET notified_at = ? WHERE id = ?`,
        params: [now, r.id],
      })),
    );
  } catch (e) {
    // 已经发出去了，标记失败最多导致明天重复提醒一次，不值得中断
    console.warn(`[alert] 标记已通知失败：${e instanceof Error ? e.message : e}`);
  }

  return { pending: rows.length, sent: true };
}
