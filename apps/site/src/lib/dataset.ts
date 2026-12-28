/** 构建期数据入口：只读 content/dist（由 scripts/build/artifacts.ts 生成） */
import type {
  HomeData,
  ModelFilters,
  ModelRow,
  RepoFilters,
  RepoRow,
  ToolFilters,
  ToolRow,
  TrendFilters,
  TrendRow,
} from "./types";

import toolsRaw from "../../../../content/dist/tools/index.json";
import reposRaw from "../../../../content/dist/github/index.json";
import trendRaw from "../../../../content/dist/trends/index.json";
import modelsRaw from "../../../../content/dist/models/index.json";
import toolFiltersRaw from "../../../../content/dist/tools/filters.json";
import repoFiltersRaw from "../../../../content/dist/github/filters.json";
import trendFiltersRaw from "../../../../content/dist/trends/filters.json";
import modelFiltersRaw from "../../../../content/dist/models/filters.json";
import homeRaw from "../../../../content/dist/home.json";
import stampRaw from "../../../../content/dist/stamp.json";
import oppIndexRaw from "../../../../content/dist/opportunity/index.json";
import revenueIndexRaw from "../../../../content/dist/revenue/index.json";

import type { OpportunityDetail, OpportunityIndex } from "./opportunity";
import type { RevenueIndex } from "./types";

/**
 * 本次构建的时间戳。
 *
 * 页面注入 data-batch，检索接口返回同一个值；对不上说明「页面是上一批、
 * R2 里是这一批」，前端整页刷新一次。收入榜用自己的 batchId，不用这个。
 */
export const buildStamp = (stampRaw as { builtAt: string }).builtAt;

export const toolRows = toolsRaw as unknown as ToolRow[];
export const repoRows = reposRaw as unknown as RepoRow[];
export const trendRows = trendRaw as unknown as TrendRow[];
export const modelRows = modelsRaw as unknown as ModelRow[];
export const toolFilters = toolFiltersRaw as unknown as ToolFilters;
export const repoFilters = repoFiltersRaw as unknown as RepoFilters;
export const trendFilters = trendFiltersRaw as unknown as TrendFilters;

/**
 * 今日速览（今日新增 / 近 7 天柱状 / 最近新增的词）。
 * 构建期由 artifacts 算好写进 filters.json —— 页面不重算、不额外请求。
 */
export const trendToday = trendFilters.today;
/**
 * GitHub 榜「今日速览」：同样构建期算好，页面不重算、不额外请求。
 *
 * `profile.avgScore` 是后加的字段（列表顶部那排 pill 删掉后，平均综合得分
 * 要搬进这张卡）。旧的 content/dist 产物里没有它，缺了就用同一口径现算一次：
 * 卡片不能因为一个缺失字段整个构建失败（`toFixed` on undefined）。
 */
export const githubToday = (() => {
  const today = repoFilters.today;
  if (!today) return today;

  const profile = today.profile as typeof today.profile & { avgScore?: number };
  if (typeof profile.avgScore === "number") return today;

  const avgScore =
    repoRows.length > 0
      ? Math.round((repoRows.reduce((sum, r) => sum + r.score, 0) / repoRows.length) * 10) / 10
      : 0;
  return { ...today, profile: { ...profile, avgScore } };
})();
export const modelFilters = modelFiltersRaw as unknown as ModelFilters;
export const homeData = homeRaw as unknown as HomeData;

/* ------------------------------- 机会榜 ------------------------------- */

export const opportunityIndex = oppIndexRaw as unknown as OpportunityIndex;
export const opportunityPolicy = opportunityIndex.policy;
export const opportunityRows = opportunityIndex.rows;
export const opportunityBatches = opportunityIndex.batches;
export const latestBatch = opportunityIndex.latestBatch;

/** 最新一批：列表页只渲染这些 */
export const latestOpportunityRows = opportunityRows.filter((r) => r.isLatest);
/** 历史批次：归档页承接 */
export const archivedOpportunityRows = opportunityRows.filter((r) => !r.isLatest);

export function rowsOfBatch(batch: string) {
  return opportunityRows.filter((r) => r.batch === batch);
}

/** 批次页地址：最新一批留在 /opportunity，历史批次走 /opportunity/day/[batch] */
export function batchHref(batch: string): string {
  return batch === latestBatch ? "/opportunity" : `/opportunity/day/${batch}`;
}

/** 详情页数据：5 条固定，用 glob 免去新增机会时改导入列表 */
const opportunityDetails = import.meta.glob<OpportunityDetail>(
  "../../../../content/dist/opportunity/detail/*.json",
  { eager: true, import: "default" },
);

export function getOpportunity(slug: string): OpportunityDetail | null {
  return opportunityDetails[`../../../../content/dist/opportunity/detail/${slug}.json`] ?? null;
}

export function allOpportunities(): OpportunityDetail[] {
  return opportunityRows
    .map((r) => getOpportunity(r.slug))
    .filter((d): d is OpportunityDetail => Boolean(d));
}

/* ------------------------------- 收入榜 ------------------------------- */

/**
 * 收入榜数据来自 D1 的当前发布批次，构建期已固化成静态产物：
 *   index.json  —— 两榜列表行（含预渲染 HTML）
 *   detail/*.json —— 每站详情（item / growth / stats / tool / competitors）
 *
 * 页面不再读 D1：`/revenue` 由 SSR 改成静态后，每次 PV 不再产生行读取，
 * 发布流程变为「发布 → 重建」，与其余榜单一致。
 */
export const revenueIndex = revenueIndexRaw as unknown as RevenueIndex;
export const revenueScale = revenueIndex.scale;
export const revenueGrowth = revenueIndex.growth;
export const revenueStats = revenueIndex.stats;

export interface RevenueDetailFile {
  item: {
    domain: string;
    name: string;
    category: string;
    rank: number;
    signal: number;
    tier: string;
    card: Record<string, any>;
  };
  growth: RevenueDetailFile["item"] | null;
  /** 工具榜同源卡（observations 含竞品判定），未进工具榜时为 null */
  tool: Record<string, any> | null;
  competitors: { domain: string; name: string; signal: number | null }[];
}

/**
 * 详情产物在 `pages/revenue/[domain].astro` 的 getStaticPaths 里自行 glob，
 * 与 tools/github/models 一致：详情 JSON 只进该页面的模块图，不摊进 dataset.ts
 * 这个被全站页面共用的入口（351 个文件 × ~30KB 会把服务端打包的堆顶穿）。
 */

/** 每页条数：与现有站 tools/github 列表一致 */
export const PAGE_SIZE = 20;

/** 趋势词默认视图每个分区展示行数（与源站 SECTION_SIZE 一致） */
export const TREND_SECTION_SIZE = 6;

export const totalPages = (n: number) => Math.max(1, Math.ceil(n / PAGE_SIZE));

/**
 * 默认排序：综合得分降序。
 * rank 由构建期按综合得分固化（1 = 全库最高分），因此按 rank 升序即等于按得分降序。
 */
export function sortByScore<T extends { rank: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.rank - b.rank);
}