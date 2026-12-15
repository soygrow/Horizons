/**
 * 站内通知：可见性判定与投递，用户侧接口和后台统计共用同一份 SQL 口径。
 *
 * 两种通知的可见性来源不同，这里把差异收在一处：
 * - manual       按受众算（all / pro / custom 名单），不需要给每个用户写一行；
 * - on_subscribe 只有台账里有记录的人才看得见（订阅生效时写入）。
 *
 * 已读走**水位线**（users.notice_seen_at）而不是逐条台账：
 * 通知条数极少，未读计算退化成一次小表扫描，代价比「用户数 × 通知数」那张表低一个量级。
 * 代价是「打开面板 = 全部已读」，这与「读完徽标就消失」的产品预期一致。
 */
import type { Env } from "../env";

/** 判定可见性需要的两个用户字段，一次查询取回，避免每个判断再回表 */
export interface Viewer {
  /** 权益到期时刻（毫秒）；0 表示从未付费 */
  proUntil: number;
  /** 已读水位线（毫秒）；0 表示从未打开过通知面板 */
  seenAt: number;
}

export interface VisibleNotice {
  id: string;
  trigger: "manual" | "on_subscribe";
  title: string | null;
  body: string;
  imageKey: string | null;
  linkUrl: string | null;
  level: "info" | "important";
  pinned: boolean;
  /**
   * 这条通知「对我而言」的发布时间。
   * 订阅类用投递时刻：那条通知可能是上周发布的，但今天才发到我手上，
   * 用发布时刻会让新订阅的人看不到未读徽标（水位线早就越过去了）。
   */
  at: number;
}

/** 只算数量时用的轻量投影：不取正文，页面浏览量下每次省几 KB 传输 */
export interface VisibleMeta {
  at: number;
}

/** 单次最多返回多少条；通知不会多到需要分页，超过就是该归档了 */
export const MAX_VISIBLE = 50;
export const DEFAULT_LIST_LIMIT = 20;

/** 读取当前用户的权益与已读水位（1 行） */
export async function loadViewer(db: D1Database, userId: string): Promise<Viewer> {
  const row = await db
    .prepare("SELECT pro_until, notice_seen_at FROM users WHERE id = ?")
    .bind(userId)
    .first<{ pro_until: number | null; notice_seen_at: number | null }>();
  return {
    proUntil: typeof row?.pro_until === "number" ? row.pro_until : 0,
    seenAt: typeof row?.notice_seen_at === "number" ? row.notice_seen_at : 0,
  };
}

/**
 * 可见性 WHERE 片段。占位符按文本顺序：now, uid, proFlag, uid。
 *
 * 过期判断放在最前面：它把绝大多数「已经下架的群二维码」在索引层就筛掉了，
 * 后面两个 EXISTS 只在真的在架的通知上执行。
 */
function visibleWhere(): string {
  return `n.status = 'published'
    AND (n.expires_at IS NULL OR n.expires_at > ?)
    AND (
      (n.trigger = 'on_subscribe' AND EXISTS (
        SELECT 1 FROM notice_deliveries d
         WHERE d.notice_id = n.id AND d.user_id = ?
      ))
      OR (n.trigger = 'manual' AND (
        n.audience = 'all'
        OR (n.audience = 'pro' AND ? = 1)
        OR (n.audience = 'custom' AND EXISTS (
          SELECT 1 FROM notice_targets t
           WHERE t.notice_id = n.id AND t.user_id = ?
        ))
      ))
    )`;
}

/** at 表达式：订阅类取投递时刻，其余取发布时刻，都没有则退回创建时刻 */
const AT_EXPR = `COALESCE((
  SELECT d2.delivered_at FROM notice_deliveries d2
   WHERE d2.notice_id = n.id AND d2.user_id = ?
), n.published_at, n.created_at)`;

/**
 * 可见性 SQL 的绑定值。顺序必须与文本一致：SELECT 里的 at（1 个）+ WHERE 里的 4 个。
 *
 * 注意不能写成 `.bind(a, b).bind(c)` —— D1 的 bind 是**覆盖**而不是追加，
 * 链式调用只会保留最后一次的参数，报「Wrong number of parameter bindings」。
 */
function visibleParams(userId: string, now: number, proFlag: number): [string, number, string, number, string] {
  return [userId, now, userId, proFlag, userId];
}

