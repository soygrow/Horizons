import fs from "node:fs";
import path from "node:path";
import type { GitHubRepo } from "@horizons/shared";
import { tidyZhDeep } from "../fetch/github-utils";

/**
 * 收掉中文情报里「汉字 空格 汉字」的空格。
 *
 * 为什么要有这一步：`enrich-github-insight.ts` 会把模型输出里的英文缩写换成
 * 中文（API→接口、LLM→大模型），但模型给英文留的两侧空格原样留着，于是
 * "调用其 API 执行" 变成 "调用其 接口 执行"。汉字之间的空格在中文排版里
 * 是错的，详情页读起来像断句。存量 1505 条里 1222 条（81%）中招。
 *
 * 生成侧已经修好（新条目不会再脏），这个脚本负责把**已入库的存量**洗一遍。
 * 它挂在 publish-github.yml 的「中文情报回写 D1」之前，所以每次发布都会
 * 顺带洗一遍全榜 —— 不需要谁记得单独跑，也不用重跑 LLM（纯正则，毫秒级）。
 *
 * 幂等：已经干净的数据再过一遍不会产生任何变化，日志打「无需清洗」，文件不重写。
 *
 * 用法（本地要先 hydrate 出 content/github.json）：
 *   pnpm tsx scripts/admin/tidy-github-zh.ts
 *   pnpm tsx scripts/admin/tidy-github-zh.ts --dry-run   # 只报数，不落盘
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const GITHUB_PATH = path.join(ROOT, "content/github.json");

/**
 * 只洗这四处：前两个是模型生成的中文情报，readmeSummary 偶尔也是中文摘要，
 * descriptionZh 是发布时翻的英文简介 —— 同样会把「调用其 API 执行」翻成
 * 「调用其 接口 执行」，一起洗掉。
 */
const FIELDS = ["insight", "derivative", "readmeSummary", "descriptionZh"] as const;

type Board = {
  updatedAt?: string;
  ruleVersion?: string;
  scoreModel?: string;
  repos?: GitHubRepo[];
};

type Repo = GitHubRepo & Record<string, unknown>;

function main(): void {
  const dryRun = process.argv.includes("--dry-run");

  if (!fs.existsSync(GITHUB_PATH)) {
    console.error(
      `[tidy] 找不到 ${GITHUB_PATH}\n` +
        `       这是构建缓存（不入库），先跑 pnpm exec tsx scripts/admin/hydrate-github.ts 还原。`,
    );
    process.exit(1);
  }

  const board = JSON.parse(fs.readFileSync(GITHUB_PATH, "utf-8")) as Board;
  const repos = (board.repos ?? []) as Repo[];

  let touchedRepos = 0;
  let totalGaps = 0;
  const perField: Record<string, { repos: number; gaps: number }> = {};

  for (const repo of repos) {
    let repoChanged = false;
    for (const field of FIELDS) {
      const v = repo[field];
      if (v == null) continue;
      const [next, gaps] = tidyZhDeep(v);
      if (gaps === 0) continue;
      repo[field] = next;
      repoChanged = true;
      totalGaps += gaps;
      const s = (perField[field] ??= { repos: 0, gaps: 0 });
      s.repos += 1;
      s.gaps += gaps;
    }
    if (repoChanged) touchedRepos += 1;
  }

  if (touchedRepos === 0) {
    console.log(`[tidy] ${repos.length} 条情报已是干净的，无需清洗`);
    return;
  }

  const detail = Object.entries(perField)
    .map(([k, v]) => `${k} ${v.repos} 条/${v.gaps} 处`)
    .join("，");
  console.log(`[tidy] ${repos.length} 条里 ${touchedRepos} 条有汉字间空格，共收掉 ${totalGaps} 处（${detail}）`);

  if (dryRun) {
    console.log("[tidy] --dry-run：未写入文件");
    return;
  }

  /* 与 hydrate-github 写出的格式保持一致，避免整文件 diff */
  fs.writeFileSync(GITHUB_PATH, JSON.stringify(board, null, 2) + "\n", "utf-8");
  console.log(`[tidy] 已写回 ${GITHUB_PATH}，随后由 --repost 推回库`);
}

main();