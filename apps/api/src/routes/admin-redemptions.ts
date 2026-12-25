/**
 * 后台兑换码管理：生成 / 列表 / 撤销。
 *
 * 挂载在 admin.ts 的登录态与 CSRF 中间件之后，这里只做参数校验与业务。
 * 明文码落库（code 列）供后台列表查看/复制；兑换校验仍走 sha256(code_hash)。
 * 撤销只能删未使用的码。
 */
import { Hono } from "hono";
import type { Env } from "../env";

export const adminRedemptions = new Hono<{ Bindings: Env }>();

const DAY_MS = 86_400_000;
/** 31 个字符，去掉了易混的 0/O、1/I/L；16 位约 79 bit 熵 */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LEN = 16;
const MAX_COUNT = 100;
const MAX_DAYS = 365;
const MAX_EXPIRES_DAYS = 90;
const MAX_LIST = 200;

adminRedemptions.onError((err, c) => {
  const raw = err instanceof Error ? err.message : String(err);
  if (/no such table/i.test(raw)) {
    console.error(`[admin/redemptions] 缺表：${raw}`);
    return c.json(
      {
        error: "redemptions_table_missing",
        detail:
          "数据库还没有兑换码相关表：先跑迁移 wrangler d1 migrations apply horizons-db --remote",
      },
      503,
    );
  }
  console.error(
    `[admin/redemptions] ${c.req.method} ${c.req.path} →`,
    err instanceof Error ? err.stack : raw,
  );
  return c.json({ error: "internal_error" }, 500);
});

/** 拒绝抽样生成 16 位随机码（去掉取模偏差），返回规范化大写形式（19 位） */
function randomCanonicalCode(): string {
  const chars: string[] = [];
  while (chars.length < CODE_LEN) {
    const buf = new Uint8Array(CODE_LEN * 2);
    crypto.getRandomValues(buf);
    for (const b of buf) {
      // 256 - (256 % 31) = 248，大于等于 248 的丢弃
      if (b >= 248) continue;
      chars.push(ALPHABET[b % ALPHABET.length]);
      if (chars.length === CODE_LEN) break;
    }
  }
  return `HZN${chars.join("")}`;
}

/** 展示形式：HZN-XXXX-XXXX-XXXX-XXXX */
function formatCode(canonical: string): string {
  return `HZN-${canonical.slice(3, 7)}-${canonical.slice(7, 11)}-${canonical.slice(11, 15)}-${canonical.slice(15, 19)}`;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function clampInt(raw: unknown, def: number, min: number, max: number): number {
  const n = typeof raw === "number" ? Math.floor(raw) : Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  // 去掉控制字符，压掉首尾空白
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, maxLen);
}

/** POST /api/admin/redemptions —— 生成一批码，明文落库并返回给后台 */
adminRedemptions.post("/", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "bad_request" }, 400);
  }

  const count = clampInt(body.count, 10, 1, MAX_COUNT);
  const days = clampInt(body.days, 30, 1, MAX_DAYS);
  const expiresDays = clampInt(body.expiresDays, 14, 1, MAX_EXPIRES_DAYS);
  const campaign = cleanText(body.campaign, 40).toUpperCase();
  if (campaign && !/^[A-Z0-9_-]+$/.test(campaign)) {
    return c.json({ error: "bad_campaign", message: "活动标识只能包含字母、数字、- 和 _" }, 400);
  }
  const note = cleanText(body.note, 100) || null;

  const now = Date.now();
  const expiresAt = now + expiresDays * DAY_MS;

  const codes: string[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < count; i++) {
    const canonical = randomCanonicalCode();
    const display = formatCode(canonical);
    const codeHash = await sha256Hex(canonical);
    codes.push(display);
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO redemption_codes (id, code, code_hash, prefix, days, campaign, note, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        display,
        codeHash,
        display.slice(0, 8),
        days,
        campaign,
        note,
        expiresAt,
        now,
      ),
    );
  }

  await c.env.DB.batch(stmts);

  c.header("Cache-Control", "no-store");
  return c.json({
    ok: true,
    codes,
    meta: { count, days, expiresAt, campaign, note },
  });
});

/** GET /api/admin/redemptions —— 最近 200 条 + 全局统计 */
adminRedemptions.get("/", async (c) => {
  const now = Date.now();
  const db = c.env.DB;

  const [listRes, statRes] = await Promise.all([
    db
      .prepare(
        `SELECT c.id, c.code, c.prefix, c.days, c.campaign, c.note, c.expires_at, c.created_at,
                c.used_by, c.used_at, u.email AS used_by_email, u.name AS used_by_name
           FROM redemption_codes c
           LEFT JOIN users u ON u.id = c.used_by
          ORDER BY c.created_at DESC, c.id DESC
          LIMIT ?`,
      )
      .bind(MAX_LIST)
      .all<{
        id: string;
        code: string | null;
        prefix: string;
        days: number;
        campaign: string;
        note: string | null;
        expires_at: number;
        created_at: number;
        used_by: string | null;
        used_at: number | null;
        used_by_email: string | null;
        used_by_name: string | null;
      }>(),
    db
      .prepare(
        `SELECT
           SUM(CASE WHEN used_by IS NOT NULL THEN 1 ELSE 0 END) AS used,
           SUM(CASE WHEN used_by IS NULL AND expires_at > ? THEN 1 ELSE 0 END) AS unused,
           SUM(CASE WHEN used_by IS NULL AND expires_at <= ? THEN 1 ELSE 0 END) AS expired
         FROM redemption_codes`,
      )
      .bind(now, now)
      .first<{ used: number | null; unused: number | null; expired: number | null }>(),
  ]);

  const items = (listRes.results ?? []).map((r) => ({
    id: r.id,
    code: r.code,
    prefix: r.prefix,
    days: r.days,
    campaign: r.campaign,
    note: r.note,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    status: r.used_by ? "used" : r.expires_at <= now ? "expired" : "unused",
    usedByEmail: r.used_by_email,
    usedByName: r.used_by_name,
    usedAt: r.used_at,
  }));

  c.header("Cache-Control", "no-store");
  return c.json({
    items,
    summary: {
      unused: statRes?.unused ?? 0,
      used: statRes?.used ?? 0,
      expired: statRes?.expired ?? 0,
    },
  });
});

/** DELETE /api/admin/redemptions/:id —— 只允许撤销未使用的码 */
adminRedemptions.delete("/:id", async (c) => {
  const id = c.req.param("id");
  if (!id || id.length > 64) return c.json({ error: "bad_request" }, 400);

  const res = await c.env.DB.prepare(
    "DELETE FROM redemption_codes WHERE id = ? AND used_by IS NULL",
  )
    .bind(id)
    .run();
  if (res.meta.changes) return c.json({ ok: true });

  const row = await c.env.DB.prepare("SELECT used_by FROM redemption_codes WHERE id = ?")
    .bind(id)
    .first<{ used_by: string | null }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json({ error: "already_used", message: "该兑换码已被使用，不能撤销" }, 409);
});
