/**
 * 发布一个批次的机会：候选池 → content/opportunities.json → D1。
 *
 *   pnpm tsx scripts/admin/publish-opps-batch.ts --batch 2026-12-16
 *   pnpm tsx scripts/admin/publish-opps-batch.ts --batch 2026-12-16 --no-d1
 *
 * 为什么发布要单独一步、而不是生成完就上：
 * 生成结果先落在候选池，人在后台逐条看、逐条拒，留下的再发布。
 * 发布前的任何操作（拒绝、补位）都只动候选池，线上始终是上一次的稳定版本。
 *
 * 条数约束（v2.3 / 9.1）：**上限 5 条、不设下限**。为凑满 5 条而补位是被明确
 * 禁止的失败模式，所以不再要求「正好 5 条」；只有 0 条（没东西可发）时才拦住。
 * 多于 5 条说明补位时没先把多余的标掉，也要拦住让人先处理。
 *
 * v2.3 记录还必须在发布前过四项发布契约（14.3），校验不过就不写文件、不写 D1。
 */
import "../fetch/config";

import fs from "node:fs";
import path from "node:path";

import { assertRecord, batchKey, isBatchId, todayBatch } from "@horizons/shared/opportunity";

import { listCandidates, markPublished } from "./board-items";
import { hydrateOppsToFile } from "./hydrate-opps";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OPPS_PATH = path.join(ROOT, "content/opportunities.json");
const BATCH_MAX = 5;

interface OpportunityRecord {
  slug: string;
  batch: string;
  title: string;
  scores?: Record<string, number>;
  evidence?: Array<{ board?: string; ref?: string; layer?: string; origin_id?: string }>;
  /** v2.3 契约字段（两个命名都接受：站点记录用 camelCase，流水线产物用 snake_case） */
  scoringVersion?: string;
  scoring_version?: string;
  stage?: string;
  channel?: string;
  f?: string;
  f_grade?: string;
  V?: number;
  baseline_period?: string;
  [key: string]: unknown;
}

interface OpportunityFile {
  version?: string;
  updatedAt?: string;
  opportunities: OpportunityRecord[];
}

function argValue(name: string, env: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const fromArg = i >= 0 ? process.argv[i + 1] : undefined;
  return (fromArg ?? process.env[env] ?? "").trim();
}

async function main(): Promise<void> {
  /* 留空 = 北京时间的今天；历史 YYYY-Www 批次仍可手动发布 */
  const batch = argValue("batch", "OPP_BATCH") || todayBatch();
  if (!isBatchId(batch)) {
    throw new Error(`批次号必须是 YYYY-MM-DD（历史批次 YYYY-Www 也接受），收到「${batch}」`);
  }

  /*
   * 缓存文件不再入库（.gitignore），CI checkout 出来是没有的。
   * 这次发布要合并历史批次，所以先按 D1 当前版本还原一份 —— 否则发布会因为
   * 「文件不存在」失败，或者更糟：只写进这一批、把前面几批从线上挤掉。
   */
  if (!fs.existsSync(OPPS_PATH)) {
    const n = await hydrateOppsToFile();
    console.log(`[opps] 本地无缓存，已按 D1 当前版本还原 ${n} 条历史条目`);
  }
  const file = JSON.parse(fs.readFileSync(OPPS_PATH, "utf8")) as OpportunityFile;

  /* 候选池是唯一来源：拒绝过的（status=rejected）与整批废弃的（discarded）都不参与发布 */
  const pool = await listCandidates<OpportunityRecord>("opps");
  const inBatch = pool.filter((c) => c.card?.batch === batch);
  const candidates = inBatch.filter((c) => c.status !== "rejected" && c.status !== "discarded");
  const rejected = inBatch.filter((c) => c.status === "rejected").length;
  const discarded = inBatch.filter((c) => c.status === "discarded").length;

  if (candidates.length < 1 || candidates.length > BATCH_MAX) {
    throw new Error(
      `批次 ${batch} 当前可发布 ${candidates.length} 条，v2.3 要求 1–${BATCH_MAX} 条` +
        (discarded
          ? `（该批次已废弃 ${discarded} 条，不能发布）`
          : candidates.length > BATCH_MAX
            ? `（超上限，先标掉多余的候选）`
            : rejected
              ? `（已拒绝 ${rejected} 条；不要求补位，留下的就是本批）`
              : "（候选没生成？）"),
    );
  }

  const items = candidates.map((c) => c.card!);
  for (const c of candidates) {
    const item = c.card!;
    if (!item.slug || !item.title) throw new Error(`候选 ${c.itemKey} 缺少 slug 或 title`);
    if (!item.scores) throw new Error(`候选 ${item.slug} 缺少 scores`);
    if (!item.evidence?.length) throw new Error(`候选 ${item.slug} 缺少 evidence`);

    // v2.3 记录：发布前过四项契约，缺项直接中断（不允许降级入库）
    const version = item.scoringVersion ?? item.scoring_version;
    if (version === "v2.3") {
      const evidence = (item.evidence ?? []) as Array<{ layer?: string; origin_id?: string }>;
      assertRecord({
        stage: item.stage as string | undefined,
        V: (typeof item.V === "number" ? item.V : (item.scores as Record<string, unknown> | undefined)?.V) as
          | number
          | undefined,
        F: (item.f ?? item.f_grade) as string | undefined,
        channel: item.channel as string | undefined,
        evidence: evidence.map((e) => ({ layer: e.layer, origin_id: e.origin_id })),
        scoring_version: version,
        baseline_period: item.baseline_period as string | undefined,
      });
    }
  }

  /* 同一批次重发要覆盖，不能让旧条目和新条目并存 */
  const others = (file.opportunities ?? []).filter((o) => o.batch !== batch);
  /* 不能直接比字符串：'W' 大于所有数字，历史周批次会永远排到日期批次后面 */
  const merged = [...others, ...items].sort((a, b) => batchKey(a.batch).localeCompare(batchKey(b.batch)));

  file.opportunities = merged;
  file.updatedAt = new Date().toISOString().slice(0, 19);

  fs.writeFileSync(OPPS_PATH, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  console.log(
    `[opps] 已写入 ${batch}：${items.length} 条，文件共 ${merged.length} 条 / ${
      new Set(merged.map((o) => o.batch)).size
    } 个批次`,
  );

  /* 同步 D1 交给现成的发布脚本，避免两套名次算法各算一遍 */
  if (!process.argv.includes("--no-d1")) {
    const { execFileSync } = await import("node:child_process");
    execFileSync("pnpm", ["exec", "tsx", "scripts/admin/publish-opps.ts"], {
      cwd: ROOT,
      stdio: "inherit",
    });
    const marked = await markPublished("opps", items.map((o) => o.slug));
    console.log(`[opps] 候选池已标记上线 ${marked} 条`);
  } else {
    console.log("[opps] --no-d1：只改了文件，没有同步数据库");
  }

  console.log("::notice::发布完成：D1 已更新，工作流会派发 Deploy Site 按库重建");
}

main().catch((e) => {
  console.error(`[opps] 发布失败：${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});