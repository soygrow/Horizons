/**
 * 收入信号模型 revenue-v1（见 docs/20-AI工具收入榜单方案.md）
 *
 * 构建期产物与评估脚本共用这一份实现，避免两套口径。
 * 约束：纯函数、无模块级状态、不读时钟；同输入必须同输出。
 */
import type { AITool } from "@horizons/shared";

export const REVENUE_MODEL_VERSION = "revenue-v2";

/* ------------------------------- 信号标尺 ------------------------------- */

/**
 * v1 用 200·log10(R/$1000) 压成 0–1000 的指数，两个后果都不好：
 *
 *   1. 上下都封死。低于 $1k/月 的站和零收入一样都是 0 分；而 $10M/月 的站
 *      也只有 800 分，读者看不出「头部差了 100 倍」这件事。
 *   2. 指数是个无单位的评分，跟收入量级没有直觉对应，只能靠脚注解释。
 *
 * v2 直接让信号 = 估算月收入（USD/月），只做 3 位有效数字取整：
 * 既保持单调（收入大 → 信号大）、无上下限，又不会假装精确到个位
 * （模型没有这个精度，$12,432 与 $12,400 是同一条曲线上的同一个结论）。
 */
export const SIGNAL_DIGITS = 3;
/** 增长指数仍压到 0–1000：它是纯相对量，没有量级含义 */
export const INDEX_MIN = 0;
export const INDEX_MAX = 1_000;
export const GROWTH_MID = 500;
/** 规模权重半饱和点（USD/月） */
export const SCALE_HALF_SATURATION = 20_000;
/** 小站增长的话语权下限 */
export const SMALL_SITE_FLOOR = 0.35;
export const GROWTH_TANH_SCALE = 0.9;
/** 3 个月对数增长截断（≈ −70% ~ +230%） */
export const GROWTH_CLIP = 1.2;
/** 单月超过该倍数视为采集断点 */
export const BREAK_RATIO = 5;
/**
 * 增长榜规模准入：估算月收入 ≥ $5,000。
 *
 * 直接比收入而不是比信号：v2 的信号就是收入的取整，两者等价，
 * 但写收入能让人一眼看出这条线卡在哪。低于这条线时，单月流量的正常抖动
 * 就能造出 ±300% 的「增长」，那不是增长，是采样噪声。
 */
export const GROWTH_ENTRY_REVENUE = 5_000;
export const HISTORY_MONTHS = 3;

/**
 * 锚点覆盖区间：只用来判定「这个信号是算出来的还是推出来的」，
 * 不参与信号计算。β=0.5 在区间内外都是同一条曲线——信号只需单调可比，
 * 不需要按美元真值去掰弯它。
 */
export interface CoverageRange {
  visitsMin: number;
  visitsMax: number;
}

/** 可信度二态：锚点覆盖线内 / 外推。外推照样有信号，只是不能当精确值 */
export type CoverageLevel = "confident" | "extrapolated";

/* --------------------------- 结构参数（v1 拟合） --------------------------- */

/**
 * 流量弹性 β：收入 ∝ V^β，β<1 表示流量边际递减（每访问收入随规模下降）。
 * lnR ~ lnV 回归得到 0.44，剔除两个 API 极值锚点后为 0.61；
 * 留一法下 β 取 0.4~0.7 时排序一致性几乎不变（ρ 0.48~0.51），说明 β 不可精确辨识，
 * 取中值 0.5。β<1 的机制：大站里低意图与免费用户占比更高，
 * 且成熟产品收入来自存量订阅，不随当月新增访问线性变化。
 */
export const VOLUME_BETA = 0.5;
/**
 * 变现强度阻尼：价格、转化、地域、用量合成乘性因子后的指数。
 *
 * 理论值为 1，实测值约为 0：控制流量后 lnπ 的边际系数是 −0.09（方向与理论相反，
 * 判定为锚点抽样偏差而非真实弹性）。阻尼扫描结果（见 eval 报告 E7）：
 *   0 → LOO ρ 0.44~0.49，0.15 → 0.51（最优），0.25 → 0.50，0.5 → 0.31（明显有害）
 * 取 0.15：保留「贵的产品每访问更值钱」的方向，但不让未经验证的因子主导排序。
 */
