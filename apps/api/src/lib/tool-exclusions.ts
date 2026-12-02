/**
 * 工具站的「黑名单 / 下榜」名单。
 *
 * 两个动作写同一张表，靠 kind 区分：
 *   - blacklisted：明显不是 AI 工具站。采集侧直接跳过（优先于拒绝列表），
 *     也永远不再发布；后台可以在黑名单面板里释放。
 *   - delisted：人工从线上榜单下掉。采集侧不拦，发布侧排除。
 *
 * 名单必须跨版本保存：只删 board_listed 的当前版本，下次发布从 D1 基线
 * 重建时它会被原样写回来。所以这里的记录是「长期决定」，不是缓存。
 */

export type ExclusionKind = "delisted" | "blacklisted";

export interface Exclusion {
  itemKey: string;
  kind: ExclusionKind;
  name: string | null;
  url: string | null;
  description: string | null;
  monthlyVisits: number | null;
  snapshotMonth: string | null;
  note: string | null;
  createdAt: number;
}

export interface ExclusionInput {
  board?: string;
  itemKey: string;
  kind: ExclusionKind;
  name?: string | null;
  url?: string | null;
  description?: string | null;
  monthlyVisits?: number | null;
  snapshotMonth?: string | null;
  note?: string | null;
  createdAt?: number;
}

interface Row {
  item_key: string;
  kind: ExclusionKind;
  name: string | null;
  url: string | null;
  description: string | null;
  monthly_visits: number | null;
  snapshot_month: string | null;
  note: string | null;
  created_at: number;
}

function toExclusion(r: Row): Exclusion {
  return {
    itemKey: r.item_key,
    kind: r.kind,
    name: r.name,
    url: r.url,
    description: r.description,
    monthlyVisits: r.monthly_visits,
    snapshotMonth: r.snapshot_month,
    note: r.note,
    createdAt: r.created_at,
  };
}

/** 后台黑名单列表：按加入时间倒序 */
export async function listExclusions(
  db: D1Database,
  board = "tools",
  kind?: ExclusionKind,
): Promise<Exclusion[]> {
  const { results } = kind
    ? await db
        .prepare(
          `SELECT item_key, kind, name, url, description, monthly_visits, snapshot_month, note, created_at
             FROM tool_exclusions WHERE board = ? AND kind = ? ORDER BY created_at DESC`,
        )
        .bind(board, kind)
        .all<Row>()
    : await db
        .prepare(
          `SELECT item_key, kind, name, url, description, monthly_visits, snapshot_month, note, created_at
             FROM tool_exclusions WHERE board = ? ORDER BY created_at DESC`,
        )
        .bind(board)
        .all<Row>();
  return (results ?? []).map(toExclusion);
}

/** 只要域名的集合：发布与采集的过滤都用它 */
export async function exclusionKeys(
  db: D1Database,
  board = "tools",
  kind?: ExclusionKind,
): Promise<Set<string>> {
  const { results } = kind
    ? await db
        .prepare("SELECT item_key FROM tool_exclusions WHERE board = ? AND kind = ?")
        .bind(board, kind)
        .all<{ item_key: string }>()
    : await db
        .prepare("SELECT item_key FROM tool_exclusions WHERE board = ?")
        .bind(board)
        .all<{ item_key: string }>();
  return new Set((results ?? []).map((r) => r.item_key.toLowerCase()));
}

/**
 * 写入（覆盖）一条名单记录。
 *
 * 覆盖而不是插入：同一个域名先下榜再拉黑时，快照应该是最后一次操作时的样子，
 * 后台看到的「加入时间」也应该跟着更新。
 */
export async function saveExclusion(db: D1Database, input: ExclusionInput): Promise<void> {
  await db
    .prepare(
      `INSERT INTO tool_exclusions
         (board, item_key, kind, name, url, description, monthly_visits, snapshot_month, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(board, item_key) DO UPDATE SET
         kind = excluded.kind,
         name = excluded.name,
         url = excluded.url,
         description = excluded.description,
         monthly_visits = excluded.monthly_visits,
         snapshot_month = excluded.snapshot_month,
         note = excluded.note,
         created_at = excluded.created_at`,
    )
    .bind(
      input.board ?? "tools",
      input.itemKey.toLowerCase(),
      input.kind,
      input.name ?? null,
      input.url ?? null,
      input.description ?? null,
      input.monthlyVisits ?? null,
      input.snapshotMonth ?? null,
      input.note ?? null,
      input.createdAt ?? Date.now(),
    )
    .run();
}

/** 释放：只删指定 kind，避免「释放黑名单」顺手把下榜记录也删了 */
export async function removeExclusion(
  db: D1Database,
  board: string,
  itemKey: string,
  kind: ExclusionKind,
): Promise<number> {
  const res = await db
    .prepare("DELETE FROM tool_exclusions WHERE board = ? AND item_key = ? AND kind = ?")
    .bind(board, itemKey.toLowerCase(), kind)
    .run();
  return res.meta.changes ?? 0;
}