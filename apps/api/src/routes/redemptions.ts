/**
 * 用户侧兑换码兑换：POST /api/redemptions/redeem
 *
 * 安全要点：
 * - 必须是已登录用户（hzn_session 校验 + users 行存在），接口只收 code 一个字段，
 *   天数、用户 id 全部由服务端决定，绝不信任前端。
 * - 一码一用靠 D1 batch 原子事务：第一条条件 UPDATE（used_by IS NULL）占用码，
 *   第二、三条都带同一个 redemption_id 做条件，只有占用成功才加时长、写兑换记录。
 *   并发提交同一个码时只有一个请求能命中，其余拿到统一失败。
 * - 失败按 ip / user 双维度限流；失败文案统一为 invalid_or_expired，不区分
 *   「码不存在 / 已使用 / 已过期」，避免被当作探测 oracle。
 * - 库里只存 sha256(码)，明文不落库；响应带 Cache-Control: no-store。
 */
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Env } from "../env";
import { SESSION_COOKIE, verifySession } from "../lib/session";

export const redemptions = new Hono<{ Bindings: Env }>();

const DAY_MS = 86_400_000;
const WINDOW_MS = 15 * 60 * 1000;
/** 同一 ip / user 一个窗口内允许的失败次数，超过即封锁一个窗口 */
const MAX_FAILS = 10;
/** 规范化后的码：HZN + 16 位字母数字（排除易混字符），共 19 位 */
const CODE_RE = /^HZN[A-Z0-9]{16}$/;

interface CodeRow {
  id: string;
  days: number;
  campaign: string;
  expires_at: number;
  used_by: string | null;
}

interface LimitRow {
  fails: number;
  window_start: number;
  blocked_until: number | null;
}

