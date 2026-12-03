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
  byCategory?: Record<string, { count: number; median: number; max: number; payment: Record<string, number> }>;
}

/**
 * 工具详情的首屏数据。
 *
 * 收入榜的卡片里虽然也存了截图和标签，但那是重算快照——批次一旧、或者还没发布，
 * 首屏就空了。工具榜的 board_listed 才是这些东西的唯一真源，
 * 直接从那里读，收入页和 /tools/[domain] 展示的必然是同一张图、同一组标签。
 */
export interface ToolHeroData {
  domain: string;
  name: string;
  url: string;
  description: string;
  segmentLabel: string;
  featureTags: string[];
  categoryTags: string[];
  screenshotDesktopUrl: string | null;
  screenshotMobileUrl: string | null;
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
    .prepare("SELECT id FROM revenue_batches WHERE status = 'published' ORDER BY published_at DESC LIMIT 1")
    .bind()
    .first<{ id: string }>()
    .catch(() => null);
  return latest?.id ?? null;
}

/** 最新草稿：后台预览用 */
export async function getDraftBatchId(db: D1Like): Promise<string | null> {
  const row = await db
    .prepare("SELECT id FROM revenue_batches WHERE status = 'draft' ORDER BY created_at DESC LIMIT 1")
    .bind()
    .first<{ id: string }>()
    .catch(() => null);
  return row?.id ?? null;
}

export async function getBatch(db: D1Like, id: string): Promise<RevenueBatch | null> {
  const row = await db
    .prepare("SELECT id, status, stats, created_at, published_at FROM revenue_batches WHERE id = ?")
    .bind(id)
    .first<{ id: string; status: string; stats: string; created_at: number; published_at: number | null }>()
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
    .all<{ board: string; domain: string; name: string; category: string | null; rank: number; signal: number; tier: string; card: string }>()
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

export async function getToolHero(db: D1Like, domain: string): Promise<ToolHeroData | null> {
  const key = domain.toLowerCase();
  const row = await db
    .prepare(
      `SELECT name, url,
              json_extract(card, '$.description')          AS description,
              json_extract(card, '$.segmentLabel')         AS segment_label,
              json_extract(card, '$.featureTags')          AS feature_tags,
              json_extract(card, '$.categoryTags')         AS category_tags,
              json_extract(card, '$.screenshotDesktopUrl') AS desktop,
              json_extract(card, '$.screenshotMobileUrl')  AS mobile
         FROM board_listed
        WHERE board = 'tools' AND item_key = ?
          AND version = (SELECT MAX(version) FROM board_listed WHERE board = 'tools')
        LIMIT 1`,
    )
    .bind(key)
    .first<{
      name: string;
      url: string | null;
      description: string | null;
      segment_label: string | null;
      feature_tags: string | null;
      category_tags: string | null;
      desktop: string | null;
      mobile: string | null;
    }>()
    .catch(() => null);
  if (!row) return null;

  return {
    domain: key,
    name: row.name,
    url: row.url ?? `https://${key}`,
    description: row.description ?? "",
    segmentLabel: String(row.segment_label ?? "").trim(),
    featureTags: parseList(row.feature_tags),
    categoryTags: parseList(row.category_tags),
    screenshotDesktopUrl: row.desktop || null,
    screenshotMobileUrl: row.mobile || null,
  };
}

/**
 * 详情页「竞品」区：同分类里收入最高的几个站（排除自己）。
 *
 * 只在规模榜里取：增长榜缺小站，拿它当竞品池会把「同赛道谁在赚钱」
 * 变成「同赛道谁在涨」，两件事读者要分开看。
 */
export async function getCategoryPeers(
  db: D1Like,
  batchId: string,
  category: string,
  domain: string,
  limit = 6,
): Promise<RevenueItem[]> {
  const res = await db
    .prepare(
      `SELECT domain, name, category, rank, signal, tier, card
         FROM revenue_items
        WHERE batch_id = ? AND board = 'scale' AND category = ? AND domain != ?
        ORDER BY signal DESC LIMIT ?`,
    )
    .bind(batchId, category, domain, limit)
    .all<{ domain: string; name: string; category: string | null; rank: number; signal: number; tier: string; card: string }>()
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

/**
 * 详情页要「同赛道」：分类内条数、中位、最高，以及同行收款方式分布。
 * 这些在重算时算好存在批次 stats 里，避免页面每次聚合 300 行。
 */
export function categoryOf(stats: RevenueStats, category: string) {
  return stats.byCategory?.[category] ?? null;
}