#!/usr/bin/env tsx
/**
 * 历史机会记录对 v2.3 契约的合规审计（附录 C 迁移要求 / 附录 G 归档口径）。
 *
 * 结论是必然的：2026-Q4 之前入库的记录按 5 维（含 F 加权）打分，
 * 没有 stage / F 档位 / 证据分层，**不能直接进通道 A 排名，也不能与新批次比分数**。
 * 这个脚本的作用是把"应该重算"从一句话变成一张可核对的表。
 *
 * 用法：pnpm opp:audit [--json]
 */
import { readFileSync } from "node:fs";
import { OPP_PARAMS, validateRecord } from "@horizons/shared/opportunity";

interface LegacyRecord {
  slug: string;
  title: string;
  batch?: string;
  scores?: { demand?: number; gap?: number; feasible?: number; timing?: number; monetize?: number };
  evidence?: Array<{ board?: string; ref?: string; layer?: string; origin_id?: string }>;
  outcome?: { status?: string };
}

const path = "content/opportunities.json";
const raw = JSON.parse(readFileSync(path, "utf8")) as { opportunities?: LegacyRecord[] };
const list = raw.opportunities ?? [];

const round = (x: number): number => Math.round(x * 10) / 10;

const rows = list.map((r) => {
  const s = r.scores ?? {};
  const D = s.demand ?? 0;
  const G = s.gap ?? 0;
  const F = s.feasible ?? 0;
  const T = s.timing ?? 0;
  const M = s.monetize ?? 0;

  // 旧口径：F 参与加权（0.30/0.25/0.20/0.15），且无 M
  const vOld = round(0.3 * D + 0.25 * G + 0.2 * F + 0.15 * T);
  // v2.3：F 退出，M 进入（0.30/0.25/0.25/0.20）
  const vNew = round(0.3 * D + 0.25 * G + 0.25 * M + 0.2 * T);

  const contract = validateRecord({
    stage: r.outcome?.status,
    V: vNew,
    F: undefined,
    channel: undefined,
    evidence: (r.evidence ?? []).map((e) => ({ layer: e.layer, origin_id: e.origin_id })),
  });

  return {
    slug: r.slug,
    batch: r.batch ?? "-",
    vOld,
    vNew,
    delta: round(vNew - vOld),
    l0: (r.evidence ?? []).filter((e) => e.layer === "L0").length,
    evidence: (r.evidence ?? []).length,
    errors: contract.errors.map((e) => e.code),
  };
});

const blocked = rows.filter((r) => r.errors.length > 0).length;
const avgDelta = rows.length ? round(rows.reduce((a, b) => a + b.delta, 0) / rows.length) : 0;
const missingL0 = rows.filter((r) => r.l0 === 0).length;

console.log(`\n历史记录 ${rows.length} 条｜不满足 v2.3 发布契约 ${blocked} 条｜缺 L0 证据 ${missingL0} 条`);
console.log(`V 口径变化（F 退出、M 进入）：平均 ${avgDelta >= 0 ? "+" : ""}${avgDelta} 分\n`);

const head = ["slug", "batch", "V旧", "V新", "Δ", "L0/证据", "契约缺口"];
const width = [26, 10, 6, 6, 7, 10, 30];
console.log(head.map((h, i) => h.padEnd(width[i]!)).join(""));
for (const r of rows) {
  console.log(
    [
      (r.slug.length > width[0]! - 1 ? `${r.slug.slice(0, width[0]! - 2)}…` : r.slug).padEnd(width[0]!),
      r.batch.padEnd(width[1]!),
      String(r.vOld).padEnd(width[2]!),
      String(r.vNew).padEnd(width[3]!),
      `${r.delta >= 0 ? "+" : ""}${r.delta}`.padEnd(width[4]!),
      `${r.l0}/${r.evidence}`.padEnd(width[5]!),
      (r.errors.join(",") || "ok").padEnd(width[6]!),
    ].join(""),
  );
}

console.log(`
处理要求（附录 C）：
  1. 历史记录一律以 scoring_version=legacy 展示，不参与通道 A 排名，不与新批次比较；
  2. 要重新参评必须按 v2.3 补齐：stage（分级判定式重算）、F 档位（四问 + 工期）、
     证据 layer/origin_id（并保证至少 1 条 L0）、facet 四维；
  3. 补齐后由 pnpm opp:run 重新打分，旧分只留在"历史"区，不覆盖、不改写。
  参考参数：E_min=${OPP_PARAMS.E_MIN}，λ=${OPP_PARAMS.LAMBDA}，每期上限 ${OPP_PARAMS.QUOTA.total} 条。`);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ total: rows.length, blocked, avgDelta, rows }, null, 2));
}
