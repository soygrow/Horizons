import { pickScoringEvidence } from "./evidence";
import { OPP_PARAMS } from "./params";
import type { OppClaim, OppDraft, OppEvidence, OppG3Verdict, OppStage } from "./types";

/**
 * 硬逻辑检查（4.4 / 第 6 章）：硬阻断 → G0 → G1 → G2 → G3。
 * 这里的每一条都是"不通过就不进入下一层"，没有加权、没有补偿。
 */

/* ------------------------------ 硬阻断 5 项 ------------------------------ */

const TASK_VERBS = [
  "生成", "整理", "监控", "对比", "替换", "迁移", "发布", "抓取", "汇总", "筛选", "提醒",
  "转换", "压缩", "写", "做", "找", "选", "买", "卖", "省", "降", "翻译", "校对", "排版",
  "配图", "导出", "接入", "审批", "对账", "存档", "检索", "清洗", "标注", "部署", "测试",
  "复盘", "生成", "拆解", "改写", "合成", "报价", "排期", "回复", "归档",
];

const CATEGORY_SUFFIX = /(工具|平台|软件|应用|助手|系统|解决方案|服务|产品|插件)$/;

/**
 * 判断写的是品类还是任务（4.4 硬阻断 2）。
 * "写作工具"是品类，"给公众号作者一键生成配图"才是任务——
 * 差别不在长短，而在有没有"谁 + 做什么动作"。
 */
const TASK_PATTERN = /^(给|为|帮|让|把|替|从|将)/;

export function looksLikeCategory(task: string): boolean {
  const t = task.trim();
  if (!t) return true;
  // 有明确的服务对象与动作（给/为/把…）→ 是任务
  if (TASK_PATTERN.test(t)) return false;
  // 短且以品类后缀收尾 → 是品类名
  if (t.length <= 10 && CATEGORY_SUFFIX.test(t)) return true;
  // 剩下只认双字以上的动作词，避免"写作工具"里的"写"被当动作
  const hasVerb = TASK_VERBS.some((v) => v.length >= 2 && t.includes(v));
  return !hasVerb;
}

export interface OppHardBlockerResult {
  ok: boolean;
  rejects: Array<{ code: string; detail: string }>;
}

/** 硬阻断 5 项（附录 A）：任一不满足，该条不进流水线 */
export function checkHardBlockers(draft: OppDraft): OppHardBlockerResult {
  const rejects: Array<{ code: string; detail: string }> = [];

  if (!draft.excluded_group?.trim()) {
    rejects.push({ code: "HB1_EXCLUDED_GROUP", detail: "缺「被排除的是谁」" });
  }
  if (looksLikeCategory(draft.task ?? "")) {
    rejects.push({ code: "HB2_TASK_IS_CATEGORY", detail: "写的不是任务，是品类名" });
  }
  if (!draft.change_fact?.type || !draft.change_fact?.anchor?.trim()) {
    rejects.push({ code: "HB3_CHANGE_FACT", detail: "change_fact 缺类型或对照点" });
  }
  if (!draft.falsifier?.trim()) {
    rejects.push({ code: "HB4_FALSIFIER", detail: "缺证伪条件" });
  }
  const l0 = (draft.evidence ?? []).filter((e) => e.layer === "L0");
  if (!Array.isArray(draft.evidence) || draft.evidence.length === 0 || l0.length === 0) {
    rejects.push({ code: "HB5_L0_EVIDENCE", detail: "证据为空或缺 L0" });
  }
  return { ok: rejects.length === 0, rejects };
}

/* ------------------------------ G0 对齐 ------------------------------ */

export interface OppG0Result {
  pass: boolean;
  needsLlm: boolean;
  alignScore: number;
  code?: string;
  detail?: string;
}

/**
 * G0（6.2）：硬键命中直接过；语义重合 ≥0.75 过；0.5–0.75 是灰区，
 * 必须由 LLM 二分类「同实体/不同实体」，**不许自动放行**；<0.5 淘汰。
 */
export function evaluateG0(align: OppDraft["align"], llmSameEntity?: boolean): OppG0Result {
  if (!align) return { pass: false, needsLlm: true, alignScore: 0, code: "G0_NO_ALIGN", detail: "未做对齐检查" };
  if (align.hardKey) return { pass: true, needsLlm: false, alignScore: 1 };
  const s = align.semanticSim;
  if (s >= OPP_PARAMS.G0_PASS) return { pass: true, needsLlm: false, alignScore: s };
  if (s >= 0.5) {
    if (llmSameEntity === undefined) {
      return { pass: false, needsLlm: true, alignScore: s, code: "G0_GRAY_ZONE", detail: "灰区需 LLM 判同实体" };
    }
    return llmSameEntity
      ? { pass: true, needsLlm: false, alignScore: s }
      : { pass: false, needsLlm: false, alignScore: s, code: "G0_DIFFERENT_ENTITY", detail: "灰区判定为不同实体" };
  }
  return { pass: false, needsLlm: false, alignScore: s, code: "G0_MISALIGNED", detail: "与数据源语义不符" };
}

/** 硬键：官方公告 / 定价页 / 榜单源头 / 关键词 / 语义重合（6.2） */
export function hasHardKey(align: OppDraft["align"]): boolean {
  return Boolean(align?.hardKey);
}

/* ------------------------------ G1 证据自洽 ------------------------------ */

export interface OppG1Result {
  ok: boolean;
  missingClaims: OppClaim[];
  /** 缺 C1 的 L0 → 降级探索型；其余缺 → 退回补证 */
  downgradeToExploratory: boolean;
}