export const MONETIZATION_DAMPING = 0.15;
/** 流量参考点：1,000,000 访问/月 */
export const VOLUME_REF = 1_000_000;
export const PRICE_REF = 25;
export const CONVERSION_REF = 0.014;
export const GEO_REF = 0.75;

/* ------------------------------- 先验参数 ------------------------------- */

/** 访问 → 付费（每月） */
export const CONVERSION_PRIOR: Record<string, number> = {
  "AI Chat": 0.008,
  "Image Gen": 0.012,
  Video: 0.01,
  "Voice & Audio": 0.014,
  Writing: 0.014,
  Coding: 0.022,
  Automation: 0.016,
  Productivity: 0.016,
  Marketing: 0.014,
  "Data & Analytics": 0.012,
  Other: 0.01,
};

/** 订阅价先验（USD/月） */
export const PRICE_PRIOR: Record<string, number> = {
  "AI Chat": 20,
  "Image Gen": 19,
  Video: 25,
  "Voice & Audio": 24,
  Writing: 20,
  Coding: 29,
  Automation: 39,
  Productivity: 25,
  Marketing: 39,
  "Data & Analytics": 49,
  Other: 25,
};

/** 地域购买力系数（定价折扣 + 支付能力的合成近似，不做完整 PPP） */
const GEO_WEIGHT: Record<string, number> = {
  US: 1, CA: 0.95, GB: 0.95, AU: 0.9, NZ: 0.9,
  DE: 0.85, FR: 0.85, NL: 0.85, SE: 0.85, NO: 0.85, DK: 0.85, FI: 0.85,
  CH: 0.85, AT: 0.85, BE: 0.85, IE: 0.85, IL: 0.85, JP: 0.85,
  KR: 0.8, SG: 0.8, HK: 0.8, TW: 0.8, AE: 0.75,
  ES: 0.7, IT: 0.7, PT: 0.7, PL: 0.6, CZ: 0.6, GR: 0.55,
  MY: 0.5, RU: 0.45, TR: 0.45, BR: 0.45, MX: 0.45,
  AR: 0.4, ZA: 0.4, TH: 0.4, CN: 0.4,
  IN: 0.3, ID: 0.3, VN: 0.3, PH: 0.3, UA: 0.3,
  PK: 0.25, NG: 0.25, EG: 0.25, BD: 0.25,
};
const GEO_FALLBACK = 0.45;
/** 地域缺失时的中立系数 */
const GEO_NEUTRAL = 0.6;

/* ------------------------------- 工具函数 ------------------------------- */

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/* ------------------------------- 价格解析 ------------------------------- */

const ENTERPRISE_RE = /contact|custom|enterprise|talk\s*to|sales|联系|定制|私有|面议/i;
/** 充值包/额度包：可带出用量加成，但不能充当订阅价 */
const USAGE_PACK_RE = /credit|credits|token|per\s*1m|top[\s-]?up|prepaid|积分|额度|充值|条数/i;
const YEARLY_RE = /\/\s*(yr|year|年)|annual|per\s*year|每年/i;

export interface PriceParsed {
  price: number;
  source: "parsed" | "prior";
  /** 是否存在付费档（含「联系销售」企业档） */
  paidPlan: boolean;
  usagePacks: boolean;
  samples: number[];
  enterprise: boolean;
}

const planText = (p: { plan?: string; price?: string; desc?: string }) =>
  `${p.plan ?? ""} ${p.price ?? ""} ${p.desc ?? ""}`;

/**
 * 从 "US$19/mo"、"19美元/月"、"$96/年" 取数值；按年计价折算成月。
 *
 * 必须锚定货币符号或货币单位：套餐名里普遍带序号（"方案 1 $150"），
 * 早期版本用可选 `\$?` 会先匹配到「方案 1」的 1，把全部价格解析成个位数。
 */
