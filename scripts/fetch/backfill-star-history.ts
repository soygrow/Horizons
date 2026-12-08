import fs from "node:fs";
import path from "node:path";
import "./config";
import { config } from "./config";
import { historyMeta, upsertSnapshot } from "./github-utils";

/**
 * 回填 GitHub 榜近 90 天的真实星标曲线。
 *
 * 数据来自 GitHub 官方 stargazers 接口（Accept: application/vnd.github.star+json），
 * 每条带 starred_at。按天聚合出「当日新增」，再从窗口起点累加成累计存量曲线。
 *
 * 口径说明（已确认接受）：接口只返回**当前仍 star 的用户**，历史取消星标的不会
 * 补回，因此累计数会略低于当时的真实总数；90 天窗口越长、回流越多时偏差越明显。
 * 用它做趋势展示足够，且起点/终点都是官方一手数据，比按仓库名反推的估算点强得多。
 *
 * 关键设计：
 *  1. 从最后一页往前翻，翻到 starred_at 早于 90 天窗口就停 —— 头部仓库也不过几十页；
 *  2. 断点续跑：进度写 content/cache/star-history-progress.json，撞配额重跑不重复请求；
 *  3. 只改 history / historyMeta 两个字段，由调用方 repost 回 D1，不重排、不算分；
 *  4. 每天的真实存量点（source=snapshot）优先保留同日的 api 点，不覆盖。
 *
 *   pnpm tsx scripts/fetch/backfill-star-history.ts                    # 全榜
 *   pnpm tsx scripts/fetch/backfill-star-history.ts --limit 100        # 先跑 100 个
 *   pnpm tsx scripts/fetch/backfill-star-history.ts --days 90
 *   pnpm tsx scripts/fetch/backfill-star-history.ts --only owner/repo  # 单仓库验证
 *   pnpm tsx scripts/fetch/backfill-star-history.ts --reset            # 清进度重跑
 */

const ROOT = path.resolve(process.cwd());
const JSON_PATH = path.join(ROOT, "content/github.json");
const PROGRESS_PATH = path.join(ROOT, "content/cache/star-history-progress.json");
const TOKEN = process.env.GITHUB_TOKEN;
const PER_PAGE = 100;

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string): string => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DAYS = Math.max(7, parseInt(arg("--days", "90"), 10) || 90);
const LIMIT = Math.max(0, parseInt(arg("--limit", "0"), 10) || 0);
const ONLY = arg("--only", "");
const RESET = argv.includes("--reset");