function clientIp(c: Context<{ Bindings: Env }>): string {
  return (
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** 输入规范化：转大写、去掉横线与空格，允许用户带不带横线、大小写混合输入 */
function normalizeCode(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function invalid(c: Context<{ Bindings: Env }>) {
  return c.json({ error: "invalid_or_expired", message: "兑换码无效或已过期" }, 400);
}

async function readLimit(db: D1Database, key: string): Promise<LimitRow | null> {
  return db
    .prepare("SELECT fails, window_start, blocked_until FROM redeem_limits WHERE limit_key = ?")
    .bind(key)
    .first<LimitRow>();
}

/** 记一次失败；窗口过期则重开窗口，达到上限则封锁一个窗口 */
async function bumpLimit(db: D1Database, key: string, now: number): Promise<void> {
  try {
    const row = await readLimit(db, key);
    if (!row || now - row.window_start >= WINDOW_MS) {
      await db
        .prepare(
          `INSERT INTO redeem_limits (limit_key, fails, window_start, blocked_until)
           VALUES (?, 1, ?, NULL)
           ON CONFLICT(limit_key) DO UPDATE SET fails = 1, window_start = ?, blocked_until = NULL`,
        )
        .bind(key, now, now)
        .run();
      return;
    }
    const fails = row.fails + 1;
    if (fails >= MAX_FAILS) {
      await db
        .prepare(
          `UPDATE redeem_limits SET fails = 0, window_start = ?, blocked_until = ? WHERE limit_key = ?`,
        )
        .bind(now, now + WINDOW_MS, key)
        .run();
    } else {
      await db.prepare("UPDATE redeem_limits SET fails = ? WHERE limit_key = ?").bind(fails, key).run();
    }
  } catch (err) {
    // 限流表本身出问题不阻塞正常业务，日志里留痕
    console.error("[redemptions] 写限流失败：", err instanceof Error ? err.message : err);
  }
}

redemptions.onError((err, c) => {
  const raw = err instanceof Error ? err.message : String(err);
  if (/no such table/i.test(raw)) {
    console.error(`[redemptions] 缺表：${raw}`);
    return c.json({ error: "redemption_unavailable" }, 503);
  }
  console.error(`[redemptions] ${c.req.method} ${c.req.path} →`, err instanceof Error ? err.stack : raw);
  return c.json({ error: "internal_error" }, 500);
});

redemptions.post("/redeem", async (c) => {
  // 跨站 fetch 带 application/json 会触发预检，而本站不返回 CORS 头 → 直接被浏览器拦下；
  // 再叠加 SameSite=Lax 的会话 Cookie，这里显式要求 JSON 作为一层兜底。
  if (!(c.req.header("content-type") || "").toLowerCase().includes("application/json")) {
    return c.json({ error: "bad_content_type" }, 415);
  }

  const token = getCookie(c, SESSION_COOKIE);
  const user = token ? await verifySession(token, c.env.SESSION_SECRET) : null;
  if (!user) return c.json({ error: "unauthorized" }, 401);

  const db = c.env.DB;
  const account = await db
    .prepare("SELECT id FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ id: string }>();
  if (!account) return c.json({ error: "unauthorized" }, 401);

  let body: { code?: unknown };
  try {
    body = (await c.req.json()) as { code?: unknown };
  } catch {
    return c.json({ error: "bad_request" }, 400);
  }

  const canonical = normalizeCode(body.code);
  if (!CODE_RE.test(canonical)) return invalid(c);

  const now = Date.now();
  const ipHash = (await sha256Hex(clientIp(c))).slice(0, 32);
  const keys = [`ip:${ipHash}`, `user:${user.id}`];

  // 先检查封锁态（任一维度被封锁就拒绝）
  for (const key of keys) {
    const row = await readLimit(db, key);
    if (row?.blocked_until && row.blocked_until > now) {
      const retryAfter = Math.ceil((row.blocked_until - now) / 1000);
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: "too_many_attempts", retryAfter }, 429);
    }
  }

  const fail = async () => {
    await bumpLimit(db, keys[0], now);
    await bumpLimit(db, keys[1], now);
    return invalid(c);
  };

  const codeHash = await sha256Hex(canonical);
  const row = await db
    .prepare(
      `SELECT id, days, campaign, expires_at, used_by
       FROM redemption_codes WHERE code_hash = ?`,
    )
    .bind(codeHash)
    .first<CodeRow>();

  // 不区分「码不存在 / 已使用 / 已过期」，统一失败
  if (!row || row.used_by || row.expires_at <= now) return fail();

  // 同一用户同一活动（非空 campaign）只能兑一次；先查已有记录，并发兜底靠唯一索引
  if (row.campaign) {
    const dup = await db
      .prepare("SELECT 1 AS x FROM redemptions WHERE user_id = ? AND campaign = ?")
      .bind(user.id, row.campaign)
      .first();
    if (dup) {
      return c.json(
        { error: "already_redeemed", message: "你已兑换过该活动的兑换码，每个活动限兑一次" },
        409,
      );
    }
  }

  // 原子兑换：三条语句在一个 D1 batch 事务里。
  // 1) 条件占用码：只有 used_by IS NULL 且未过期才命中；命中不了说明被并发抢了。
  // 2) 加时长：带 EXISTS(redemption_id) 条件，保证只有占用成功才生效。
  // 3) 写兑换记录：同样带 redemption_id 条件；唯一索引是第二道保险。
  const redemptionId = crypto.randomUUID();
  const recordId = crypto.randomUUID();
  let results: D1Result[];
  try {
    results = await db.batch([
      db
        .prepare(
          `UPDATE redemption_codes SET used_by = ?, used_at = ?, redemption_id = ?
           WHERE code_hash = ? AND used_by IS NULL AND expires_at > ?`,
        )
        .bind(user.id, now, redemptionId, codeHash, now),
      db
        .prepare(
          `UPDATE users
              SET pro_until = MAX(COALESCE(pro_until, 0), ?)
                  + (SELECT days FROM redemption_codes WHERE redemption_id = ? AND used_by = ?) * ${DAY_MS},
                  updated_at = ?
            WHERE id = ?
              AND EXISTS (SELECT 1 FROM redemption_codes WHERE redemption_id = ? AND used_by = ?)`,
        )
        .bind(now, redemptionId, user.id, now, user.id, redemptionId, user.id),
      db
        .prepare(
          `INSERT INTO redemptions (id, code_id, user_id, campaign, days, pro_until, ip_hash, redeemed_at)
           SELECT ?, c.id, ?, c.campaign, c.days, u.pro_until, ?, ?
             FROM redemption_codes c JOIN users u ON u.id = ?
            WHERE c.redemption_id = ? AND c.used_by = ?`,
        )
        .bind(recordId, user.id, ipHash, now, user.id, redemptionId, user.id),
    ]);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    // 并发下同一用户同时兑同一活动的两个码，唯一索引会让整个 batch 回滚
    if (/UNIQUE constraint failed/i.test(raw)) {
      return c.json(
        { error: "already_redeemed", message: "你已兑换过该活动的兑换码，每个活动限兑一次" },
        409,
      );
    }
    throw err;
  }

  // 第一条 UPDATE 没有命中 → 码在并发中被别人用掉了；batch 的其余语句也因条件不满足而没生效
  if (!results[0]?.meta.changes) return fail();

  // 成功：清掉用户维度的失败计数（ip 维度保留，避免成为刷失败次数的开关）
  try {
    await db.prepare("DELETE FROM redeem_limits WHERE limit_key = ?").bind(keys[1]).run();
  } catch {
    // 清理失败不影响兑换结果
  }

  const updated = await db
    .prepare("SELECT pro_until FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ pro_until: number }>();

  c.header("Cache-Control", "no-store");
  return c.json({ ok: true, days: row.days, proUntil: updated?.pro_until ?? 0 });
});