const AMOUNT = String.raw`(\d{1,6}(?:[.,]\d{1,2})?)`;
const PRICE_RE = new RegExp(String.raw`(?:US)?\$\s*${AMOUNT}|${AMOUNT}\s*(?:美元|元|USD|usd|刀)`);
const BARE_PRICE_RE = new RegExp(String.raw`^\s*${AMOUNT}\s*$`);

function planAmount(priceText: string, context: string): number | null {
  const text = `${priceText} ${context}`;
  const m = PRICE_RE.exec(priceText) ?? BARE_PRICE_RE.exec(priceText);
  const token = m?.[1] ?? m?.[2];
  if (!token) return null;
  const raw = Number(token.replace(/,/g, ""));
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return YEARLY_RE.test(text) ? raw / 12 : raw;
}

export function parsePrice(tool: AITool, cat: string): PriceParsed {
  const samples: number[] = [];
  let paidPlan = false;
  let usagePacks = false;
  let enterprise = false;

  for (const p of tool.pricing ?? []) {
    const text = planText(p);
    if (ENTERPRISE_RE.test(text)) {
      enterprise = true;
      paidPlan = true;
      continue;
    }
    const isUsage = USAGE_PACK_RE.test(text);
    const amount = planAmount(p.price ?? "", text);
    if (amount === null) continue;
    paidPlan = true;
    if (isUsage) {
      usagePacks = true;
      continue;
    }
    // 月付订阅价有效区间 $3 ~ $500
    if (amount >= 3 && amount <= 500) samples.push(amount);
  }

  if (samples.length > 0) {
    return { price: median(samples), source: "parsed", paidPlan, usagePacks, samples, enterprise };
  }
  return {
    price: PRICE_PRIOR[cat] ?? PRICE_PRIOR.Other,
    source: "prior",
    paidPlan,
    usagePacks,
    samples,
    enterprise,
  };
}

/* ------------------------------- 地域系数 ------------------------------- */

export interface GeoFactor {
  g: number;
  /** 已知国家占比合计（0~1） */
  coverage: number;
}

export function geoFactor(tool: AITool): GeoFactor {
  const items = tool.geoDistribution ?? [];
  const rawSum = items.reduce((s, i) => s + (Number.isFinite(i.share) ? i.share : 0), 0);
  if (items.length === 0 || rawSum <= 0) return { g: GEO_NEUTRAL, coverage: 0 };

  // 占比有两种历史口径（0~1 小数 / 0~100 百分数），按整份数据总和判断
  const scale = rawSum <= 1.2 ? 1 : 100;
  let weighted = 0;
  let known = 0;
  for (const item of items) {
    if (!Number.isFinite(item.share) || item.share <= 0) continue;
    const share = item.share / scale;
    const w = GEO_WEIGHT[String(item.country ?? "").toUpperCase()];
    weighted += share * (w ?? GEO_FALLBACK);
    if (w !== undefined) known += share;
  }
  const total = rawSum / scale;
  return {
    g: clamp(total > 0 ? weighted / total : GEO_NEUTRAL, 0.15, 1.2),
    coverage: clamp(known, 0, 1),
  };
}

/* ------------------------------- 收入估算 ------------------------------- */

export interface RevenueInputs {
  visits: number;
  price: number;
  priceSource: PriceParsed["source"];
  conversion: number;
  geo: number;
  geoCoverage: number;
  usage: number;
  kappa: number;
  /** 全局水平标定（锚点拟合），默认 1 */
  level: number;
  class: RevenueClass;
  paidPlan: boolean;
  usagePacks: boolean;
  enterprise: boolean;
}

export interface RevenueEstimate {
  /** 内部量纲 USD/月，只用于计算与离线评估 */
  revenue: number;
  inputs: RevenueInputs;
}

const API_HINT_RE = /api|sdk|developer|基础设施|推理|inference/i;

export type RevenueClass = "consumer" | "b2b" | "dev-api";

/**
 * 变现模式分组。
 * 品类不是好的校准维度（组内 per-visit 离散度 15–56 倍），变现模式才是。
 */
export function revenueClassOf(tool: AITool, parsed: PriceParsed): RevenueClass {
  const text = `${tool.segmentLabel ?? ""} ${tool.description ?? ""} ${(tool.tags ?? []).join(" ")}`;
  if (parsed.usagePacks || API_HINT_RE.test(text)) return "dev-api";
  if (parsed.enterprise) return "b2b";
  return "consumer";
}

