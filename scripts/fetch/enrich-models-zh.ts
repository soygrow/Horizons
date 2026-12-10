import fs from "node:fs";
import path from "node:path";
import "./config"; // 副作用导入：触发 .env.local 加载
import { needsZh, translateModelDescs, type DescModel } from "../collect/desc-zh";

/**
 * 模型中文简介（本地构建缓存版）：把 content/models.json 里的英文 desc 翻成中文写进 descZh。
 *
 * 线上链路已经不需要这个脚本 —— 采集（scripts/collect/index.mjs）写 D1 前会就地翻译，
 * hydrate 回来的缓存自带 descZh。这里保留，是给「只想在本地补一遍文案」的场景用：
 *   pnpm hydrate:models && pnpm run enrich:models:zh
 *
 * 判定与文案规则都在 scripts/collect/desc-zh.ts，两个入口共用一套，改 prompt 只改一处。
 *
 * 用法：pnpm run enrich:models:zh [--dry] [--limit N]
 */

const MODELS_PATH = path.resolve(process.cwd(), "content/models.json");

function load(): DescModel[] {
  try {
    const raw = JSON.parse(fs.readFileSync(MODELS_PATH, "utf-8")) as DescModel[] | { models?: DescModel[] };
    return Array.isArray(raw) ? raw : (raw.models ?? []);
  } catch {
    return [];
  }
}

/** 保持原文件形状：数组就写数组，包了一层 models 就写回 models */
function save(models: DescModel[]): void {
  const raw = JSON.parse(fs.readFileSync(MODELS_PATH, "utf-8")) as DescModel[] | { models?: DescModel[] };
  const payload = Array.isArray(raw) ? models : { ...raw, models };
  fs.writeFileSync(MODELS_PATH, JSON.stringify(payload, null, 2) + "\n", "utf-8");
}

function argLimit(): number {
  const i = process.argv.indexOf("--limit");
  if (i >= 0) {
    const n = parseInt(process.argv[i + 1] ?? "", 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry");
  const models = load();
  const pending = models.filter(needsZh).length;

  if (pending === 0) {
    console.log("[models-zh] 没有需要翻译的模型简介");
    return;
  }
  if (dry) {
    console.log(`[models-zh] 待翻译 ${pending} 条（dry-run 未写入）`);
    return;
  }

  const stats = await translateModelDescs(models, { limit: argLimit() });
  if (stats.skipped) return;
  if (stats.translated > 0) save(models);
  console.log(
    `[models-zh] 完成：成功 ${stats.translated}｜失败 ${stats.failed}｜写入 ${MODELS_PATH}`,
  );
}

main().catch((e) => {
  console.error("[models-zh] 失败：", e);
  process.exit(1);
});