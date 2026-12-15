import type { OppSourceType } from "./types";

/**
 * 默认参数（附录 E）。**所有数值都是初始值**，只能由试运行复盘修改；
 * 改任何一项都必须写进复盘记录，不能"顺手调"。
 */
export const OPP_PARAMS = {
  /** V 四维权重（7.2）：F 已退出，此处不得再出现 feasible */
  V_WEIGHTS: { demand: 0.3, gap: 0.25, monetize: 0.25, timing: 0.2 },
  /** G 三子维（7.3）：用户 0.35 / 流程 0.40 / 供给 0.25（用户只占 1/3） */
  G_WEIGHTS: { user: 0.35, flow: 0.4, biz: 0.25 },
  /** T 的窗口权重（7.4） */
  T_WINDOW: { inside: 1, outside: 0.7 },
  /** E 五因子（7.6.2） */
  E_FACTORS: { source: 0.3, saturation: 0.25, relevance: 0.25, freshness: 0.1, completeness: 0.1 },
  /** E 门槛（7.6.4） */
  E_MIN: 60,
  /** E 聚合：0.6×最弱 + 0.4×均值 */
  E_AGG: { worst: 0.6, mean: 0.4 },
  /** 任一主张 Ek < 40 → E 封顶 60 */
  E_ANY_BELOW: { threshold: 40, cap: 60 },
  /** 单一来源 → Ek × 0.5 */
  E_SINGLE_ORIGIN_FACTOR: 0.5,
  /** C1/C2 三个独立性维度全部单一 → 封顶 50 */
  E_SINGLE_DIMENSION_CAP: 50,
  /** C3 仅定价页（无行为证据）→ 封顶 60 */
  E_PRICING_ONLY_CAP: 60,
  /** M 限顶（7.2.3） */
  M_CAP: { "①": 55, "①②": 75, "①②③": 100, none: 0 } as Record<string, number>,
  /** 免费替代命中后的乘数 */
  M_FREE_ALT: { free_sufficient: 0.6, oss_selfhost: 0.7, freemium_saturated: 0.5 },
  /** 支付渠道未验证 → ×0.85 */
  M_UNVERIFIED_PAYMENT: 0.85,
  /** F 工期分档（7.5.1） */
  F_WEEKS: { A: 2, B: 12 },
  /** C 档例外两条量化线 */
  C_EXCEPTION: { priceUsdYear: 200, oneOffUsd: 500 },
  /** G0 语义重合阈值（6.2）：≥ 进入即通过；0.5–0.75 灰区需 LLM 二分类 */
  G0_PASS: 0.75,
  /** G2 复述判定：与任一榜 top-10 的关键词重叠 ≥ 此值即视为"可直接读出" */
  G2_OVERLAP: 0.6,
  /** 探索型伪高频测试：低频 + 客单价 < 100 USD → 淘汰 */
  PSEUDO_HIGH_FREQ: { priceUsd: 100 },
  /** 通道 A 去重（7.7.3） */
  SIM_MIN: 0.3,
  SIM_WEIGHTS: { category: 0.4, audience: 0.3, entryPoint: 0.2, pricing: 0.1 },
  SIM_WINDOW_WEEKS: 8,
  /** 通道 A 均衡分惩罚系数 λ */
  LAMBDA: 0.5,
  /** 每期配额（9.1）：A ≤ 3 + 技术驱动 1 + 探索 1，总数上限 5，不设下限 */
  QUOTA: { total: 5, channelA: 3, techDriven: 1, exploratory: 1 },
  /** 描述性漏斗容量（6.0），仅用于判断上游是否需要扩充 */
  FUNNEL: { candidates: 60, afterG0: 36, narrowed: 12, afterG3: 5 },
  /** 归一化映射（7.1）：分位 → 标准分 → 50 + 15z，截断 [0,100] */
  NORM: { center: 50, scale: 15 },
} as const;

/** 来源可靠度（7.6.2）：一手中介不如官方可核验 */
export const OPP_SOURCE_RELIABILITY: Record<OppSourceType, number> = {
  official_pricing: 0.9,
  official_changelog: 0.9,
  github_meta: 0.8,
  model_release: 0.8,
  revenue_estimate: 0.6,
  traffic_estimate: 0.5,
  community_voice: 0.4,
};

/** 新鲜度衰减常数 τ（天），按证据类型取（7.6.2） */
export const OPP_FRESHNESS_TAU_DAYS: Record<OppSourceType, number> = {
  official_pricing: 90,
  official_changelog: 90,
  traffic_estimate: 30,
  github_meta: 120,
  model_release: 180,
  revenue_estimate: 180,
  community_voice: 120,
};

/** 每类证据的默认主归属（7.6.6 步骤 2） */
export const OPP_DEFAULT_CLAIM: Record<OppSourceType, "C1" | "C2" | "C3" | "C4" | "C5"> = {
  community_voice: "C1",
  traffic_estimate: "C1",
  official_pricing: "C3",
  revenue_estimate: "C3",
  official_changelog: "C4",
  model_release: "C4",
  github_meta: "C5",
};

/** κ 的分母：该主张要求写清的内容（7.6.2 的完整性） */
export const OPP_CLAIM_REQUIRED_FIELDS: Record<
  "C1" | "C2" | "C3" | "C4" | "C5",
  readonly string[]
> = {
  C1: ["task", "excluded_group"],
  C2: ["dims.gap.flow.breakPoint", "not_serving"],
  C3: ["dims.wtp_layer", "wtp_hypothesis"],
  C4: ["change_fact.type", "change_fact.anchor"],
  C5: ["feasibility.mvpWeeks", "feasibility.externalDeps"],
};

/** 判据版本：进了卡片的记录必须带它，否则历史不可比 */
export const OPP_SCORING_VERSION = "v2.3";
