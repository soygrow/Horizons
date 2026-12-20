/** 产物（content/dist）中的列表行结构，由 scripts/build/artifacts.ts 生成 */

import type { TrendToday } from "./trends-today";
import type { GithubToday } from "./github-today";
import type { ModelToday } from "./models-today";

export type PricingModel = "free" | "freemium" | "paid";

export interface ToolRow {
  rank: number;
  /** 榜上条目一律 core 并占名次；watch 仅为兼容历史产物保留，新数据不会再出现 */
  tier: "core" | "watch";
  id: string;
  domain: string;
  name: string;
  url: string;
  desc: string;
  cats: string[];
  visits: number | null;
  mom: number | null;
  organic: number | null;
  /** 自然搜索占比 %（getOrganicShare 口径） */
  org: number | null;
  /** 规模标签（★ GitHub Stars / ▲ PH Upvotes），无数据为 null */
  scale: string | null;
  /** SimilarWeb 全球排名（越小越强）；原 DR 列，DFS 下线后改放排名 */
  grank: number | null;
  /** 上面那格的口径说明，null 表示无值 */
  grankLabel: string | null;
  heat: number;
  growth: number | null;
  spark: number[] | null;
  launchedAt: string | null;
  /**
   * 展示精度：month 表示只有月份（"2026-09"），由流量月或注册月推出来，
   * 没有具体某一天。列表里就别补成 2026-09-01。
   */
  launchPrecision?: "day" | "month";
  /** 上线时间为推断值时（域名历史早于当前产品 / 仅能取到域名注册）为 true，前端加 * */
  launchedEstimated?: boolean;
  pricing: PricingModel | null;
  verified: "verified" | "pending";
  tags: string[];
  firstSeenAt: string;
  collectedAt: string;
  /** 预渲染行 HTML（排名为 %R% 占位，用 fillRank 填充） */
  h: string;
}

export interface RepoRow {
  rank: number;
  fullName: string;
  owner: string;
  repo: string;
  name: string;
  url: string;
  avatar: string | null;
  intro: string;
  desc: string | null;
  diff: "低" | "中" | "高";
  cats: string[];
  lang: string | null;
  stars: number;
  forks: number;
  score: number;
  grade: "S" | "A" | "B" | "C";
  /** 加工空间 0-10：越低说明它自己已经是个成品，照抄意义越小 */
  dv: number | null;
  g7: number | null;
  g30: number | null;
  /** 周均新增星标（生涯均值，星/周）；上线不足 7 天为 null，列表回落 d */
  w: number | null;
  /** 日均新增星标（生涯均值，星/天）；w 为空时的降级展示值 */
  d: number | null;
  spark: number[] | null;
  license: string | null;
  permissive: boolean;
  pushedDaysAgo: number | null;
  updatedAt: string | null;
  createdAt: string | null;
  /** 预渲染行 HTML（排名为 %R% 占位，用 fillRank 填充） */
  h: string;
}

export interface HomeData {
  generatedAt: string;
  stats: { tools: number; repos: number; trends: number; githubUpdatedAt: string };
  toolsHot: ToolRow[];
  toolsNewest: ToolRow[];
  byCategory: { category: string; total: number; items: ToolRow[] }[];
  githubTop: RepoRow[];
}

/** AI 趋势词行：展示所需字段在构建期算好，浏览器只做过滤与排序 */
export interface TrendRow {
  slug: string;
  keyword: string;
  normalizedName: string;
  category: string;
  catLabel: string;
  status: string;
  statusLabel: string;
  statusCls: string;
  statusDot: string;
  statusHint: string;
  confidence: string;
  confLabel: string;
  confCls: string;
  confHint: string;
  why: string;
  growth: number | null;
  growthText: string;
  growthCls: string;
  baselineText: string;
  spark: number[] | null;
  seenDays: number | null;
  /** 采样点 ≥ 14 才评分 */
  scored: boolean;
  tv: number;
  op: number;
  /** 综合得分 S = 0.6T + 0.4O */
  overall: number;
  /** 全站名次；采样点不足为 0（展示「—」，不参与排名） */
  rank: number;
  oppTypes: { label: string; cls: string }[];
  oppCount: number;
  updatedShort: string;
  /** 已完成排序所需的数值 */
  sortTrend: number;
  sortOpp: number;
  sortOverall: number;
  sortGrowth: number;
  firstSeenAt: string;
  /**
   * 最近一次上榜的日历日（北京时间 YYYY-MM-DD）：「上新」筛选与 NEW 角标都看它。
   *
   * 与 `firstSeenAt` 的区别是整件事的重点：firstSeenAt 是采集发现日，一个词可能
   * 采进来十天才等到富化、审核、发布；用户问「今天有什么新词」，问的是它哪天
   * 出现在这张榜上。取不到流水记录的老词为空串（它们本就不该被算作新词）。
   */
  boardedAt: string;
  /** 搜索用的小写文本（keyword + 名称 + why + 意图 + 关联词） */
  hay: string;
  /** 预渲染行 HTML（趋势榜名次已内联，无需 fillRank） */
  h: string;
}