/** G1（6.3）：每条核心主张至少 1 条 L0；缺 C1 降级，其余缺退回补证 */
export function evaluateG1(draft: OppDraft): OppG1Result {
  const scoring = pickScoringEvidence(draft.evidence ?? []);
  const has = (claim: OppClaim): boolean =>
    scoring.some((e: OppEvidence) => (e.claim_primary ?? "") === claim || (e.claims ?? []).includes(claim));

  const missingClaims = (["C1", "C2", "C3", "C4", "C5"] as OppClaim[]).filter((c) => !has(c));
  return {
    ok: missingClaims.length === 0,
    missingClaims,
    downgradeToExploratory: missingClaims.includes("C1"),
  };
}

/* ------------------------------ G2 非复述 ------------------------------ */

const tokenize = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[\s,，。、/|:：;；()（）\[\]【】"'“”]+/)
    .map((x) => x.trim())
    .filter((x) => x.length > 0);

/**
 * G2（6.5）：结论若可由任一榜单 top-10 直接读出 → 淘汰。
 * 用关键词重叠近似"直接读出"，阈值 G2_OVERLAP（实现参数，见附录 E）。
 */
export function evaluateG2(
  draft: OppDraft,
  boardTop10: readonly string[] = [],
): { ok: boolean; overlap: number; hit?: string } {
  const mine = new Set([
    ...(draft.summary_tokens ?? []),
    ...tokenize(draft.title),
    ...tokenize(draft.task),
  ]);
  if (mine.size === 0 || boardTop10.length === 0) return { ok: true, overlap: 0 };

  for (const title of boardTop10) {
    const theirs = tokenize(title);
    if (theirs.length === 0) continue;
    const overlap = theirs.filter((t) => mine.has(t)).length / theirs.length;
    if (overlap >= OPP_PARAMS.G2_OVERLAP) return { ok: false, overlap, hit: title };
  }
  return { ok: true, overlap: 0 };
}

/* ------------------------------ G3 三向对抗 ------------------------------ */

/** G3（6.4）：吞噬 / 分发 / 伪高频 + 唯一活路。答案由 LLM 产出，这里只判规则。 */
export function evaluateG3(
  draft: OppDraft,
  stage: OppStage,
  verdict: OppG3Verdict | undefined = draft.g3,
): { ok: boolean; rejects: Array<{ code: string; detail: string }> } {
  const rejects: Array<{ code: string; detail: string }> = [];
  if (!verdict) return { ok: false, rejects: [{ code: "G3_NO_VERDICT", detail: "未做三向对抗" }] };

  if (verdict.vendorTakeover === "likely" && !verdict.differentiatedHold) {
    rejects.push({ code: "G3_VENDOR_TAKEOVER", detail: "大厂吞噬成立且无差异化占位" });
  }

  const d = verdict.distribution;
  if (stage === "validated_market") {
    if (!d.stronghold?.trim() || !d.channel?.trim() || !d.audienceSource?.trim()) {
      rejects.push({ code: "G3_DISTRIBUTION", detail: "分发测试缺阵地/方式/来源" });
    }
  } else if (!d.hypothesis?.trim() || !d.cheapTest?.trim()) {
    rejects.push({ code: "G3_DISTRIBUTION", detail: "探索型缺分发假设或低成本验证" });
  }

  if (verdict.frequency !== "daily" && verdict.priceUsd < OPP_PARAMS.PSEUDO_HIGH_FREQ.priceUsd) {
    rejects.push({ code: "G3_PSEUDO_HIGH_FREQ", detail: "低频且客单价低于 100 USD" });
  }
  if (!verdict.onlyWayToSurvive?.trim()) {
    rejects.push({ code: "G3_NO_SURVIVAL_PATH", detail: "反方未给出唯一活路" });
  }
  return { ok: rejects.length === 0, rejects };
}

/* ------------------------------ 分级判定 ------------------------------ */

export interface OppStageResult {
  stage?: OppStage;
  reject?: { code: string; detail: string };
}

/**
 * 分级（第 3 章）：判定式由证据决定，不由人挑。
 * 已验证 = Q1/Q2/Q3 有 L0 + 变化事实 + 替代成本 + 预算归属人；
 * 探索 = 有变化事实，且缺预算归属人或缺 Q1 的 L0；其余淘汰。
 */
export function determineStage(draft: OppDraft): OppStageResult {
  const scoring = pickScoringEvidence(draft.evidence ?? []);
  const hasL0 = (claim: OppClaim): boolean => scoring.some((e) => (e.claim_primary ?? "") === claim);

  const hasChange = Boolean(draft.change_fact?.type && draft.change_fact?.anchor?.trim());
  const altCost = draft.dims?.wtp_layer === "①" || draft.dims?.wtp_layer === "①②" || draft.dims?.wtp_layer === "①②③";
  const budgetOwner = draft.dims?.wtp_layer === "①②" || draft.dims?.wtp_layer === "①②③";

  if (!hasChange) return { reject: { code: "STAGE_NO_CHANGE", detail: "无变化事实，连探索型都不成立" } };

  const validated = hasL0("C1") && hasL0("C2") && hasL0("C3") && altCost && budgetOwner;
  if (validated) return { stage: "validated_market" };

  if (!budgetOwner || !hasL0("C1")) return { stage: "exploratory" };

  return { reject: { code: "STAGE_INCOMPLETE", detail: "条件不足且不属于探索型的合法缺失项" } };
}
