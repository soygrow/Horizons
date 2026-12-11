/**
 * 首页精选：后台人工指定「哪些条目上首页、按什么顺序」。
 *
 * 这是唯一真源。四处在用它，必须读同一份、用同一套校验：
 *
 *   后台表单  → PUT /api/admin/featured   normalize 后写 app_config
 *   hydrate   → scripts/admin/hydrate-featured.ts
 *   构建期    → content/featured.json → apps/site/src/lib/featured.ts
 *   首页      → 按 items 的顺序映射成行
 *
 * 为什么不做「按名次取前 N」：首页是要挑给人看的门面，第 8 名和第 300 名
 * 的说服力不是一回事；而且名次会随每期重算漂移，人工挑的名单不会。
 */

/** 参与精选的榜单。注意不含 opps / digest：那两个是整类锁，不存在「部分可见」 */
export const FEATURED_BOARDS = ["tools", "revenue", "github", "trends", "models"] as const;
export type FeaturedBoard = (typeof FEATURED_BOARDS)[number];

/** app_config 的键。配套的线上值是 JSON 字符串 */
export const FEATURED_CONFIG_KEY = "site.featured";

/**
 * 某榜没配精选时，公开版（免费详情页 + 匿名接口）回落的条数。
 *
 * 权威定义放在 shared：构建期用它决定「公开版发布哪几个详情页」，
 * 运行期接口用它决定「匿名能看哪几条」。两边必须是同一个数 ——
 * 否则同一个站在收入榜公开页能看到信号，在工具详情页卡片上却被说成
 * 「会员内容」，读者只会认定其中一处是错的。
 */
export const FALLBACK_HOME_ROWS = 18;

/**
 * 单条 key 的长度上限与单榜条数上限。
 * 这不是产品限制（产品上「配多少显示多少」），只是防止脏数据把配置撑爆：
 * 全站最大榜单也就 500 多条，1000 已经不可能被正常配置触达。
 */
export const FEATURED_MAX_KEY_LEN = 200;
export const FEATURED_MAX_ITEMS = 1000;

export interface FeaturedBoardRule {
  /** false = 该榜在首页隐藏（不渲染板块），但仍保留 items 便于下次打开 */
  on: boolean;
  /** 有序：数组顺序就是首页展示顺序。元素是榜单主键 */
  items: string[];
}

export interface FeaturedConfig {
  version: 1;
  boards: Record<FeaturedBoard, FeaturedBoardRule>;
}

/** 全空的默认配置：首页回落「按名次取前 N」，保证首次上线不是空首页 */
export const DEFAULT_FEATURED: FeaturedConfig = {
  version: 1,
  boards: {
    tools: { on: true, items: [] },
    revenue: { on: true, items: [] },
    github: { on: true, items: [] },
    trends: { on: true, items: [] },
    models: { on: true, items: [] },
  },
};

export function isFeaturedBoard(value: string): value is FeaturedBoard {
  return (FEATURED_BOARDS as readonly string[]).includes(value);
}

/** 各榜的条目主键字段名，仅用于文档与后台提示 */
export const FEATURED_KEY_FIELD: Record<FeaturedBoard, string> = {
  tools: "domain",
  revenue: "domain",
  github: "fullName",
  trends: "slug",
  models: "slug",
};

const asObject = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function normalizeItems(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const key = v.trim().slice(0, FEATURED_MAX_KEY_LEN);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= FEATURED_MAX_ITEMS) break;
  }
  return out;
}

/**
 * 脏值一律回落默认，绝不抛异常：这份配置读在构建链路上，
 * 抛一次就会让整个站点发不出去。未知榜单、多余字段直接丢弃。
 */
export function normalizeFeaturedConfig(raw: unknown): FeaturedConfig {
  const src = asObject(raw);
  const boardsRaw = asObject(src.boards);
  const boards = {} as Record<FeaturedBoard, FeaturedBoardRule>;

  for (const board of FEATURED_BOARDS) {
    const rule = asObject(boardsRaw[board]);
    boards[board] = {
      // 缺字段视为开：后台新增榜单忘了写 on，不应该让整榜消失
      on: rule.on !== false,
      items: normalizeItems(rule.items),
    };
  }

  return { version: 1, boards };
}

/** 配置里一共挑了多少条（后台摘要用） */
export function featuredCount(cfg: FeaturedConfig): number {
  return FEATURED_BOARDS.reduce((n, b) => n + cfg.boards[b].items.length, 0);
}