export function usageBoost(tool: AITool, parsed: PriceParsed): number {
  const text = `${tool.segmentLabel ?? ""} ${tool.description ?? ""} ${(tool.tags ?? []).join(" ")}`;
  const isApiProduct = API_HINT_RE.test(text);
  if (parsed.usagePacks && isApiProduct) return 0.45;
  if (parsed.usagePacks || isApiProduct) return 0.35;
  return 0;
}

/**
 * 未标定的单位收入（level=1、κ=1）：
 *
 *   R_unit = (V / 1e6)^β × [ (π/25) · (c/0.014) · (g/0.75) · (1+u) ]^0.5
 *
 * 结构含义：规模项走幂律，变现项乘性合成后阻尼，绝对水平由锚点标定的 level 决定。
 */
export function unitRevenue(
  tool: AITool,
  visits: number,
  cat = tool.categories?.[0] ?? "Other",
  beta = VOLUME_BETA,
  damping = MONETIZATION_DAMPING,
): number {
  const parsed = parsePrice(tool, cat);
  const geo = geoFactor(tool);
  const conversion = CONVERSION_PRIOR[cat] ?? CONVERSION_PRIOR.Other;
  const usage = usageBoost(tool, parsed);
  const volume = (visits / VOLUME_REF) ** beta;
  if (damping === 0) return volume;
  const monetization =
    (parsed.price / PRICE_REF) * (conversion / CONVERSION_REF) * (geo.g / GEO_REF) * (1 + usage);
  return volume * Math.max(monetization, 0.01) ** damping;
}

export function estimateRevenue(
  tool: AITool,
  visits: number,
  kappa = 1,
  cat = tool.categories?.[0] ?? "Other",
  level = 1,
  beta = VOLUME_BETA,
  damping = MONETIZATION_DAMPING,
): RevenueEstimate {
  const parsed = parsePrice(tool, cat);
  const geo = geoFactor(tool);
  const conversion = CONVERSION_PRIOR[cat] ?? CONVERSION_PRIOR.Other;
  const usage = usageBoost(tool, parsed);
  const unit = visits > 0 ? unitRevenue(tool, visits, cat, beta, damping) : 0;
  return {
    revenue: unit * level * kappa,
    inputs: {
      visits,
      price: parsed.price,
      priceSource: parsed.source,
      conversion,
      geo: geo.g,
      geoCoverage: geo.coverage,
      usage,
      kappa,
      level,
      class: revenueClassOf(tool, parsed),
      paidPlan: parsed.paidPlan,
      usagePacks: parsed.usagePacks,
      enterprise: parsed.enterprise,
    },
  };
}

/* ------------------------------- 收入指数 ------------------------------- */

/**
 * 估算月收入 → 收入信号。
 *
 * 信号就是收入本身，只取 3 位有效数字：$12,432 → 12,400，
 * $1,243,882 → 1,240,000，0 → 0。不取对数、不封顶：
 * 收入差 10 倍，信号就差 10 倍，读者不需要在脑子里做对换。
 */
export function revenueSignal(revenue: number): number {
  if (!(revenue > 0) || !Number.isFinite(revenue)) return 0;
  const exp = Math.floor(Math.log10(revenue));
  const step = 10 ** Math.max(0, exp - (SIGNAL_DIGITS - 1));
  return Math.round(revenue / step) * step;
}

/** v1 的指数口径，评估脚本仍在引用；新代码一律用 revenueSignal */
export const revenueIndex = revenueSignal;

/** 信号 → 收入量级（USD/月）。v2 下信号即收入，保留给旧调用 */
export function indexToRevenue(signal: number): number {
  return signal;
}

export type RevenueTier = "T1" | "T2" | "T3" | "T4" | "T5";

/**
 * 梯队边界按数量级切，正好每档差 10 倍。
 *
 * 边界值是模型估算的收入量级，不是企业披露的营收：展开展示时
 * 必须带「估算」二字，否则读者会当成财报数字引用。
 */
