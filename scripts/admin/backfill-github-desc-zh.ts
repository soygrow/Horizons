/**
 * GitHub 榜存量简介中文化：把 content/github.json 里缺中文的 description 翻一遍，写回文件，
 * 再把整榜推回 D1（不动名次、不碰候选池）。
 *
 * 为什么要有这个脚本：正式发布（publish-github.ts）里已经会在写库前翻译，
 * 但那条路要同时合并候选、重排名次。存量 1500 条只是想补文案时，
 * 不该顺手把榜单洗一遍 —— 走 repost 只改卡片与详情里的文字。
 *
 * 增量：`descriptionZhSrc` 记住中文是从哪段英文翻的，已经翻过且原文没变就跳过，
 * 所以这个脚本可以反复跑，一次翻不完（限流 / 超时）下次接着翻。
 *
 * 用法：
 *   pnpm exec tsx scripts/admin/hydrate-github.ts --no-snapshot   # 先从库还原现榜
 *   pnpm exec tsx scripts/admin/backfill-github-desc-zh.ts        # 翻译 + 推回库
 *   pnpm exec tsx scripts/admin/backfill-github-desc-zh.ts --dry  # 只报数，不调 LLM
 *
 * 本地没有 D1 凭据时加 --no-repost：只改文件，供后续 build 用。
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { GitHubRepo } from "@horizons/shared";
import "../fetch/config"; // 顺带加载 .env.local（LLM_API_KEY）
import { needsZh, translateGithubDescriptions } from "../fetch/translate-github-desc";

/* 与其它 admin 脚本一致：以仓库根为工作目录（package.json 里的脚本都是根目录跑的） */
const GITHUB_PATH = path.resolve(process.cwd(), "content/github.json");

interface Board {
  updatedAt?: string;
  ruleVersion?: string;
  scoreModel?: string;
  repos?: GitHubRepo[];
}

function main(): void {
  void run();
}

/** --limit N：只翻前 N 条，给限流或分批回填用（剩余的下次接着翻） */
function argLimit(): number {
  const i = process.argv.indexOf("--limit");
  if (i >= 0) {
    const n = parseInt(process.argv[i + 1] ?? "", 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

async function run(): Promise<void> {
  const dry = process.argv.includes("--dry");
  const noRepost = process.argv.includes("--no-repost");

  if (!fs.existsSync(GITHUB_PATH)) {
    console.error(
      `[github-zh] 找不到 ${GITHUB_PATH}\n` +
        `           这是构建缓存（不入库），先跑 pnpm exec tsx scripts/admin/hydrate-github.ts --no-snapshot`,
    );
    process.exit(1);
  }

  const board = JSON.parse(fs.readFileSync(GITHUB_PATH, "utf-8")) as Board;
  const repos = board.repos ?? [];
  const pending = repos.filter(needsZh).length;
  console.log(`[github-zh] 现榜 ${repos.length} 条，待翻译 ${pending} 条`);

  if (dry || pending === 0) {
    console.log(dry ? "[github-zh] dry：未调 LLM、未写文件" : "[github-zh] 无需翻译");
    return;
  }

  const stats = await translateGithubDescriptions(repos, { limit: argLimit() });
  if (stats.skipped) {
    console.error("[github-zh] 没有 LLM_API_KEY，无法翻译");
    process.exitCode = 1;
    return;
  }
  if (stats.translated === 0) {
    console.log(`[github-zh] 本次没有成功翻译的条目（失败 ${stats.failed} 条），文件未改动`);
    return;
  }

  board.repos = repos;
  fs.writeFileSync(GITHUB_PATH, `${JSON.stringify(board, null, 2)}\n`, "utf-8");
  console.log(`[github-zh] 已写入 ${GITHUB_PATH}：新译 ${stats.translated} 条，失败 ${stats.failed} 条`);

  if (noRepost) {
    console.log("[github-zh] --no-repost：只改了文件，没有推回 D1");
    return;
  }

  /* 复用发布脚本的 repost 模式：整榜写回、不动名次与候选池 */
  execSync("pnpm exec tsx scripts/admin/publish-github.ts --repost", {
    cwd: process.cwd(),
    stdio: "inherit",
  });
}

main();