const headers = (): Record<string, string> => {
  const h: Record<string, string> = {
    "User-Agent": config.userAgent,
    Accept: "application/vnd.github.star+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (TOKEN) h.Authorization = `Bearer ${TOKEN}`;
  return h;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dayStr = (d: Date) => d.toISOString().slice(0, 10);

type Snapshot = {
  date: string;
  stars: number;
  forks: number;
  openIssues: number;
  source?: "api" | "snapshot" | "estimated";
  synthetic?: boolean;
};
type Repo = {
  fullName: string;
  forks: number;
  openIssues: number;
  stars: number;
  history?: Snapshot[];
  historyMeta?: { lastRealAt: string | null; realDays: number; source: string };
};
type Board = { repos?: Repo[] };

interface PageInfo {
  pages: number;
  remaining: number;
  ok: boolean;
}

/** 拿 last page 与剩余配额；403/404 单独报出来，不静默跳过 */
async function probe(full: string): Promise<PageInfo> {
  const [owner, repo] = full.split("/");
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/stargazers?per_page=${PER_PAGE}&page=1`,
    { headers: headers() },
  );
  const remaining = Number(res.headers.get("x-ratelimit-remaining") ?? 0);
  if (res.status === 404 || res.status === 403) return { pages: 0, remaining, ok: false };
  if (!res.ok) return { pages: 0, remaining, ok: false };
  const link = res.headers.get("link") ?? "";
  const m = link.match(/page=(\d+)>;\s*rel="last"/);
  return { pages: m ? Number(m[1]) : 1, remaining, ok: true };
}

/**
 * 从最后一页往前拉，收集窗口内每条 starred_at 的日期。
 * 返回 date -> 当日新增数。翻页到早于窗口就停。
 */
async function collectNewStars(
  full: string,
  pages: number,
  sinceMs: number,
): Promise<{ counts: Map<string, number>; requests: number; ok: boolean }> {
  const [owner, repo] = full.split("/");
  const counts = new Map<string, number>();
  let requests = 0;
  let oldestInWindow: string | null = null;

  for (let page = pages; page >= 1; page--) {
    if (requests >= 90) break; // 单仓库硬上限，防止异常仓库吃掉整晚
    let res: Response | null = null;
    try {
      res = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/stargazers?per_page=${PER_PAGE}&page=${page}`,
        { headers: headers() },
      );
    } catch {
      return { counts, requests, ok: false };
    }
    requests++;
    if (!res.ok) {
      if (res.status === 403 || res.status === 429) return { counts, requests, ok: false };
      if (res.status === 404) return { counts, requests, ok: false };
      return { counts, requests, ok: false };
    }
    const rows = (await res.json()) as { starred_at?: string }[];
    if (!Array.isArray(rows)) return { counts, requests, ok: false };

    let allOld = true;
    for (const r of rows) {
      if (!r.starred_at) continue;
      const ms = Date.parse(r.starred_at);
      if (!Number.isFinite(ms)) continue;
      if (ms < sinceMs) continue;
      allOld = false;
      const d = dayStr(new Date(ms));
      counts.set(d, (counts.get(d) ?? 0) + 1);
      if (!oldestInWindow || d < oldestInWindow) oldestInWindow = d;
    }
    await sleep(120);
    if (allOld && oldestInWindow) break; // 整页都在窗口外，前面只会更老
  }
  return { counts, requests, ok: true };
}

function loadProgress(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(PROGRESS_PATH, "utf-8")) as Record<string, string>;
  } catch {
    return {};
  }
}
function saveProgress(p: Record<string, string>): void {
  fs.mkdirSync(path.dirname(PROGRESS_PATH), { recursive: true });
  fs.writeFileSync(PROGRESS_PATH, JSON.stringify(p, null, 2) + "\n", "utf-8");
}

/** 读 daily 的真实采样，作为快照点补进 history（它不是逐日历史，但都是真实存量） */
function dailySamples(): Record<string, { at: string; stars: number }[]> {
  const p = path.join(ROOT, "content/digest/state/github-stars.json");
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8")) as Record<string, { at: string; stars: number }[]>;
  } catch {
    return {};
  }
}

