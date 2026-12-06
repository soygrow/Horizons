/**
 * 收入信号榜的读库层（SSR 专用）。
 *
 * 榜单数据不在构建产物里，而是按批次存在 D1：
 *   revenue_batches  批次状态（draft / published）
 *   revenue_items    每批次每榜每站一行，card 是页面要的全部字段
 *
 * 所以「发布」= 切 app_config.revenue.current_batch，
 * 页面下次请求就换榜，不需要重新构建。这也是收入榜能和工具榜
 * 走同一套后台流程（重算 → 预览 → 发布）的前提。
 *
 * 为什么不用 board_listed：那张表挂在全局 config.current_version 上，
 * 所有榜共用一个版本号，发布收入榜会推进版本号，导致其他榜在新版本下空掉。
 */

export interface RevenueChannel {
  direct: number;
  search: number;
  referral: number;
  social: number;
}

export interface RevenueHistoryPoint {
  asOf: string;
  signal: number;
  /** 当期月访问量：流量曲线用，老批次没有这个字段 */
  visits?: number | null;
}

export interface RevenueCard {
  domain: string;
  name: string;
  category: string;
  url: string;
  description: string;

  /** 详情页首屏截图：与 AI 工具详情页同一份采集产物 */
  shots?: { desktop: string | null; mobile: string | null };
  /** 细分赛道：AI 工具详情页 Hero 上那一行 */
  segmentLabel?: string;
  featureTags?: string[];
  categoryTags?: string[];

  signal: number;
  tier: string;
  tierRange: string;
  rank: number | null;
  percentile: number | null;
  monetized: boolean;
  models: string[];

  /** 增长信号：本月信号 − 上月信号（USD/月，可为负） */
  growthSignal: number | null;
  /** 环比增速：增长信号 / 上月信号（小数） */
  mom: number | null;
  growthRank: number | null;

  /** 官网原文套餐（名称 + 价格字符串），不做任何换算 */
  priceTiers: { plan: string; price: string }[];
  payment: string[];
  checkout: string;

  visits: number | null;
  visitsGrowth: number | null;
  channels: RevenueChannel | null;

  history: RevenueHistoryPoint[];
  coverage: string;
}

export interface RevenueItem {
  domain: string;
  name: string;
  category: string;
  rank: number;
  signal: number;
  tier: string;
  card: RevenueCard;
}

export interface RevenueBatch {
  id: string;
  status: string;
  createdAt: number;
  publishedAt: number | null;
  stats: RevenueStats;
}

export interface RevenueStats {
  scale?: number;
  growth?: number;
  ri?: { min?: number; p10?: number; p50?: number; p90?: number; max?: number };
  source?: { origin?: string; version?: string; tools?: number };
  payments?: { checked?: number; withProvider?: number };
  byCategory?: Record<
    string,
    {
      count: number;
      median: number;
      max: number;
      payment: Record<string, number>;
    }
  >;
}

/** 只用到的那几个 D1 方法，不引 workers-types 的全局声明 */
export interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    };
  };
}

const BOARD_SCALE = "scale";
const BOARD_GROWTH = "growth";

function parseCard(raw: unknown): RevenueCard | null {
  if (!raw) return null;
  try {
    const card = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!card || typeof card !== "object") return null;
    return card as RevenueCard;
  } catch {
    return null;
  }
}

/** 线上批次：读指针。指针缺失时回落到最新 published，避免「配置被清空 → 整页空」 */
export async function getLiveBatchId(db: D1Like): Promise<string | null> {
  const cfg = await db
    .prepare("SELECT val FROM app_config WHERE key = 'revenue.current_batch'")
    .bind()
    .first<{ val: string }>()
    .catch(() => null);
  if (cfg?.val) return cfg.val;

  const latest = await db
    .prepare(
      "SELECT id FROM revenue_batches WHERE status = 'published' ORDER BY published_at DESC LIMIT 1",
    )
    .bind()
    .first<{ id: string }>()
    .catch(() => null);
  return latest?.id ?? null;
}

