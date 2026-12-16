import { toContractRecord, validateRecord } from "./contract";
import { selectPublish } from "./decision";
import { computeEvidence } from "./evidence";
import {
  checkHardBlockers,
  determineStage,
  evaluateG0,
  evaluateG1,
  evaluateG2,
  evaluateG3,
} from "./gates";
import { OPP_PARAMS, OPP_SCORING_VERSION } from "./params";
import {
  computeGap,
  computeMonetize,
  computeTiming,
  computeV,
  evaluateDA,
  evaluateDF,
  evaluateF,
} from "./score";
import type {
  OppClaim,
  OppDraft,
  OppEvaluation,
  OppG3Verdict,
  OppHistoryEntry,
  OppPublishPlan,
  OppRejection,
  OppStageName,
} from "./types";

/**
 * 端到端流水线（14.1 / 14.2）。
 *
 * 分工：这里全是确定性代码——校验、归一化、加权、门槛、配额、契约。
 * 模型只在 llm 参数里交出结构化字段（灰区归属、G3 三向对抗），
 * **不允许**交出 V / E / 分数 / 通道判断。
 */

export interface OppLlmVerdicts {
  /** G0 灰区：同实体 / 不同实体（LLM 任务 1） */
  g0SameEntity?: boolean;
  /** G3 三向对抗（LLM 任务 3） */
  g3?: OppG3Verdict;
}

export interface OppPipelineInput {
  drafts: readonly OppDraft[];
  /** 各榜 top-10 标题，用于 G2「是否只是复述」 */
  boardTop10?: readonly string[];
  /** 已发布历史，用于 sim 与同品类去重 */
  history?: readonly OppHistoryEntry[];
  /** 本期批次，如 "2026-W50" */
  batch: string;
  /** 基准日（ISO），影响新鲜度；默认今天 */
  today?: string;
  /** 按 slug 传入模型给出的结构化结论 */
  llm?: Record<string, OppLlmVerdicts>;
  /** 是否执行配额选择；false 时只做准入判定（沙盘用） */
  select?: boolean;
  /**
   * 保底模式：允许 F 档 C 在「三条例外未同时成立」时放行。
   * 只影响商业规模汇总，硬约束与四问照旧卡人。每日自动流水线在 0 条通过时用。
   */
  relaxF?: boolean;
}

export interface OppFunnel {
  candidates: number;
  afterHardBlockers: number;
  afterG0G1G2: number;
  afterG3: number;
  eligible: number;
  published: number;
}

export interface OppPipelineOutput {
  batch: string;
  results: OppEvaluation[];
  plan?: OppPublishPlan;
  /** 契约校验失败（说明引擎自身有问题，发布前必须为 0） */
  contractErrors: Array<{ slug: string; errors: Array<{ code: string; detail: string }> }>;
  funnel: OppFunnel;
}

const reject = (stage: OppStageName, code: string, detail: string): OppRejection => ({ stage, code, detail });

