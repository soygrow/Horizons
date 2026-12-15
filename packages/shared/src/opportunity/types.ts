/**
 * 机会榜 v2.3：记录结构与判定结果类型。
 * 口径唯一来源：docs/23-机会发现与判断体系-v2.md（附录 A / 第 3、7、9、12 章）。
 * 此处只有类型与常量，计算在 score / evidence / gates / decision。
 */

export type OppLayer = "L0" | "L1" | "L2" | "L3";

/** 五条核心主张（7.6.1），与四问、V 四维、F 门槛一一对应 */
export type OppClaim = "C1" | "C2" | "C3" | "C4" | "C5";
export const OPP_CLAIMS: readonly OppClaim[] = ["C1", "C2", "C3", "C4", "C5"];
export const OPP_CLAIM_LABELS: Record<OppClaim, string> = {
  C1: "目标用户存在",
  C2: "用户不满意现有方案",
  C3: "目标用户存在商业付费行为",
  C4: "出现了新解决条件",
  C5: "一个人能完成",
};

/** 分级（第 3 章） */
export type OppStage = "validated_market" | "exploratory";
export type OppChannel = "A" | "B";

/** Q4 三层（1.1）；只有定价页时只能记 ① */
export type OppWtpLayer = "none" | "①" | "①②" | "①②③";

/** 来源类型决定默认主张归属（7.6.6）与来源可靠度（7.6.2） */
export type OppSourceType =
  | "official_pricing"
  | "official_changelog"
  | "github_meta"
  | "traffic_estimate"
  | "community_voice"
  | "revenue_estimate"
  | "model_release";

/** change_fact 三型（4.4.1） */
export type OppChangeType = "event" | "trend" | "condition";

/** 生命周期（12.1 / 12.2）：机会状态与产品状态必须分字段 */
export type OppStatus = "新发现" | "研究中" | "待验证" | "可尝试" | "已验证" | "已失效";
export type OppProductStatus = "未认领" | "开发中" | "已上线" | "已获得付费用户" | "已停止";

/** 缺失项标注（3.0 硬约束 2：必须写清缺 Q4 哪一层还是缺 Q1） */
export type OppMissingQuestion = "Q1" | "Q2" | "Q3" | "Q4:①" | "Q4:②" | "Q4:③";

/** 免费替代充分性检查的三个命中项（7.2.3） */
export type OppFreeAlternativeHit = "free_sufficient" | "oss_selfhost" | "freemium_saturated";

/** 证据四元组（2.5）+ 归属（7.6.6）：多归属可列，但只有 claim_primary 参与 Ek */
export interface OppEvidence {
  origin_id: string;
  layer: OppLayer;
  derivation: "direct" | `via:${string}`;
  /** ISO 日期，新鲜度按它算 */
  observed_at: string;
  source_type: OppSourceType;
  claims?: OppClaim[];
  claim_primary?: OppClaim;
  /** 0–1，同主张内部排序用 */
  relevance?: number;
  user_cluster?: string;
  evidence_kind?: string;
  excerpt?: string;
  url?: string;
  /** 归属存疑：计入 Ek，但不参与限顶判定 */
  claim_uncertain?: boolean;
}

export interface OppChangeFact {
  type: OppChangeType;
  /** 时间戳 / 序列斜率 / 前后成本对比，任一可定位形式 */
  anchor: string;
}

/** G 三维（7.3）：写不出「被排除的是谁 / 断在哪个动作」该维记 0 */
export interface OppGapInput {
  user: { score: number; who: string } | null;
  flow: { score: number; breakPoint: string } | null;
  biz: { score: number; pricingGap: string } | null;
}

/** 维度输入：0–100 为已归一化值（原始指标→分位的映射见 normalize.ts） */
export interface OppDimensionInput {
  /** D 需求真实性 */
  demand: number;
  /** G 三个子维 */
  gap: OppGapInput;
  /** M 商业化原始分（未打折、未限顶） */
  monetize: number;
  wtp_layer: OppWtpLayer;
  free_alternative_hits?: OppFreeAlternativeHit[];
  /** 支付渠道是否验证过（未验证 → M × 0.85） */
  payment_verified?: boolean;
  /** T：能力变化强度 0–1、是否闭合任务缺口、是否在窗口内（7.4） */
  timing: { t_cap: number; closure: 0 | 0.5 | 1; in_window: boolean };
}

/** F 技术可行（7.5.1）：先四问，再看工期分档 */
export interface OppFeasibility {
  /** 命中任一硬约束（团队/资本/牌照/独家数据/技术未成熟） */
  hardStop: boolean;
  independent: boolean;
  noUncontrolledResource: boolean;
  maintainable: boolean;
  riskAcceptable: boolean;
  /** 验证核心价值所需 MVP 的单人周数 */
  mvpWeeks: number;
  externalDeps: number;
  /** C 档例外三条（缺口明确 / 获客成熟 / 客单价撑得住） */
  cException?: { t1ThreeConditions: boolean; daComplete: boolean; priceUsdYear: number; oneOffUsd: number };
}

