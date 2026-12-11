/**
 * 存量语义清洗：对已经在榜的条目做一次「核心卖点是不是 AI」的全量复核。
 *
 * 为什么单独一个脚本：线上榜单还留着历史上靠关键词混进来的条目
 * （剪贴板、返利、DevOps、SEO 平台…）。这类问题不是流量问题，audit-existing
 * 看不到 —— 它只判规模与存活。要发现它们，只能逐条读名称和简介。
 *
 * 成本：每条一次 LLM 调用（约 300 token 输入），500 条约 15 万 token，
 * deepseek-flash 级别可以忽略。跑一次约 4~6 分钟（并发 6）。
 *
 * 输出 content/tools-relevance.json 供人工过目，默认不动榜单。
 * 确认后再用 --apply 交给 apply-exclusions 拉黑，链路与后台点「拉黑」一致。
 *
 * 用法：
 *   pnpm tsx scripts/admin/relevance-sweep.ts --dry          # 只出清单
 *   pnpm tsx scripts/admin/relevance-sweep.ts --limit=50     # 先抽查 50 条
 *   pnpm tsx scripts/admin/relevance-sweep.ts --apply --min-confidence=0.8
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import "../fetch/config"; // 副作用导入：加载 .env.local
import { hasLLM, llmLabel } from "../fetch/sources/llm";
import { llmRelevanceOf, type RelevanceVerdict } from "../fetch/relevance-llm";
import { arg, hasFlag } from "./cli";
import { d1Configured } from "./d1-client";
import { readListedTools } from "./hydrate-tools";
import type { AITool } from "@horizons/shared";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OUT_PATH = path.join(ROOT, "content/tools-relevance.json");

interface Flagged {
  domain: string;
  name: string;
  coreClaim: string;
  confidence: number;
  monthlyVisits?: number;
}

/** 并发上限：与采集链路共用网关，压太满会被限流 */
const CONCURRENCY = 6;

function visitsOf(t: AITool): number | undefined {
  return (t as { trafficMetrics?: { monthlyVisits?: number } }).trafficMetrics
    ?.monthlyVisits;
}

async function main(): Promise<void> {
  if (!hasLLM()) {
    console.error("[sweep] 未配置 LLM_API_KEY / DASHSCOPE_API_KEY，无法复核");
    process.exit(1);
  }
  if (!d1Configured()) {
    console.error("[sweep] 没有 D1 通道，读不到线上榜单");
    process.exit(1);
  }

  const { version, tools } = await readListedTools();
  const rawLimit = Number(arg("--limit") ?? "");
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, tools.length)
      : tools.length;
  const rawMin = Number(arg("--min-confidence") ?? "");
  const minConfidence = Number.isFinite(rawMin) && rawMin > 0 ? rawMin : 0.7;
  const targets = tools.slice(0, limit);

  console.log(
    `[sweep] 复核 ${targets.length}/${tools.length} 条（D1 版本 ${version}）｜` +
      `模型 ${llmLabel()}｜判非 AI 门槛 ${minConfidence}`,
  );

  const flagged: Flagged[] = [];
  const skipped: string[] = [];
  let done = 0;
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const i = cursor++;
      if (i >= targets.length) return;
      const t = targets[i];
      const v: RelevanceVerdict | null = await llmRelevanceOf(t);
      done++;
      if (done % 20 === 0 || done === targets.length) {
        console.log(
          `[sweep] 进度 ${done}/${targets.length}｜已判定非 AI ${flagged.length}`,
        );
      }
      if (!v) {
        skipped.push(t.domain);
        continue;
      }
      if (!v.isAi && v.confidence >= minConfidence) {
        flagged.push({
          domain: t.domain,
          name: t.name,
          coreClaim: v.coreClaim,
          confidence: v.confidence,
          monthlyVisits: visitsOf(t),
        });
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  flagged.sort((a, b) => (b.monthlyVisits ?? 0) - (a.monthlyVisits ?? 0));

  const report = {
    generatedAt: new Date().toISOString(),
    version,
    total: tools.length,
    checked: targets.length,
    minConfidence,
    flagged,
    failed: skipped,
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(
    `${OUT_PATH}.tmp`,
    JSON.stringify(report, null, 2) + "\n",
    "utf-8",
  );
  fs.renameSync(`${OUT_PATH}.tmp`, OUT_PATH);

  console.log(
    `[sweep] 判非 AI ${flagged.length} 条｜调用失败 ${skipped.length} 条` +
      `｜清单已写入 content/tools-relevance.json`,
  );
  for (const f of flagged.slice(0, 30)) {
    console.log(
      `  - ${f.domain.padEnd(28)} ${String(f.monthlyVisits ?? "-").padStart(9)}  ${f.coreClaim}（${Math.round(f.confidence * 100)}%）`,
    );
  }
  if (flagged.length > 30)
    console.log(`  … 其余 ${flagged.length - 30} 条见清单文件`);

  /*
   * 分批下榜：172 条一次性拉黑等于砍掉三成榜单，名次会整体跳变，
   * 读者看到的是「榜单缩水」而不是「质量变好」。所以按流量分档处理，
   * 先动影响最大、误判最少的那一档。
   */
  const rawVisits = Number(arg("--min-visits") ?? "");
  const minVisits = Number.isFinite(rawVisits) && rawVisits > 0 ? rawVisits : 0;
  const toDrop = flagged.filter((f) => (f.monthlyVisits ?? 0) >= minVisits);

  if (!hasFlag("--apply") || toDrop.length === 0) {
    if (flagged.length) console.log("[sweep] 未加 --apply，榜单未改动");
    console.log(
      JSON.stringify({
        checked: targets.length,
        flagged: flagged.length,
        droppable: toDrop.length,
        applied: 0,
      }),
    );
    return;
  }

  /*
   * 交给 apply-exclusions 而不是自己写 SQL：那边已经处理好三件事
   * （写 tool_exclusions、清队列、派发 publish-tools 重建版本），
   * 自己拼一套迟早会漏掉其中一步，变成「后台点了线上没动」。
   */
  const domains = toDrop.map((f) => f.domain).join(",");
  console.log(`[sweep] 拉黑 ${toDrop.length} 条并派发重建：${domains}`);
  if (toDrop.length < flagged.length) {
    console.log(
      `[sweep] 另有 ${flagged.length - toDrop.length} 条低于 --min-visits，本次保留`,
    );
  }
  execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      path.join(ROOT, "scripts/admin/apply-exclusions.ts"),
      `--blacklist=${domains}`,
      "--note=存量语义复核：核心卖点不是 AI",
    ],
    { stdio: "inherit", cwd: ROOT },
  );
  console.log(
    JSON.stringify({
      checked: targets.length,
      flagged: flagged.length,
      droppable: toDrop.length,
      applied: toDrop.length,
    }),
  );
}

main().catch((e) => {
  console.error("[sweep] 失败：", e);
  process.exit(1);
});
