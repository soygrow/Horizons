/**
 * 采集结果（73 字段）→ AITool 的唯一映射。
 *
 * 纯函数：不读库、不发请求，`history` 由调用方从 `traffic_history` 读好传进来。
 *
 * 边界：**只写事实字段**（流量 / 排名 / 渠道 / 互动 / SEO 排名 / 上线时间 / 溯源），
 * 不写解读字段（description / categories / segmentLabel / tagGroups / insight）。
 * 那些由 LLM 富化负责 —— 混写会让同一格出现两个数，而且谁最后跑谁赢，
 * 排查时根本分不清哪个是真数据。
 */
import type {
  AITool,
  AiTraffic,
  ChannelKey,
  FieldSource,
  GeoItem,
  KeywordItem,
  PricePlan,
  PricingModel,
  SerpSample,
  TrafficTrendPoint,
} from "@horizons/shared";
import type { CollectPayload } from "../field-collect/index";

export interface ApplyFieldsOptions {
  /** 采集日期 YYYY-MM-DD，写进 sources.at；缺省用 payload.collectedAt */
  at?: string;
  /** Similarweb 快照月份 YYYY-MM，写进 sources.period */
  period?: string;
  /**
   * 近 6 个月访问量（`readTrafficMonths()` 的结果，含补 0 的月份）。
   * `collected` 会原样带到 `trend[].collected`：补的 0 必须能被前端识别出来，
   * 否则趋势图会画出一条「掉到 0」的假断崖。
   * 不传则退回 payload 里的 3 个月（都是有数的月份）。
   */
  history?: { month: string; visits: number; collected?: boolean }[];
}

export interface ApplyFieldsResult {
  /** 实际写入的字段路径，便于日志与后台审计 */
  written: string[];
  /** 有值但按规则没写（目标已有更可靠来源） */
  skipped: string[];
}

/** 取值为正值才写：0 和 null 在页面上含义不同，不该混为一谈 */
const round1 = (v: number) => Math.round(v * 10) / 10;
const round2 = (v: number) => Math.round(v * 100) / 100;
const pctOf = (total: number | undefined, pct: number | undefined) =>
  total !== undefined && pct !== undefined ? Math.round((total * pct) / 100) : undefined;

