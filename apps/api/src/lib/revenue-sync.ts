/**
 * 收入榜与 AI 工具榜的对齐（下榜 / 拉黑 → 收入榜同步下架）。
 *
 * 两个榜的数据层是物理隔离的（0028）：下榜只写 tool_exclusions、再重发
 * board_listed，不会回头改 revenue_items。重算脚本生成新批次时会剔除排除
 * 名单，但**已发布的批次是快照** —— 没人重算，它就一直挂着那些站。
 * 实测 2026-12-06：线上 525 个站里 174 个早已下榜。
 *
 * 这里补上这段缺口：
 *   findDrift   只读，算「还在展示但已经该下架」的站，后台用来提示
 *   pruneBatch  删除这些行 + 重排名次 + 重算批次 stats
 *
 * 为什么不做渲染时过滤：列表页每次都要多查一遍排除表，而且名次会和库里
 * 的 rank 对不上（出现第 1、3、4 名），stats 也是假的。删干净才一致。
 */
import type { Env } from "../env";
import { insertJob } from "./board-jobs";

const LIVE_KEY = "revenue.current_batch";
/** D1 单条语句的绑定参数上限是 100，留点余量 */
const CHUNK = 90;

export interface DriftRow {
  board: string;
  domain: string;
}

export interface Drift {
  /** 去重后的域名数 */
  domains: number;
  /** 规模榜里的条数 */
  scale: number;
  /** 增长榜里的条数 */
  growth: number;
  /** 前几个域名，后台直接展示，省一次点击 */
  sample: string[];
}

export interface PruneResult extends Drift {
  removed: number;
  reindexed: number;
}

/**
 * 两个榜的域名都统一小写存储（采集与后台输入都会 normalize），所以这里用
 * 等值比较 —— `lower(domain) = lower(...)` 会让 (batch_id, domain) 和
 * tool_exclusions 的主键都用不上，525 × 190 行的全扫比对齐本身贵得多。
 */
const DRIFT_SQL = `
  SELECT ri.board AS board, ri.domain AS domain
    FROM revenue_items ri
   WHERE ri.batch_id = ?
     AND EXISTS (
       SELECT 1 FROM tool_exclusions e
        WHERE e.board = 'tools' AND e.item_key = ri.domain
     )`;

function summarize(rows: DriftRow[]): Drift {
  const domains = new Set(rows.map((r) => r.domain));
  return {
    domains: domains.size,
    scale: rows.filter((r) => r.board === "scale").length,
    growth: rows.filter((r) => r.board === "growth").length,
    sample: [...domains].slice(0, 5).sort(),
  };
}

/** 线上批次里仍被排除名单命中的站。批次不存在或没有漂移都返回全 0 */
export async function findDrift(db: D1Database, batchId: string): Promise<Drift> {
  const { results } = await db
    .prepare(DRIFT_SQL)
    .bind(batchId)
    .all<DriftRow>();
  return summarize(results ?? []);
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** 分位数口径与 apps/site/src/lib/revenue-board.ts 的 quantile 完全一致 */
const quantile = (sorted: number[], p: number) =>
  sorted.length === 0 ? 0 : sorted[Math.floor(p * (sorted.length - 1))];

/**
 * 重算批次 stats。
 *
 * 条数、信号分位是条目的函数，删完行就过期了；不刷新的话后台首页的
 * 「规模榜 525 条」「信号中位 X」会和列表页对不上。byCategory 是同类统计，
 * 只在详情页做参照，保留旧值不加成本（重算它要再扫一遍全表分类）。
 */
async function refreshStats(db: D1Database, batchId: string, removed: number): Promise<void> {
  const row = await db
    .prepare("SELECT stats FROM revenue_batches WHERE id = ?")
    .bind(batchId)
    .first<{ stats: string }>();
  if (!row) return;

  const { results } = await db
    .prepare("SELECT board, signal FROM revenue_items WHERE batch_id = ?")
    .bind(batchId)
    .all<{ board: string; signal: number }>();
  const rows = results ?? [];
  const scale = rows.filter((r) => r.board === "scale").map((r) => r.signal).sort((a, b) => a - b);
  const growth = rows.filter((r) => r.board === "growth").length;

  let stats: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.stats || "{}");
    if (parsed && typeof parsed === "object") stats = parsed as Record<string, unknown>;
  } catch {
    /* 坏 JSON 当空对象，重新写一份 */
  }

  const ri = (stats.ri ?? {}) as Record<string, number>;
  stats.scale = scale.length;
  stats.growth = growth;
  stats.ri = {
    ...ri,
    p10: quantile(scale, 0.1),
    p50: quantile(scale, 0.5),
    p90: quantile(scale, 0.9),
    min: scale[0] ?? 0,
    max: scale[scale.length - 1] ?? 0,
  };
  // 累计剔除了多少站：和 recompute 写在同一个位置（stats.source.excluded），
  // 后台能看出这一期和工具榜之间还差多少
  const source = (stats.source ?? {}) as Record<string, unknown>;
  source.excluded = Number(source.excluded ?? 0) + removed;
  stats.source = source;
  // 记录这次是「同步下架」而不是重算产出的
  stats.syncedAt = Date.now();

  await db
    .prepare("UPDATE revenue_batches SET stats = ? WHERE id = ?")
    .bind(JSON.stringify(stats), batchId)
    .run();
}