export const TIER_META: Record<RevenueTier, { min: number; range: string }> = {
  T1: { min: 1_000_000, range: "估算 ≥ $100 万/月" },
  T2: { min: 100_000, range: "估算 $10 万–100 万/月" },
  T3: { min: 10_000, range: "估算 $1 万–10 万/月" },
  T4: { min: 1_000, range: "估算 $1 千–1 万/月" },
  T5: { min: 1, range: "估算 < $1 千/月" },
};

export function revenueTier(signal: number): RevenueTier {
  if (signal >= 1_000_000) return "T1";
  if (signal >= 100_000) return "T2";
  if (signal >= 10_000) return "T3";
  if (signal >= 1_000) return "T4";
  return "T5";
}

/* ------------------------------- 稳健增长 ------------------------------- */

export interface GrowthSeriesPoint {
  date: string;
  total: number;
}

export interface RobustGrowth {
  slope: number | null;
  /** 3 个月对数增长（已截断） */
  a: number | null;
  months: number;
  breaks: number;
  points: GrowthSeriesPoint[];
}

/**
 * 稳健月均对数增长：先剔除采集断点，再在剩余连续段取 Theil–Sen 斜率中位数。
 * 首尾两点差会被单月异常拉爆（库内 8.5% 的工具存在 >5 倍单月跳变）。
 */
export function robustGrowth(tool: AITool): RobustGrowth {
  const all = (tool.trend ?? [])
    .filter((p) => p.collected !== false && Number.isFinite(p.total) && p.total > 0)
    .sort((x, y) => x.date.localeCompare(y.date));
  if (all.length < 2) return { slope: null, a: null, months: all.length, breaks: 0, points: all };

  // 从最近一个月往回走，遇断点断开：只有与当前规模连续的那一段才代表现在的趋势
  const segments: GrowthSeriesPoint[][] = [[all[all.length - 1]]];
  let breaks = 0;
  for (let i = all.length - 2; i >= 0; i -= 1) {
    const ratio = all[i + 1].total / all[i].total;
    if (ratio > BREAK_RATIO || ratio < 1 / BREAK_RATIO) {
      breaks += 1;
      segments.push([]);
      continue;
    }
    segments[segments.length - 1].unshift(all[i]);
  }
  const points = segments[0];
  if (points.length < 2) return { slope: null, a: null, months: points.length, breaks, points };

  const logs = points.map((p) => Math.log(p.total));
  const slopes: number[] = [];
  for (let i = 0; i < logs.length; i += 1) {
    for (let j = i + 1; j < logs.length; j += 1) slopes.push((logs[j] - logs[i]) / (j - i));
  }
  const slope = median(slopes);
  return { slope, a: clamp(3 * slope, -GROWTH_CLIP, GROWTH_CLIP), months: points.length, breaks, points };
}

/**
 * 未压缩的增长分数：稳健对数增长 × 规模权重。
 *
 * 入参必须是**未截断**的增长（3×slope），不是 `a`：库内 22 个工具（9.7%）
 * 的 3 个月增长顶到 GROWTH_CLIP，`a` 相同就等于在饱和区里随机排。
 * 展示用的 GI 仍然吃截断值，保证指数不越界。
 */
export function growthScore(a: number | null, revenue: number): number | null {
  if (a === null || !Number.isFinite(a)) return null;
  const scale = revenue > 0 ? revenue / (revenue + SCALE_HALF_SATURATION) : 0;
  return a * (SMALL_SITE_FLOOR + (1 - SMALL_SITE_FLOOR) * scale);
}

/** 增长指数（展示用）：连续分数 → tanh 压缩到 0–1000 */
export function growthIndex(a: number | null, revenue: number): number | null {
  const weighted = growthScore(a, revenue);
  if (weighted === null) return null;
  return clamp(Math.round(GROWTH_MID + GROWTH_MID * Math.tanh(weighted / GROWTH_TANH_SCALE)), INDEX_MIN, INDEX_MAX);
}

export function growthRate(a: number | null): number | null {
  if (a === null || !Number.isFinite(a)) return null;
  return Math.exp(a) - 1;
}