/** YYYY-MM 平移 n 个月（用 UTC 日构造，避免本地时区把月份推到相邻时刻） */
function shiftMonthKey(key: string, delta: number): string {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * 稀疏月度记录 → 固定 6 格，末格对齐「最后一个有数的月份」。
 *
 * 不能直接用 readTrafficMonths 的 6 格：它按「今天」往前数，vortex 数据滞后一个月时
 * 末格就是还没出数的空月，曲线最后一段会画成掉到 0 的假断崖。
 * 以有数的月份为锚点重铺，前面缺的格子补 0 并标 collected:false，前端画成「待累积」。
 */
function trailingTrend(
  byMonth: Map<string, number>,
  lastMonth: string,
  organicShare: number | undefined,
  count = 6,
): TrafficTrendPoint[] {
  return Array.from({ length: count }, (_, i) => {
    const date = shiftMonthKey(lastMonth, -(count - 1 - i));
    const visits = byMonth.get(date);
    /*
     * 占比未知时**不写 organic**（而不是写 0）。
     *
     * organic 是「用当前自然搜索占比反推每个月」的近似值，占比缺失就无从推算；
     * 写 0 会在图上落成一条贴基线的实线，读起来是「自然搜索访问量为 0」——
     * 那是把「没采到」当成了「站点没有」，whimsical / saga 就踩在这上面。
     */
    const organic = organicShare === undefined ? undefined : pctOf(visits ?? 0, organicShare);
    return visits === undefined || visits <= 0
      ? { date, total: 0, collected: false }
      : {
          date,
          total: visits,
          ...(organic === undefined ? {} : { organic }),
          collected: true,
        };
  });
}

/**
 * vortex 的占比字段是 0~1 小数（0.42 = 42%），而 types 与页面统一按百分数（0~100）消费。
 * 少这一次换算会同时错两处：42% 显示成 0.42%，按占比反推的绝对量也小 100 倍。
 * `>1` 时视为「已经是百分数」兜底，兼容历史卡片里按百分数存下的值。
 */
const sharePct = (v: number | undefined): number | undefined =>
  v === undefined ? undefined : round2(v > 1 ? v : v * 100);

/** Similarweb 渠道字段 → 页面 10 渠道 key（只映射原子项，汇总项不参与，避免重复计数） */
const CHANNEL_MAP: [string, ChannelKey][] = [
  ["direct_traffic", "direct"],
  ["search_organic_traffic", "organicSearch"],
  ["referral_traffic", "referral"],
  ["display_ads_traffic", "displayAds"],
  ["mail_traffic", "email"],
  ["paid_referrals_traffic", "affiliates"],
  ["search_paid_traffic", "paidSearch"],
  ["gen_ai_traffic", "aiAssistants"],
  // social_traffic 是 Similarweb 的「社交（自然+付费）」合计；没有拆分字段时只能放这里
  ["social_traffic", "organicSocial"],
];

export function applyFields(
  tool: AITool,
  payload: CollectPayload,
  opts: ApplyFieldsOptions = {},
): ApplyFieldsResult {
  const at = (opts.at ?? payload.collectedAt ?? new Date().toISOString()).slice(0, 10);
  const written: string[] = [];
  const skipped: string[] = [];

  const bag = new Map<string, unknown>();
  for (const f of payload.fields) if (f.status === "ok") bag.set(f.key, f.value);

  const num = (k: string): number | undefined => {
    const v = bag.get(k);
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };
  const str = (k: string): string | undefined => {
    const v = bag.get(k);
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  const arr = <T>(k: string): T[] | undefined => {
    const v = bag.get(k);
    return Array.isArray(v) ? (v as T[]) : undefined;
  };
  // 布尔字段（has_free_trial / has_free_plan）在 bag 里是 true/false，
  // num() 读不到，硬用会让「有免费试用」这条事实永远进不了定价块。
  const bool = (k: string): boolean | undefined => {
    const v = bag.get(k);
    return typeof v === "boolean" ? v : undefined;
  };

  const sources: Record<string, FieldSource> = { ...(tool.sources ?? {}) };
  const mark = (path: string, from: string, period?: string) => {
    written.push(path);
    sources[path] = { from, at, ...(period ? { period } : {}) };
  };

  const visits = num("monthly_visits");
  // 存进 tool 的一律是百分数；后面 pctOf 反推绝量时也依赖这一点
  const organicShare = sharePct(num("search_organic_traffic"));

  /* ------------------------------ 01 概览指标 ------------------------------ */
  tool.metrics ??= {};
  if (visits !== undefined) {
    tool.metrics.monthlyVisits = visits;
    mark("metrics.monthlyVisits", "vortex_base", opts.period);
  }

  // 环比自己算（基于月度序列），不取 vortex 的 monthlyVisitsChange：
  // 那个字段偶尔给的是「倍数」而不是百分比，直接当 % 显示会错两个数量级
  const mom = num("visits_mom");
  if (mom !== undefined) {
    tool.metrics.momGrowth = round1(mom);
    mark("metrics.momGrowth", "vortex_base（月度序列自算）", opts.period);
  }

  if (organicShare !== undefined) {
    tool.metrics.organicShare = round1(organicShare);
    const ov = pctOf(visits, organicShare);
    if (ov !== undefined) tool.metrics.organicVisits = ov;
    mark("metrics.organicShare", "vortex_base", opts.period);
  }

  /*
   * 所属国家：`country` 是 vortex 的顶层单值字段，很多站只给
   * `website_traffic_by_country` 数组而不给单值 —— 只看 country 会让
   * 「所属国家」这一格在数据齐全的情况下也恒为空。数组里占比最高的那项
   * 就是同一个语义，作为回退源。
   */
  const geoRaw = arr<{ country?: string; countryName?: string; share?: number }>("traffic_by_country");
  /*
   * 按占比降序：vortex 原生数组是降序，但备选源（lergassy）不保证顺序。
   * 不排序时 `geo[0]` 可能是任意一个国家 —— 上面注释写的是「占比最高的一项」，
   * 实际取的是「数组第一项」，两者不一致就会让「所属国家」这一格错配。
   */
  const geo = geoRaw ? [...geoRaw].sort((a, b) => (b.share ?? 0) - (a.share ?? 0)) : undefined;
  const country = str("country") ?? geo?.[0]?.country;
  if (country) {
    tool.metrics.country = country.toUpperCase();
    const name = geo?.find((g) => (g.country ?? "").toUpperCase() === country.toUpperCase())?.countryName;
    if (name) tool.metrics.countryName = name;
    mark("metrics.country", "vortex_base", opts.period);
  }

  /*
   * 快照月份取「最后一个真有数的月份」，不是采集月（opts.period）。
   *
   * vortex 的数据滞后一个月：12 月采到的是 11 月的数。直接写 period 会出现
   * 「数字是 11 月的、标签写着 2026-12」的错配 —— Pexo 那次就是（数值 10 月、
   * 标签 11 月），页面与采集结果对不上，排查时还会误判成数据源只到某个月。
   */
  const histForMonth =
    opts.history ?? arr<{ month: string; visits: number; collected?: boolean }>("monthly_visits_history") ?? [];
  const dataMonth = histForMonth
    .filter((m) => m.collected !== false && typeof m.visits === "number" && m.visits > 0)
    .map((m) => m.month)
    .filter((m): m is string => typeof m === "string" && /^\d{4}-\d{2}$/.test(m))
    .sort()
    .pop();
  const snapshotMonth = dataMonth ?? opts.period;

  /*
   * 01 的 8 指标读的是 trafficMetrics，不是 metrics —— 两套字段一直并存，
   * 只写一套会让「概览卡有数、产品表现卡空着」。这里同步写，保持同一份来源。
   */
  if (visits !== undefined) {
    tool.trafficMetrics = {
      ...(tool.trafficMetrics ?? {}),
      monthlyVisits: visits,
      ...(mom !== undefined ? { monthlyVisitsGrowth: round1(mom) } : {}),
      ...(organicShare !== undefined && pctOf(visits, organicShare) !== undefined
        ? { organicSearchVisits: pctOf(visits, organicShare)! }
        : {}),
      ...(pctOf(visits, sharePct(num("direct_traffic"))) !== undefined
        ? { directVisits: pctOf(visits, sharePct(num("direct_traffic")))! }
        : {}),
      ...(pctOf(visits, sharePct(num("referral_traffic"))) !== undefined
        ? { referralVisits: pctOf(visits, sharePct(num("referral_traffic")))! }
        : {}),
      ...(pctOf(visits, sharePct(num("social_traffic"))) !== undefined
        ? { socialVisits: pctOf(visits, sharePct(num("social_traffic")))! }
        : {}),
      ...(num("time_on_site") !== undefined ? { avgVisitDurationSec: Math.round(num("time_on_site")!) } : {}),
      // 月浏览量：vortex 不给这个字段，用「访问量 × 页均访问」推算 ——
      // trafficMetrics 里定义了却没有生产者，页面就会显示「—」。
      ...(num("pages_per_visit") !== undefined
        ? { monthlyPageviews: Math.round(visits * num("pages_per_visit")!) }
        : {}),
      ...(snapshotMonth ? { snapshotMonth } : {}),
      /*
       * 来源标注跟着这段数据走。
       *
       * 上面是 spread 旧值的，所以上一版若被 lergassy 兜底写过，actor 会原样残留 ——
       * Pexo 就是这样：数据明明来自 vortex_base（含 10 月），actor 却还写着 lergassy，
       * 排查时很容易得出「这个源只到 9 月」的错误结论。
       */
      actor: "vortex_data/similarweb-scraper",
    };
    mark("trafficMetrics", "vortex_base", opts.period);
  }

  // 注册时间只补空：人工校正过的值比 WHOIS 可靠
  const registeredAt = str("domain_registered_at");
  if (registeredAt) {
    if (tool.metrics.registeredAt) skipped.push("metrics.registeredAt");
    else {
      tool.metrics.registeredAt = registeredAt.slice(0, 10);
      mark("metrics.registeredAt", "whois");
    }
  }

  /* ------------------------------- 排名 ------------------------------- */
  tool.ranks ??= {};
  const g = num("rank_global");
  const c = num("country_rank");
  const cat = num("category_rank");
  if (g !== undefined) {
    tool.ranks.global = g;
    mark("ranks.global", "vortex_base", opts.period);
  }
  if (c !== undefined) {
    tool.ranks.country = c;
    mark("ranks.country", "vortex_base", opts.period);
  }
  if (cat !== undefined) {
    tool.ranks.category = cat;
    mark("ranks.category", "vortex_base", opts.period);
  }

  /* ------------------------------ 互动指标 ------------------------------ */
  const bounce = num("bounce_rate");
  const ppv = num("pages_per_visit");
  const dur = num("time_on_site");
  if (bounce !== undefined || ppv !== undefined || dur !== undefined) {
    tool.engagement ??= {};
    if (bounce !== undefined) tool.engagement.bounceRate = round1(sharePct(bounce)!);
    if (ppv !== undefined) tool.engagement.pagesPerVisit = round2(ppv);
    if (dur !== undefined) tool.engagement.durationSec = Math.round(dur);
    mark("engagement", "vortex_base", opts.period);
  }

  /* ------------------------------ 渠道结构 ------------------------------ */
  const shares: Partial<Record<ChannelKey, number>> = {};
  for (const [fieldKey, channel] of CHANNEL_MAP) {
    const v = num(fieldKey);
    if (v !== undefined) shares[channel] = sharePct(v)!;
  }
  if (Object.keys(shares).length) {
    tool.channelShares = { ...(tool.channelShares ?? {}), ...shares };
    mark("channelShares", "vortex_base", opts.period);
  }

  /* ------------------------------ 流量趋势 ------------------------------ */
  const hist = histForMonth;
  /*
   * 只有真采到月份时才覆盖 trend。
   *
   * hist 是 traffic_history 补齐到 6 格的结果，缺月是 0 + collected:false；
   * 表里一行都没有时它就是「6 个 0」。这种空壳直接覆盖会抹掉上一次采集的真实曲线
   * （详情页随即变成「暂无历史数据」），所以先看有没有真值：
   *   有真值 —— 以最后一个有数的月份为末格重铺 6 格
   *   没真值 —— 保留原有 trend；连原值都没有时，用当月访问量铺出一条从 0 起量的曲线
   */
  const realMonths = hist
    .filter((m) => m.collected !== false && m.visits > 0)
    .sort((a, b) => a.month.localeCompare(b.month));
  if (realMonths.length) {
    const byMonth = new Map(realMonths.map((m) => [m.month, m.visits]));
    tool.trend = trailingTrend(byMonth, realMonths[realMonths.length - 1].month, organicShare);
    mark("trend", "traffic_history", opts.period);
  } else if (!tool.trend?.some((p) => (p.total ?? 0) > 0) && visits !== undefined && opts.period) {
    // 历史表还没攒到数据的新站：单月也要占满 6 格，否则图上只有一个孤点
    tool.trend = trailingTrend(new Map([[opts.period, visits]]), opts.period, organicShare);
    mark("trend", "vortex_base（当月单点）", opts.period);
  }

  /* ------------------------------ 地域分布 ------------------------------ */
  if (geo?.length) {
    tool.geoDistribution = geo
      .filter((x): x is { country: string; share: number } =>
        Boolean(x.country) && typeof x.share === "number",
      )
      .map<GeoItem>((x) => ({ country: x.country, share: sharePct(x.share)! }));
    mark("geoDistribution", "vortex_base", opts.period);
  }

  /* ------------------------------ 关键词 ------------------------------ */
  /*
   * `top_keywords` 有两种形态：mapping 写的是**关键词字符串数组**（前台展示用），
   * 而这里以前按 `{keyword, volume, cpc}` 对象数组读 —— 字符串没有 .keyword，
   * filter 恒为假，于是「每站都已付费买到」的 topKeywords 一条都没落进卡片
   * （全池 297 张卡关键词 0 条）。两种形态都认，字符串数组从隔壁的
   * volume / cpc 两张表按关键词回填数值。
   */
  const kwRaw = bag.get("top_keywords");
  const kwRows: { keyword?: string; volume?: number; cpc?: number; value?: number }[] = [];
  if (Array.isArray(kwRaw)) {
    for (const it of kwRaw) {
      if (typeof it === "string") kwRows.push({ keyword: it });
      else if (it && typeof it === "object") kwRows.push(it as { keyword?: string });
    }
  }
  /** `keyword_search_volume` / `keyword_cpc` 都是 [{keyword, ...}]，拼回成一张表 */
  const kwNum = (fieldKey: string, valueKey: string): Map<string, number> => {
    const out = new Map<string, number>();
    for (const r of arr<Record<string, unknown>>(fieldKey) ?? []) {
      const term = typeof r.keyword === "string" ? r.keyword : "";
      const v = r[valueKey];
      if (term && typeof v === "number" && Number.isFinite(v)) out.set(term, v);
    }
    return out;
  };
  const kwVolume = kwNum("keyword_search_volume", "searchVolume");
  const kwCpc = kwNum("keyword_cpc", "cpc");
  const kws = kwRows
    .filter((k): k is { keyword: string } & typeof k => Boolean(k.keyword))
    .map<KeywordItem>((k) => {
      const volume = typeof k.volume === "number" ? k.volume : kwVolume.get(k.keyword);
      const cpc = typeof k.cpc === "number" ? k.cpc : kwCpc.get(k.keyword);
      return {
        term: k.keyword,
        ...(typeof volume === "number" ? { volume } : {}),
        // cpc 在 vortex 里常为 null，不写这个键，前端就不会渲染空列
        ...(typeof cpc === "number" ? { cpc } : {}),
      };
    });
  if (kws.length) {
    tool.keywords = kws;
    mark("keywords", "vortex_base", opts.period);
  }

  /* --------------------------- 搜索与排名（SERP） --------------------------- */
  const ranks = arr<{ keyword: string; position: number | null }>("keyword_rank");
  if (ranks?.length) {
    const titles = new Map(
      (arr<{ keyword: string; title: string | null }>("serp_title") ?? []).map((t) => [t.keyword, t.title]),
    );
    const urls = new Map(
      (arr<{ keyword: string; url: string | null }>("serp_url") ?? []).map((u) => [u.keyword, u.url]),
    );
    const vols = new Map(kws.map((k) => [k.term, k.volume]));

    tool.seoStanding = {
      samples: ranks.map<SerpSample>((r) => ({
        term: r.keyword,
        ...(typeof r.position === "number" ? { position: r.position } : {}),
        ...(titles.get(r.keyword) ? { title: titles.get(r.keyword)! } : {}),
        ...(urls.get(r.keyword) ? { url: urls.get(r.keyword)! } : {}),
        ...(typeof vols.get(r.keyword) === "number" ? { volume: vols.get(r.keyword)! } : {}),
      })),
      /*
       * 不能用 `?? 0` 兜底：那会把「没采到统计字段」显示成「一个词都没进前 10」，
       * 页面就变成一条假的 SEO 结论。没有统计字段时用采样排名就地算。
       */
      top10:
        num("top10_count") ??
        ranks.filter((r) => typeof r.position === "number" && r.position <= 10).length,
      top20:
        num("top20_count") ??
        ranks.filter((r) => typeof r.position === "number" && r.position <= 20).length,
      sampledAt: at,
    };
    mark("seoStanding", "serp");
  }

  /* ------------------------------ AI 引荐 ------------------------------ */
  /*
   * `gen_ai_traffic` 是占比，`ai_traffic_visits` 是绝对量。vortex 有时只给
   * 后者（或只给前者），只读占比会让整块 AI 引荐在数据存在时也不显示。
   * 两者互为回退：缺占比就用访问量 ÷ 总访问量反算。
   */
  const aiShare = sharePct(num("gen_ai_traffic"));
  const aiVisitCount = num("ai_traffic_visits");
  const aiShareResolved =
    aiShare ?? (aiVisitCount !== undefined && visits ? round2((aiVisitCount / visits) * 100) : undefined);
  if (aiShareResolved !== undefined) {
    const ai: AiTraffic = { share: round2(aiShareResolved) };
    // 绝对量为 0 时用占比反推：0 是「没采到」而不是「真的 0 次访问」
    const aiVisits = aiVisitCount || pctOf(visits, aiShareResolved);
    if (aiVisits !== undefined) ai.visits = aiVisits;
    const chatgpt = sharePct(num("ai_chatgpt_share"));
    const claude = sharePct(num("ai_claude_share"));
    const gemini = sharePct(num("ai_gemini_share"));
    const perplexity = sharePct(num("ai_perplexity_share"));
    if (chatgpt !== undefined) ai.chatgpt = round2(chatgpt);
    if (claude !== undefined) ai.claude = round2(claude);
    if (gemini !== undefined) ai.gemini = round2(gemini);
    if (perplexity !== undefined) ai.perplexity = round2(perplexity);
    tool.aiTraffic = ai;
    mark("aiTraffic", "vortex_base", opts.period);
  }

  /* ------------------------------ 上线时间 ------------------------------ */
  const launchedAt = str("launch_date");
  const confidence = str("launch_confidence");
  if (launchedAt) {
    /*
     * 旧值的可信度决定了要不要覆盖。
     *
     * 有 launchedAtBasis 的值 = 已经过推算或清洗（流量月 / 注册月 / 可用快照），
     * 不能拿这一轮的结果覆盖；没有 basis 的是历史遗留 —— PH 发帖日、GitHub 建仓、
     * 采集当天，全都是「第一次被看见」的时间，比真实上线晚，正是「9 月有流量、
     * 页面写 11 月上线」的源头，必须让多来源推算覆盖掉。
     */
    const keepExisting = !!tool.launchedAt && !!tool.launchedAtBasis;
    if (keepExisting) skipped.push("launchedAt");
    else {
      tool.launchedAt = launchedAt.slice(0, 10);
      mark("launchedAt", "多来源推算");
    }
  }
  if (confidence === "高" || confidence === "中" || confidence === "低") {
    tool.launchConfidence = confidence;
    mark("launchConfidence", "多来源推算");
  }

  /* ------------------------------ 功能特性 ------------------------------ */
  /*
   * 官网抓到的功能词是事实数据，Hero 的标签区却只认 LLM 写的 featureTags。
   * LLM 没跑或没产出时这块就是空的，所以这里只补空、不覆盖 ——
   * 解读字段的优先级仍然是 LLM 更高。
   */
  const features = arr<string>("features");
  if (features?.length && !tool.featureTags?.length) {
    const tags = features.filter((f) => typeof f === "string" && f.trim()).slice(0, 8);
    if (tags.length) {
      tool.featureTags = tags;
      mark("featureTags", "官网功能词");
    }
  }

  /* ------------------------------ 竞品 / 定价 ------------------------------ */
  const pricingModel = str("pricing_model");
  if (pricingModel && !tool.pricingModel) {
    const normalized = pricingModel.toLowerCase();
    if (normalized === "free" || normalized === "freemium" || normalized === "paid") {
      tool.pricingModel = normalized as PricingModel;
      mark("pricingModel", "官网定价页");
    }
  }

  /*
   * 定价套餐：采集侧（fields.ts product 组）已经解析出 starting_price / currency /
   * has_free_trial，但这里过去只写 pricingModel，`tool.pricing` 一直是空的。
   * 结果是 fieldGaps 常年报「缺定价」——一边采到了、一边判缺失，前后对不上。
   */
  if (!tool.pricing?.length) {
    const startPrice = num("starting_price");
    if (startPrice !== undefined && startPrice > 0) {
      const cur = str("currency") ?? "";
      const plans: PricePlan[] = [];
      if (bool("has_free_trial") === true) plans.push({ plan: "免费试用", price: "0", desc: "限时免费体验" });
      else if (bool("has_free_plan") === true) plans.push({ plan: "免费版", price: "0" });
      plans.push({ plan: "起步套餐", price: `${startPrice}${cur ? ` ${cur}` : ""} / 月起` });
      tool.pricing = plans;
      mark("pricing", "官网定价页");
    }
  }

  const stars = num("github_stars");
  if (stars !== undefined && tool.githubStars == null) {
    tool.githubStars = stars;
    mark("githubStars", "github");
  }

  tool.sources = sources;
  return { written: [...new Set(written)], skipped };
}