/**
 * 从批次里删掉指定域名（不传就按排除名单全删），并重排受影响榜的名次。
 *
 * 只重排 rank 真的变了的行：删掉的站集中在尾部时，写入会接近 0。
 */
export async function pruneBatch(
  db: D1Database,
  batchId: string,
  domains?: string[],
): Promise<PruneResult> {
  let rows: DriftRow[];

  if (domains && domains.length > 0) {
    const keys = [...new Set(domains.map((d) => d.trim().toLowerCase()).filter(Boolean))];
    rows = [];
    for (const part of chunks(keys, CHUNK)) {
      const { results } = await db
        .prepare(
          // 再挡一层「确实在排除名单里」：即使调用方传错了域名，
          // 也不会把正常在榜的站删掉
          `SELECT board AS board, domain AS domain FROM revenue_items
            WHERE batch_id = ? AND domain IN (${part.map(() => "?").join(",")})
              AND EXISTS (
                SELECT 1 FROM tool_exclusions e
                 WHERE e.board = 'tools' AND e.item_key = revenue_items.domain
              )`,
        )
        .bind(batchId, ...part)
        .all<DriftRow>();
      rows.push(...(results ?? []));
    }
  } else {
    const { results } = await db.prepare(DRIFT_SQL).bind(batchId).all<DriftRow>();
    rows = results ?? [];
  }

  if (rows.length === 0) return { ...summarize([]), removed: 0, reindexed: 0 };
  const summary = summarize(rows);

  // ── 1. 删行
  const keys = [...new Set(rows.map((r) => r.domain.toLowerCase()))];
  const del: D1PreparedStatement[] = [];
  for (const part of chunks(keys, CHUNK)) {
    del.push(
      db
        .prepare(
          `DELETE FROM revenue_items
            WHERE batch_id = ? AND domain IN (${part.map(() => "?").join(",")})`,
        )
        .bind(batchId, ...part),
    );
  }
  await db.batch(del);

  // ── 2. 重排名次：删行会在名次里留洞，列表页要直接显示 1..N
  const boards = [...new Set(rows.map((r) => r.board))];
  let reindexed = 0;
  for (const board of boards) {
    const { results } = await db
      .prepare(
        `SELECT domain, rank FROM revenue_items
          WHERE batch_id = ? AND board = ? ORDER BY rank, domain`,
      )
      .bind(batchId, board)
      .all<{ domain: string; rank: number }>();

    const upd: D1PreparedStatement[] = [];
    (results ?? []).forEach((r, i) => {
      const next = i + 1;
      if (r.rank === next) return;
      upd.push(
        db
          .prepare(
            "UPDATE revenue_items SET rank = ? WHERE batch_id = ? AND board = ? AND domain = ?",
          )
          .bind(next, batchId, board, r.domain),
      );
      reindexed += 1;
    });
    // 一次几百条 UPDATE 走一个 batch：D1 单批大小有限，按 100 条切
    for (const part of chunks(upd, 100)) await db.batch(part);
  }

  // ── 3. 刷新批次 stats
  await refreshStats(db, batchId, summary.domains);

  return { ...summary, removed: rows.length, reindexed };
}

/** 线上批次 id（没有发布过就是 null） */
async function liveBatchId(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare("SELECT val FROM app_config WHERE key = ?")
    .bind(LIVE_KEY)
    .first<{ val: string }>();
  return row?.val ?? null;
}

/**
 * 下榜 / 拉黑的收尾动作：把这些域名从线上收入榜里摘掉。
 *
 * 失败不能影响下榜本身（名单已经写进去了），所以这里把所有异常收成一条
 * 失败任务记录、不往外抛。没有漂移时返回 removed=0，调用方自己决定要不要报。
 */
export async function syncLiveAfterExclusion(
  env: Env,
  domains: string[],
  reason: string,
): Promise<PruneResult | null> {
  try {
    const batchId = await liveBatchId(env.DB);
    if (!batchId) return null;

    const result = await pruneBatch(env.DB, batchId, domains);
    if (result.removed === 0) return result;

    await insertJob(
      env,
      "revenue-sync",
      { batch: batchId, reason, removed: result.removed, domains: result.domains },
      null,
      null,
    ).catch(() => undefined);
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await insertJob(env, "revenue-sync", { reason }, null, msg).catch(() => undefined);
    return null;
  }
}