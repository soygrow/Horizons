#!/usr/bin/env tsx
/**
 * 机会榜 v2.3 单期运行入口（14.1 / 14.2 / 14.3）。
 *
 * 输入一份候选 JSON（结构见 scripts/opportunity/README.md），输出：
 *   1. 每条候选死在第几层、为什么（这是复盘的主要素材）；
 *   2. 本期入选清单（通道 A ≤3 + 技术驱动 1 + 探索 1，上限 5）；
 *   3. 契约校验结果（必须为 0 才允许发布）。
 *
 * 用法：
 *   pnpm opp:run --input content/opportunity-candidates.json
 *   pnpm opp:run --input x.json --out content/opportunity-run.json --dry
 */
import { readFileSync, writeFileSync } from "node:fs";
import { runOpportunityPipeline, type OppDraft, type OppHistoryEntry, type OppLlmVerdicts } from "@horizons/shared/opportunity";

interface RunInput {
  batch?: string;
  today?: string;
  boardTop10?: string[];
  history?: OppHistoryEntry[];
  llm?: Record<string, OppLlmVerdicts>;
  drafts: OppDraft[];
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const flag = (name: string): boolean => process.argv.includes(`--${name}`);

const inputPath = arg("input");
if (!inputPath) {
  console.error("用法: pnpm opp:run --input <candidates.json> [--out <result.json>] [--dry]");
  process.exit(1);
}

const raw = JSON.parse(readFileSync(inputPath, "utf8")) as RunInput;
if (!Array.isArray(raw.drafts) || raw.drafts.length === 0) {
  console.error("输入里没有 drafts");
  process.exit(1);
}

const batch = arg("batch") ?? raw.batch ?? "unlabeled";
const result = runOpportunityPipeline({
  drafts: raw.drafts,
  batch,
  today: arg("today") ?? raw.today,
  boardTop10: raw.boardTop10,
  history: raw.history,
  llm: raw.llm,
  select: !flag("no-select"),
});

const { funnel, plan, results, contractErrors } = result;

console.log(`\n批次 ${batch}｜候选 ${funnel.candidates} → 过硬阻断 ${funnel.afterHardBlockers} → 过 G0/G1/G2 ${funnel.afterG0G1G2} → 过 G3 ${funnel.afterG3} → 合格 ${funnel.eligible}`);

if (results.length > 0) {
  console.log("\n未入选原因（按条目）");
  for (const r of results) {
    if (r.ok) continue;
    console.log(`  - ${r.draft.slug}: ${r.rejections.map((x) => `${x.code}(${x.detail})`).join(" | ")}`);
  }
}

if (plan) {
  console.log(`\n本期入选 ${plan.published.length} 条（A ${plan.slots.channelA}｜技术驱动 ${plan.slots.techDriven}｜探索 ${plan.slots.exploratory}）`);
  for (const p of plan.published) {
    const s = p.scores;
    console.log(
      `  [${p.channel}] ${p.draft.slug}  V=${s?.V} (D${s?.D}/G${s?.G}/M${s?.M}/T${s?.T})  E=${s?.E}  F=${p.f_grade}  ${p.stage}`,
    );
  }
  for (const reason of plan.slots.reason) console.log(`  · ${reason}`);
  if (plan.deferred.length > 0) {
    console.log(`\n转入下周候选池 ${plan.deferred.length} 条：${plan.deferred.map((d) => d.draft.slug).join(", ")}`);
  }
}

if (contractErrors.length > 0) {
  console.error("\n契约校验失败（不得发布）：");
  for (const e of contractErrors) {
    console.error(`  - ${e.slug}: ${e.errors.map((x) => `${x.code} ${x.detail}`).join("; ")}`);
  }
}

const outPath = arg("out");
if (outPath && !flag("dry")) {
  writeFileSync(
    outPath,
    `${JSON.stringify(
      {
        batch,
        generatedAt: new Date().toISOString(),
        funnel,
        published: plan?.published.map((p) => ({
          slug: p.draft.slug,
          channel: p.channel,
          stage: p.stage,
          f_grade: p.f_grade,
          scores: p.scores,
          e_flags: p.e_flags,
        })),
        slots: plan?.slots,
        contractErrors,
        rejected: results.filter((r) => !r.ok).map((r) => ({ slug: r.draft.slug, rejections: r.rejections })),
      },
      null,
      2,
    )}\n`,
  );
  console.log(`\n已写入 ${outPath}`);
}

if (contractErrors.length > 0) process.exit(1);