/* ------------------------------- 收入模式 ------------------------------- */

export type RevenueModelTag = "subscription" | "usage" | "enterprise" | "one_time" | "free";
const ONE_TIME_RE = /lifetime|one[\s-]?time|买断/i;

export function revenueModels(tool: AITool, parsed: PriceParsed): RevenueModelTag[] {
  const tags: RevenueModelTag[] = [];
  if (parsed.samples.length > 0) tags.push("subscription");
  if (parsed.usagePacks) tags.push("usage");
  if (parsed.enterprise) tags.push("enterprise");
  if (ONE_TIME_RE.test((tool.pricing ?? []).map(planText).join(" "))) tags.push("one_time");
  if (tags.length === 0) tags.push("free");
  return tags;
}

/* ------------------------------- 可信度 ------------------------------- */

export interface ConfidenceInput {
  hasVisits: boolean;
  priceParsed: boolean;
  geoCoverage: number;
  hasPaidPlan: boolean;
  months: number;
  breaks: number;
}

export interface ConfidenceResult {
  completeness: number;
  level: "high" | "medium" | "low";
}

/** 完整度只用于分级，不作为收入加分项 */
export function confidenceOf(i: ConfidenceInput): ConfidenceResult {
  let completeness = 0;
  if (i.hasVisits) completeness += 0.3;
  if (i.priceParsed) completeness += 0.25;
  completeness += 0.2 * clamp(i.geoCoverage / 0.8, 0, 1);
  if (i.hasPaidPlan) completeness += 0.15;
  completeness += 0.1 * clamp(i.months / 3, 0, 1);
  completeness = Math.round(completeness * 100) / 100;

  let level: ConfidenceResult["level"] =
    completeness >= 0.85 && i.priceParsed && i.breaks === 0
      ? "high"
      : completeness >= 0.6
        ? "medium"
        : "low";
  if (!i.priceParsed && i.geoCoverage === 0 && level === "high") level = "medium";
  return { completeness, level };
}

/* ------------------------------- 完整画像 ------------------------------- */

export interface RevenueHistoryPoint {
  /** YYYY-MM */
  asOf: string;
  ri: number;
  visits: number;
}

export interface RevenueProfile {
  domain: string;
  version: string;
  ri: number;
  gi: number | null;
  /** 3 个月增长（−0.7 ~ +2.3） */
  r3: number | null;
  /** 连续增长分数（未 tanh 压缩），排序用；不进页面 */
  gs: number | null;
  tier: RevenueTier;
  tierRange: string;
  /** 内部量纲，不进页面 */
  revenue: number;
  inputs: RevenueInputs;
  confidence: ConfidenceResult;
  models: RevenueModelTag[];
  months: number;
  breaks: number;
  history: RevenueHistoryPoint[];
  eligible: { scale: boolean; growth: boolean; reasons: string[] };
  /** 是否有可见的变现路径（付费计划/额度包/企业版）。false 时信号恒为 0 */
  monetized: boolean;
  /** 可信度二态：confident 覆盖线内 / extrapolated 外推 */
  coverage: CoverageLevel;
  /** 便捷布尔：非 confident 即不可当作精确值展示 */
  extrapolated: boolean;
}

export interface ProfileOptions {
  /** 变现模式校准因子 */
  kappa?: number;
  /** 全局水平标定 */
  level?: number;
  /** 人工维护的非 AI 原生名单 */
  excluded?: boolean;
  /** 锚点覆盖区间；提供后区间外标记为外推 */
  range?: CoverageRange;
}

/**
 * 单个工具的收入画像。不做排序或归一化：信号只由本工具自身与全局常量决定。
 *
 * 库里每个工具都要有一个信号，包括没流量、没付费入口的——它们就是 0。
 * 「这个站是 0」和「这个站没被收录」在读者眼里是两件事，前者本身是结论。
 */
