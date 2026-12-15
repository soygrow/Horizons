import { OPP_PARAMS } from "./params";
import type {
  OppEvaluation,
  OppFacet,
  OppHistoryEntry,
  OppPublishPlan,
} from "./types";

/**
 * 决策与配额（7.7 / 第 9 章）。
 * 两条铁律：
 *   1. 通道 A 与通道 B 不混排、不平均、不互相补位；
 *   2. 每期上限 5 条，不设下限——凑不满就少发，不让 B 池填 A 的空位。
 */

const norm = (s: string): string => (s ?? "").trim().toLowerCase().replace(/\s+/g, "");

/** 单维重合度：相等 1；互相包含 0.5；否则 0（7.7.3） */
export function dimOverlap(a: string, b: string): number {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.5;
  return 0;
}

/** facet 四维加权重合：品类 0.4 / 人群 0.3 / 环节 0.2 / 收费方式 0.1 */
export function facetSimilarity(a: OppFacet, b: OppFacet): number {
  const w = OPP_PARAMS.SIM_WEIGHTS;
  return (
    w.category * dimOverlap(a.category, b.category) +
    w.audience * dimOverlap(a.audience, b.audience) +
    w.entryPoint * dimOverlap(a.entryPoint, b.entryPoint) +
    w.pricing * dimOverlap(a.pricing, b.pricing)
  );
}

export const facetKey = (f: OppFacet): string =>
  [f.category, f.audience, f.entryPoint, f.pricing].map(norm).join("|");

/** 只比较最近 8 周（7.7.3）：更早的同 facet 不阻止新机会 */
export function withinSimWindow(entry: OppHistoryEntry, asOfISO: string): boolean {
  const a = Date.parse(`${entry.published_at}T00:00:00Z`);
  const b = Date.parse(`${asOfISO}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return (b - a) / 86_400_000 <= OPP_PARAMS.SIM_WINDOW_WEEKS * 7;
}

/**
 * 通道 A 均衡分（7.7.2）：max[V − λ·max(sim)]。
 * sim ≥ 0.3 视为同类，不参与均衡，直接不进本期 A 池。
 */
export function adjustedV(V: number, facet: OppFacet, others: readonly OppFacet[]): { adjusted: number; maxSim: number; sameFacet: boolean } {
  const sims = others.map((f) => facetSimilarity(facet, f));
  const maxSim = sims.length ? Math.max(...sims) : 0;
  const sameFacet = others.some((f) => facetKey(f) === facetKey(facet));
  return { adjusted: V - OPP_PARAMS.LAMBDA * maxSim, maxSim, sameFacet };
}

const isTechDriven = (e: OppEvaluation): boolean => {
  const tension = e.draft.tension ?? "";
  return tension === "T3" || tension === "T6";
};

export interface OppSelectionInput {
  /** 已通过全部门槛、且已判出 stage 的候选 */
  eligible: OppEvaluation[];
  /** 已发布历史（用于 sim 与去重） */
  history: readonly OppHistoryEntry[];
  /** 本期批次标识，如 "2026-W50" */
  batch: string;
  /** 期次对应的 ISO 日期（用于 8 周窗口），缺省退回 batch（仅当 batch 是 ISO 时有效） */
  asOf?: string;
}

/**
 * 每期选条（9.1）：通道 A ≤3、技术驱动 1、探索 1，总数上限 5。
 * 技术驱动位优先从 A 池取，取不到才从 B 池取并标注来源；
 * 探索位空缺时不回填，宁可只发 4 条。
 */
export function selectPublish({ eligible, history, batch, asOf }: OppSelectionInput): OppPublishPlan {
  const recent = history.filter((h) => withinSimWindow(h, asOf ?? batch));
  const reasons: string[] = [];

  const poolA = eligible.filter((e) => e.stage === "validated_market");
  const poolB = eligible.filter((e) => e.stage === "exploratory");

  const usedFacets: OppFacet[] = recent.filter((h) => h.channel === "A").map((h) => h.facet);
  const seenFacets = new Set(usedFacets.map(facetKey));
  /** 同品类本期只取 1（7.7.3） */
  const usedCategories = new Set(usedFacets.map((f) => norm(f.category)));
  const selectedA: OppEvaluation[] = [];

  const ranked = poolA
    .filter((e) => !seenFacets.has(facetKey(e.draft.facet)))
    .map((e) => ({ e, ...adjustedV(e.scores?.V ?? 0, e.draft.facet, usedFacets) }))
    .filter((x) => x.maxSim < OPP_PARAMS.SIM_MIN)
    .sort((a, b) => b.adjusted - a.adjusted);

  for (const { e, adjusted } of ranked) {
    if (selectedA.length >= OPP_PARAMS.QUOTA.channelA) break;
    const category = norm(e.draft.facet.category);
    if (usedCategories.has(category)) continue;
    selectedA.push({ ...e, channel: "A", adjusted_v: Math.round(adjusted * 10) / 10 });
    seenFacets.add(facetKey(e.draft.facet));
    usedCategories.add(category);
  }
  if (poolA.length > 0 && selectedA.length < poolA.length) {
    reasons.push(`通道 A 入选 ${selectedA.length}/${poolA.length}（配额或同品类限制）`);
  }

  const remainingA = ranked.map((x) => x.e).filter((e) => !selectedA.some((s) => s.draft.slug === e.draft.slug));
  // 技术位已被入选的 A 池条目占据时，不再额外占位
  const techAlreadySelected = selectedA.some(isTechDriven);
  const techFromA = techAlreadySelected ? undefined : remainingA.find(isTechDriven);
  const techFromB = techAlreadySelected ? undefined : poolB.find(isTechDriven);
  const tech = techFromA ?? techFromB;
  const techIsFromB = Boolean(!techFromA && techFromB);

  const selected: OppEvaluation[] = [...selectedA];
  if (tech && !seenFacets.has(facetKey(tech.draft.facet))) {
    selected.push({ ...tech, channel: techFromA ? "A" : "B" });
    seenFacets.add(facetKey(tech.draft.facet));
  } else if (!techAlreadySelected && !tech) {
    reasons.push("本期无技术驱动候选，技术位空缺（不回填）");
  }

  const exploratory = poolB.find(
    (e) => !selected.some((s) => s.draft.slug === e.draft.slug) && !seenFacets.has(facetKey(e.draft.facet)),
  );
  if (exploratory) {
    selected.push({ ...exploratory, channel: "B" });
    seenFacets.add(facetKey(exploratory.draft.facet));
  } else {
    reasons.push("本期无合格探索型候选，探索位空缺（不回填）");
  }

  const published = selected.slice(0, OPP_PARAMS.QUOTA.total);
  const deferred = eligible.filter((e) => !published.some((p) => p.draft.slug === e.draft.slug));

  return {
    published,
    deferred,
    slots: {
      channelA: published.filter((p) => p.channel === "A").length,
      techDriven: published.some((p) => isTechDriven(p)) ? 1 : 0,
      exploratory: published.filter((p) => p.stage === "exploratory").length,
      reason: [
        ...reasons,
        techIsFromB ? "技术驱动位由通道 B 候选占据，已在卡片标注" : "",
      ].filter(Boolean),
    },
  };
}