/** DF 五项否决清单（7.5.2）：DF_min = 五项全不命中 */
export interface OppDfInput {
  offlineDelivery: boolean;
  enterpriseSales: boolean;
  customPerOrder: boolean;
  complianceMaintenance: boolean;
  oncallSupport: boolean;
}

/** DA 三项核心（7.5.4）：每一项都必须有具体指认，缺则整条不通过 */
export interface OppDaItem {
  /** 具体网址 / 社区名 / 关键词 */
  ref: string;
  /** 成员量级 / 流量 / 搜索量等可核对数字 */
  scale: string;
  /** 可被反驳的一句话理由 */
  reason: string;
}

export interface OppDaInput {
  /** ① 用户在哪里 */
  where: OppDaItem | null;
  /** ② 如何触达 */
  how: OppDaItem | null;
  /** ③ 是否触达得起 */
  affordable: OppDaItem | null;
}

/** G3 三向对抗答案（6.4）：LLM 任务 3 产出，代码只判规则 */
export interface OppG3Verdict {
  vendorTakeover: "likely" | "unlikely";
  differentiatedHold: boolean;
  distribution: {
    stronghold?: string;
    channel?: string;
    audienceSource?: string;
    hypothesis?: string;
    cheapTest?: string;
  };
  frequency: "daily" | "weekly" | "yearly";
  priceUsd: number;
  /** 反方必须给出「如果一定要做，唯一能活的方式」 */
  onlyWayToSurvive: string;
}

/** facet 四维（7.7.3）：去重从提示词要求变成数学约束 */
export interface OppFacet {
  category: string;
  audience: string;
  entryPoint: string;
  pricing: string;
}

/** 候选（附录 A：5 个硬阻断 + 软字段） */
export interface OppDraft {
  id: string;
  slug: string;
  batch: string;
  title: string;
  oneLiner: string;
  /** 硬阻断 1 */
  excluded_group: string;
  /** 硬阻断 2：必须是任务，不是品类名 */
  task: string;
  /** 硬阻断 3 */
  change_fact: OppChangeFact;
  /** 硬阻断 4 */
  falsifier: string;
  /** 硬阻断 5：非空且至少 1 条 L0 */
  evidence: OppEvidence[];

  path?: "A" | "B" | "C";
  discovery_path?: string[];
  supporting_paths?: string[];
  tension?: string;
  not_serving?: string;
  wtp_hypothesis?: string;
  align?: { hardKey: boolean; semanticSim: number };
  missing?: OppMissingQuestion[];
  /** 通道 B 必须写明「两周内花多少钱、去哪测什么」 */
  cheap_test?: string;
  g3?: OppG3Verdict;

  dims: OppDimensionInput;
  feasibility: OppFeasibility;
  distribution: { df: OppDfInput; da: OppDaInput };
  facet: OppFacet;

  /** G2 用：结论关键词，与各榜 top-10 做交集检验 */
  summary_tokens?: string[];

  scoring_version?: string;
  baseline_period?: string;
  opportunity_status?: OppStatus;
  product_status?: OppProductStatus;
  invalid_reason?: string;
  reopen_condition?: string;
}

/* ------------------------------ 判定结果 ------------------------------ */

/** 淘汰/退回发生的层，与 14.2 的流水线一致 */
export type OppStageName =
  | "contract"
  | "hard_blockers"
  | "g0"
  | "g1"
  | "g2"
  | "g3"
  | "score"
  | "gates"
  | "stage"
  | "decision";

export interface OppRejection {
  stage: OppStageName;
  code: string;
  detail: string;
}

export interface OppScores {
  D: number;
  G: number;
  M: number;
  T: number;
  /** V = 0.30D + 0.25G + 0.25M + 0.20T，F 不在其中 */
  V: number;
  E: number;
  /** 各主张证据分（7.6.1） */
  E_by_claim: Record<OppClaim, number>;
}

export type OppFGrade = "A" | "B" | "C";

export interface OppEvaluation {
  draft: OppDraft;
  ok: boolean;
  rejections: OppRejection[];
  stage?: OppStage;
  channel?: OppChannel;
  scores?: OppScores;
  f_grade?: OppFGrade;
  align_score?: number;
  /** 命中的 E 限顶与折扣，用于解释「为什么 E 只有 58」 */
  e_flags?: string[];
  /** 通道 A 的均衡分 V − λ·max(sim)，仅排序用，不进卡片 */
  adjusted_v?: number;
}

/** 已发布历史（算 sim 与同品类去重用），只保留最近 8 周 */
export interface OppHistoryEntry {
  slug: string;
  batch: string;
  /** ISO 日期 */
  published_at: string;
  facet: OppFacet;
  V?: number;
  channel: OppChannel;
}

export interface OppPublishPlan {
  published: OppEvaluation[];
  /** 有资格但被配额/去重挡下的，转下周候选池 */
  deferred: OppEvaluation[];
  /** 每期配额说明，用于 9.1 的结构完整性检查 */
  slots: { channelA: number; techDriven: number; exploratory: number; reason: string[] };
}
