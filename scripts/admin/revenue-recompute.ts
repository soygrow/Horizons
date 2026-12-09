/**
 * 收入信号榜重算（CLI）。
 *
 * 计算与写库都在 scripts/lib/revenue-build.ts，这里只解析参数、打印结果 ——
 * 同一份实现被「后台一键重算」「工具榜发布后自动补录」「每周增量巡查」共用。
 *
 * 用法：
 *   pnpm exec tsx scripts/admin/revenue-recompute.ts
 *   pnpm exec tsx scripts/admin/revenue-recompute.ts --note "补了 12 月流量"
 *   pnpm exec tsx scripts/admin/revenue-recompute.ts --refresh   # 忽略缓存快照
 */
import { gateDiff, runRevenueRecompute } from "../lib/revenue-build";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main() {
  const result = await runRevenueRecompute({
    note: arg("note"),
    refresh: hasFlag("refresh"),
  });

  const verdict = gateDiff(result.diff);
  console.log(
    `[revenue] 自动发布闸门：${verdict.ok ? "可通过" : "需人工确认"}` +
      (verdict.reasons.length ? ` · ${verdict.reasons.join("；")}` : ""),
  );
  console.log(
    `[revenue] 草稿 ${result.id} 待发布：pnpm exec tsx scripts/admin/revenue-publish.ts`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});