async function main() {
  if (!fs.existsSync(JSON_PATH)) {
    throw new Error(`读不到 ${JSON_PATH}：先跑 hydrate-github 从库还原现榜`);
  }
  if (!TOKEN) {
    console.warn("[backfill] 没设 GITHUB_TOKEN，匿名 60/h 跑不完；强烈建议带 token");
  }
  const board = JSON.parse(fs.readFileSync(JSON_PATH, "utf-8")) as Board;
  const repos = board.repos ?? [];
  const progress = RESET ? {} : loadProgress();
  const samples = dailySamples();

  let todo = repos.filter((r) => !progress[r.fullName]);
  if (ONLY) todo = todo.filter((r) => r.fullName.toLowerCase() === ONLY.toLowerCase());
  if (LIMIT > 0) todo = todo.slice(0, LIMIT);
  console.log(
    `[backfill] 全榜 ${repos.length} · 已完成 ${Object.keys(progress).length} · ` +
      `本次 ${todo.length} · 窗口 ${DAYS} 天`,
  );
  if (!todo.length) {
    console.log("[backfill] 没有待回填的仓库");
    return;
  }

  const sinceMs = Date.now() - DAYS * 86_400_000;
  const today = dayStr(new Date());
  let done = 0;
  let failed = 0;
  let pointsAdded = 0;
  let authFailed = false;

  for (const repo of todo) {
    const p = await probe(repo.fullName);
    if (!p.ok || p.pages === 0) {
      /* 403 若出现在第一个仓库，几乎一定是 token 权限问题（fine-grained PAT 默认
         不给 stargazers）。这时候把全榜标 failed 没意义，直接停下来提示怎么修。 */
      if (!done && failed === 0 && !TOKEN?.startsWith("ghp_")) {
        throw new Error(
          "stargazers 接口返回 403，当前 token 无权读取。请换 classic PAT（ghp_ 前缀，含 public_repo scope）" +
            "设为 ADMIN_BOT_TOKEN 后重跑；fine-grained token 需要在仓库设置里显式开 Stargazers:read。",
        );
      }
      console.log(`[backfill] ${repo.fullName}：接口不可用，跳过`);
      failed++;
      authFailed = true;
      progress[repo.fullName] = "failed";
      saveProgress(progress);
      continue;
    }
    if (p.remaining <= 5) {
      console.log(`[backfill] 配额只剩 ${p.remaining}，停在 ${done} 个（重跑会接着做）`);
      break;
    }

    const { counts, ok } = await collectNewStars(repo.fullName, p.pages, sinceMs);
    if (!ok) {
      console.log(`[backfill] ${repo.fullName}：翻页失败，跳过`);
      failed++;
      continue;
    }

    /* counts 是「当日新增」，从窗口起点累加成累计存量。
       终点用真实 stars 校正：stargazers 不含已取消的，累计数可能偏小，
       把差值补到最后一天，保证曲线末端与 Hero 上的星标数一致。 */
    let history = repo.history ?? [];
    if (counts.size) {
      const dates = [...counts.keys()].sort();
      let running = 0;
      for (const d of dates) {
        running += counts.get(d) ?? 0;
        history = upsertSnapshot(
          history,
          {
            date: d,
            stars: running,
            forks: Math.round((running / Math.max(repo.stars, 1)) * repo.forks),
            openIssues: Math.round((running / Math.max(repo.stars, 1)) * repo.openIssues),
          },
          "api",
        );
        pointsAdded++;
      }
      // 末端对齐真实 stars：用当日 snapshot 点覆盖（api 与 snapshot 同日时 snapshot 会被 api 拦住，
      // 所以这里直接按 api 的口径把最后一天改成真实存量）
      const last = dates[dates.length - 1];
      const i = history.findIndex((h) => h.date === last);
      if (i >= 0) history[i] = { ...history[i], stars: repo.stars };
    }

    // daily 采样补成 snapshot 点（早于窗口的也收，让曲线更长）
    for (const s of samples[repo.fullName] ?? []) {
      const d = s.at.slice(0, 10);
      if (d > today) continue;
      history = upsertSnapshot(
        history,
        { date: d, stars: s.stars, forks: repo.forks, openIssues: repo.openIssues },
        "snapshot",
      );
    }

    // 最后补一个当日真实点，保证「最近同步」与曲线末端一致
    history = upsertSnapshot(
      history,
      { date: today, stars: repo.stars, forks: repo.forks, openIssues: repo.openIssues },
      "snapshot",
    );

    repo.history = history;
    repo.historyMeta = historyMeta(history);
    progress[repo.fullName] = today;
    saveProgress(progress);
    done++;
    if (done % 25 === 0) {
      console.log(`[backfill] 进度 ${done}/${todo.length}，新增 ${pointsAdded} 点`);
      fs.writeFileSync(JSON_PATH, JSON.stringify(board, null, 2) + "\n", "utf-8");
    }
  }

  fs.writeFileSync(JSON_PATH, JSON.stringify(board, null, 2) + "\n", "utf-8");
  console.log(`[backfill] 完成：${done} 个仓库写入 ${pointsAdded} 个 api 点，失败 ${failed} 个`);
  console.log("[backfill] 记得跑 publish-github --repost 把结果推回 D1");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