/** 最新草稿：后台预览用 */
export async function getDraftBatchId(db: D1Like): Promise<string | null> {
  const row = await db
    .prepare(
      "SELECT id FROM revenue_batches WHERE status = 'draft' ORDER BY created_at DESC LIMIT 1",
    )
    .bind()
    .first<{ id: string }>()
    .catch(() => null);
  return row?.id ?? null;
}

export async function getBatch(
  db: D1Like,
  id: string,
): Promise<RevenueBatch | null> {
  const row = await db
    .prepare(
      "SELECT id, status, stats, created_at, published_at FROM revenue_batches WHERE id = ?",
    )
    .bind(id)
    .first<{
      id: string;
      status: string;
      stats: string;
      created_at: number;
      published_at: number | null;
    }>()
    .catch(() => null);
  if (!row) return null;

  let stats: RevenueStats = {};
  try {
    stats = JSON.parse(row.stats) as RevenueStats;
  } catch {
    /* 坏 stats 不影响列表渲染 */
  }
  return {
    id: row.id,
    status: row.status,
    createdAt: row.created_at,
    publishedAt: row.published_at,
    stats,
  };
}

/** 一个榜的全部行，按名次升序（名次就是展示顺序） */
export async function getBoardRows(
  db: D1Like,
  batchId: string,
  board: "scale" | "growth",
): Promise<RevenueItem[]> {
  const res = await db
    .prepare(
      `SELECT domain, name, category, rank, signal, tier, card
         FROM revenue_items WHERE batch_id = ? AND board = ? ORDER BY rank ASC`,
    )
    .bind(batchId, board === "scale" ? BOARD_SCALE : BOARD_GROWTH)
    .all<{
      domain: string;
      name: string;
      category: string | null;
      rank: number;
      signal: number;
      tier: string;
      card: string;
    }>()
    .catch(() => ({ results: [] }));

  const out: RevenueItem[] = [];
  for (const r of res.results) {
    const card = parseCard(r.card);
    if (!card) continue;
    out.push({
      domain: r.domain,
      name: r.name,
      category: r.category ?? card.category ?? "Other",
      rank: r.rank,
      signal: r.signal,
      tier: r.tier,
      card,
    });
  }
  return out;
}

/** 详情页：同一批次里找到这个站（可能在规模榜、增长榜，或两者都在） */
export async function getSiteRows(
  db: D1Like,
  batchId: string,
  domain: string,
): Promise<{ scale: RevenueItem | null; growth: RevenueItem | null }> {
  const res = await db
    .prepare(
      `SELECT board, domain, name, category, rank, signal, tier, card
         FROM revenue_items WHERE batch_id = ? AND domain = ?`,
    )
    .bind(batchId, domain)
    .all<{
      board: string;
      domain: string;
      name: string;
      category: string | null;
      rank: number;
      signal: number;
      tier: string;
      card: string;
    }>()
    .catch(() => ({ results: [] }));

  let scale: RevenueItem | null = null;
  let growth: RevenueItem | null = null;
  for (const r of res.results) {
    const card = parseCard(r.card);
    if (!card) continue;
    const item: RevenueItem = {
      domain: r.domain,
      name: r.name,
      category: r.category ?? card.category ?? "Other",
      rank: r.rank,
      signal: r.signal,
      tier: r.tier,
      card,
    };
    if (r.board === BOARD_SCALE) scale = item;
    if (r.board === BOARD_GROWTH) growth = item;
  }
  return { scale, growth };
}

/** 把 json_extract 出来的数组字段还原成 string[]（坏数据一律当空） */
function parseList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * 线上工具榜版本号。
 *
 * 不能写成 `version = (SELECT MAX(version) FROM board_listed ...)`：
 * 那条子查询没有可用的索引前缀（version 是第一列，board 是第二列），
 * 每次都要沿 idx_listed_rank 扫完整个榜 —— 而它被调用 575 次，
 * 一次扫 488 行，就是 28 万行读（D1 insights 排名第 2，占 16%）。
 *
 * 换成 app_config 点查（1 行）+ 30 秒模块缓存：
 * 版本只在发布时变，晚 30 秒看到新版本没有影响。
 */
