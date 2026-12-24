/**
 * 榜单产物生成器（W1-D1）
 *
 * 输入：content/*.json      —— 只读，唯一真源（花钱采集的数据，任何脚本都不写）
 * 输出：content/dist/**     —— 派生，可随时删除重建
 *
 * 口径：派生函数在 apps/site/src/lib/data.ts、trends.ts，构建期与浏览器端共用同一份实现。
 *
 * 用法：pnpm --filter @horizons/site data
 *   或：cd apps/site && pnpm exec tsx --tsconfig ./tsconfig.json ../../scripts/build/artifacts.ts
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";

import {
  tools,
  listedTools,
  githubRepos,
  githubUpdatedAt,
  getToolsByScore,
  getReposByScore,
  getBoards,
  heatOf,
  getGithubTop,
  allCategories,
  computeGrowth,
  trafficSparklinePoints,
  getMonthlyVisits,
  getMoMGrowth,
  getOrganicVisits,
  getOrganicShare,
  getLaunchedAt,
  getLaunchPrecision,
  derivePricingModel,
  repoScore,
  repoIntro,
  repoDifficulty,
  computeStarGrowth,
  repoUpdatedDays,
  starSparklinePoints,
  isPermissiveLicense,
} from "../../apps/site/src/lib/data";

// 趋势词口径同样复用 web 端实现
import {
  trendKeywords,
  trendsUpdatedAt,
  trendDataMode,
  trendCategoryLabels,
  trendStatusMeta,
  trendConfidenceMeta,
  opportunityTypeMeta,
  trendMetrics,
  trendSparkline,
  hasEnoughData,
  trendScore,
  opportunityScore,
  overallScore,
  daysSince,
} from "../../apps/site/src/lib/trends";
// 「今日速览」与「上新」筛选口径：只读发布流水，独立于 5MB 榜单文件
import { computeTrendToday } from "../../apps/site/src/lib/trends-today";
import { dayOf } from "../../apps/site/src/lib/day";
import { matchFresh, TREND_FRESH_WINDOWS } from "../../apps/site/src/lib/trend-filter-core";
import { computeGithubToday } from "../../apps/site/src/lib/github-today";
import type { RepoLogEntry } from "../../apps/site/src/lib/github-today";
import type { TrendBoardLogEntry } from "@horizons/shared";
// 模型榜「今日速览」与「上新」筛选：口径与趋势榜一致，只读发布流水
import { computeModelToday } from "../../apps/site/src/lib/models-today";
import type { ModelBoardLogEntry } from "../../apps/site/src/lib/models-today";
import { freshCounts } from "../../apps/site/src/lib/fresh";

// 行 HTML 唯一模板源（同一样式在构建期与浏览器筛选时共用）
import { modelRowHtml, repoRowHtml, toolRowHtml, trendRowHtml } from "../../apps/site/src/lib/row-html";
import { splitCats, toRevenueRow } from "../../apps/site/src/lib/revenue-row";

import { modelLabels } from "../../apps/site/src/lib/revenue-labels";
import type {
  ModelRow,
  RepoRow,
  RevenueFilters,
  RevenueIndex,
  RevenueRow,
  ToolRow,
  TrendRow,
} from "../../apps/site/src/lib/types";
import type { RevenueSlim } from "../../apps/site/src/lib/revenue-search";
import type { ToolSlim } from "../../apps/site/src/lib/tool-search";
import type { RepoSlim } from "../../apps/site/src/lib/repo-search";
import type { ModelSlim } from "../../apps/site/src/lib/model-search";
import type { TrendSlim } from "../../apps/site/src/lib/trend-search";
import { formatCount, formatDateShort } from "../../apps/site/src/lib/format";
// 列表的周均/日均增速与详情页同一口径，避免两处各算一套
import { starsPerDay, starsPerWeek } from "../../apps/site/src/lib/repo";
import {
  formatTokens,
  gradeOf,
  modelModalityLabels,
  // 注意：model-score 与 trends 都导出 overallScore，这里重命名避免后者覆盖前者
  overallScore as modelOverallScore,
  priceText,
  valueScores,
} from "../../apps/site/src/lib/model-score";

// 机会榜：评分口径、证据解析、构建期硬闸门（唯一实现，页面与本脚本共用）
import {
  BOARD_LABELS,
  F_GRADES,
  OPPORTUNITY_V_WEIGHTS,
  buildOpportunityDetails,
  buildOpportunityRows,
  summarizeBatches,
  validateOpportunities,
} from "../../apps/site/src/lib/opportunity";
import type { BoardIndex, OpportunityFile } from "../../apps/site/src/lib/opportunity";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OUT = path.join(ROOT, "content/dist");
const GENERATED_AT = new Date().toISOString();

/* ------------------------------- 工具函数 ------------------------------- */

const digest = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 12);

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const kb = (n: number) => `${(n / 1024).toFixed(1)}KB`;
const gz = (v: unknown) => kb(gzipSync(JSON.stringify(v)).length);