/** 当前用户可见的通知（含正文），按置顶 + 时间倒序 */
export async function listVisibleNotices(
  db: D1Database,
  userId: string,
  viewer: Viewer,
  limit = DEFAULT_LIST_LIMIT,
): Promise<VisibleNotice[]> {
  const now = Date.now();
  const proFlag = viewer.proUntil > now ? 1 : 0;
  const capped = Math.min(Math.max(limit, 1), MAX_VISIBLE);

  const sql = `SELECT n.id, n.trigger, n.title, n.body, n.image_key, n.link_url,
                      n.level, n.pinned, ${AT_EXPR} AS at
                 FROM notices n
                WHERE ${visibleWhere()}
                ORDER BY n.pinned DESC, at DESC
                LIMIT ?`;

  const stmt = db.prepare(sql).bind(...visibleParams(userId, now, proFlag), capped);
  const res = await stmt.all<{
    id: string;
    trigger: string;
    title: string | null;
    body: string;
    image_key: string | null;
    link_url: string | null;
    level: string;
    pinned: number;
    at: number;
  }>();

  return (res.results ?? []).map((r) => ({
    id: r.id,
    trigger: r.trigger === "on_subscribe" ? "on_subscribe" : "manual",
    title: r.title,
    body: r.body,
    imageKey: r.image_key,
    linkUrl: r.link_url,
    level: r.level === "important" ? "important" : "info",
    pinned: r.pinned === 1,
    at: r.at,
  }));
}

/**
 * 未读数与总条数。
 *
 * 每次页面浏览都会调用（徽标数据并在 /api/me 里，省掉一次额外请求），
 * 所以这里只取 at 一列，且没有可见通知时扫描量为 0 行 —— 安静期几乎不花额度。
 */
export async function countVisible(
  db: D1Database,
  userId: string,
  viewer: Viewer,
): Promise<{ unread: number; total: number }> {
  const now = Date.now();
  const proFlag = viewer.proUntil > now ? 1 : 0;

  const sql = `SELECT ${AT_EXPR} AS at
                 FROM notices n
                WHERE ${visibleWhere()}
                ORDER BY n.pinned DESC, at DESC
                LIMIT ?`;

  const stmt = db.prepare(sql).bind(...visibleParams(userId, now, proFlag), MAX_VISIBLE);
  const res = await stmt.all<{ at: number }>();
  const rows = res.results ?? [];
  let unread = 0;
  for (const r of rows) if (r.at > viewer.seenAt) unread += 1;
  return { unread, total: rows.length };
}

/** 打开面板即已读：水位线只往前走，回写失败不影响展示 */
export async function markSeen(db: D1Database, userId: string, now: number): Promise<void> {
  await db
    .prepare(
      `UPDATE users SET notice_seen_at = ?
        WHERE id = ? AND (notice_seen_at IS NULL OR notice_seen_at < ?)`,
    )
    .bind(now, userId, now)
    .run();
}

/**
 * 订阅生效时投递「订阅后通知」。
 *
 * 一条 INSERT ... SELECT 完成：找出当前所有在架的 on_subscribe 通知，各插一行台账。
 * 主键冲突即忽略，所以 Paddle 重复投递 webhook、续费事件都不会重复发。
 *
 * 调用点必须吞掉异常：通知发不出去是小事，把计费链路搞挂是大事。
 */
export async function deliverOnSubscribe(env: Env, userId: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO notice_deliveries (notice_id, user_id, delivered_at, source)
     SELECT id, ?, ?, 'auto' FROM notices
      WHERE trigger = 'on_subscribe'
        AND status = 'published'
        AND (expires_at IS NULL OR expires_at > ?)`,
  )
    .bind(userId, now, now)
    .run();
}

/** 后台「补给现有 Pro 用户」：把某条订阅通知发给已经在订阅中的人 */
export async function backfillDeliveries(env: Env, noticeId: string): Promise<number> {
  const now = Date.now();
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO notice_deliveries (notice_id, user_id, delivered_at, source)
     SELECT ?, id, ?, 'backfill' FROM users WHERE pro_until > ?`,
  )
    .bind(noticeId, now, now)
    .run();
  return res.meta.changes ?? 0;
}