export function revenueProfile(tool: AITool, options: ProfileOptions = {}): RevenueProfile | null {
  if (!tool.domain) return null;
  const visits = tool.trafficMetrics?.monthlyVisits ?? tool.metrics?.monthlyVisits ?? 0;

  const cat = tool.categories?.[0] ?? "Other";
  const kappa = options.kappa ?? 1;
  const level = options.level ?? 1;
  const estimate = estimateRevenue(tool, visits, kappa, cat, level);

  // 没有付费入口（订阅/额度包/企业版都没有）= 公开信息里看不到变现路径。
  // 这时收入趋近 0，信号就该是 0——而不是拿品类先验价顶上去给一个中间值。
  const monetized = estimate.inputs.paidPlan;
  const ri = monetized ? revenueSignal(estimate.revenue) : 0;

  // 二态判定：区间外是外推。外推不拦进榜——信号只要单调可比就成立。
  // 没有流量的站不做外推判定：0 就是 0，这是观测结果，不是推断。
  const coverage: CoverageLevel =
    visits <= 0 || !options.range || (visits >= options.range.visitsMin && visits <= options.range.visitsMax)
      ? "confident"
      : "extrapolated";
  const growth = robustGrowth(tool);
  const gi = growth.months >= 3 ? growthIndex(growth.a, estimate.revenue) : null;
  // 排序分数用未截断斜率：截断值在顶端会并列，GI 又取了整
  const gs =
    growth.months >= 3 && growth.slope !== null ? growthScore(3 * growth.slope, estimate.revenue) : null;
  const confidence = confidenceOf({
    hasVisits: visits > 0,
    priceParsed: estimate.inputs.priceSource === "parsed",
    geoCoverage: estimate.inputs.geoCoverage,
    hasPaidPlan: estimate.inputs.paidPlan,
    months: growth.months,
    breaks: growth.breaks,
  });

  // 历史信号：定价与地域按当期口径固定 → 曲线由流量驱动
  const history: RevenueHistoryPoint[] = (tool.trend ?? [])
    .filter((p) => p.collected !== false && Number.isFinite(p.total) && p.total > 0)
    .sort((x, y) => x.date.localeCompare(y.date))
    .slice(-HISTORY_MONTHS)
    .map((p) => ({
      asOf: p.date,
      ri: monetized ? revenueSignal(estimateRevenue(tool, p.total, kappa, cat, level).revenue) : 0,
      visits: p.total,
    }));

  const reasons: string[] = [];
  if (!estimate.inputs.paidPlan) reasons.push("no-paid-plan");
  if (options.excluded) reasons.push("not-ai-native");

  // 库里每个工具都进规模榜：没有收入的排 0 分那一档，而不是被悄悄删掉。
  // 「没进榜」和「进榜但为 0」对读者是两种信息，前者像是漏采集。
  const scale = !options.excluded;
  const growthEligible =
    scale &&
    estimate.revenue >= GROWTH_ENTRY_REVENUE &&
    gi !== null &&
    growth.months >= 3 &&
    confidence.level !== "low";

  return {
    domain: tool.domain,
    version: REVENUE_MODEL_VERSION,
    ri,
    gi,
    r3: growthRate(growth.a),
    gs,
    tier: revenueTier(ri),
    tierRange: TIER_META[revenueTier(ri)].range,
    revenue: estimate.revenue,
    inputs: estimate.inputs,
    confidence,
    models: revenueModels(tool, parsePrice(tool, cat)),
    months: growth.months,
    breaks: growth.breaks,
    history,
    eligible: { scale, growth: growthEligible, reasons },
    monetized,
    coverage,
    extrapolated: coverage !== "confident",
  };
}

/* ------------------------------- 锚点校准 ------------------------------- */

export interface KappaSample {
  cat: string;
  /** 模型预测月收入 */
  predicted: number;
  /** 公开口径区间（USD/月） */
  low: number;
  high: number;
}

export interface KappaResult {
  kappa: Record<string, number>;
  detail: Record<string, { n: number; delta: number }>;
}

/**
 * 品类校准因子：每个品类只估一个乘性参数。
 *
 * δ = ln(几何中点 / 预测值)，κ = exp(median(δ))，截断 [1/3, 3]。
 * 中位数而非均值：单个把融资额当收入的脏锚点不会毁掉整个品类；
 * 单锚点品类也可用（1 个参数不存在过拟合），无锚点品类 κ=1 回落先验。
 */
