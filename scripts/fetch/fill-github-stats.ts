import fs from "node:fs";
import path from "node:path";
import "./config";
import { config } from "./config";
import { fetchCommitActivity } from "./github-utils";

/**
 * 补全 GitHub 榜缺失的统计字段（当前主要是「近 52 周提交活跃」）。
 *
 * 缺口怎么来的：`/stats/commit_activity` 对新仓库返回 202，GitHub 后台异步算，
 * 采集端当时等不到就把字段丢了。全榜 1505 条里 527 条缺这一项，而同一批的
 * 贡献者数都在 —— 那个接口不走异步统计。
 *
 * 补法按轮次来，不是逐条死等：一轮里每个仓库只试一次，没就绪的攒起来，
 * 等 15 秒再来一轮。GitHub 那边是批量算的，等待期间别的仓库也在算好，
 * 比对着单个仓库 sleep 十几次快一个数量级。
 *
 *   pnpm tsx scripts/fetch/fill-github-stats.ts
 *   pnpm tsx scripts/fetch/fill-github-stats.ts --limit 600 --rounds 3
 *   pnpm tsx scripts/fetch/fill-github-stats.ts --prune-gone      # 顺手下架 404
 *   GITHUB_TOKEN=ghp_xxx pnpm tsx scripts/fetch/fill-github-stats.ts   # 配额 5000/h
 *
 * --prune-gone：仓库本体已经 404（改名 / 删库）的，从榜里删掉。这类永远补不上
 * 数据，留着就是详情页一条死链。只删 404 的，403 限流 / 5xx 一律当「待下轮补」，
 * 不会误伤。删完仍需 publish --repost（workflow 里已串好）线上才真正消失。
 *
 * 只补字段，不重算 productScore、不重排 —— 分数参与排名，整榜重排是下一次
 * 正式发布（publish 的 merge 步骤）的事，不该被一次补数据顺手改掉。
 */

const JSON_PATH = path.resolve(process.cwd(), "content/github.json");
const TOKEN = process.env.GITHUB_TOKEN;

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string): string => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const LIMIT = Math.max(0, parseInt(arg("--limit", "600"), 10) || 0);
const ROUNDS = Math.max(1, parseInt(arg("--rounds", "3"), 10) || 1);
/* 每轮之间等多久让 GitHub 把队列里的统计算完 */
const WAIT_MS = Math.max(0, parseInt(arg("--wait", "15"), 10) || 0) * 1000;
/* 404 的仓库顺手下架（只在探测到仓库本体 404 时才动手） */
const PRUNE_GONE = argv.includes("--prune-gone");

const headers = (): Record<string, string> => {
  const h: Record<string, string> = {
    "User-Agent": config.userAgent,
    Accept: "application/vnd.github+json",
  };
  if (TOKEN) h.Authorization = `Bearer ${TOKEN}`;
  return h;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function remaining(): Promise<number> {
  const res = await fetch("https://api.github.com/rate_limit", { headers: headers() });
  if (!res.ok) return 0;
  const d = (await res.json()) as { resources?: { core?: { remaining?: number } } };
  return d.resources?.core?.remaining ?? 0;
}

type Board = { repos?: { fullName: string; commitActivity?: number[] }[] };

/** 仓库本体是否已经不存在（改名或删库）—— 这类补多少次都补不上，得单独报出来 */
async function isGone(full: string): Promise<boolean> {
  const [owner, repo] = full.split("/");
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: headers() });
  return res.status === 404;
}

async function main() {
  if (!fs.existsSync(JSON_PATH)) {
    throw new Error(`读不到 ${JSON_PATH}：先跑 hydrate-github 从库里还原现榜`);
  }
  const board = JSON.parse(fs.readFileSync(JSON_PATH, "utf-8")) as Board;
  const repos = board.repos ?? [];

  const missing = repos.filter((r) => !r.commitActivity?.length);
  const todo = LIMIT > 0 ? missing.slice(0, LIMIT) : missing;
  console.log(`[stats] 缺提交活跃 ${missing.length} 个 / 全榜 ${repos.length} 个，本次处理 ${todo.length} 个`);
  if (!todo.length) {
    console.log("[stats] 无需补全");
    return;
  }

  let left = await remaining();
  console.log(
    `[stats] 配额剩余 ${left}` + (TOKEN ? "（带 token）" : "（匿名 60/小时，建议设 GITHUB_TOKEN）"),
  );
  if (left <= 5) {
    console.log("[stats] 配额不足，先不跑");
    return;
  }

  let filled = 0;
  let pending = todo;
  for (let round = 1; round <= ROUNDS && pending.length; round++) {
    if (left <= 5) {
      console.log(`[stats] 配额用尽，停在 ${filled} 个`);
      break;
    }
    const still: typeof pending = [];
    for (const r of pending) {
      if (left <= 5) {
        still.push(r);
        continue;
      }
      left -= 1;
      /* retries: 0 —— 这一轮只探一次，没就绪的统一进下一轮 */
      const ca = await fetchCommitActivity(r.fullName, headers(), { retries: 0 });
      if (ca) {
        r.commitActivity = ca;
        filled += 1;
      } else {
        still.push(r);
      }
      await sleep(200);
    }
    pending = still;
    console.log(`[stats] 第 ${round} 轮：累计补上 ${filled} 个，未就绪 ${pending.length} 个`);
    if (pending.length && round < ROUNDS) {
      console.log(`[stats] 等 ${WAIT_MS / 1000}s 让 GitHub 算完，再试剩下的 ${pending.length} 个`);
      await sleep(WAIT_MS);
    }
  }

  const stillMissing = repos.filter((r) => !r.commitActivity?.length);

  /*
   * 剩下的一定是「补不上」的：GitHub 那边 404（改名/删库）或始终 202。
   * 逐个探测仓库本体区分 —— 只探这几条，不可能对全榜 1500 个都发请求。
   */
  const gone: string[] = [];
  for (const r of stillMissing) {
    if (await isGone(r.fullName)) gone.push(r.fullName);
  }

  if (PRUNE_GONE && gone.length) {
    const goneKeys = new Set(gone.map((n) => n.toLowerCase()));
    board.repos = repos.filter((r) => !goneKeys.has(r.fullName.toLowerCase()));
  }

  fs.writeFileSync(JSON_PATH, JSON.stringify(board, null, 2) + "\n", "utf-8");

  if (!stillMissing.length) {
    console.log(`[stats] 本次补上 ${filled} 个，全榜已补齐`);
    return;
  }
  console.log(
    `[stats] 本次补上 ${filled} 个，仍缺 ${stillMissing.length} 个：` +
      `${gone.length} 个仓库已 404、` +
      `${stillMissing.length - gone.length} 个待下轮补`,
  );
  if (gone.length) {
    console.log(`[stats] 404：${gone.join(", ")}`);
    console.log(
      PRUNE_GONE
        ? `[stats] 已从榜里移除这 ${gone.length} 条：回写 D1 后线上页面消失`
        : "[stats] 要一并下架请加 --prune-gone",
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});