/**
 * 历史记录重算为 v2.3：把「换个权重重算」这种假重算挡在门外。
 *
 *   pnpm opp:recompute --report                  # 30 条工单：每条缺什么
 *   pnpm opp:recompute --draft drafts/a.json     # 按人工判断升级一条
 *
 * 为什么不能机械换算：V 的四维里 G（缺口）要三块带指认的判断、M 要 WTP 层级、
 * T 要可封顶时间与闭合性、E 要 L0 覆盖——这些在 v1.0 记录里都没存。
 * 拿 v1.0 的 gap 分数去冒充 G，数字会好看，但那是把旧判断重新包装成新判断。
 *
 * 所以本脚本只做两件机械活：把缺项列清楚（--report），
 * 校验人工补的判断是否真的过了判据（--draft）。判断本身必须由人给。
 */
import "../fetch/config";

import fs from "node:fs";
import path from "node:path";

import {
  OPP_SCORING_VERSION,
  assertRecord,
  runOpportunityPipeline,
  type OppDraft,
} from "@horizons/shared/opportunity";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OPPS_PATH = path.join(ROOT, "content/opportunities.json");

interface LegacyRecord {
  slug: string;
  title: string;
  batch: string;
  scoringVersion?: string;
  scoring_version?: string;
  stage?: string;
  channel?: string;
  f?: string;
  V?: number;
  e?: number;
  baseline_period?: string;
  status?: string;
  evidence?: Array<{ board?: string; ref?: string; note?: string; layer?: string; origin_id?: string; observed_at?: string; claims?: string[] }>;
  draft?: Record<string, unknown>;
  [key: string]: unknown;
}

interface Payload {
  opportunities: LegacyRecord[];
  [key: string]: unknown;
}

const V23 = "v2.3";

function isV23(rec: LegacyRecord): boolean {
  return (rec.scoringVersion ?? rec.scoring_version) === V23;
}

/** 一条历史记录离 v2.3 还差什么：逐项列出，不做「大概齐」的判断 */
function gapsOf(rec: LegacyRecord): string[] {
  const gaps: string[] = [];
  if (!rec.stage) gaps.push("stage（validated_market / exploratory）");
  if (typeof rec.V !== "number") gaps.push("V");
  if (!rec.f) gaps.push("F 档");
  if (!rec.channel) gaps.push("channel");
  if (!rec.baseline_period) gaps.push("baseline_period");
  if (!rec.evidence?.length) gaps.push("evidence");
  else {
    if (!rec.evidence.some((e) => e.layer === "L0")) gaps.push("evidence 缺 L0");
    if (rec.evidence.some((e) => !e.origin_id)) gaps.push("evidence 缺 origin_id");
    if (rec.evidence.some((e) => !e.layer)) gaps.push("evidence 缺 layer");
    if (rec.evidence.some((e) => !e.claims?.length)) gaps.push("evidence 缺 claims（G1 无法判）");
  }
  if (!rec.draft) gaps.push("draft（G/M/T/E 的原始判断）");
  return gaps;
}

function report(payload: Payload): void {
  const legacy = payload.opportunities.filter((r) => !isV23(r));
  const rows = legacy.map((r) => ({ slug: r.slug, batch: r.batch, gaps: gapsOf(r) }));

  console.log(`历史记录 ${legacy.length} 条（v2.3 已升级 ${payload.opportunities.length - legacy.length} 条）`);
  const tally = new Map<string, number>();
  for (const row of rows) for (const g of row.gaps) tally.set(g, (tally.get(g) ?? 0) + 1);
  console.log("\n缺项统计：");
  for (const [g, n] of [...tally.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(3)} 条  ${g}`);
  console.log("\n逐条工单：");
  for (const row of rows) {
    console.log(`- ${row.slug}（${row.batch}）`);
    console.log(`    缺：${row.gaps.join("、") || "无"}`);
  }
  console.log("\n人工补的判断请写成 drafts/<slug>.json，再跑 --draft drafts/<slug>.json。");
}

async function upgrade(draftPath: string): Promise<void> {
  const payload = JSON.parse(fs.readFileSync(OPPS_PATH, "utf8")) as Payload;
  const spec = JSON.parse(fs.readFileSync(draftPath, "utf8")) as {
    slug: string;
    draft: Record<string, unknown>;
    baseline_period?: string;
  };
  const rec = payload.opportunities.find((o) => o.slug === spec.slug);
  if (!rec) throw new Error(`找不到 ${spec.slug}`);

  /* 证据从原记录继承：重算的是判断，不是重新找证据 */
  const evidence = (rec.evidence ?? [])
    .filter((e) => e.layer && e.origin_id && e.observed_at)
    .map((e) => ({
      origin_id: String(e.origin_id),
      layer: e.layer as OppDraft["evidence"][number]["layer"],
      derivation: "direct" as const,
      observed_at: String(e.observed_at),
      source_type: (e.board === "trends" ? "traffic_estimate" : e.board === "tools" ? "official_pricing" : e.board === "github" ? "github_meta" : "community_voice") as OppDraft["evidence"][number]["source_type"],
      claims: (e.claims ?? []) as OppDraft["evidence"][number]["claims"],
      excerpt: e.note,
    }));

  const draft = {
    ...spec.draft,
    id: rec.slug,
    slug: rec.slug,
    batch: rec.batch,
    title: rec.title,
    evidence,
    scoring_version: OPP_SCORING_VERSION,
    baseline_period: spec.baseline_period,
  } as unknown as OppDraft;

  const out = runOpportunityPipeline({ drafts: [draft], batch: rec.batch, select: false });
  const ev = out.results[0];
  if (!ev?.ok) {
    const detail = ev?.rejections.map((r) => `${r.stage}/${r.code}: ${r.detail}`).join("\n") ?? "没有结果";
    throw new Error(`判据未过，不接受升级：\n${detail}`);
  }

  const next: LegacyRecord = {
    ...rec,
    scoringVersion: V23,
    scoring_version: V23,
    stage: ev.stage,
    channel: ev.channel,
    f: ev.f_grade,
    V: ev.scores?.V,
    e: ev.scores?.E,
    baseline_period: spec.baseline_period,
    draft: spec.draft,
    evidence: (rec.evidence ?? []).map((e, i) => ({
      ...e,
      layer: e.layer ?? evidence[i]?.layer,
      origin_id: e.origin_id ?? evidence[i]?.origin_id,
    })),
  };

  assertRecord({
    stage: next.stage as OppDraft["stage"] as never,
    V: next.V,
    F: next.f as never,
    channel: next.channel as never,
    evidence: (next.evidence ?? []).map((e) => ({ layer: e.layer ?? "", origin_id: e.origin_id ?? "" })),
    scoring_version: V23,
    baseline_period: next.baseline_period,
  });

  payload.opportunities = payload.opportunities.map((o) => (o.slug === rec.slug ? next : o));
  fs.writeFileSync(OPPS_PATH, JSON.stringify(payload, null, 2));
  console.log(
    `已升级 ${rec.slug}：V ${next.V} · E ${next.e} · F ${next.f} · ${next.stage} · 通道 ${next.channel}`,
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const draftIdx = args.indexOf("--draft");

  if (draftIdx >= 0) {
    const file = args[draftIdx + 1];
    if (!file) throw new Error("--draft 后面要给文件路径");
    await upgrade(file);
    return;
  }

  report(JSON.parse(fs.readFileSync(OPPS_PATH, "utf8")) as Payload);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