export function calibrateKappa(samples: KappaSample[]): KappaResult {
  const byCat = new Map<string, number[]>();
  for (const s of samples) {
    if (!(s.predicted > 0) || !(s.low > 0) || !(s.high >= s.low)) continue;
    const mid = Math.sqrt(s.low * s.high); // 几何中点，对量级更稳
    const arr = byCat.get(s.cat) ?? [];
    arr.push(Math.log(mid / s.predicted));
    byCat.set(s.cat, arr);
  }
  const kappa: Record<string, number> = {};
  const detail: KappaResult["detail"] = {};
  for (const [cat, deltas] of byCat) {
    const delta = median(deltas);
    kappa[cat] = clamp(Math.exp(delta), 1 / 3, 3);
    detail[cat] = { n: deltas.length, delta };
  }
  return { kappa, detail };
}

/* ------------------------------- 标定入口 ------------------------------- */

export interface AnchorSpec {
  domain: string;
  /** 真实月收入区间（USD） */
  low: number;
  high: number;
}

export interface Calibration {
  /** 全局水平：使锚点中位误差归零的常数 */
  level: number;
  kappa: Record<string, number>;
  detail: {
    level: { n: number; p10: number; p90: number };
    byClass: Record<string, { n: number; delta: number }>;
  };
  /**
   * 锚点覆盖的区间。超出这个范围的预测是外推：
   * β<1 会让小站在外推时被系统性抬高（20k 访问按 V^0.5 抬 7 倍），
   * 所以区间外的预测必须降可信度，而不是假装精确。
   */
  range: { visitsMin: number; visitsMax: number; revenueMin: number; revenueMax: number };
}

/**
 * 两段式标定：
 * 1) level —— 所有锚点的 ln(真实/单位收入) 中位数，把模型抬到正确量级；
 * 2) κ_class —— 残差按变现模式取中位数，修正 dev-api / b2b 的系统性偏差。
 * 只有 1 + 3 个参数，21 个锚点也不会过拟合。
 */
export function buildCalibration(
  anchors: AnchorSpec[],
  toolOf: (domain: string) => AITool | undefined,
  opts: { beta?: number; damping?: number } = {},
): Calibration {
  const beta = opts.beta ?? VOLUME_BETA;
  const damping = opts.damping ?? MONETIZATION_DAMPING;
  const ratios: number[] = [];
  const samples: KappaSample[] = [];
  const visitList: number[] = [];
  const revenueList: number[] = [];

  for (const a of anchors) {
    const tool = toolOf(a.domain);
    if (!tool) continue;
    const visits = tool.trafficMetrics?.monthlyVisits ?? 0;
    if (!(visits > 0) || !(a.low > 0) || !(a.high >= a.low)) continue;
    const unit = unitRevenue(tool, visits, undefined, beta, damping);
    if (!(unit > 0)) continue;
    const mid = Math.sqrt(a.low * a.high);
    ratios.push(Math.log(mid / unit));
    visitList.push(visits);
    revenueList.push(mid);
    samples.push({
      cat: revenueClassOf(tool, parsePrice(tool, tool.categories?.[0] ?? "Other")),
      predicted: unit,
      low: a.low,
      high: a.high,
    });
  }

  const level = clamp(Math.exp(median(ratios)), 1e-6, 1e12);
  const sorted = [...ratios].sort((x, y) => x - y);
  const q = (p: number) => sorted[Math.floor(p * (sorted.length - 1))] ?? 0;
  const { kappa, detail } = calibrateKappa(samples.map((s) => ({ ...s, predicted: s.predicted * level })));

  return {
    level,
    kappa,
    detail: { level: { n: ratios.length, p10: q(0.1), p90: q(0.9) }, byClass: detail },
    range: {
      visitsMin: Math.min(...visitList, Number.POSITIVE_INFINITY),
      visitsMax: Math.max(...visitList, 0),
      revenueMin: Math.min(...revenueList, Number.POSITIVE_INFINITY),
      revenueMax: Math.max(...revenueList, 0),
    },
  };
}