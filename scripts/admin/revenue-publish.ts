/**
 * 发布收入信号榜（CLI）：把一个 draft 批次切成线上生效。
 *
 * 校验与切指针在 scripts/lib/revenue-publish.ts，和闸门自动发布共用同一份实现。
 *
 * 用法：
 *   pnpm exec tsx scripts/admin/revenue-publish.ts
 *   pnpm exec tsx scripts/admin/revenue-publish.ts --batch 2026-12-03T10:15:00
 *   pnpm exec tsx scripts/admin/revenue-publish.ts --allow-stale
 */
import { createD1Client } from "../admin/d1-client";
import { publishBatch } from "../lib/revenue-publish";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main() {
  const result = await publishBatch(createD1Client(), {
    batchId: arg("batch"),
    allowStale: hasFlag("allow-stale"),
  });

  if (!result.published) {
    console.log(`[revenue] 批次 ${result.id}：${result.reason ?? "未发布"}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});