let toolsVersionCache: { version: string | null; at: number } | null = null;
const TOOLS_VERSION_TTL = 30_000;

export async function getToolsVersion(db: D1Like): Promise<string | null> {
  const now = Date.now();
  if (toolsVersionCache && now - toolsVersionCache.at < TOOLS_VERSION_TTL)
    return toolsVersionCache.version;

  const row = await db
    .prepare("SELECT val FROM app_config WHERE key = 'config.current_version'")
    .bind()
    .first<{ val: string }>()
    .catch(() => null);

  toolsVersionCache = { version: row?.val ?? null, at: now };
  return toolsVersionCache.version;
}

/**
 * 工具详情用的整张卡（board_listed 当前线上 tools 版）。
 *
 * 收入页的「流量情况」「这门生意」两个分区直接复用 AI 工具详情页的组件，
 * 需要完整的 AITool 结构，所以这里不做字段裁剪。一行 20KB 左右，
 * 比把 400 多个站的详情打进 worker 便宜得多，也不会因为收入批次旧而缺字段。
 */
export async function getToolCard(
  db: D1Like,
  domain: string,
): Promise<Record<string, any> | null> {
  const key = domain.toLowerCase();
  const version = await getToolsVersion(db);
  if (!version) return null;

  const row = await db
    .prepare(
      `SELECT card FROM board_listed
        WHERE version = ? AND board = 'tools' AND item_key = ?
        LIMIT 1`,
    )
    .bind(version, key)
    .first<{ card: string | null }>()
    .catch(() => null);
  if (!row?.card) return null;
  try {
    return JSON.parse(row.card) as Record<string, any>;
  } catch {
    return null;
  }
}

export interface CompetitorSignal {
  name: string;
  /** 不在规模榜里时为 null（竞品来自工具榜的 observations，未必都收了钱） */
  signal: number | null;
}

/**
 * 一次查完竞品的名称与收入信号，供 04 竞品区渲染。
 * 名称先从工具榜快照取（竞品大多是榜单外的站，收入榜里查不到 name），
 * 信号再从规模榜取，两边都缺就退化成域名。
 */
export async function getCompetitorSignals(
  db: D1Like,
  batchId: string,
  domains: string[],
): Promise<Map<string, CompetitorSignal>> {
  const out = new Map<string, CompetitorSignal>();
  const keys = [
    ...new Set(domains.map((d) => d.toLowerCase()).filter(Boolean)),
  ];
  if (keys.length === 0) return out;

  const marks = keys.map(() => "?").join(",");
  // 与 getToolCard 同一个坑：子查询 MAX(version) 每次扫全榜（482 次 × 494 行）
  const version = await getToolsVersion(db);
  if (!version) return out;

  const [named, signaled] = await Promise.all([
    db
      .prepare(
        `SELECT item_key, name FROM board_listed
          WHERE version = ? AND board = 'tools' AND item_key IN (${marks})`,
      )
      .bind(version, ...keys)
      .all<{ item_key: string; name: string }>()
      .catch(() => ({ results: [] })),
    db
      .prepare(
        `SELECT domain, name, signal FROM revenue_items
          WHERE batch_id = ? AND board = 'scale' AND domain IN (${marks})`,
      )
      .bind(batchId, ...keys)
      .all<{ domain: string; name: string; signal: number }>()
      .catch(() => ({ results: [] })),
  ]);

  for (const r of named.results) {
    out.set(r.item_key.toLowerCase(), {
      name: r.name || r.item_key,
      signal: null,
    });
  }
  for (const r of signaled.results) {
    const key = r.domain.toLowerCase();
    out.set(key, {
      name: r.name || out.get(key)?.name || key,
      signal: r.signal,
    });
  }
  return out;
}

export function categoryOf(stats: RevenueStats, category: string) {
  return stats.byCategory?.[category] ?? null;
}