async function write(rel: string, data: unknown) {
  const file = path.join(OUT, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

async function writeMany(entries: { rel: string; data: unknown }[], batch = 120) {
  for (let i = 0; i < entries.length; i += batch) {
    await Promise.all(entries.slice(i, i + batch).map((e) => write(e.rel, e.data)));
  }
}

function fail(msg: string): never {
  console.error(`\n✗ 产物校验失败：${msg}\n构建已中断，源数据未被修改。\n`);
  process.exit(1);
}

function tally(values: (string | null | undefined)[]) {
  const m = new Map<string, number>();
  for (const v of values) if (v) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([value, count]) => ({ value, count }));
}

/* ------------------------------- 行数据 ------------------------------- */

/** AI 工具榜列表行（客户端筛选/渲染所需字段 + 预渲染 HTML） */
function toToolRow(t: (typeof tools)[number], rank: number): ToolRow {
  /**
   * 这一列原来放 Ahrefs/DFS 的 DR，数据源已下线，存量值会永久冻结在旧快照上，
   * 所以改成 SimilarWeb 全球排名（越小越强，口径写在 grankLabel 里）。
   * 只认有限数值：上游偶尔写成 "n/a" 之类的字符串。
   */
  const globalRank = t.ranks?.global;
  const grank = typeof globalRank === "number" && Number.isFinite(globalRank) ? globalRank : null;
  // 上线时间统一走 getLaunchedAt（内含流量上界校验），别直接用 t.launchedAt
  const launchedValue = getLaunchedAt(t);
  const row: Omit<ToolRow, "h"> = {
    rank,
    // 观察区已取消：榜上条目一律 core，rank 连续、无「待验证」占位
    tier: "core",
    id: t.id,
    domain: t.domain,
    name: t.name,
    url: t.url,
    desc: t.description,
    cats: t.categories,
    visits: getMonthlyVisits(t) ?? null,
    mom: getMoMGrowth(t) ?? null,
    organic: getOrganicVisits(t) ?? null,
    org: getOrganicShare(t) ?? null,
    scale: t.githubStars
      ? `★ ${formatCount(t.githubStars)}`
      : t.phUpvotes
        ? `▲ ${formatCount(t.phUpvotes)}`
        : null,
    grank,
    grankLabel: grank === null ? null : "全球排名",
    // 实时换算，与排名口径同源；heatScore 只在没有票数时兜底
    heat: heatOf(t) ?? t.heatScore ?? 0,
    growth: computeGrowth(t),
    spark: trafficSparklinePoints(t)?.map((v) => Math.round(v * 100)) ?? null,
    launchedAt: launchedValue ?? null,
    // 按月推出来的值（2026-09）在列表里就显示 2026-09，不要补成 09-01
    launchPrecision: launchedValue ? getLaunchPrecision(t, launchedValue) : undefined,
    launchedEstimated: t.launchedAt ? t.launchedAtEstimated === true : undefined,
    pricing: derivePricingModel(t) ?? null,
    verified: t.verified,
    tags: t.tags ?? [],
    firstSeenAt: t.firstSeenAt,
    collectedAt: t.collectedAt,
  };
  return { ...row, h: toolRowHtml(row as ToolRow) };
}

/** GitHub 榜列表行 */
function toRepoRow(r: (typeof githubRepos)[number], rank: number): RepoRow {
  const s = repoScore(r);
  const row: Omit<RepoRow, "h"> = {
    rank,
    fullName: r.fullName,
    owner: r.owner,
    repo: r.repo,
    name: r.name,
    url: r.htmlUrl,
    avatar: r.avatarUrl ?? null,
    intro: repoIntro(r).slice(0, 120),
    // 搜索口径与现站一致：fullName + description + repoIntro；展示与检索都用中文
    desc: r.descriptionZh ?? r.description ?? null,
    diff: repoDifficulty(r),
    cats: r.categories,
    lang: r.language ?? null,
    stars: r.stars,
    forks: r.forks,
    score: s.score,
    grade: s.grade,
    dv: typeof r.derivative?.space === "number" ? r.derivative.space : null,
    g7: computeStarGrowth(r, 7),
    g30: computeStarGrowth(r, 30),
    // 周均/日均：采集侧没有真实采样点，g7/g30 恒为 null，列表改看这两个
    w: starsPerWeek(r),
    d: starsPerDay(r),
    // 0-100 整数：88px 宽度下与 4 位小数视觉无差异，体积约为 1/3
    spark: starSparklinePoints(r)?.map((v) => Math.round(v * 100)) ?? null,
    license: r.license?.spdx ?? null,
    permissive: isPermissiveLicense(r),
    pushedDaysAgo: repoUpdatedDays(r),
    updatedAt: r.pushedAt ?? null,
    createdAt: r.createdAt ?? null,
  };
  return { ...row, h: repoRowHtml(row as RepoRow) };
}

/**
 * AI 趋势词行
 *
 * @param boardedAt 最近一次上榜日（来自发布流水），没有记录为空串
 * @param today     构建当天的北京日历日，只用于决定 NEW 角标
 */
function toTrendRow(
  t: (typeof trendKeywords)[number],
  rank: number,
  boardedAt = "",
  today = "",
): TrendRow {
  const m = trendMetrics(t);
  const scored = hasEnoughData(t);
  const st = trendStatusMeta[t.status];
  const cf = trendConfidenceMeta[t.confidence];
  const growth = m.growth7;
  const growthCls =
    growth === null
      ? "text-ink-muted"
      : growth > 0
        ? "text-emerald-500"
        : growth < 0
          ? "text-rose-400"
          : "text-ink-secondary";

  const row: Omit<TrendRow, "h"> = {
    slug: t.slug,
    keyword: t.keyword,
    normalizedName: t.normalizedName,
    category: t.category,
    catLabel: trendCategoryLabels[t.category],
    status: t.status,
    statusLabel: st.label,
    statusCls: st.cls,
    statusDot: st.dot,
    statusHint: st.hint,
    confidence: t.confidence,
    confLabel: cf.label,
    confCls: cf.cls,
    confHint: cf.hint,
    why: t.why,
    growth,
    growthText: growth === null ? "—" : `${growth > 0 ? "+" : ""}${growth}%`,
    growthCls,
    baselineText: m.baseline === null ? "—" : String(m.baseline),
    // trendSparkline 已是 0-1，落盘为 0-100 整数
    spark: trendSparkline(t)?.map((v) => Math.round(v * 100)) ?? null,
    seenDays: daysSince(t.firstSeenAt),
    scored,
    tv: scored ? Math.round(trendScore(t)) : 0,
    op: scored ? Math.round(opportunityScore(t)) : 0,
    overall: scored ? overallScore(t) : 0,
    rank,
    oppTypes: Array.from(new Set(t.opportunities.map((o) => o.type)))
      .slice(0, 2)
      .map((k) => ({
        label: opportunityTypeMeta[k].label.replace("机会", ""),
        cls: opportunityTypeMeta[k].cls,
      })),
    oppCount: t.opportunities.length,
    updatedShort: formatDateShort(t.updatedAt),
    sortTrend: scored ? trendScore(t) : -1,
    sortOpp: scored ? opportunityScore(t) : -1,
    sortOverall: scored ? overallScore(t) : -1,
    // JSON 不支持 Infinity：无可比增长时排最后
    sortGrowth: growth ?? -1e9,
    firstSeenAt: t.firstSeenAt,
    boardedAt,
    hay: [t.keyword, t.normalizedName, t.why, t.intentSummary ?? "", ...(t.relatedQueries ?? [])]
      .join(" ")
      .toLowerCase(),
  };
  return { ...row, h: trendRowHtml(row as TrendRow, today) };
}

/* ------------------------------- AI 模型榜 ------------------------------- */

type ModelSource = {
  slug: string;
  name: string;
  provider: string;
  modality: string;
  tags?: string[];
  open: boolean;
  license?: string | null;
  context?: number | null;
  maxOutput?: number | null;
  params?: string | null;
  price?: { input?: number | null; output?: number | null; cachedInput?: number | null };
  freeTier?: string | null;
  capability: number;
  knowledgeCutoff?: string | null;
  releasedAt?: string | null;
  desc?: string | null;
  /** 中文简介（enrich:models:zh 生成）；有则列表优先展示 */
  descZh?: string | null;
  strengths?: string[];
  weaknesses?: string[];
  useCases?: string[];
  benchmarks?: { name: string; value: string | number; unit?: string }[];
  sources?: { label: string; url: string }[];
};

function toModelRow(
  m: ModelSource,
  rank: number,
  valueMap: Map<string, number>,
  updatedAt: string,
  boardedAt: string,
): ModelRow {
  const priceIn = m.price?.input ?? null;
  const priceOut = m.price?.output ?? null;
  const priceCached = m.price?.cachedInput ?? null;
  const value = valueMap.get(m.slug) ?? 0;
  const score = modelOverallScore(m.capability, value);
  const row: Omit<ModelRow, "h"> = {
    rank,
    slug: m.slug,
    name: m.name,
    provider: m.provider,
    modality: m.modality,
    modalityLabel: modelModalityLabels[m.modality] ?? m.modality,
    tags: m.tags ?? [],
    open: m.open,
    license: m.license ?? null,
    context: m.context ?? null,
    contextText: formatTokens(m.context ?? null),
    maxOutput: m.maxOutput ?? null,
    maxOutputText: formatTokens(m.maxOutput ?? null),
    params: m.params ?? null,
    priceIn,
    priceOut,
    priceCached,
    priceInText: priceText(priceIn),
    priceOutText: priceText(priceOut),
    priceCachedText: priceText(priceCached),
    priceUnit: "USD / 1M tokens",
    freeTier: m.freeTier ?? null,
    hasFree: Boolean(m.freeTier),
    capability: m.capability,
    value,
    score,
    grade: gradeOf(score),
    /* 空串也算没翻：descZh 是空的时候退回英文，别让卡片只剩一个空描述 */
    desc: (m.descZh ?? "").trim() || m.desc || null,
    descEn: m.desc ?? null,
    knowledgeCutoff: m.knowledgeCutoff ?? null,
    releasedAt: m.releasedAt ?? null,
    updatedShort: formatDateShort(updatedAt),
    /* 空串 = 发布流水建立之前就在榜，不算新模型（同趋势榜口径） */
    boardedAt,
    hay: [
      m.name,
      m.provider,
      modelModalityLabels[m.modality] ?? m.modality,
      ...(m.tags ?? []),
      m.license ?? "",
      m.params ?? "",
      m.desc ?? "",
      ...(m.useCases ?? []),
    ]
      .join(" ")
      .toLowerCase(),
  };
  return { ...row, h: modelRowHtml(row as ModelRow) };
}

/* ------------------------------- 主流程 ------------------------------- */

async function main() {
  const t0 = Date.now();
  await rm(OUT, { recursive: true, force: true });

  // ---------- AI 工具榜 ----------
  // 榜单顺序 = 综合得分名次：rank 在此固化，筛选、排序、翻页都不会改变它
  const toolRows = getToolsByScore().map((t, i) => toToolRow(t, i + 1));

  // 详情页只对「已进榜」的站生成：黑名单（大厂主站 / 非独立 AI 产品）与未达门槛的站
  // 连详情页都不产出，避免从搜索、外链或相似推荐绕回榜单。
  // 用榜单口径（getToolsByScore，含 MAX_LISTED_TOOLS 条上限）而不是 listedTools，
  // 保证「达标但被上限挤出」的站也不会产出详情页，两者条数始终一致。
  const listedForDetail = getToolsByScore();
  const toolDetail = listedForDetail.map((t) => ({
    rel: `tools/detail/${t.domain}.json`,
    data: { data: t, derived: toToolRow(t, 0) },
  }));

  const toolFilters = {
    generatedAt: GENERATED_AT,
    categories: allCategories.map((c) => ({
      value: c,
      // 与榜单同口径计数，避免筛选条数与实际行数不一致
      count: listedForDetail.filter((t) => t.categories.includes(c)).length,
    })),
    sorts: [
      { value: "hot", label: "热度" },
      { value: "recent", label: "最新" },
    ],
  };

  // ---------- GitHub 榜 ----------
  const repoRows = getReposByScore().map((r, i) => toRepoRow(r, i + 1));

  const repoDetail = githubRepos.map((r) => ({
    rel: `github/detail/${r.owner}__${r.repo}.json`,
    data: { data: r, derived: toRepoRow(r, 0) },
  }));

  /*
   * 「今日速览」只认发布流水（staging.boardLog）：firstSeenAt 是采集发现日，
   * 批量导入时上千个仓库挤在同一天，反推不出真实上榜日。
   *
   * 文件缺失（首次构建、老仓库、只跑了一部分流水线）时降级成「统计中」，
   * 不拿 firstSeenAt 编数字 —— 和趋势榜同一个理由。
   */
  let repoBoardLog: RepoLogEntry[] = [];
  try {
    const stagingRaw = JSON.parse(
      await readFile(path.join(ROOT, "content/github-staging.json"), "utf8"),
    ) as { boardLog?: RepoLogEntry[] };
    if (Array.isArray(stagingRaw.boardLog)) repoBoardLog = stagingRaw.boardLog;
  } catch {
    console.warn("[artifacts] 缺少 content/github-staging.json，GitHub 榜「今日速览」显示为统计中");
  }
  const githubToday = computeGithubToday(repoBoardLog, GENERATED_AT, repoRows);

  /*
   * 「数据更新于」取全榜 lastCrawledAt 的最大值，即最后一次真正从 GitHub 拉到数据的时刻。
   *
   * 不能用 GENERATED_AT：那只是这次构建的时间，采集停摆时它照样每天往前走，
   * 读起来像「数据是新的」，恰恰是列表页最容易误导人的地方。
   * 也不能取最小值：老仓库只在各自那轮被刷新，最小值会一直停在很久以前。
   */
  const dataUpdatedAt = githubRepos.reduce<string | null>(
    (max, r) => (!max || r.lastCrawledAt > max ? r.lastCrawledAt : max),
    null,
  );

  const repoFilters = {
    generatedAt: GENERATED_AT,
    dataUpdatedAt,
    categories: tally(githubRepos.flatMap((r) => r.categories)),
    languages: tally(githubRepos.map((r) => r.language)),
    licenses: tally(githubRepos.map((r) => r.license?.spdx)),
    difficulties: tally(githubRepos.map((r) => repoDifficulty(r))),
    today: githubToday,
  };

  // ---------- 首页聚合 ----------
  const boards = getBoards();
  const home = {
    generatedAt: GENERATED_AT,
    // 口径 = 榜单实际条数（与各列表页「共 N 个」一致）：
    // 不能用源文件全量，否则未上榜候选、趋势词别名会把数字撑大
    stats: {
      tools: toolRows.length,
      repos: repoRows.length,
      trends: trendKeywords.filter((t) => !t.variantOf).length,
      githubUpdatedAt,
    },
    toolsHot: boards.hot.map((t, i) => toToolRow(t, i + 1)),
    toolsNewest: boards.newest.map((t, i) => toToolRow(t, i + 1)),
    byCategory: boards.byCategory.map((b) => ({
      category: b.category,
      total: b.total,
      items: b.items.map((t, i) => toToolRow(t, i + 1)),
    })),
    githubTop: getGithubTop(8).map(({ repo }, i) => toRepoRow(repo, i + 1)),
  };

  // ---------- AI 趋势词 ----------
  // 名次 = 综合得分 S 降序（同分先比 T，再按 slug 稳定排序），与浏览器端口径一致
  // 别名（variantOf）不进榜：同一需求只保留一个代表词，其余仍在 detail 里生成静态页
  const listedTrends = trendKeywords.filter((t) => !t.variantOf);
  const orderedTrends = [...listedTrends].sort((a, b) => {
    const sa = hasEnoughData(a) ? overallScore(a) : -1;
    const sb = hasEnoughData(b) ? overallScore(b) : -1;
    if (sb !== sa) return sb - sa;
    if (sa >= 0) {
      const ta = trendScore(a);
      const tb = trendScore(b);
      if (tb !== ta) return tb - ta;
    }
    return a.slug.localeCompare(b.slug);
  });

  /*
   * 「今日速览」与「上新」筛选的数据都来自发布流水，不在榜单文件里：
   * publish-trends 每跑一次往 content/trends-staging.json 追加一条
   * {at, entered, exited}，这里既按日期分组算今日 / 近 7 天新增，
   * 也把每个词最近一次上榜日挂到行上（boardedAt）。
   *
   * 文件缺失（首次构建、老仓库、只跑了一部分流水线）时降级成「统计中」，
   * 不拿 firstSeenAt 编数字 —— 那个字段全站挤在批量导入那三天。
   */
  let trendBoardLog: TrendBoardLogEntry[] = [];
  try {
    const stagingRaw = JSON.parse(
      await readFile(path.join(ROOT, "content/trends-staging.json"), "utf8"),
    ) as { boardLog?: TrendBoardLogEntry[] };
    if (Array.isArray(stagingRaw.boardLog)) trendBoardLog = stagingRaw.boardLog;
  } catch {
    console.warn("[artifacts] 缺少 content/trends-staging.json，榜单页「今日新增」显示为统计中");
  }
  const trendToday = computeTrendToday(trendBoardLog, GENERATED_AT);

  /*
   * slug → 最近一次上榜日。按时间倒序遍历、首次命中即止，等价于「取最近那次」：
   * 一个词可能下架后又重新上榜，用户问「这是新词吗」，问的是它这次什么时候回来的。
   *
   * 没有流水记录的词保持空串 —— 它们在流水建立之前就在榜上，本来就不是新词，
   * 这也是「上新」筛选的数字能和今日速览卡片严丝合缝对上的原因。
   */
  const trendBoardedAt = new Map<string, string>();
  for (const entry of [...trendBoardLog].sort((a, b) => b.at.localeCompare(a.at))) {
    const day = dayOf(entry.at);
    if (!day) continue;
    const entered = Array.isArray(entry.entered) ? entry.entered : [];
    for (const item of entered) {
      if (item?.slug && !trendBoardedAt.has(item.slug)) trendBoardedAt.set(item.slug, day);
    }
  }
  const trendBuildDay = dayOf(GENERATED_AT);

  let rankSeq = 0;
  const trendRows = orderedTrends.map((t) =>
    toTrendRow(
      t,
      hasEnoughData(t) ? ++rankSeq : 0,
      trendBoardedAt.get(t.slug) ?? "",
      trendBuildDay,
    ),
  );
  const trendRowBySlug = new Map(trendRows.map((r) => [r.slug, r]));

  const trendDetail = trendKeywords.map((t) => ({
    rel: `trends/detail/${t.slug}.json`,
    data: {
      data: t,
      derived:
        trendRowBySlug.get(t.slug) ??
        toTrendRow(t, 0, trendBoardedAt.get(t.slug) ?? "", trendBuildDay),
    },
  }));

  const trendFilters = {
    generatedAt: GENERATED_AT,
    updatedAt: trendsUpdatedAt,
    mode: trendDataMode,
    total: trendRows.length,
    today: trendToday,
    categories: Object.keys(trendCategoryLabels)
      .map((value) => ({ value, count: trendRows.filter((r) => r.category === value).length }))
      .filter((c) => c.count > 0),
    statuses: (["breaking", "gaining", "new", "cooling"] as const)
      .map((value) => ({ value, count: trendRows.filter((r) => r.status === value).length }))
      .filter((s) => s.count > 0),
    confidences: (["high", "medium", "low"] as const)
      .map((value) => ({ value, count: trendRows.filter((r) => r.confidence === value).length }))
      .filter((c) => c.count > 0),
    /*
     * 「上新」三档的条数。这里不滤掉 0：档位是固定的时间窗口，
     * 「今日(0)」本身就是信息（今天确实没上新），藏起来反而像功能坏了。
     */
    freshness: Object.keys(TREND_FRESH_WINDOWS)
      .map((value) => ({
        value,
        count: trendRows.filter((r) => matchFresh(r.boardedAt, trendToday.date, value)).length,
      })),
  };

  // ---------- AI 模型榜 ----------
  const modelsRaw = JSON.parse(
    await readFile(path.join(ROOT, "content/models.json"), "utf8"),
  ) as {
    mode: string;
    updatedAt: string;
    source?: string;
    note?: string;
    capabilityNote?: string;
    boardLog?: ModelBoardLogEntry[];
    models: ModelSource[];
  };
  const modelUpdatedAt = modelsRaw.updatedAt;

  /*
   * 「上新」口径：每个模型最近一次出现在发布流水 entered 里的日历日。
   * 流水建立之前就在榜的模型没有记录，boardedAt 留空串 —— 它们不算新模型，
   * 这样筛选条数、NEW 角标、今日速览三处数字才能对上。
   */
  const boardedAtBySlug = new Map<string, string>();
  for (const entry of modelsRaw.boardLog ?? []) {
    if (!entry || typeof entry.at !== "string") continue;
    const day = dayOf(entry.at);
    if (!day) continue;
    for (const item of entry.entered ?? []) {
      if (!item?.slug) continue;
      const prev = boardedAtBySlug.get(item.slug);
      if (!prev || day > prev) boardedAtBySlug.set(item.slug, day);
    }
  }
  const modelToday = computeModelToday(modelsRaw.boardLog, GENERATED_AT, modelUpdatedAt);

  // 性价比：能力 ÷ 平均单价，在全库样本内归一（口径见 lib/model-score.ts）
  const valueMap = valueScores(
    modelsRaw.models.map((m) => ({
      slug: m.slug,
      capability: m.capability,
      priceIn: m.price?.input ?? null,
      priceOut: m.price?.output ?? null,
    })),
  );

  // 名次 = 综合得分降序（同分按名称稳定排序）
  const orderedModels = [...modelsRaw.models].sort((a, b) => {
    const sa = modelOverallScore(a.capability, valueMap.get(a.slug) ?? 0);
    const sb = modelOverallScore(b.capability, valueMap.get(b.slug) ?? 0);
    if (sb !== sa) return sb - sa;
    return a.name.localeCompare(b.name);
  });
  const modelRows = orderedModels.map((m, i) =>
    toModelRow(m, i + 1, valueMap, modelUpdatedAt, boardedAtBySlug.get(m.slug) ?? ""),
  );
  const modelRowBySlug = new Map(modelRows.map((r) => [r.slug, r]));

  const modelDetail = modelsRaw.models.map((m) => ({
    rel: `models/detail/${m.slug}.json`,
    data: {
      data: { ...m, updatedAt: modelUpdatedAt, boardedAt: boardedAtBySlug.get(m.slug) ?? "" },
      derived:
        modelRowBySlug.get(m.slug) ??
        toModelRow(m, 0, valueMap, modelUpdatedAt, boardedAtBySlug.get(m.slug) ?? ""),
    },
  }));

  const modelFilters = {
    generatedAt: GENERATED_AT,
    updatedAt: modelUpdatedAt,
    mode: modelsRaw.mode,
    note: modelsRaw.note,
    capabilityNote: modelsRaw.capabilityNote,
    source: modelsRaw.source,
    total: modelRows.length,
    /* 今日速览 + 上新筛选：构建期算好，页面直接渲染，不在浏览器里重算 */
    today: modelToday,
    freshness: freshCounts(modelRows, modelToday.date),
    providers: tally(modelsRaw.models.map((m) => m.provider)),
    modalities: tally(modelsRaw.models.map((m) => m.modality)),
    licenses: [
      { value: "open", count: modelRows.filter((r) => r.open).length },
      { value: "closed", count: modelRows.filter((r) => !r.open).length },
    ],
    sorts: [
      { value: "score", label: "综合得分" },
      { value: "capability", label: "能力分" },
      { value: "value", label: "性价比" },
      { value: "price", label: "价格低→高" },
      { value: "context", label: "上下文" },
      { value: "newest", label: "最新发布" },
    ],
  };

  // ---------- 机会榜 ----------
  // 输入是 hydrate-opps.ts 从 D1 当前版本还原出来的缓存文件，不是人工手改的真源；
  // 证据校验、别名重定向、跨榜汇编全部在这里做，校验不过就中断构建。
  const oppFile = JSON.parse(
    await readFile(path.join(ROOT, "content/opportunities.json"), "utf8"),
  ) as OpportunityFile;

  // 证据里的趋势词如果是别名（variantOf），指向它的代表词：
  // 别名不占名次，但详情页仍在，校验按榜单查会落空，重定向后链接也落到主页面
  const aliasToRep = new Map(
    trendKeywords.filter((t) => t.variantOf).map((t) => [t.slug, t.variantOf as string]),
  );
  if (aliasToRep.size) {
    let redirected = 0;
    for (const o of oppFile.opportunities ?? []) {
      for (const e of o.evidence ?? []) {
        if (e.board !== "trends") continue;
        const rep = aliasToRep.get(e.ref);
        if (rep) {
          e.ref = rep;
          redirected++;
        }
      }
    }
    if (redirected) console.log(`[artifacts] 机会榜证据重定向到代表词 ${redirected} 条`);
  }

  const boardIndex: BoardIndex = { trendRows, toolRows, repoRows, modelRows };
  const oppErrors = validateOpportunities(oppFile, boardIndex);
  if (oppErrors.length) {
    // 模型下架是「机会证据失效」最常见的原因：模型榜每次全量刷新，源里下架的模型消失，
    // 历史机会的 models 证据随之落空。不能放宽校验（证据必须可复核），也不能在构建期
    // 静默换模型（会和 note 描述的对象/价格打架），得按「机会需修订」改 D1 机会数据。
    const modelHint = oppErrors.some((e) => e.includes("models/"))
      ? "\n提示：有模型证据引用的模型已从模型榜下架。" +
        "运行 `pnpm opp:repair-models --check` 查看失效引用与同系列现役候选，" +
        "再用 `pnpm opp:repair-models --map 旧slug=新slug [--price 旧价=新价] --apply` 修订 D1 后重新部署。"
      : "";
    fail(`机会榜未通过原则校验：\n  - ${oppErrors.join("\n  - ")}${modelHint}`);
  }

  const oppRows = buildOpportunityRows(oppFile, oppFile.updatedAt);
  const oppDetails = buildOpportunityDetails(oppFile, oppRows, boardIndex, oppFile.updatedAt);

  const oppPolicy = {
    title: "机会榜收录原则",
    // 判据版本，不是内容数据版本：数据里仍有 v1.0 历史批次，页面上逐条标注
    version: "2.3",
    intro:
      "四条原则、一个 V 分、一个独立的 F 档位、四项发布契约。规则不是宣言，而是每次构建都要跑一遍的检查：契约缺项就中断，一个人做不到就不进榜。V 只表示同批次机会之间的相对排序，不预测成功率；v1.0 历史批次与 v2.3 分数不可比。",
    rules: [
      {
        id: "00",
        name: "一人公司适配（准入否决）",
        desc: "启动 ≤ 150 美元、稳定期 ≤ 300 美元/月；一个人 6 周内做出能收费的版本；获客只靠搜索、平台市场、社区、开源或内容；付费方是自己刷卡的个体，不走采购流程；单价 ≤ 99 美元/月或一次性 ≤ 199 美元；不需要驻场与定制交付。任何一条不满足，无论多热都不进榜。",
      },
      {
        id: "01",
        name: "证据可追溯，至少一条 L0",
        desc: "每条证据是四元组 origin_id / layer / derivation / observed_at，至少一条 L0 且能回链到原榜单条目，否则契约校验直接抛错。具体数字由构建期实时注入，人工判断里不写会被数据更新打脸的硬数字。跨榜是发现阶段的建议，不是发布的硬门槛。",
      },
      {
        id: "02",
        name: "可执行性优先于热度（F 是档位，不是分数）",
        desc: "F 已退出 V。F 只回答「一个人能不能做出来」：A = 单人 ≤ 2 周；B = 3–12 周、需 1–2 个外部依赖；C = > 12 周或需持续运维。C 档须命中三条例外才进推荐池。卡片必须同时展示 V 与 F，缺失时标「未评级」，不得用分数倒推。",
      },
      {
        id: "03",
        name: "供给缺口是核心判据",
        desc: "G 占 V 的 25%，必须写成三维：被排除的是谁、断在哪个动作、商业缺口在哪。只收三种一人公司能吃的缝：价格缺口（对手按席位卖给企业）、本地化缺口（海外已验证、中文没人做或做得差）、形态缺口（通用工具缺一个能交付的闭环）。写不出具体指认的子维记 0。",
      },
      {
        id: "04",
        name: "写下失效条件，不下无边界结论",
        desc: "每条机会必须给出 falsifier、至少 2 条风险与应对、每个阶段达不到就停的通过标准，以及效果数字不成立的条件。进入「已失效」必须写 invalid_reason 与 reopen_condition。禁止「潜力巨大」这类无法证伪的表述。",
      },
    ],
    formula: "V = 0.30 × D + 0.25 × G + 0.25 × M + 0.20 × T（F 不在 V 内）",
    weights: OPPORTUNITY_V_WEIGHTS,
    grades: [
      { grade: "S", range: "V ≥ 80" },
      { grade: "A", range: "V 72 – 79" },
      { grade: "B", range: "V 64 – 71" },
      { grade: "C", range: "V < 64" },
    ],
    fGrades: F_GRADES.map((g) => ({ grade: g.grade, range: g.range, desc: g.desc })),
    gates: [
      "发布契约：stage / V+F / channel / L0 证据，缺一即中断（14.3）",
      "stage=exploratory 但 channel≠B，或缺 cheap_test → 构建中断",
      "证据主键在榜单中不存在、或 evidence 缺 origin_id → 构建中断",
      "配额：通道 A ≤ 3 + 技术驱动 1 + 探索 1，总数 ≤ 5，不设下限",
      "8 周内 facet 相似度 ≥ 0.5 或同品类已有 1 条 → 不入选",
      "单人周数 > 6、缺启动预算、缺自分发渠道、第一周动作少于 3 条 → 构建中断",
      "风险少于 2 条、缺阶段通过标准、缺「前 10 个付费用户」路径 → 构建中断",
    ],
    boards: (Object.keys(BOARD_LABELS) as (keyof typeof BOARD_LABELS)[]).map((k) => ({
      key: k,
      label: BOARD_LABELS[k],
    })),
    policyDoc: oppFile.policyDoc ?? "",
    updatedAt: oppFile.updatedAt,
  };

  const oppBatches = summarizeBatches(oppRows);
  const oppIndex = {
    generatedAt: GENERATED_AT,
    updatedAt: oppFile.updatedAt,
    version: oppFile.version,
    policy: oppPolicy,
    total: oppRows.length,
    latestBatch: oppBatches[0]?.batch ?? "",
    batches: oppBatches,
    rows: oppRows,
  };

  // ---------- 收入榜 ----------
  // 数据源 = D1 当前发布批次（scripts/admin/hydrate-revenue.ts 还原到 content/revenue.json）。
  // 与工具榜同构：名次在批次里固化，筛选只决定「显示哪些」，不会重排名次；
  // 行 HTML 同样预渲染（h 字段），首屏直出、浏览器端只做拼接，不存在第二套模板。
  interface RevenueItemRaw {
    domain: string;
    name: string;
    category: string;
    rank: number;
    signal: number;
    tier: string;
    card: Record<string, any>;
  }

  let revenueIndex: RevenueIndex | null = null;
  let revenueBatch: { batchId: string; publishedAt: number | null } | null = null;
  const revenueDetail: { rel: string; data: unknown }[] = [];

  try {
    const raw = JSON.parse(
      await readFile(path.join(ROOT, "content/revenue.json"), "utf8"),
    ) as {
      batchId: string;
      publishedAt: number | null;
      stats: Record<string, unknown>;
      scale: RevenueItemRaw[];
      growth: RevenueItemRaw[];
    };

    const scaleMap = new Map(raw.scale.map((it) => [it.domain, it]));
    const growthMap = new Map(raw.growth.map((it) => [it.domain, it]));

    const scaleRows = raw.scale.map((it) => toRevenueRow(it, "scale", it.rank));
    const growthRows = raw.growth.map((it) =>
      toRevenueRow(it, "growth", scaleMap.get(it.domain)?.rank ?? null),
    );

    const allItems = [...raw.scale, ...raw.growth];
    const filters: RevenueFilters = {
      generatedAt: GENERATED_AT,
      categories: tally(raw.scale.flatMap((it) => splitCats(it.category))),
      tiers: tally(allItems.map((it) => it.tier)),
      providers: tally(
        allItems.flatMap((it) =>
          Array.isArray(it.card?.payment) ? (it.card.payment as string[]) : [],
        ),
      ),
      models: tally(
        allItems.flatMap((it) =>
          modelLabels(Array.isArray(it.card?.models) ? (it.card.models as string[]) : []),
        ),
      ),
    };

    revenueIndex = {
      batchId: raw.batchId,
      publishedAt: raw.publishedAt,
      stats: raw.stats,
      filters,
      scale: scaleRows,
      growth: growthRows,
    };
    revenueBatch = { batchId: raw.batchId, publishedAt: raw.publishedAt };

    /* 详情页：两榜并集，规模榜优先。tool 卡与竞品在构建期算好，页面不再查库 */
    const toolByDomain = new Map(tools.map((t) => [t.domain, t]));
    const union = new Map<string, RevenueItemRaw>();
    for (const it of raw.scale) union.set(it.domain, it);
    for (const it of raw.growth) if (!union.has(it.domain)) union.set(it.domain, it);

    for (const [domain, item] of union) {
      const tool = toolByDomain.get(domain) ?? null;
      const competitorDomains = ((tool?.observations?.competitors ?? []) as string[]).filter(
        (d) => typeof d === "string" && d !== domain,
      );
      revenueDetail.push({
        rel: `revenue/detail/${domain}.json`,
        data: {
          item,
          growth: growthMap.get(domain) ?? null,
          tool,
          competitors: competitorDomains.map((d) => ({
            domain: d,
            name: scaleMap.get(d)?.name ?? growthMap.get(d)?.name ?? d,
            signal: scaleMap.get(d)?.signal ?? null,
          })),
        },
      });
    }
  } catch (e) {
    /* 收入榜缺失不该拖垮整站：其余榜照常产物，页面显示「暂无批次」 */
    console.warn(
      `::warning::[artifacts] 没有可用的 content/revenue.json（${
        e instanceof Error ? e.message : e
      }），收入榜产物已跳过。先跑 scripts/admin/hydrate-revenue.ts。`,
    );
  }

  // ---------- 写入 ----------
  /*
   * 检索副本的时间戳。页面把它注入 data-batch，接口返回同一个值，
   * 对不上说明「页面是上一批、数据是这一批」，前端整页刷新。
   *
   * 这四个榜没有收入榜那样的发布批次号，用「这次构建的时刻」代替：
   * 同时写进 stamp.json（构建期给页面）和每个 slim.json（R2 给接口），天然一致。
   */
  const builtAt = new Date().toISOString();
  await write("stamp.json", { builtAt });

  /**
   * 去掉构建期预渲染的 `h`。
   *
   * `h` 占各榜产物的 70%-87%，而 Worker 拿到数据后会现场用同一个模板渲染，
   * 所以这份副本可以安全瘦身。不能去 `hay`：模型榜和趋势榜的关键词检索
   * 直接用它，重拼必然漏字段，两边还会慢慢跑偏。
   */
  const stripH = <T extends { h: string }>(rows: T[]): Omit<T, "h">[] =>
    rows.map(({ h: _h, ...rest }) => rest);

  await write("tools/index.json", toolRows);
  await write("tools/slim.json", { builtAt, rows: stripH(toolRows) } satisfies ToolSlim);
  await write("tools/filters.json", toolFilters);
  await write("trends/index.json", trendRows);
  await write("trends/slim.json", { builtAt, rows: stripH(trendRows) } satisfies TrendSlim);
  await write("trends/filters.json", trendFilters);
  await writeMany(trendDetail);
  await write("github/index.json", repoRows);
  await write("github/slim.json", { builtAt, rows: stripH(repoRows) } satisfies RepoSlim);
  await write("github/filters.json", repoFilters);
  await write("models/index.json", modelRows);
  await write("models/slim.json", { builtAt, rows: stripH(modelRows) } satisfies ModelSlim);
  await write("models/filters.json", modelFilters);
  await write("opportunity/index.json", oppIndex);
  if (revenueIndex) {
    await write("revenue/index.json", revenueIndex);
    await write("revenue/filters.json", revenueIndex.filters);
    /*
     * R2 检索用的精简版：去掉 `h`（构建期预渲染的行 HTML，占收入榜产物的 87%）。
     * Worker 读到它之后现场用 revenueRowHtml 渲染，每次只回 20 行 ——
     * 浏览器永远拿不到全量，但首屏静态页和搜索结果仍然出自同一套模板。
     * 收入榜自带发布批次号（batchId），不需要 builtAt。
     */
    await write("revenue/slim.json", {
      batchId: revenueIndex.batchId,
      publishedAt: revenueIndex.publishedAt,
      filters: revenueIndex.filters,
      scale: stripH(revenueIndex.scale),
      growth: stripH(revenueIndex.growth),
    } satisfies RevenueSlim);
    await writeMany(revenueDetail);
  } else {
    /* 没有批次也要落一份空产物：站点是静态导入 index.json 的，
       文件不存在会让整站构建挂在「模块找不到」，而不是优雅地显示「暂无批次」。 */
    const emptyFilters: RevenueFilters = {
      generatedAt: GENERATED_AT,
      categories: [],
      tiers: [],
      providers: [],
      models: [],
    };
    await write("revenue/index.json", {
      batchId: "",
      publishedAt: null,
      stats: {},
      filters: emptyFilters,
      scale: [],
      growth: [],
    } satisfies RevenueIndex);
    await write("revenue/filters.json", emptyFilters);
  }
  await writeMany(
    oppDetails.map((d) => ({ rel: `opportunity/detail/${d.slug}.json`, data: d })),
  );
  await write("home.json", home);
  await writeMany(toolDetail);
  await writeMany(repoDetail);
  await writeMany(modelDetail);

  // ---------- 校验（数据不丢的硬闸门）----------
  // 注意：源文件保存全部候选（tools），只有达到收录门槛的 listedForDetail 才上榜；
  // 达标数超过 MAX_LISTED_TOOLS 时，榜单按综合分截断到该条数
  if (toolRows.length !== listedForDetail.length) {
    fail(`tools 条数不一致：产物 ${toolRows.length} ≠ 上榜 ${listedForDetail.length}（源 ${tools.length}）`);
  }
  if (repoRows.length !== githubRepos.length) {
    fail(`github 条数不一致：产物 ${repoRows.length} ≠ 源 ${githubRepos.length}`);
  }
  if (new Set(toolRows.map((r) => r.domain)).size !== listedForDetail.length) {
    fail("tools 存在重复 domain 主键");
  }
  if (new Set(repoRows.map((r) => r.fullName)).size !== githubRepos.length) {
    fail("github 存在重复 fullName 主键");
  }
  if (toolRows.some((r) => !r.name || !r.domain)) fail("tools 存在缺失必填字段的行");
  if (repoRows.some((r) => !r.fullName || !r.name)) fail("github 存在缺失必填字段的行");
  if (trendRows.length !== listedTrends.length) {
    fail(`trends 条数不一致：产物 ${trendRows.length} ≠ 代表词 ${listedTrends.length}`);
  }
  if (new Set(trendRows.map((r) => r.slug)).size !== listedTrends.length) {
    fail("trends 存在重复 slug 主键");
  }
  if (trendRows.some((r) => !r.slug || !r.keyword)) fail("trends 存在缺失必填字段的行");
  if (modelRows.length !== modelsRaw.models.length) {
    fail(`models 条数不一致：产物 ${modelRows.length} ≠ 源 ${modelsRaw.models.length}`);
  }
  if (new Set(modelRows.map((r) => r.slug)).size !== modelsRaw.models.length) {
    fail("models 存在重复 slug 主键");
  }
  if (modelRows.some((r) => !r.slug || !r.name || !r.provider)) {
    fail("models 存在缺失必填字段的行");
  }
  if (revenueIndex) {
    const { scale, growth } = revenueIndex;
    if (scale.length === 0) fail("revenue 规模榜为空（批次可能只重算了一半）");
    if (new Set(scale.map((r) => r.domain)).size !== scale.length) {
      fail("revenue 规模榜存在重复 domain 主键");
    }
    if (new Set(growth.map((r) => r.domain)).size !== growth.length) {
      fail("revenue 增长榜存在重复 domain 主键");
    }
    if ([...scale, ...growth].some((r) => !r.domain || !r.name)) {
      fail("revenue 存在缺失必填字段的行");
    }
    if (revenueDetail.length < scale.length) {
      fail(`revenue 详情产物 ${revenueDetail.length} 个少于规模榜 ${scale.length} 条`);
    }
  }

  // ---------- manifest ----------
  const manifest = {
    version: digest([toolRows, repoRows, home]),
    generatedAt: GENERATED_AT,
    boards: {
      tools: {
        status: "ready",
        count: toolRows.length,
        source: "content/aitools.json",
        updatedAt: toolRows
          .map((r) => r.collectedAt)
          .sort()
          .at(-1) ?? "",
        hash: digest(toolRows),
        indexBytes: bytes(toolRows),
        detailCount: toolDetail.length,
      },
      github: {
        status: "ready",
        count: repoRows.length,
        source: "content/github-web.json",
        updatedAt: githubUpdatedAt,
        hash: digest(repoRows),
        indexBytes: bytes(repoRows),
        detailCount: repoDetail.length,
      },
      trends: {
        status: "ready",
        count: trendRows.length,
        source: "content/trends.json",
        mode: trendDataMode,
        updatedAt: trendsUpdatedAt,
        hash: digest(trendRows),
        indexBytes: bytes(trendRows),
        detailCount: trendDetail.length,
      },
      models: {
        status: "ready",
        count: modelRows.length,
        source: "content/models.json",
        mode: modelsRaw.mode,
        updatedAt: modelUpdatedAt,
        hash: digest(modelRows),
        indexBytes: bytes(modelRows),
        detailCount: modelDetail.length,
      },
      opportunity: {
        status: "ready",
        count: oppRows.length,
        source: "content/opportunities.json",
        updatedAt: oppFile.updatedAt,
        hash: digest(oppRows),
        indexBytes: bytes(oppIndex),
        detailCount: oppDetails.length,
      },
      revenue: revenueIndex
        ? {
            status: "ready",
            count: revenueIndex.scale.length + revenueIndex.growth.length,
            source: "content/revenue.json",
            batchId: revenueIndex.batchId,
            publishedAt: revenueIndex.publishedAt,
            hash: digest([revenueIndex.scale, revenueIndex.growth]),
            indexBytes: bytes(revenueIndex),
            detailCount: revenueDetail.length,
          }
        : { status: "empty", count: 0, source: "content/revenue.json" },
    },
  };
  await write("manifest.json", manifest);

  // ---------- 客户端数据出口已全部关闭 ----------
  /*
   * 五个榜的「全量 JSON 一次下载、浏览器本地筛选」全部下线。
   *
   * 这些文件曾经是会员 curl 一次就能拿走整批数据的地方（收入榜 8.6MB、
   * GitHub 7.4MB）。现在检索统一走 Worker + R2（/<board>/search，每次 20 行），
   * 全量数据只在 Worker ↔ R2 之间流动。
   *
   * public/data 已被 gitignore，不清就会一直躺着；rm 是幂等的，没有残留也不报错。
   */
  const PUB = path.join(ROOT, "apps/site/public/data");
  await mkdir(PUB, { recursive: true });
  for (const name of ["tools", "github", "trends", "models", "revenue"]) {
    await rm(path.join(PUB, `${name}.json`), { force: true });
  }

  // ---------- 报告 ----------
  const ms = Date.now() - t0;
  console.log("\n✓ 产物生成完成\n");
  console.log(
    `  tools   ${String(toolRows.length).padStart(4)} 条   index ${kb(bytes(toolRows))} (gzip ${gz(toolRows)})   详情 ${toolDetail.length} 个`,
  );
  console.log(
    `  github  ${String(repoRows.length).padStart(4)} 条   index ${kb(bytes(repoRows))} (gzip ${gz(repoRows)})   详情 ${repoDetail.length} 个`,
  );
  console.log(
    `  trends  ${String(trendRows.length).padStart(4)} 条   index ${kb(bytes(trendRows))} (gzip ${gz(trendRows)})   详情 ${trendDetail.length} 个   模式 ${trendDataMode}`,
  );
  console.log(
    `  models  ${String(modelRows.length).padStart(4)} 条   index ${kb(bytes(modelRows))} (gzip ${gz(modelRows)})   详情 ${modelDetail.length} 个   模式 ${modelsRaw.mode}`,
  );
  console.log(
    `  opp      ${String(oppRows.length).padStart(4)} 条   批次 ${oppBatches.length} 个（最新 ${oppIndex.latestBatch || "—"}）   证据 ${oppRows.reduce((s, r) => s + r.evidenceCount, 0)} 条   详情 ${oppDetails.length} 个   最高 ${oppRows[0]?.overall ?? 0} 分`,
  );
  console.log(`  home    聚合板块 ${home.byCategory.length} 个分类 / 热度 ${home.toolsHot.length} / 新星 ${home.toolsNewest.length}`);
  console.log(
    revenueIndex
      ? `  revenue ${String(revenueIndex.scale.length).padStart(4)} 规模 / ${String(
          revenueIndex.growth.length,
        ).padStart(4)} 增长   批次 ${revenueIndex.batchId}   index ${kb(
          bytes(revenueIndex),
        )} (gzip ${gz(revenueIndex)})   详情 ${revenueDetail.length} 个`
      : "  revenue    —   缺少 content/revenue.json，已跳过",
  );
  console.log(`  version ${manifest.version}   耗时 ${(ms / 1000).toFixed(2)}s`);
  console.log(`  输出    content/dist/\n`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});