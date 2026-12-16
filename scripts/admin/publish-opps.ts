/**
 * 机会榜 → D1。
 *
 * `content/opportunities.json` 是人工策展文件，没有采集流程，所以本脚本
 * 既是发布入口也是唯一的同步点 —— 改完 JSON 跑一次即可。
 *
 * 名次口径：每个批次内各自排名（批之间并列，跨批名次没有意义）。
 * v2.3 记录按 V 降序；历史记录没有 V，仍按 demand 降序 —— 与 /opportunity 页一致。
 * 所有批次都写进 D1 —— 后台的「线上机会」要能按批次回查，只留最新一批就查不到历史。
 * 前台不受影响：首页与 archive 都是构建期直接读这个 JSON，不走 D1。
 *
 * 用法：
 *   pnpm tsx scripts/admin/publish-opps.ts
 *   pnpm tsx scripts/admin/publish-opps.ts --full     # 建新版本号
 *   pnpm tsx scripts/admin/publish-opps.ts --no-d1
 */
import fs from "node:fs";
import path from "node:path";
import { batchKey } from "@horizons/shared/opportunity";
import { opportunityScore, opportunityV, type OppScores } from "../../apps/site/src/lib/opportunity";
import { syncBoardToD1, versionOf } from "./board-sync";
import type { PublishRow } from "./publish-board";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OPPS_PATH = path.join(ROOT, "content/opportunities.json");

interface OpportunityRecord {
  slug: string;
  batch: string;
  title: string;
  oneLiner?: string;
  audience?: string[];
  scores: OppScores;
  /** v2.3 口径：V 是主分数，F 与 V 并列展示；历史记录缺这两个字段 */
  V?: number;
  scoringVersion?: string;
  scoring_version?: string;
  [key: string]: unknown;
}

interface OpportunityFile {
  version?: string;
  updatedAt?: string;
  opportunities: OpportunityRecord[];
}

/**
 * 把 `updatedAt` 归一成 19 位 ISO。
 *
 * 版本号是六个榜共用的命名空间，长度不一致会让「按 version 排序」错位，
 * 后台也会把 `2026-11-10T12:00` 和 `2026-11-10T12:00:05` 当成两期。
 */
function isoVersion(raw: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw)) return versionOf();
  const base = raw.slice(0, 19);
  // 上游可能只写到分钟，补 00 秒而不是原样用 16 位
  return base.length === 19 ? base : `${base}:00`;
}

async function main(): Promise<void> {
  if (!fs.existsSync(OPPS_PATH)) {
    throw new Error(`找不到 ${OPPS_PATH}`);
  }
  const file = JSON.parse(fs.readFileSync(OPPS_PATH, "utf-8")) as OpportunityFile;
  const all = file.opportunities ?? [];
  if (all.length === 0) throw new Error("opportunities.json 里没有条目，拒绝发布空榜");

  /*
   * 批次号有两种格式：新的 2026-12-16 与历史的 2026-W44。
   * 不能直接排字符串 —— 'W' 大于所有数字，历史周批次会永远压在日期批次前面，
   * 名次表的「最新一批」就会认错。batchKey 把周格式换算成周一日期再比。
   */
  const batches = [...new Set(all.map((o) => o.batch))].sort((a, b) =>
    batchKey(b).localeCompare(batchKey(a)),
  );

  const rows: PublishRow[] = [];
  for (const batch of batches) {
    /*
     * 先算分再排序：v2.3 的主分数是 V（四项加权，F 不计入），
     * 历史记录没有 V，退回 v1.0 的五维综合分。批次内名次＝按各自口径降序。
     */
    const scored = all
      .filter((o) => o.batch === batch)
      .map((opp) => {
        const v23 = (opp.scoringVersion ?? opp.scoring_version) === "v2.3";
        const score = v23
          ? typeof opp.V === "number"
            ? opp.V
            : opportunityV(opp.scores)
          : opportunityScore(opp.scores);
        /* 同分时需求分高的靠前，再同分按 slug 稳定排序 */
        return { opp, score };
      })
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.opp.scores.demand - a.opp.scores.demand ||
          a.opp.slug.localeCompare(b.opp.slug),
      );

    const items = scored.map((s) => s.opp);
    scored.forEach(({ opp, score }, i) => {
      /* 每个批次内从 1 重新排名：批次之间是并列关系，跨批排名没有意义 */
      const rank = i + 1;
      rows.push({
        key: opp.slug,
        rank,
        score,
        // 机会榜是公开榜，不分层
        tier: "core",
        name: opp.title,
        url: null,
        cats: opp.audience?.length ? opp.audience : null,
        /* batch 以循环变量为准（opp.batch 可能存在空值，卡片的批次必须是确定值） */
        card: { ...opp, batch, rank, overall: score },
        /* 0024：批次写成列，后台的批次下拉按索引分组，不再解析每行卡片 */
        batch,
        detail: { data: opp, derived: { rank, score } },
      });
    });

    console.log(`[opps] 批次 ${batch}：${items.length} 条，榜首「${items[0]?.title}」`);
  }

  console.log(`[opps] 共 ${batches.length} 个批次 / ${rows.length} 条机会`);

  const res = await syncBoardToD1({
    board: "opps",
    rows,
    actor: process.env.GITHUB_ACTOR ?? "manual",
    /*
     * 默认增量：名次表只放最新一批（历史批次用不到名次表），原地替换即可。
     * 加 --full 才建版本，此时版本号取文件里的 updatedAt，同一批次重跑会被拒绝。
     */
    patch: !process.argv.includes("--full"),
    version: file.updatedAt ? isoVersion(file.updatedAt) : versionOf(),
  });

  if (!res.ok && res.error !== "missing-credentials") process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});