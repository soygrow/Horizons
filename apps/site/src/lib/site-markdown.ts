import type { AITool } from "@horizons/shared";
import { formatLaunchDate, formatMom, formatNum } from "./format";
// 别名避免与本文件里的局部变量 countryLabel（国名文本）撞名
import {
  channelSharesPct,
  countryLabel as regionName,
  getChannelVisits,
  getLaunchedAt,
  getMoMGrowth,
  getMonthlyVisits,
  getOrganicShare,
  getOrganicVisits,
  DISPLAY_TREND_MONTHS,
  pendingTrendFlags,
  toPercent,
  trendFromMetrics,
} from "./tool-fields";

function fmtDuration(sec?: number | null): string {
  if (sec === null || sec === undefined || sec <= 0) return "—";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

const CHANNEL_LABELS: [string, string][] = [
  ["direct", "直接访问"],
  ["organicSearch", "自然搜索"],
  ["referral", "外链引荐"],
  ["displayAds", "展示广告"],
  ["organicSocial", "自然社交"],
  ["email", "邮件"],
  ["affiliates", "联盟推广"],
  ["paidSearch", "付费搜索"],
  ["aiAssistants", "AI 助手"],
  ["paidSocial", "付费社交"],
];

/**
 * 生成「复制数据」用的站点数据 markdown。
 * 原则：只输出详情页上实际可见的数据，字段口径与各板块渲染逻辑完全一致，页面没渲染的一律不导出。
 */
export function buildSiteMarkdown(tool: AITool): string {
  const L: string[] = [];
  const m = tool.metrics;
  const tm = tool.trafficMetrics;
  const eng = tool.engagement;

  L.push(`# ${tool.domain}（${tool.domain}）站点数据`);
  L.push("");
  if (tool.description) L.push(`- 简介: ${tool.description}`);
  if (tool.segmentLabel) L.push(`- 细分赛道: ${tool.segmentLabel}`);
  if (tool.featureTags?.length) L.push(`- 站点类型: ${tool.featureTags.join("、")}`);
  if (tool.categoryTags?.length)
    L.push(`- 主分类及二级分类: ${[tool.categoryTags[0], ...tool.categoryTags.slice(1)].join("、")}`);
  L.push("");

  /* 核心指标：与详情页 7 格指标一一对应，统一走 lib/tool-fields 的口径函数 */
  L.push("## 核心指标");
  L.push("");
  const visits = getMonthlyVisits(tool);
  if (visits !== undefined) L.push(`- 月访问量: ${formatNum(visits)}`);
  const mom = getMoMGrowth(tool);
  if (mom !== undefined) L.push(`- 环比增长: ${formatMom(mom)}`);
  const organicVisits = getOrganicVisits(tool);
  if (organicVisits !== undefined) L.push(`- 自然搜索量: ${formatNum(organicVisits)}`);
  const organicShare = getOrganicShare(tool);
  if (organicShare !== undefined)
    L.push(`- 自然搜索占比: ${Math.round(organicShare * 10) / 10}%`);
  const directVisits = getChannelVisits(tool, "direct") ?? (tm?.directVisits as number | undefined);
  if (directVisits !== undefined) L.push(`- 直接访问量: ${formatNum(directVisits)}`);
  const countryLabel =
    regionName(m?.country ?? (tool.geoDistribution?.[0]?.country as string | undefined)) ??
    m?.countryName;
  if (countryLabel) L.push(`- 所属国家: ${countryLabel}`);
  const launchedAt = getLaunchedAt(tool);
  if (launchedAt) L.push(`- 上线时间: ${formatLaunchDate(launchedAt, "month")}`);
  if (tool.dataSnapshot?.period) L.push(`- 数据快照: ${tool.dataSnapshot.period}`);
  if (tool.collectedAt) L.push(`- 更新时间: ${tool.collectedAt.slice(0, 19).replace("T", " ")}`);
  L.push("");

  // 与详情页同源：整段补 0 时用当月访问量合成，不制造「暂无」的差异
  const rawTrend = tool.trend ?? [];
  const trend = (() => {
    // 只取最近 DISPLAY_TREND_MONTHS 个月，与详情页趋势图口径一致；库里可能已存了 6 个月
    const recent = rawTrend.slice(-DISPLAY_TREND_MONTHS);
    const flags = pendingTrendFlags(recent);
    const hasReal = recent.some((p, i) => !flags[i] && (p.total ?? 0) > 0);
    return hasReal ? recent : trendFromMetrics(tool, DISPLAY_TREND_MONTHS);
  })();
  if (trend.length) {
    // 补 0 的月份不进表：写一行「0」会被当成「当月零访问」，
    // 那是趋势图特意规避的假信号，导出文本也不该重新制造一遍
    const flags = pendingTrendFlags(trend);
    const rows = trend.filter((_, i) => !flags[i]);
    const pending = flags.filter(Boolean).length;
    if (rows.length) {
      L.push(`## 流量趋势（近 ${trend.length} 个月，其中 ${pending} 个月待累积）`);
      L.push("");
      L.push("| 月份 | 总访问量 | 自然搜索 |");
      L.push("| --- | --- | --- |");
      // 自然搜索缺失时写「—」而不是 0/undefined：这份文本会喂给模型，写 0 等于告诉它「没有自然搜索」
      for (const p of rows) L.push(`| ${p.date} | ${p.total} | ${p.organic ?? "—"} |`);
      L.push("");
    }
  }

  if (tool.channelShares && Object.keys(tool.channelShares).length) {
    L.push("## 渠道结构");
    L.push("");
    // 原始占比是 0~1 小数，直接拼 % 会输出「0.42%」
    const shares = channelSharesPct(tool);
    for (const [key, label] of CHANNEL_LABELS) {
      const pct = shares[key];
      if (pct !== undefined) L.push(`- ${label}: ${pct}%`);
    }
    L.push("");
  }

  if (tool.geoDistribution?.length) {
    L.push("## 主要国家");
    L.push("");
    for (const g of tool.geoDistribution) {
      L.push(`- ${regionName(g.country) ?? g.country}: ${toPercent(g.share) ?? 0}%`);
    }
    L.push("");
  }

  // 停留时长与详情页同口径：优先 engagement.durationSec，回退 trafficMetrics.avgVisitDurationSec
  const durationSec =
    typeof eng?.durationSec === "number" && eng.durationSec > 0
      ? eng.durationSec
      : typeof tm?.avgVisitDurationSec === "number" && tm.avgVisitDurationSec > 0
        ? tm.avgVisitDurationSec
        : undefined;
  const hasEngagement =
    durationSec !== undefined ||
    eng?.bounceRate !== undefined ||
    eng?.pagesPerVisit !== undefined ||
    tm?.monthlyPageviews !== undefined;
  if (hasEngagement) {
    L.push("## 互动指标");
    L.push("");
    if (eng?.bounceRate !== undefined) L.push(`- 跳出率: ${eng.bounceRate}%`);
    if (eng?.pagesPerVisit !== undefined) L.push(`- 页均访问: ${eng.pagesPerVisit}`);
    if (durationSec !== undefined) L.push(`- 停留时长: ${fmtDuration(durationSec)}`);
    if (tm?.monthlyPageviews !== undefined)
      L.push(`- 月页面浏览量: ${formatNum(tm.monthlyPageviews)}`);
    L.push("");
  }

  if (tool.ranks) {
    L.push("## 排名");
    L.push("");
    if (tool.ranks.global) L.push(`- 全球排名: 第 ${tool.ranks.global.toLocaleString("en-US")} 名`);
    if (tool.ranks.country) L.push(`- 国内排名: 第 ${tool.ranks.country.toLocaleString("en-US")} 名`);
    L.push("");
  }

  const seo = tool.seoStanding;
  if (seo?.samples?.length) {
    L.push("## 搜索排名（采样）");
    L.push("");
    L.push("| 关键词 | 排名 | 搜索量 |");
    L.push("| --- | --- | --- |");
    for (const s of seo.samples)
      L.push(
        `| ${s.term} | ${s.position ? `#${s.position}` : "未进前 20"} | ${s.volume ? formatNum(s.volume) : "—"} |`,
      );
    L.push("");
    // 采样词有限，必须写清「基于 N 个采样词」，否则会被当成全站排名统计
    L.push(
      `- 前 10 名: ${seo.top10 ?? 0} 个 / 前 20 名: ${seo.top20 ?? 0} 个（基于 ${seo.samples.length} 个采样词）`,
    );
    L.push("");
  }

  const aiv = tool.aiTraffic;
  if (aiv && aiv.share !== undefined) {
    L.push("## AI 引荐");
    L.push("");
    L.push(`- 占比: ${aiv.share}%`);
    if (aiv.visits !== undefined) L.push(`- 推算访问量: ${formatNum(aiv.visits)}`);
    const providers: [string, number | undefined][] = [
      ["ChatGPT", aiv.chatgpt],
      ["Claude", aiv.claude],
      ["Gemini", aiv.gemini],
      ["Perplexity", aiv.perplexity],
    ];
    for (const [name, v] of providers) if (v !== undefined) L.push(`- ${name}: ${v}%`);
    L.push("");
  }

  // 头部关键词：详情页只在没有 SERP 采样时才退回这张简表，导出同样只在此时输出，且只取前 8 条
  if (!seo?.samples?.length && tool.keywords?.some((k) => k.volume != null)) {
    L.push("## 头部关键词");
    L.push("");
    L.push("| 关键词 | 搜索量 |");
    L.push("| --- | --- |");
    for (const k of tool.keywords.slice(0, 8))
      L.push(`| ${k.term} | ${k.volume ? formatNum(k.volume) : "—"} |`);
    L.push("");
  }

  // 站点拆解：只输出详情页「页面审计」实际展示的字段（techStack 顶层优先，同页面口径）
  const a = tool.siteAudit;
  const techStack = tool.techStack?.length ? tool.techStack : (a?.techStack ?? []);
  if (
    techStack.length ||
    a?.analytics?.length ||
    a?.wordCount !== undefined ||
    a?.pageLang ||
    a?.internalLinks !== undefined ||
    a?.outboundLinks !== undefined ||
    a?.structuredData?.length
  ) {
    L.push("## 站点拆解");
    L.push("");
    if (techStack.length) L.push(`- 技术栈: ${techStack.join("、")}`);
    if (a?.analytics?.length) L.push(`- 分析工具: ${a.analytics.join("、")}`);
    if (a?.wordCount !== undefined) L.push(`- 正文字数: ${a.wordCount}`);
    if (a?.pageLang) L.push(`- 页面语言: ${a.pageLang}`);
    if (a?.internalLinks !== undefined) L.push(`- 内链数: ${a.internalLinks}`);
    if (a?.outboundLinks !== undefined) L.push(`- 出站链接数: ${a.outboundLinks}`);
    if (a?.structuredData?.length) L.push(`- 结构化数据: ${a.structuredData.join("、")}`);
    L.push("");
  }

  if (tool.tagGroups?.length) {
    L.push("## 标签");
    L.push("");
    for (const g of tool.tagGroups) L.push(`- ${g.label}: ${g.values.join("、")}`);
    L.push("");
  }

  /*
   * AI 判断只输出详情页「产品表现」上实际渲染的内容：四要素 + 三张洞察卡，
   * 标签用页面主标题（流量结构真相 / 增长势能与软肋 / 业务数据匹配度）。
   * wedge / model / newPlayerEntry / entryTag 在详情页没有渲染位，aiInsight 叙事
   * （痛点三段 / 钩子 / 客群 / 付费意愿）详情页也不再渲染，这里一律不导出，
   * 避免复制出去的内容和页面看到的对不上。
   */
  const pi = tool.performanceInsight;
  if (pi) {
    L.push("## AI 判断");
    L.push("");
    const ov = pi.overview ?? {};
    const four: [string, string | undefined][] = [
      ["是什么", ov.what],
      ["解决什么痛点", ov.pain],
      ["能干什么", ov.can],
      ["特点", ov.trait],
    ];
    for (const [k, v] of four) if (v) L.push(`- ${k}: ${v}`);
    L.push("");

    const blocks: [string, string | undefined][] = [
      ["流量结构真相", pi.trafficTruth],
      ["增长势能与软肋", pi.growthEdge],
      ["业务数据匹配度", pi.moat],
    ];
    for (const [k, v] of blocks) {
      if (!v) continue;
      L.push(`### ${k}`);
      L.push("");
      L.push(v);
      L.push("");
    }
  }

  return L.join("\n");
}
