import {
  OPP_CLAIM_REQUIRED_FIELDS,
  OPP_DEFAULT_CLAIM,
  OPP_FRESHNESS_TAU_DAYS,
  OPP_PARAMS,
  OPP_SOURCE_RELIABILITY,
} from "./params";
import type { OppClaim, OppDraft, OppEvidence } from "./types";

/**
 * 证据层（7.6）：去重、归属、Ek、E 聚合与限顶。
 * 硬规则：
 *   - L1 派生判断不计入 E；L2 只用于组织；L3 并入对应 L0，同一 origin 只计一次；
 *   - 一条证据的 `claims` 可多归属，但 Ek 只吃 `claim_primary`；
 *   - 缺 L0 的主张 Ek 记 0，不做任何估算。
 */

/** 主归属：显式优先，缺省按来源类型规则推断（7.6.6 步骤 2） */
export function effectiveClaim(ev: OppEvidence): OppClaim {
  return ev.claim_primary ?? OPP_DEFAULT_CLAIM[ev.source_type] ?? "C1";
}

/** 是否计入 E：只有 L0（L3 视为其对应 L0，按 origin 去重） */
export function isScoringEvidence(ev: OppEvidence): boolean {
  return ev.layer === "L0" || ev.layer === "L3";
}

/**
 * 计分证据集：过滤 L1/L2 → 按 origin_id 去重 → L0 优先保留。
 * 同一 origin 既有 L0 又有 L3 时只留 L0（不重复计分）。
 */
export function pickScoringEvidence(evidence: readonly OppEvidence[]): OppEvidence[] {
  const byOrigin = new Map<string, OppEvidence>();
  for (const ev of evidence) {
    if (!isScoringEvidence(ev)) continue;
    const prev = byOrigin.get(ev.origin_id);
    if (!prev || (prev.layer === "L3" && ev.layer === "L0")) byOrigin.set(ev.origin_id, ev);
  }
  return [...byOrigin.values()];
}

