/**
 * 把第三方返回的原始结构映射成文档里的字段。
 *
 * 单独一个文件的原因：Similarweb（vortex / lergassy 两套完全不同的字段名）、SERP、
 * 密度统计的字段名和口径都很脏，混在流程里会把 orchestrator 淹掉。
 * 这里的每个函数只做「读值 → 写 FieldBag」，不发请求，方便单看映射是否漏字段。
 *
 * 所有兜底写入都走 fill()：已有值不覆盖，因为字段的第一次写入来自主源，
 * 备选源只能补空，不能把主源的数改掉。
 */
import type { LergassyItem, SerpPage, SimilarwebItem } from "./apify";
import type { FieldBag } from "./fields";
import { fmtBig, fmtDuration, fmtPct } from "./util";

interface SetOpts {
  display?: string;
  actualSource?: string;
  note?: string;
}

/** 只在空位上写（备选源用） */
function fill(fields: FieldBag, key: string, value: unknown, opts: SetOpts = {}): void {
  if (fields.has(key)) return;
  fields.set(key, value, opts);
}

function fillNum(fields: FieldBag, key: string, value: number | null | undefined, opts: SetOpts = {}): void {
  if (fields.has(key)) return;
  fields.setNumber(key, value, opts);
}

export function textOrUndef(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/* ------------------------------ 历史访问量 ------------------------------ */

export interface MonthPoint {
  month: string;
  visits: number;
}

const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

/**
 * 月份写法 → `YYYY-MM`，认三种：
 *   `2026-10-01` / `2026-10`（ISO，DateFormat 与 lergassy 都这么给）
 *   `October 2026`（vortex 的 monthlyVisits 用英文月名）
 *
 * 以前只认前 7 位是 `YYYY-MM` 的写法，英文月名会被静默丢弃：
 * heyvid 的 3 个月整段消失 → history 为 null → 快照月份退回旧值，
 * 页面上就出现「2026-09 挂着 10 月的访问量」这种月份和数值对不上的数据。
 */
function toMonthKey(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  const iso = /^(\d{4})[-/](\d{1,2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}`;
  const en = /^([A-Za-z]+)\s+(\d{4})$/.exec(s);
  if (en) {
    const idx = MONTH_NAMES.indexOf(en[1].toLowerCase());
    if (idx >= 0) return `${en[2]}-${String(idx + 1).padStart(2, "0")}`;
  }
  return null;
}

/**
 * 历史月度访问量统一成升序数组。
 *
 * 两种结构都要吃：
 *   `monthlyVisits:      [{ month: "August 2026", visits: 70469 }]`
 *   `monthlyVisitsDateFormat: { "2026-10-01": 155870 }`
 * 后者是 actor 直接给的 ISO key，最省解析，优先用它。
 */
export function normalizeHistory(raw: unknown): MonthPoint[] {
  const byMonth = new Map<string, number>();
  const push = (month: unknown, visits: unknown): void => {
    const key = toMonthKey(month);
    const v = Number(visits);
    if (key && Number.isFinite(v)) byMonth.set(key, v);
  };

  if (Array.isArray(raw)) {
    for (const row of raw) {
      push((row as { month?: unknown }).month, (row as { visits?: unknown }).visits);
    }
  } else if (raw && typeof raw === "object") {
    // DateFormat 形态：{ "2026-08-01": 70469, ... }
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) push(k, v);
  }

  return [...byMonth.entries()]
    .map(([month, visits]) => ({ month, visits }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

/**
 * 回包序列里「最新一个真正有访问量的月份」。
 *
 * 跳过 vortex 补的当月空壳月（visits 为 0）：它排在序列末尾，会把「最新月」
 * 顶到 period 本身，掩盖 11 月其实还没补齐这件事。解析不出任何月份返回 null。
 */
export function latestCollectedMonth(raw: unknown): string | null {
  const hist = normalizeHistory(raw);
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].visits > 0) return hist[i].month;
  }
  return null;
}

/** 环比/三月增长：分母为 0 或不足期数时返回 null（不编造 0%） */
export function growth(history: MonthPoint[], monthsBack: number): number | null {
  if (history.length <= monthsBack) return null;
  const last = history[history.length - 1].visits;
  const prev = history[history.length - 1 - monthsBack].visits;
  if (!prev) return null;
  return Math.round(((last - prev) / prev) * 1000) / 10;
}

export function fmtSignedPct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "";
  return `${v > 0 ? "+" : ""}${v}%`;
}

/* ------------------------------- vortex 映射 ------------------------------- */

export function applyVortexBase(fields: FieldBag, item: SimilarwebItem, source: string): void {
  // DateFormat 是 { "2026-10-01": 155870 } 形态，key 已是 ISO，优先用它；
  // 退回 monthlyVisits 时才需要解析英文月名。
  const history = normalizeHistory(item.monthlyVisitsDateFormat ?? item.monthlyVisits);
  const latest = history.length ? history[history.length - 1].visits : undefined;

  fields.setNumber("monthly_visits", item.totalVisits ?? latest, { actualSource: source });
  fields.set("monthly_visits_history", history.length ? history : null, {
    display: history
      .slice(-6)
      .map((h) => `${h.month} ${fmtBig(h.visits)}`)
      .join("；"),
    actualSource: source,
  });
  fields.setNumber("rank_global", item.rankGlobal, { actualSource: source });
  fields.setNumber("country_rank", item.countryRank, { actualSource: source });
  fields.set("country", item.country ?? null, { actualSource: source });
  // category 返回空字符串是常态（低流量站点没归类），不能当「有值」
  const swCategory = textOrUndef(item.category);
  if (swCategory) fields.set("similarweb_category", swCategory, { actualSource: source });
  else fields.missing("similarweb_category", "Similarweb 对该站点不返回行业分类（category 为空）");
  fields.setNumber("category_rank", item.categoryRank, { actualSource: source });

  fields.set("bounce_rate", item.bounceRate ?? null, { display: fmtPct(item.bounceRate), actualSource: source });
  fields.setNumber("pages_per_visit", item.pagesPerVisit, { actualSource: source });
  fields.set("time_on_site", item.timeOnSite ?? null, { display: fmtDuration(item.timeOnSite), actualSource: source });

  const mom = growth(history, 1);
  const g3m = growth(history, 3);
  fields.set("visits_mom", mom, { display: fmtSignedPct(mom), actualSource: "历史月访问量计算" });
  if (g3m !== null) {
    fields.set("visits_growth_3m", g3m, { display: fmtSignedPct(g3m), actualSource: "历史月访问量计算" });
  } else if (history.length) {
    fields.missing("visits_growth_3m", `历史只有 ${history.length} 个月（需 4 个月才能算 3 个月增长）`);
  }

  const channels: [keyof SimilarwebItem, string][] = [
    ["directTraffic", "direct_traffic"],
    ["searchOrganicTraffic", "search_organic_traffic"],
    ["searchPaidTraffic", "search_paid_traffic"],
    ["searchTraffic", "search_traffic"],
    ["referralTraffic", "referral_traffic"],
    ["socialTraffic", "social_traffic"],
    ["displayAdsTraffic", "display_ads_traffic"],
    ["mailTraffic", "mail_traffic"],
    ["paidReferralsTraffic", "paid_referrals_traffic"],
  ];
  for (const [apiKey, fieldKey] of channels) {
    const v = item[apiKey] as number | undefined;
    fields.set(fieldKey, v ?? null, { display: fmtPct(v), actualSource: source });
  }

  // AI 流量：文档里 AI 引荐占比有 genAiTraffic / aiReferralTraffic 两种叫法，按可用性取
  const aiShare = item.genAiTraffic ?? item.aiReferralTraffic;
  fields.set("ai_traffic_visits", item.aiTrafficVisits ?? null, {
    display: fmtBig(item.aiTrafficVisits),
    actualSource: source,
  });
  fields.set("gen_ai_traffic", aiShare ?? null, { display: fmtPct(aiShare), actualSource: source });
  for (const [apiKey, fieldKey] of [
    ["aiTrafficShareChatgpt", "ai_chatgpt_share"],
    ["aiTrafficShareClaude", "ai_claude_share"],
    ["aiTrafficShareGemini", "ai_gemini_share"],
    ["aiTrafficSharePerplexity", "ai_perplexity_share"],
  ] as const) {
    const v = item[apiKey];
    fields.set(fieldKey, v ?? null, { display: fmtPct(v), actualSource: source });
  }

  if (item.aiTrafficSources?.length) {
    fields.set("ai_traffic_sources", item.aiTrafficSources, {
      display: item.aiTrafficSources
        .slice(0, 8)
        .map((s) => `${s.name ?? s.source ?? "?"} ${fmtPct(s.share)}`)
        .join("；"),
      actualSource: source,
    });
  }

  if (item.website_traffic_by_country?.length) {
    fields.set("traffic_by_country", item.website_traffic_by_country, {
      display: item.website_traffic_by_country
        .slice(0, 8)
        .map((c) => `${c.countryName ?? c.country ?? "?"} ${fmtPct(c.share)}`)
        .join("；"),
      actualSource: source,
    });
  }

  if (item.topKeywords?.length) {
    applyKeywordList(
      fields,
      item.topKeywords.map((k) => ({
        keyword: k.keyword ?? "",
        volume: k.searchVolume,
        cpc: k.cpc ?? undefined,
        value: k.estimatedValue,
      })),
      source,
    );
  }
}

export function applyVortexSimilarSites(fields: FieldBag, item: SimilarwebItem, source: string): void {
  const sites = item.similar_sites ?? [];
  if (!sites.length) return;
  fields.set("similar_sites", sites.map((s) => s.domain ?? s.url ?? "").filter(Boolean), {
    display: sites
      .slice(0, 10)
      .map((s) => s.domain ?? s.url ?? "")
      .filter(Boolean)
      .join("、"),
    actualSource: source,
  });
  fields.set("similar_sites_visits", sites.map((s) => ({ domain: s.domain, totalVisits: s.totalVisits ?? null })), {
    display: sites
      .slice(0, 10)
      .map((s) => `${s.domain ?? "?"} ${fmtBig(s.totalVisits)}`)
      .join("；"),
    actualSource: source,
  });
  fields.set("similarity_score", sites.map((s) => ({ domain: s.domain, similarityScore: s.similarityScore ?? null })), {
    display: sites
      .slice(0, 10)
      .map((s) => `${s.domain ?? "?"} ${s.similarityScore != null ? `${(s.similarityScore * 100).toFixed(0)}%` : "-"}`)
      .join("；"),
    actualSource: source,
  });
}

/** AITDK 模式的密度结构可能是数组也可能是一层 map，都收 */
export function normalizeDensity(item: SimilarwebItem): { items: { term: string; count: number; density: number }[]; totalWords: number } {
  const totalWords = Number(item.keyword_density_total_words ?? 0);
  const raw = item.keyword_density;
  const items: { term: string; count: number; density: number }[] = [];

  if (Array.isArray(raw)) {
    for (const row of raw) {
      const term = String(row.keyword ?? "").trim();
      if (!term) continue;
      const density = Number(row.density ?? 0);
      items.push({
        term,
        count: Number(row.count ?? 0),
        density: density <= 1 ? Math.round(density * 10_000) / 100 : Math.round(density * 100) / 100,
      });
    }
  } else if (raw && typeof raw === "object") {
    for (const [term, v] of Object.entries(raw)) {
      const n = Number(v);
      if (!term || !Number.isFinite(n)) continue;
      items.push({ term, count: 0, density: n <= 1 ? Math.round(n * 10_000) / 100 : Math.round(n * 100) / 100 });
    }
  }
  return { items: items.slice(0, 12), totalWords: Number.isFinite(totalWords) ? totalWords : 0 };
}

export interface WhoisInfo {
  registeredAt?: string;
  expiresAt?: string;
  lastChangedAt?: string;
  registrar?: string;
  registrantCountry?: string;
  nameServers: string[];
}

/**
 * aitdk 模式自带整套 WHOIS。之前只取词频，这堆字段白扔 —— 而域名注册日
 * 恰恰是「上线时间」最硬的下界证据（cliputils：注册 2026-07-19，却被推成 10-07）。
 */
export function normalizeWhois(item: SimilarwebItem): WhoisInfo | null {
  const clean = (v?: string) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const info: WhoisInfo = {
    registeredAt: clean(item.whois_registration_date),
    expiresAt: clean(item.whois_expiration_date),
    lastChangedAt: clean(item.whois_last_changed_date),
    registrar: clean(item.whois_registrar),
    registrantCountry: clean(item.whois_registrant_country),
    nameServers: Array.isArray(item.whois_name_servers) ? item.whois_name_servers.filter((s) => typeof s === "string") : [],
  };
  return info.registeredAt || info.registrar ? info : null;
}

/* ------------------------------ lergassy 映射 ------------------------------ */

const CHANNEL_RULES: { key: string; test: RegExp }[] = [
  { key: "paid_referrals_traffic", test: /paid referral|affiliate|联盟/i },
  { key: "display_ads_traffic", test: /display|banner|广告/i },
  { key: "search_paid_traffic", test: /paid search|paid search|sem\b|竞价/i },
  { key: "search_organic_traffic", test: /organic search|organic|自然搜索/i },
  { key: "search_traffic", test: /^search$|search traffic|搜索/i },
  { key: "direct_traffic", test: /direct|直接/i },
  { key: "mail_traffic", test: /mail|email|邮件/i },
  { key: "referral_traffic", test: /referral|引荐/i },
  { key: "social_traffic", test: /social|社交/i },
];

/**
 * 备选源补齐。
 *
 * 只补 lergassy 真有口径的字段：它的 trafficSources 里没有 AI 引荐这一类，
 * 所以 AI 那 6 个字段不会在这里被「补」成 0 —— 那会把「没有数据」伪装成「占比 0」。
 */
export function applyLergassy(fields: FieldBag, item: LergassyItem): void {
  const source = "lergassy Similarweb（备选）";
  const history = normalizeHistory(item.monthlyVisitsHistory);

  fillNum(fields, "monthly_visits", item.monthlyVisits, { actualSource: source });
  if (history.length) {
    fill(fields, "monthly_visits_history", history, {
      display: history
        .slice(-6)
        .map((h) => `${h.month} ${fmtBig(h.visits)}`)
        .join("；"),
      actualSource: source,
    });
  }
  fillNum(fields, "rank_global", item.globalRank, { actualSource: source });
  fillNum(fields, "country_rank", item.countryRank, { actualSource: source });

  const topCountry = item.topCountries?.[0];
  if (topCountry?.countryCode) {
    fill(fields, "country", topCountry.countryCode, { actualSource: `${source} topCountries[0]` });
  }
  if (item.topCountries?.length) {
    fill(fields, "traffic_by_country", item.topCountries, {
      display: item.topCountries
        .slice(0, 8)
        .map((c) => `${c.countryCode ?? "?"} ${fmtPct(c.share)}`)
        .join("；"),
      actualSource: source,
    });
  }

  if (topCountry?.countryCode) {
    // countryRank 的口径是「该国排名」，缺国家时补上国家更有意义
    fill(fields, "country", topCountry.countryCode, { actualSource: source });
  }

  if (item.bounceRate != null) {
    fill(fields, "bounce_rate", item.bounceRate, { display: fmtPct(item.bounceRate), actualSource: source });
  }
  fillNum(fields, "pages_per_visit", item.pagesPerVisit, { actualSource: source });
  if (item.avgVisitDurationSeconds != null) {
    fill(fields, "time_on_site", item.avgVisitDurationSeconds, {
      display: fmtDuration(item.avgVisitDurationSeconds),
      actualSource: source,
    });
  } else if (item.avgVisitDuration) {
    fill(fields, "time_on_site", item.avgVisitDuration, { actualSource: source });
  }

  /*
   * 优先用月度序列自算：准入阶段走的是 `applyVortexAdmission → momGrowthOf(months)`，
   * 两处必须同源同口径。vortex 的 `monthlyVisitsChange` 单位不稳定（0.15 与 15 都出现过），
   * 直接落库会让富化后的环比从 +15.2% 掉成 +0.2%，跟准入阶段显示的数对不上。
   * 序列不足 2 个月时才回退它，并按「绝对值 ≤1 视为小数」归一化成百分数。
   */
  const fromHistory = growth(history, 1);
  const rawChange = item.monthlyVisitsChange;
  const fromVortex =
    rawChange == null
      ? null
      : Math.abs(rawChange) <= 1
        ? Math.round(rawChange * 1000) / 10
        : rawChange;
  const mom = fromHistory ?? fromVortex;
  if (mom != null) fill(fields, "visits_mom", mom, { display: fmtSignedPct(mom), actualSource: source });
  const g3m = growth(history, 3);
  if (g3m != null) fill(fields, "visits_growth_3m", g3m, { display: fmtSignedPct(g3m), actualSource: source });

  for (const ch of item.trafficSources ?? []) {
    const raw = (ch.source ?? "").trim();
    if (!raw || ch.share == null) continue;
    const rule = CHANNEL_RULES.find((r) => r.test.test(raw));
    if (!rule) continue;
    fill(fields, rule.key, ch.share, { display: fmtPct(ch.share), actualSource: `${source} ${raw}` });
  }

  const organic = item.trafficSources?.find((c) => /organic/i.test(c.source ?? "") && c.share != null);
  const paid = item.trafficSources?.find((c) => /paid search/i.test(c.source ?? "") && c.share != null);
  if (organic?.share != null || paid?.share != null) {
    const total = (organic?.share ?? 0) + (paid?.share ?? 0);
    fill(fields, "search_traffic", total, {
      display: fmtPct(total),
      actualSource: `${source}（自然+付费搜索汇总）`,
    });
  }

  if (item.topKeywords?.length) {
    applyKeywordList(
      fields,
      item.topKeywords.map((k) => ({ keyword: k.keyword ?? "", volume: k.volume ?? undefined, cpc: k.cpc ?? undefined })),
      source,
    );
  }

  if (item.similarSites?.length) {
    fill(fields, "similar_sites", item.similarSites.map((s) => s.domain).filter(Boolean), {
      display: item.similarSites.map((s) => s.domain).filter(Boolean).slice(0, 10).join("、"),
      actualSource: source,
    });
    fill(fields, "similar_sites_visits", item.similarSites.map((s) => ({ domain: s.domain, categoryRank: s.categoryRank ?? null })), {
      display: item.similarSites
        .slice(0, 10)
        .map((s) => `${s.domain ?? "?"} 行业排名 ${s.categoryRank ?? "-"}`)
        .join("；"),
      actualSource: source,
      note: "备选源不返回相似站访问量，只有行业排名",
    });
    fill(
      fields,
      "similarity_score",
      item.similarSites.map((s) => ({ domain: s.domain, affinity: s.affinity ?? null })),
      {
        display: item.similarSites
          .slice(0, 10)
          .map((s) => `${s.domain ?? "?"} ${s.affinity != null ? `${(s.affinity * 100).toFixed(0)}%` : "-"}`)
          .join("；"),
        actualSource: `${source} affinity`,
        note: "备选源的 affinity 口径与 Similarweb similarityScore 不完全等价",
      },
    );
    const cat = item.similarSites.find((s) => s.category)?.category;
    if (cat) fill(fields, "similarweb_category", cat, { actualSource: `${source} similarSites[].category` });
    const catRank = item.similarSites.find((s) => s.categoryRank)?.categoryRank;
    if (catRank != null) fillNum(fields, "category_rank", catRank, { actualSource: source });
  }
}

interface KeywordRow {
  keyword: string;
  volume?: number;
  cpc?: number;
  value?: number | null;
}

function applyKeywordList(fields: FieldBag, rows: KeywordRow[], source: string): void {
  const clean = rows.filter((r) => r.keyword);
  if (!clean.length) return;

  // 一律 fill：base_data 先写，lergassy 只能补空。
  // 之前用 set，lergassy 会把 base_data 的关键词连同搜索量一起覆盖成 null（volume 全空）。
  fill(fields, "top_keywords", clean.map((r) => r.keyword), {
    display: clean.slice(0, 10).map((r) => r.keyword).join("、"),
    actualSource: source,
  });

  const volumeRows = clean.filter((r) => r.volume != null);
  if (volumeRows.length) {
    fill(fields, "keyword_search_volume", volumeRows.map((r) => ({ keyword: r.keyword, searchVolume: r.volume as number })), {
      display: volumeRows.slice(0, 10).map((r) => `${r.keyword} ${fmtBig(r.volume)}`).join("；"),
      actualSource: source,
    });
  } else if (!fields.has("keyword_search_volume")) {
    fields.missing("keyword_search_volume", "该来源不返回关键词搜索量（searchVolume）");
  }

  const cpcRows = clean.filter((r) => r.cpc != null);
  if (cpcRows.length) {
    fill(fields, "keyword_cpc", cpcRows.map((r) => ({ keyword: r.keyword, cpc: r.cpc })), {
      display: cpcRows.slice(0, 10).map((r) => `${r.keyword} $${r.cpc}`).join("；"),
      actualSource: source,
    });
  } else if (!fields.has("keyword_cpc")) {
    fields.missing("keyword_cpc", "该来源不返回关键词 CPC");
  }

  const valueRows = clean.filter((r) => r.value != null);
  if (valueRows.length) {
    fill(fields, "keyword_value", valueRows.map((r) => ({ keyword: r.keyword, estimatedValue: r.value })), {
      display: valueRows.slice(0, 10).map((r) => `${r.keyword} $${r.value}`).join("；"),
      actualSource: source,
    });
  } else if (!fields.has("keyword_value")) {
    fields.missing("keyword_value", "该来源不返回关键词流量价值（estimatedValue）");
  }
}

/* --------------------------------- SERP --------------------------------- */

export function queryOf(page: SerpPage): string {
  const q = page.searchQuery;
  if (typeof q === "string") return q;
  return q?.term ?? "";
}

/** 拿前 N 个关键词做排名采样（SERP 按 query 计费，全量跑不现实） */
/**
 * 采样几个关键词去查 Google 排名。
 *
 * 必须过滤品牌词：top_keywords 里必然有 "cliputils"/"clip utils" 这种自家品牌词，
 * 查它等于查自己排第几（必然第一），$0.0025 一条纯浪费。之前 4 个 query 里
 * 有 2 个是品牌词。
 */
export function pickSampleKeywords(
  fields: FieldBag,
  n: number,
  opts: { domain?: string; siteName?: string } = {},
): string[] {
  const list = fields.get("top_keywords");
  if (!Array.isArray(list)) return [];

  const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const brand = [opts.domain?.split(".")[0] ?? "", opts.siteName ?? ""]
    .map(flat)
    .filter((s) => s.length >= 3);

  return (list as unknown[])
    .filter((k): k is string => typeof k === "string")
    .filter((k) => {
      const key = flat(k);
      return !brand.some((b) => key === b || key.includes(b));
    })
    .slice(0, n);
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

export function applySerpKeywordFields(fields: FieldBag, pages: SerpPage[], domain: string): void {
  const ranks: { keyword: string; position: number | null }[] = [];
  const titles: { keyword: string; title: string | null }[] = [];
  const urls: { keyword: string; url: string | null }[] = [];

  for (const page of pages) {
    const query = queryOf(page);
    if (!query || /launch date/i.test(query)) continue;
    const results = page.organicResults ?? [];
    const hit = results.find((r) => r.url && hostOf(r.url) === domain);
    ranks.push({ keyword: query, position: hit?.position ?? null });
    titles.push({ keyword: query, title: hit?.title ?? null });
    urls.push({ keyword: query, url: hit?.url ?? null });
  }

  if (!ranks.length) {
    for (const key of ["keyword_rank", "serp_title", "serp_url", "top10_count", "top20_count"]) {
      fields.missing(key, "SERP 无可用结果");
    }
    return;
  }

  fields.set("keyword_rank", ranks, {
    display: ranks.map((r) => `${r.keyword} ${r.position ? `#${r.position}` : "未进前 20"}`).join("；"),
    actualSource: "Apify Google Search Scraper",
    note: `采样 ${ranks.length} 个关键词，每词只取首屏 20 条`,
  });

  const titled = titles.filter((t) => t.title);
  if (titled.length) {
    fields.set("serp_title", titled, {
      display: titled.map((t) => t.title).join("；"),
      actualSource: "Apify Google Search Scraper",
    });
  }
  const urled = urls.filter((u) => u.url);
  if (urled.length) {
    fields.set("serp_url", urled, {
      display: urled.map((u) => u.url).join("；"),
      actualSource: "Apify Google Search Scraper",
    });
  }

  const positions = ranks.map((r) => r.position).filter((p): p is number => typeof p === "number");
  fields.set("top10_count", positions.filter((p) => p <= 10).length, {
    actualSource: "SERP 结果统计",
    note: `基于 ${ranks.length} 个采样关键词`,
  });
  fields.set("top20_count", positions.filter((p) => p <= 20).length, {
    actualSource: "SERP 结果统计",
    note: `基于 ${ranks.length} 个采样关键词（首屏 20 条）`,
  });
}

/**
 * 从 SERP 结果里的 published date 反推发布日（只作证据之一，优先级低于官网 JSON-LD）。
 *
 * 必须过滤「跑题的搜索结果」：搜 "<domain> launch date" 经常命中同题材的其它产品文章，
 * 之前不过滤就把 Adobe 2014 年的新闻当成了 cliputils 的发布日（launch_date 也跟着错）。
 * 只认 host 命中域名、或标题/摘要里明确出现域名/站点名的结果。
 */
export function applySerpReleaseDate(fields: FieldBag, pages: SerpPage[], launchQuery: string, domain: string): void {
  const label = domain.split(".")[0] ?? "";
  const dates: string[] = [];
  let scanned = 0;

  for (const page of pages) {
    if (queryOf(page) !== launchQuery) continue;
    for (const r of page.organicResults ?? []) {
      scanned++;
      const d = normalizeDate(r.date) ?? findDateInText(`${r.title ?? ""} ${r.description ?? ""}`);
      if (!d) continue;
      const hay = `${r.title ?? ""} ${r.description ?? ""} ${r.url ?? ""}`.toLowerCase();
      const relevant = hostOf(r.url ?? "") === domain || hay.includes(domain) || (label.length >= 4 && hay.includes(label));
      if (!relevant) continue;
      dates.push(d);
    }
  }

  if (!dates.length) {
    fields.missing(
      "release_date",
      scanned
        ? `SERP 扫了 ${scanned} 条结果，没有一条既带发布日期又与该站相关`
        : "SERP 没有返回该查询的结果",
    );
    return;
  }

  const earliest = dates.sort()[0];
  fields.set("release_date", earliest, {
    actualSource: "Apify Google Search Scraper（该站相关报道的发布日期）",
    note: `命中 ${dates.length} 个相关日期，取最早；口径为「相关文章发布时间」，需人工复核`,
  });
}

function normalizeDate(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const t = Date.parse(s);
  if (Number.isFinite(t) && t > Date.parse("2000-01-01")) return new Date(t).toISOString().slice(0, 10);
  return null;
}

const MONTHS = "Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec";

function findDateInText(text: string): string | null {
  const iso = /\b(20[0-2]\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/.exec(text);
  if (iso) return iso[0];
  const long = new RegExp(`\\b(${MONTHS})[a-z]*\\s+(\\d{1,2}),?\\s+(20[0-2]\\d)\\b`, "i").exec(text);
  if (long) {
    const t = Date.parse(`${long[1]} ${long[2]}, ${long[3]}`);
    if (Number.isFinite(t)) return new Date(t).toISOString().slice(0, 10);
  }
  return null;
}

/** 官网 JSON-LD / meta 里的发布日（在 site 阶段就能拿到，优先于 SERP） */
export function pickOfficialDate(dates: string[]): string | null {
  const normalized = dates.map((d) => normalizeDate(d)).filter((d): d is string => !!d).sort();
  return normalized[0] ?? null;
}