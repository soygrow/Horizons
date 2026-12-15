/**
 * 整卡内容体检：简介 + 流量总览 + 富化完整度。
 *
 * 只读，不写库。查的是「能不能上页面」，判据与生成端共用 scripts/fetch/card-rules.ts，
 * 避免出现「后台判合格、页面渲染不出来」的两套标准。
 *
 * 用法：
 *   pnpm exec tsx --env-file=.env.local scripts/admin/audit-card.ts
 *   pnpm exec tsx --env-file=.env.local scripts/admin/audit-card.ts --pool      # 连候选池一起扫
 *   pnpm exec tsx --env-file=.env.local scripts/admin/audit-card.ts --domain x.ai
 *
 * 修复走另一个脚本：scripts/admin/repair-card.ts（带 --write 才落库）。
 */
import "../fetch/config";
import { descProblem } from "../fetch/desc-rules";
import { aiInsightProblem, isPlaceholderDesc, trafficDecryptProblem } from "../fetch/card-rules";
import { createD1Client } from "./d1-client";

const has = (f: string) => process.argv.includes(f);
const arg = (f: string) => {
  const i = process.argv.indexOf(f);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

interface Card {
  name?: string;
  description?: string;
  trafficDecrypt?: { overview?: string; sections?: unknown[] } | null;
  aiInsight?: { intro?: string; question?: string } | null;
}

export interface AuditRow {
  key: string;
  desc: string;
  descIssue: string | null;
  tdIssue: string | null;
  insightIssue: string | null;
  visits: number | null;
}

export function auditCard(key: string, card: Card): AuditRow {
  const desc = String(card.description ?? "").trim();
  const descIssue = isPlaceholderDesc(desc, card.name, key)
    ? desc
      ? "占位简介"
      : "没有简介"
    : descProblem(card, desc);
  const visits = (card as { trafficMetrics?: { monthlyVisits?: number; visits?: number } }).trafficMetrics;
  return {
    key,
    desc,
    descIssue,
    tdIssue: trafficDecryptProblem(card.trafficDecrypt),
    insightIssue: aiInsightProblem(card.aiInsight),
    visits: visits?.monthlyVisits ?? visits?.visits ?? null,
  };
}

async function main() {
  const client = createD1Client();
  const only = arg("--domain");
  const withPool = has("--pool");

  const ver = (
    await client.query<{ version: string }>(
      "SELECT version FROM board_releases WHERE applied=1 ORDER BY created_at DESC LIMIT 1",
      [],
    )
  ).results[0]?.version;
  if (!ver) throw new Error("没有已应用的版本");

  const live = await client.query<{ item_key: string; card: string | null }>(
    "SELECT item_key, card FROM board_listed WHERE board='tools' AND version=?",
    [ver],
  );

  const rows: AuditRow[] = [];
  for (const r of live.results) {
    if (only && r.item_key !== only) continue;
    try {
      rows.push(auditCard(r.item_key, JSON.parse(r.card ?? "{}") as Card));
    } catch {
      /* 坏 JSON 单独算一类 */
      rows.push({ key: r.item_key, desc: "", descIssue: "card 不是合法 JSON", tdIssue: null, insightIssue: null, visits: null });
    }
  }

  const show = (label: string, list: AuditRow[], pick: (r: AuditRow) => string | null) => {
    const hit = list.filter((r) => pick(r));
    console.log(`\n${label}：${hit.length} 条`);
    for (const r of hit.slice(0, 30)) {
      console.log(`  ${r.key}｜${pick(r)}${r.visits !== null ? `｜月访问 ${r.visits.toLocaleString()}` : ""}`);
    }
    if (hit.length > 30) console.log(`  …（其余 ${hit.length - 30} 条略）`);
    return hit;
  };

  console.log(`线上版本 ${ver}，工具 ${rows.length} 条${only ? `（只看 ${only}）` : ""}`);

  const descBad = show("① 简介不合格（占位 / 过短 / 被截断）", rows, (r) => r.descIssue);
  const tdBad = show("② 流量总览不合格（缺 / overview 空 / 不足 3 段）", rows, (r) => r.tdIssue);
  const aiBad = show("③ AI 解读为空（有 analyzedAt 但没内容）", rows, (r) => r.insightIssue);

  const overlap = descBad.filter((r) => tdBad.includes(r)).length;
  console.log(
    `\n汇总：${rows.length} 条中，简介 ${descBad.length} 条不合格（${((descBad.length / rows.length) * 100).toFixed(2)}%）、` +
      `流量总览 ${tdBad.length} 条（${((tdBad.length / rows.length) * 100).toFixed(2)}%）、` +
      `空解读 ${aiBad.length} 条；简介与流量同时坏 ${overlap} 条`,
  );

  if (!withPool) {
    console.log("\n加 --pool 可同时体检候选池（board_items），那里才是下一版要上线的数据");
    return;
  }

  const pool = await client.query<{ item_key: string; status: string | null; card: string | null }>(
    "SELECT item_key, status, card FROM board_items WHERE board='tools' AND card IS NOT NULL",
    [],
  );
  const poolRows: AuditRow[] = [];
  for (const r of pool.results) {
    if (only && r.item_key !== only) continue;
    try {
      poolRows.push(auditCard(r.item_key, JSON.parse(r.card ?? "{}") as Card));
    } catch {
      /* ignore */
    }
  }
  console.log(`\n=== 候选池 ${poolRows.length} 条 ===`);
  console.log(`  简介不合格 ${poolRows.filter((r) => r.descIssue).length}`);
  console.log(`  流量总览不合格 ${poolRows.filter((r) => r.tdIssue).length}`);
  for (const r of poolRows.filter((x) => x.descIssue || x.tdIssue).slice(0, 20)) {
    console.log(`  ${r.key}｜${r.descIssue ?? "-"}｜${r.tdIssue ?? "-"}`);
  }
}

void main();
