import { OPP_SCORING_VERSION } from "./params";
import type { OppChannel, OppEvaluation, OppStage } from "./types";

/**
 * 发布契约（14.3）：四项必填，缺一即抛错，不允许降级通过。
 * 这一层存在的意义，是把「静默丢字段」变成「显式报错」——
 * 前者要等读者发现卡片少了一项，后者在发布前就停住。
 */

export interface OppContractRecord {
  stage?: OppStage | string;
  V?: number;
  F?: string;
  channel?: OppChannel | string;
  evidence?: Array<{ layer?: string; origin_id?: string }>;
  scoring_version?: string;
  baseline_period?: string;
}

export interface OppContractResult {
  ok: boolean;
  errors: Array<{ code: string; detail: string }>;
  warnings: Array<{ code: string; detail: string }>;
}

const STAGES: readonly string[] = ["validated_market", "exploratory"];
const CHANNELS: readonly string[] = ["A", "B"];

export function validateRecord(record: OppContractRecord): OppContractResult {
  const errors: Array<{ code: string; detail: string }> = [];
  const warnings: Array<{ code: string; detail: string }> = [];

  if (!record.stage || !STAGES.includes(record.stage)) {
    errors.push({ code: "C1_STAGE", detail: `stage 必须是 validated_market 或 exploratory，实际为 ${String(record.stage)}` });
  }

  if (typeof record.V !== "number" || !Number.isFinite(record.V)) {
    errors.push({ code: "C2_V", detail: "缺 V 或 V 非数值" });
  }
  if (!record.F) {
    errors.push({ code: "C2_F", detail: "缺 F 档位（F 与 V 必须同时出现，读者要看到分数从哪来）" });
  }

  if (!record.channel || !CHANNELS.includes(record.channel)) {
    errors.push({ code: "C3_CHANNEL", detail: `channel 必须是 A 或 B，实际为 ${String(record.channel)}` });
  } else if (record.stage === "exploratory" && record.channel === "A") {
    errors.push({ code: "C3_EXPLORATORY_IN_A", detail: "探索型不得进入通道 A" });
  }

  const evidence = record.evidence ?? [];
  if (evidence.length === 0) {
    errors.push({ code: "C4_NO_EVIDENCE", detail: "evidence 为空" });
  } else if (!evidence.some((e) => e.layer === "L0")) {
    errors.push({ code: "C4_NO_L0", detail: "evidence 里没有 L0 条目" });
  }
  if (evidence.some((e) => !e.origin_id)) {
    errors.push({ code: "C4_NO_ORIGIN", detail: "evidence 存在缺 origin_id 的条目" });
  }

  if (!record.scoring_version) {
    warnings.push({ code: "W_SCORING_VERSION", detail: "缺 scoring_version，历史不可比" });
  } else if (record.scoring_version !== OPP_SCORING_VERSION) {
    warnings.push({
      code: "W_SCORING_VERSION_MISMATCH",
      detail: `scoring_version=${record.scoring_version}，当前为 ${OPP_SCORING_VERSION}，分数不可与新批次直接比较`,
    });
  }
  if (!record.baseline_period) {
    warnings.push({ code: "W_BASELINE", detail: "缺 baseline_period，无法确认分数基于哪个基准期" });
  }

  return { ok: errors.length === 0, errors, warnings };
}

/** 把已入选结果转成待发布记录，再跑契约 */
export function toContractRecord(ev: OppEvaluation): OppContractRecord {
  return {
    stage: ev.stage,
    V: ev.scores?.V,
    F: ev.f_grade,
    channel: ev.channel,
    evidence: ev.draft.evidence.map((e) => ({ layer: e.layer, origin_id: e.origin_id })),
    scoring_version: ev.draft.scoring_version ?? OPP_SCORING_VERSION,
    baseline_period: ev.draft.baseline_period,
  };
}

export function assertRecord(record: OppContractRecord): void {
  const result = validateRecord(record);
  if (!result.ok) {
    const detail = result.errors.map((e) => `${e.code}: ${e.detail}`).join("; ");
    throw new Error(`[opportunity-contract] 拒绝收录 → ${detail}`);
  }
}