export interface TrendFilters {
  generatedAt: string;
  updatedAt: string;
  mode: string;
  total: number;
  /** 今日速览：由发布流水（staging.boardLog）在构建期算好，页面直接渲染 */
  today: TrendToday;
  categories: FilterOption[];
  statuses: FilterOption[];
  confidences: FilterOption[];
  /** 「上新」筛选各档的条数（today / 3d / 7d），口径见 lib/trend-filter-core.ts */
  freshness: FilterOption[];
}

export interface FilterOption {
  value: string;
  count: number;
}

export interface ToolFilters {
  generatedAt: string;
  categories: FilterOption[];
  sorts: { value: string; label: string }[];
}

/** AI 模型榜：构建期算好的列表行 */
export interface ModelRow {
  rank: number;
  slug: string;
  name: string;
  provider: string;
  /** 主模态 key（text / multimodal / reasoning / code / image / video / audio / embedding） */
  modality: string;
  modalityLabel: string;
  tags: string[];
  open: boolean;
  license: string | null;
  /** 上下文窗口（tokens） */
  context: number | null;
  contextText: string;
  maxOutput: number | null;
  maxOutputText: string;
  params: string | null;
  /** 价格：USD / 1M tokens；null 表示无公开定价 */
  priceIn: number | null;
  priceOut: number | null;
  priceCached: number | null;
  priceInText: string;
  priceOutText: string;
  priceCachedText: string;
  priceUnit: string;
  freeTier: string | null;
  hasFree: boolean;
  /** 能力分（0–100） */
  capability: number;
  /** 性价比分（0–100，构建期按样本内归一） */
  value: number;
  /** 综合得分 = 0.9 × 能力 + 0.1 × 性价比 */
  score: number;
  grade: "S" | "A" | "B" | "C";
  /** 厂商官方模型页简介（原文）；无官方简介时为 null，不做生成 */
  desc: string | null;
  knowledgeCutoff: string | null;
  releasedAt: string | null;
  updatedShort: string;
  /**
   * 最近一次上榜的日历日（北京时间 YYYY-MM-DD）：「上新」筛选与 NEW 角标都看它。
   *
   * 口径是发布流水（boardLog.entered），不是采集发现日。发布流水建立之前就在榜的
   * 老模型为空串 —— 它们本就不该被算作「新模型」。
   */
  boardedAt: string;
  /** 搜索用的小写文本 */
  hay: string;
  /** 预渲染行 HTML（名次已内联） */
  h: string;
}

export interface ModelFilters {
  generatedAt: string;
  updatedAt: string;
  mode: string;
  total: number;
  /** 数据口径说明（来源、价格单位、能力分估算方式） */
  note?: string;
  capabilityNote?: string;
  source?: string;
  /** 今日速览：由发布流水（board_stats.meta.boardLog）在构建期算好，页面直接渲染 */
  today: ModelToday;
  providers: FilterOption[];
  modalities: FilterOption[];
  licenses: FilterOption[];
  /** 「上新」筛选各档的条数（today / 3d / 7d），口径见 lib/fresh.ts */
  freshness: FilterOption[];
  sorts: { value: string; label: string }[];
}

export interface RepoFilters {
  generatedAt: string;
  /**
   * 真实采集时间：全榜 lastCrawledAt 的最大值，列表页显示「数据更新于 X」。
   * 不是构建时间 —— 采集停了它就不动，读者能一眼看出榜单是不是新的。
   */
  dataUpdatedAt: string | null;
  categories: FilterOption[];
  languages: FilterOption[];
  licenses: FilterOption[];
  difficulties: FilterOption[];
  /** 今日速览：由发布流水（staging.boardLog）在构建期算好，页面直接渲染 */
  today: GithubToday;
}
/* ------------------------------- 收入榜 ------------------------------- */

/**
 * 收入榜列表行。
 *
 * 与 ToolRow 同构：展示字段在构建期一次算好（labels / spark / 变化值），
 * `h` 是预渲染的行 HTML —— 首屏 set:html 直出，客户端筛选只做拼接，
 * 不存在第二套模板。
 */
export interface RevenueRow {
  rank: number;
  domain: string;
  name: string;
  desc: string;
  cats: string[];
  /** 收入信号（相对大小，不是金额） */
  signal: number;
  tier: string;
  /** 百分位文案（「前 5%」），无值为 null */
  percentileText: string | null;
  visits: number | null;
  /** 已转成标签的模型 / 付费入口（modelLabels 口径），仅用于显示 */
  models: string[];
  /** 付费方式原始值（subscription / credit / one-time），筛选按原始值匹配 */
  modelKeys: string[];
  /** 收款渠道原始值，供徽标判定品牌 */
  pay: string[];
  checkout: string;
  growthSignal: number | null;
  /** 增长信号文案（带符号），增长榜用 */
  growthText: string;
  mom: number | null;
  momText: string;
  /** 规模榜名次，增长榜用 */
  scaleRank: number | null;
  spark: number[] | null;
  /** 近 3 个月信号变化文案，规模榜用 */
  change: string | null;
  h: string;
}

export interface RevenueFilters {
  generatedAt: string;
  categories: FilterOption[];
  tiers: FilterOption[];
  providers: FilterOption[];
  models: FilterOption[];
}

/** content/dist/revenue/index.json */
export interface RevenueIndex {
  batchId: string;
  publishedAt: number | null;
  stats: Record<string, unknown>;
  filters: RevenueFilters;
  scale: RevenueRow[];
  growth: RevenueRow[];
}