export function runOpportunityPipeline(input: OppPipelineInput): OppPipelineOutput {
  const today = input.today ?? new Date().toISOString().slice(0, 10);
  const results: OppEvaluation[] = [];
  let afterHard = 0;
  let afterG012 = 0;
  let afterG3 = 0;

  for (const draft of input.drafts) {
    const rejections: OppRejection[] = [];
    const evaluation: OppEvaluation = { draft, ok: false, rejections };

    const hb = checkHardBlockers(draft);
    if (!hb.ok) {
      rejections.push(...hb.rejects.map((r) => reject("hard_blockers", r.code, r.detail)));
      results.push(evaluation);
      continue;
    }
    afterHard += 1;

    const llm = input.llm?.[draft.slug];
    const g0 = evaluateG0(draft.align, llm?.g0SameEntity);
    if (!g0.pass) {
      rejections.push(reject("g0", g0.code ?? "G0_FAIL", g0.detail ?? "对齐未通过"));
      results.push(evaluation);
      continue;
    }

    const g1 = evaluateG1(draft);
    const g2 = evaluateG2(draft, input.boardTop10);
    if (!g2.ok) {
      rejections.push(reject("g2", "G2_RESTATEMENT", `与榜单条目重合 ${(g2.overlap * 100).toFixed(0)}%：${g2.hit}`));
    }

    const gap = computeGap(draft.dims.gap);
    const mon = computeMonetize(draft.dims);
    const tim = computeTiming(draft.dims.timing);
    const D = Math.min(100, Math.max(0, draft.dims.demand));
    const V = computeV({ D, G: gap.G, M: mon.M, T: tim.T });
    const ev = computeEvidence(draft, today);
    const eByClaim = Object.fromEntries(ev.byClaim.map((c) => [c.claim, c.ek])) as Record<OppClaim, number>;
    evaluation.scores = { D, G: gap.G, M: mon.M, T: tim.T, V, E: ev.E, E_by_claim: eByClaim };
    evaluation.align_score = g0.alignScore;
    evaluation.e_flags = [...ev.flags, ...gap.zeroed.map((z) => `gap_${z}_zeroed`), ...mon.flags, ...tim.flags];
    afterG012 += 1;

    const f = evaluateF(draft.feasibility, { allowCWithoutException: input.relaxF === true });
    const df = evaluateDF(draft.distribution.df);
    const da = evaluateDA(draft.distribution.da);
    evaluation.f_grade = f.grade;
    if (!f.ok) rejections.push(reject("gates", f.code ?? "F_FAIL", f.detail ?? "F 不通过"));
    if (!df.ok) rejections.push(reject("gates", "DF_VETO", df.hits.join(" / ")));

    const stage = determineStage(draft);
    evaluation.stage = stage.stage;
    if (!stage.stage) {
      rejections.push(reject("stage", stage.reject?.code ?? "STAGE_FAIL", stage.reject?.detail ?? "分级不成立"));
    }

    if (stage.stage) {
      const g3 = evaluateG3(draft, stage.stage, llm?.g3 ?? draft.g3);
      if (!g3.ok) rejections.push(...g3.rejects.map((r) => reject("g3", r.code, r.detail)));
      else afterG3 += 1;

      if (stage.stage === "validated_market") {
        if (!g1.ok) {
          rejections.push(reject("g1", "G1_MISSING_L0", `缺 L0 的主张：${g1.missingClaims.join(",")}`));
        }
        if (!da.ok) {
          rejections.push(reject("gates", "DA_INCOMPLETE", [...da.missing, ...da.vague].join(" / ")));
        }
        if (ev.E < OPP_PARAMS.E_MIN) {
          rejections.push(reject("gates", "E_BELOW_MIN", `E=${ev.E} < ${OPP_PARAMS.E_MIN}`));
        }
        evaluation.channel = "A";
      } else {
        if (!draft.cheap_test?.trim()) {
          rejections.push(reject("gates", "B_NO_CHEAP_TEST", "探索型必须写低成本验证"));
        }
        if (!draft.missing?.length) {
          rejections.push(reject("gates", "B_NO_MISSING_NOTE", "探索型必须标注缺 Q1 还是缺 Q4 哪一层"));
        }
        evaluation.channel = "B";
      }
    }

    evaluation.ok = rejections.length === 0;
    results.push(evaluation);
  }

  const eligible = results.filter((r) => r.ok);
  const output: OppPipelineOutput = {
    batch: input.batch,
    results,
    contractErrors: [],
    funnel: {
      candidates: results.length,
      afterHardBlockers: afterHard,
      afterG0G1G2: afterG012,
      afterG3,
      eligible: eligible.length,
      published: 0,
    },
  };

  if (input.select !== false) {
    const plan = selectPublish({ eligible, history: input.history ?? [], batch: input.batch, asOf: today });
    output.plan = plan;
    output.funnel.published = plan.published.length;

    for (const item of plan.published) {
      const bad = validateRecord(toContractRecord(item));
      if (!bad.ok) output.contractErrors.push({ slug: item.draft.slug, errors: bad.errors });
    }
    // 契约不通过的不能发（14.3：缺一即抛错，不允许降级通过）
    if (output.contractErrors.length > 0) {
      const badSlugs = new Set(output.contractErrors.map((e) => e.slug));
      plan.published = plan.published.filter((p) => !badSlugs.has(p.draft.slug));
      output.funnel.published = plan.published.length;
    }
  }

  return output;
}

/** 给卡片补上版本与基准期，避免"这个分是什么时候算的"无法回答 */
export function withScoringMeta<T extends OppDraft>(draft: T, baselinePeriod: string): T {
  return { ...draft, scoring_version: OPP_SCORING_VERSION, baseline_period: baselinePeriod };
}