const getPath = (obj: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((acc, key) => {
    if (acc === null || typeof acc !== "object") return undefined;
    return (acc as Record<string, unknown>)[key];
  }, obj);

const filled = (v: unknown): boolean => {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim().length > 0 && v !== "unknown";
  if (typeof v === "number") return Number.isFinite(v) && v > 0;
  return true;
};

/** κ：该主张要求写清的内容的填充比例（7.6.2） */
export function claimCompleteness(claim: OppClaim, draft: OppDraft): number {
  const fields = OPP_CLAIM_REQUIRED_FIELDS[claim];
  const hit = fields.filter((f) => filled(getPath(draft, f))).length;
  return hit / fields.length;
}

const daysBetween = (from: string, to: string): number => {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.max(0, (b - a) / 86_400_000);
};

/** 新鲜度 ρ = e^(−Δt/τ)，τ 按来源类型取 */
export function freshness(ev: OppEvidence, today: string): number {
  const tau = OPP_FRESHNESS_TAU_DAYS[ev.source_type] ?? 120;
  return Math.exp(-daysBetween(ev.observed_at, today) / tau);
}

export interface OppClaimEvidenceScore {
  claim: OppClaim;
  /** 该主张的 Ek，0–100；缺 L0 记 0 */
  ek: number;
  origins: number;
  evidence: number;
  /** 触发的封顶/折扣说明 */
  flags: string[];
}

/** 单主张证据分 Ek（7.6.2） */
export function claimEvidenceScore(
  claim: OppClaim,
  evidence: readonly OppEvidence[],
  draft: OppDraft,
  today: string,
): OppClaimEvidenceScore {
  const own = evidence.filter((e) => effectiveClaim(e) === claim);
  const flags: string[] = [];
  const origins = new Set(own.map((e) => e.origin_id));
  if (own.length === 0 || origins.size === 0) {
    return { claim, ek: 0, origins: 0, evidence: 0, flags: ["no_l0_evidence"] };
  }

  const rs =
    [...origins].reduce((sum, id) => {
      const ev = own.find((e) => e.origin_id === id)!;
      return sum + (OPP_SOURCE_RELIABILITY[ev.source_type] ?? 0.5);
    }, 0) / origins.size;

  const m = origins.size;
  const saturation = 1 - Math.exp(-m / 2);
  const relevance = own.reduce((s, e) => s + (e.relevance ?? 0.5), 0) / own.length;
  const rho = own.reduce((s, e) => s + freshness(e, today), 0) / own.length;
  const kappa = claimCompleteness(claim, draft);

  const w = OPP_PARAMS.E_FACTORS;
  let ek =
    100 *
    (w.source * rs + w.saturation * saturation + w.relevance * relevance + w.freshness * rho + w.completeness * kappa);

  if (m === 1) {
    ek *= OPP_PARAMS.E_SINGLE_ORIGIN_FACTOR;
    flags.push("single_origin_x0.5");
  }

  // 限顶判定只认归属确定的证据（7.6.6 步骤 4）
  const certain = own.filter((e) => !e.claim_uncertain);
  const distinct = (pick: (e: OppEvidence) => string | undefined): Set<string> =>
    new Set(certain.map(pick).filter((x): x is string => Boolean(x)));

  if (claim === "C1" || claim === "C2") {
    const singleSource = new Set(certain.map((e) => e.origin_id)).size <= 1;
    const singleUser = distinct((e) => e.user_cluster).size <= 1;
    const singleKind = distinct((e) => e.evidence_kind).size <= 1;
    if (singleSource && singleUser && singleKind) {
      ek = Math.min(ek, OPP_PARAMS.E_SINGLE_DIMENSION_CAP);
      flags.push("single_dimension_cap_50");
    }
  }

  if (claim === "C3" && certain.every((e) => e.source_type === "official_pricing")) {
    ek = Math.min(ek, OPP_PARAMS.E_PRICING_ONLY_CAP);
    flags.push("pricing_only_cap_60");
  }

  return { claim, ek: Math.round(ek * 10) / 10, origins: m, evidence: own.length, flags };
}

export interface OppEvidenceResult {
  E: number;
  byClaim: OppClaimEvidenceScore[];
  flags: string[];
  /** 卡片上要显示的「证据结构」一行 */
  summary: { L0: number; L3: number; L1: number; origins: number };
}

/**
 * E 聚合（7.6.3）：E = 0.6×最弱 + 0.4×均值；
 * 任一主张 Ek < 40 → E 封顶 60；缺 L0 的主张 Ek 记 0（后果最重，短板会直接体现）。
 */
export function computeEvidence(draft: OppDraft, today = new Date().toISOString().slice(0, 10)): OppEvidenceResult {
  const scoring = pickScoringEvidence(draft.evidence);
  const byClaim = (["C1", "C2", "C3", "C4", "C5"] as OppClaim[]).map((c) =>
    claimEvidenceScore(c, scoring, draft, today),
  );
  const eks = byClaim.map((x) => x.ek);
  const worst = Math.min(...eks);
  const mean = eks.reduce((a, b) => a + b, 0) / eks.length;
  let E = OPP_PARAMS.E_AGG.worst * worst + OPP_PARAMS.E_AGG.mean * mean;

  const flags = byClaim.flatMap((x) => x.flags);
  if (eks.some((x) => x < OPP_PARAMS.E_ANY_BELOW.threshold)) {
    E = Math.min(E, OPP_PARAMS.E_ANY_BELOW.cap);
    flags.push(`any_claim_below_${OPP_PARAMS.E_ANY_BELOW.threshold}_cap_${OPP_PARAMS.E_ANY_BELOW.cap}`);
  }

  const count = (layer: OppEvidence["layer"]): number => draft.evidence.filter((e) => e.layer === layer).length;

  return {
    E: Math.round(E * 10) / 10,
    byClaim,
    flags,
    summary: {
      L0: count("L0"),
      L3: count("L3"),
      L1: count("L1"),
      origins: new Set(scoring.map((e) => e.origin_id)).size,
    },
  };
}
