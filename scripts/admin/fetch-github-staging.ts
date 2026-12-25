/**
 * 后台「采集 GitHub 榜」入口（由 .github/workflows/fetch-github.yml 调用）。
 *
 * 与 `rebuild-github.ts` 的关键区别：**不写 content/github.json**。
 * 结果落到 content/github-staging.json 等后台审核，点「发布」后才由
 * publish-github.ts 合并进正式榜 —— 与工具榜、趋势榜是同一套双阶段流程。
 *
 * 采集做四件事：
 *   1. 搜索候选池（复用 rebuild 的 6 小时候选缓存，避免反复打搜索接口）
 *   2. 按收录原则判定，补 README / 贡献者 / 提交活跃度
 *   3. 现榜条目只更新数值（星标、issue、推送时间）并重算分数，
 *      绝不覆盖已有的 README 与中文情报 —— 那是花了 LLM 成本攒下来的
 *   4. 与当前榜对比，算出「预计发布后」谁进、谁出、谁升降
 *
 * 用法：
 *   pnpm tsx scripts/admin/fetch-github-staging.ts                    # 目标 2000 条
 *   TARGET=2000 SEARCH_PAGES=5 pnpm tsx scripts/admin/fetch-github-staging.ts
 *   pnpm tsx scripts/admin/fetch-github-staging.ts --dry              # 只统计不落盘
 *   pnpm tsx scripts/admin/fetch-github-staging.ts --refresh-cache    # 强制重搜
 *
 * 环境变量：GITHUB_TOKEN（强烈建议，匿名搜索 10 次/分钟会跑一整晚）
 */
import fs from "node:fs";
import path from "node:path";
import {
  computeProductScore,
  diffRepoRanks,
  pickTopRepoRows,
  toRepoRankRow,
} from "@horizons/shared";
import type {
  GitHubRepo,
  RepoRankRow,
  RepoRankReport,
  RepoStagingFile,
  StagingCandidate,
  StagingUpdate,
} from "@horizons/shared";
import { config } from "../fetch/config"; // 顺带加载 .env.local
import {
  fetchCommitActivity,
  heatFromStars,
  historyMeta,
  mapCategories,
  upsertSnapshot,
} from "../fetch/github-utils";
import { QUERIES } from "../fetch/github-queries";
import {
  RANKING_RULES,
  RANKING_RULE_VERSION,
  checkRankable,
  type RankItem,
} from "../fetch/github-ranking-rules";
import { clearCandidates, listCandidates, syncCandidates, type BoardItemInput } from "./board-items";
import { saveReport } from "./reports";

const ROOT = path.resolve(import.meta.dirname, "../..");
const GITHUB_PATH = path.join(ROOT, "content/github.json");
const STAGING_PATH = path.join(ROOT, "content/github-staging.json");
const CACHE_PATH = path.join(ROOT, "content/cache/github-candidates.json");

const TOKEN = process.env.GITHUB_TOKEN;
/** 榜单容量：发布后严格只保留前 TARGET 名 */
const TARGET = Math.max(100, parseInt(process.env.TARGET ?? "2000", 10) || 2000);
const PER_PAGE = Math.min(100, Math.max(1, parseInt(process.env.PER_PAGE ?? "100", 10) || 100));
/**
 * 搜索页数。默认 5（GitHub 上限）：
 * 3 页时合格池只有 1553 条，凑不满 2000；第 4-5 页星标虽然更低，
 * 但仍在 800 门槛之上，正好用来补足容量。
 */
const SEARCH_PAGES = Math.min(5, Math.max(1, parseInt(process.env.SEARCH_PAGES ?? "5", 10) || 5));
const SEARCH_DELAY = Math.max(2300, parseInt(process.env.SEARCH_DELAY ?? "3800", 10) || 3800);
const DRY = process.argv.includes("--dry");
const REFRESH_CACHE = process.argv.includes("--refresh-cache");

/**
 * 定向重采名单（--repos=owner/repo,...，或环境变量 REFRESH_REPOS）。
 *
 * 后台「线上榜单 → 更新选中」走这条路径：只打 N 次 /repos/{full}，
 * 不跑搜索、不碰候选池里其它条目。全量采集一次要 700+ 次搜索接口、
 * 近 50 分钟，只为刷新十几个仓库的星标完全没必要。
 */
const REPOS: string[] = (() => {
  const arg = process.argv.find((a) => a.startsWith("--repos="))?.slice("--repos=".length);
  const raw = arg ?? process.env.REFRESH_REPOS ?? "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(s));
})();
/**
 * --refresh-all：存量定期刷新（refresh-github.yml 用）。
 *
 * 名单不再由命令行传入，而是取「现榜自身」，按 lastCrawledAt 升序 ——
 * 最久没采过的先刷，中途被限流打断后重跑会接着补最旧的那批。
 * 1500 个全名传 CLI 会有几十 KB 参数，这条路径就是为了绕开它。
 */
const REFRESH_ALL = process.argv.includes("--refresh-all");
/** 本轮最多刷多少个仓库（0 = 全部）；配合升序名单可以按天分批推进 */
const REFRESH_LIMIT = (() => {
  const arg = process.argv.find((a) => a.startsWith("--limit="))?.slice("--limit=".length);
  const n = parseInt(arg ?? process.env.REFRESH_LIMIT ?? "0", 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
})();
/**
 * 定向重采的请求间隔。
 *
 * 5000/h 的配额按「每小时」算，1500 次请求一口气打出去只会撞二级限流
 * （GitHub 对同一 token 的连续请求有单独阈值）。250ms ≈ 4 次/秒、
 * 1500 条约 6 分钟，配额与墙钟都在安全区。
 */
const REFRESH_DELAY = Math.max(0, parseInt(process.env.REFRESH_DELAY ?? "250", 10) || 250);
/**
 * `--refresh-all` 进循环前的配额预检留多少余量。
 *
 * `/rate_limit` 自身不计数，这里留的是收尾用的：发布摘要、deploy-site 派发
 * 都会各消耗一次；留少了会在最后一刻撞 403 而前面已经白跑。
 */
const QUOTA_RESERVE = 50;
/**
 * 候选缓存的有效期（分钟）。默认 3 小时：
 * 全量搜索要打 700+ 次接口、跑近 50 分钟，后台每次点「采集」都重搜没有意义；
 * 想要最新数据就勾「强制重搜」（--refresh-cache）。
 */
const CACHE_TTL_MIN = Math.max(0, parseInt(process.env.CACHE_TTL_MIN ?? "180", 10) || 180);
/** 只跑前 N 个搜索词：调试用，正式采集不设 */
const QUERY_LIMIT = Math.max(0, parseInt(process.env.QUERY_LIMIT ?? "0", 10) || 0);
/**
 * 补 README 的上限：防止候选池异常大时把 Actions 跑爆。
 * 注意不能用 `|| 1200` 兜底 —— README_BUDGET=0 是合法值（调试时想跳过），
 * 用 || 会把它变成 1200，反而跑满配额。
 */
const README_BUDGET = (() => {
  const n = parseInt(process.env.README_BUDGET ?? "1200", 10);
  return Number.isFinite(n) && n >= 0 ? n : 1200;
})();

interface SearchItem extends RankItem {
  html_url: string;
  homepage?: string | null;
  owner?: { login?: string; avatar_url?: string };
  open_issues_count?: number;
  watchers_count?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function headers(extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = {
    "User-Agent": config.userAgent,
    Accept: "application/vnd.github+json",
    ...extra,
  };
  if (TOKEN) h.Authorization = `Bearer ${TOKEN}`;
  return h;
}

/**
 * 查核心配额余量；查不到返回 null。
 *
 * 必须能和「真的用完了（0）」区分开：刷新前那道预检拿 0 当「用完了」会直接
 * 跳过整轮，一次网络抖动就能误杀；富化预算拿 0 当「用完了」则只是不补，
 * 无害。所以拆成两个入口，别让一处失败影响另一处。
 */
async function coreRemainingOrNull(): Promise<number | null> {
  try {
    const res = await fetch("https://api.github.com/rate_limit", { headers: headers() });
    if (!res.ok) return null;
    const d = (await res.json()) as { resources?: { core?: { remaining?: number } } };
    return d.resources?.core?.remaining ?? null;
  } catch {
    return null;
  }
}

/** 富化预算用：查不到就按 0 算，本轮不补，宁可少补也不冒 403 的风险 */
async function coreRemaining(): Promise<number> {
  return (await coreRemainingOrNull()) ?? 0;
}

/** 搜索候选池：与 rebuild-github.ts 共用同一份缓存文件（格式保持一致） */
async function collectCandidates(): Promise<Map<string, SearchItem>> {
  let cachedItems: SearchItem[] = [];
  let cachedQueries: string[] = [];
  /** 缓存里每条查询已经搜到第几页；旧缓存没有这个字段，按 3 页算（rebuild 的历史默认值） */
  let cachedPages = 0;

  if (!REFRESH_CACHE && fs.existsSync(CACHE_PATH)) {
    try {
      const c = JSON.parse(fs.readFileSync(CACHE_PATH, "utf-8")) as {
        fetchedAt?: string;
        items?: SearchItem[];
        queries?: string[];
        pages?: number;
      };
      const age = Date.now() - Date.parse(c.fetchedAt ?? "");
      if (c.items?.length && age < CACHE_TTL_MIN * 60_000) {
        console.log(
          `[staging] 复用候选池缓存（${c.items.length} 个，${Math.round(age / 60000)} 分钟前）`,
        );
        return new Map(c.items.map((it) => [it.full_name.toLowerCase(), it]));
      }
      cachedItems = c.items ?? [];
      cachedQueries = c.queries ?? [];
      cachedPages = c.pages ?? (cachedQueries.length ? 3 : 0);
    } catch {
      /* 缓存损坏则重新拉取 */
    }
  }

  const found = new Map<string, SearchItem>(cachedItems.map((it) => [it.full_name.toLowerCase(), it]));

  const queries = QUERY_LIMIT > 0 ? QUERIES.slice(0, QUERY_LIMIT) : QUERIES;
  /* 缓存里已经搜过的查询，只补搜页数没搜够的部分：
     例如上次搜到第 3 页、这次要 5 页，就只补 4-5 页，不重复打前面几页。 */
  const pageFrom = cachedPages > 0 ? Math.min(cachedPages + 1, SEARCH_PAGES) : 1;
  const todoQueries =
    cachedQueries.length > 0
      ? pageFrom > SEARCH_PAGES
        ? []
        : queries.filter((q) => cachedQueries.includes(q))
      : queries;

  console.log(
    `[staging] 搜索 ${todoQueries.length} 个查询 × 第 ${pageFrom}-${SEARCH_PAGES} 页，已有候选 ${found.size}`,
  );

  for (const [i, q] of todoQueries.entries()) {
    let added = 0;
    for (let page = pageFrom; page <= SEARCH_PAGES; page++) {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${PER_PAGE}&page=${page}`;
      let done = false;
      for (let attempt = 1; attempt <= 3 && !done; attempt++) {
        try {
          const res = await fetch(url, { headers: headers() });
          if (res.status === 403 || res.status === 429) {
            const wait = 20_000 * attempt;
            console.warn(`[staging] 搜索限流 ${res.status}：${q}（第 ${page} 页）→ 等待 ${wait / 1000}s`);
            await sleep(wait);
            continue;
          }
          if (!res.ok) {
            console.warn(`[staging] 搜索失败 ${res.status}：${q}（第 ${page} 页）`);
            break;
          }
          const data = (await res.json()) as { items?: SearchItem[] };
          if (!data.items?.length) {
            done = true;
            break;
          }
          for (const it of data.items) {
            const key = it.full_name.toLowerCase();
            if (found.has(key)) continue;
            found.set(key, it);
            added++;
          }
          done = true;
          if (data.items.length < PER_PAGE) break;
        } catch (e) {
          console.warn(
            `[staging] 搜索异常 ${q}（第 ${page} 页，第 ${attempt} 次）：`,
            e instanceof Error ? e.message : e,
          );
          await sleep(3000 * attempt);
        }
      }
      if (!done) break;
      await sleep(SEARCH_DELAY);
    }
    if ((i + 1) % 10 === 0 || i === todoQueries.length - 1) {
      console.log(`[staging] (${i + 1}/${todoQueries.length}) 累计候选 ${found.size}（本轮 +${added}）`);
    }
  }

  try {
    const allQueries = [...new Set([...cachedQueries, ...todoQueries])];
    fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
    fs.writeFileSync(
      CACHE_PATH,
      JSON.stringify(
        {
          fetchedAt: new Date().toISOString(),
          queries: allQueries,
          pages: Math.max(cachedPages, SEARCH_PAGES),
          items: [...found.values()],
        },
        null,
        2,
      ) + "\n",
      "utf-8",
    );
  } catch (e) {
    console.warn("[staging] 候选池缓存失败：", e instanceof Error ? e.message : e);
  }
  return found;
}

function toRepo(d: SearchItem): GitHubRepo {
  const [owner, repo] = d.full_name.split("/");
  const topics = d.topics ?? [];
  const stars = d.stargazers_count ?? 0;
  return {
    fullName: d.full_name,
    owner: d.owner?.login ?? owner ?? "",
    repo: d.name ?? repo ?? "",
    name: d.name ?? repo ?? "",
    description: d.description ?? undefined,
    htmlUrl: d.html_url,
    homepage: d.homepage || undefined,
    avatarUrl: d.owner?.avatar_url,
    language: d.language ?? undefined,
    topics,
    license: d.license?.spdx_id
      ? { spdx: d.license.spdx_id, name: d.license.name ?? undefined }
      : undefined,
    createdAt: d.created_at,
    pushedAt: d.pushed_at,
    stars,
    forks: d.forks_count ?? 0,
    openIssues: d.open_issues_count ?? 0,
    watchers: d.watchers_count,
    categories: mapCategories(topics),
    heatScore: heatFromStars(stars),
    history: [],
    historyMeta: { lastRealAt: null, realDays: 0, source: "none" },
    lastCrawledAt: new Date().toISOString(),
  };
}

async function fetchReadme(full: string, budget: { left: number }): Promise<string> {
  if (budget.left <= 0) return "";
  budget.left--;
  const [owner, repo] = full.split("/");
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/readme`, {
      headers: headers({ Accept: "application/vnd.github.raw+json" }),
    });
    if (res.ok) return await res.text();
  } catch {
    /* ignore */
  }
  return "";
}

async function fetchContributors(full: string): Promise<number | undefined> {
  const [owner, repo] = full.split("/");
  try {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contributors?per_page=1&anon=false`,
      { headers: headers() },
    );
    if (!res.ok) return undefined;
    const link = res.headers.get("link") ?? "";
    const m = link.match(/page=(\d+)>;\s*rel="last"/);
    if (m) return parseInt(m[1], 10);
    const list = (await res.json()) as unknown[];
    return Array.isArray(list) ? list.length : undefined;
  } catch {
    return undefined;
  }
}



/** 现榜数据整份读进来：2000 条的 README + 情报是有成本的，不能重新生成 */
function loadBoard(): { repos: GitHubRepo[]; updatedAt?: string } {
  if (!fs.existsSync(GITHUB_PATH)) return { repos: [] };
  const raw = JSON.parse(fs.readFileSync(GITHUB_PATH, "utf-8")) as {
    updatedAt?: string;
    repos?: GitHubRepo[];
  };
  return { repos: raw.repos ?? [], updatedAt: raw.updatedAt };
}

function loadStaging(): RepoStagingFile | null {
  if (!fs.existsSync(STAGING_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(STAGING_PATH, "utf-8")) as RepoStagingFile;
  } catch {
    return null;
  }
}

/**
 * 候选池落库 —— 后台只读 D1，所以文件写完后必须同步一份进 board_items。
 *
 * 整榜覆盖：候选在库里是「本次采集的结果」，累积旧数据只会让后台和下一次发布对不上。
 * 拒绝名单也一并写进 status='rejected' 的行，后台才能把它当唯一真相读出来。
 */
async function syncStagingToD1(staging: RepoStagingFile): Promise<void> {
  await clearCandidates("github");
  const items: BoardItemInput[] = [
    ...staging.candidates.map((c) => ({
      itemKey: c.repo.fullName.toLowerCase(),
      name: c.repo.fullName,
      url: c.repo.htmlUrl ?? null,
      status: "candidate" as const,
      judge: { score: c.score, grade: c.grade, estimatedRank: c.estimatedRank, check: c.check },
      card: c,
    })),
    ...staging.rejected.map((key) => ({
      itemKey: key,
      name: key,
      status: "rejected" as const,
    })),
  ];
  const n = await syncCandidates("github", items);
  if (n > 0) console.log(`[staging] 候选池已同步 D1（${n} 条）`);

  /* 发布期快照也进库：后台要拿当前榜的 1500 条算「谁会被挤出去」，
     这份快照是采集时算好的（含 repo 元信息），库里没有逐条可还原的来源。 */
  await saveReport(
    "github-meta",
    {
      updatedAt: staging.updatedAt,
      ruleVersion: staging.ruleVersion,
      scoreModel: staging.scoreModel,
      target: staging.target,
      board: staging.board,
      lastRun: staging.lastRun ?? null,
      lastPublish: staging.lastPublish ?? null,
      preview: staging.preview ?? null,
    },
    "fetch-github-staging",
  );
}

/** 单个仓库的实时数值（/repos/{full}）。null = 404 / 限流重试后仍失败 / 网络失败 */
async function fetchRepo(full: string): Promise<SearchItem | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`https://api.github.com/repos/${full}`, { headers: headers() });
      if (res.ok) return (await res.json()) as SearchItem;
      /*
       * 403/429 是限流，不是「这个仓库有问题」：无人值守时直接丢掉，
       * 这一条这一轮就白刷了（下次要等 1–2 天）。退避重试比快速失败划算。
       */
      if (res.status === 403 || res.status === 429) {
        const wait = 15_000 * attempt;
        console.warn(`[refresh] ${full} → HTTP ${res.status}，${wait / 1000}s 后重试（${attempt}/3）`);
        await sleep(wait);
        continue;
      }
      console.warn(`[refresh] ${full} → HTTP ${res.status}`);
      return null;
    } catch (e) {
      console.warn(`[refresh] ${full} 请求失败：`, e instanceof Error ? e.message : e);
      await sleep(2000 * attempt);
    }
  }
  return null;
}

/**
 * --refresh-all 的名单：现榜自身，按「最久没采过」升序。
 *
 * 自动通道不碰候选池，所以只返回仓库全名；拒收名单仍然跳过，
 * 避免给人工已经否掉的仓库白烧请求。
 */
async function refreshAllKeys(): Promise<string[]> {
  const board = loadBoard();
  const rejected = new Set<string>();
  for (const row of await listCandidates("github", "rejected")) rejected.add(row.itemKey);

  const keys = board.repos
    .filter((r) => !rejected.has(r.fullName.toLowerCase()))
    .slice()
    .sort((a, b) => String(a.lastCrawledAt ?? "").localeCompare(String(b.lastCrawledAt ?? "")))
    .map((r) => r.fullName);

  const limited = REFRESH_LIMIT > 0 ? keys.slice(0, REFRESH_LIMIT) : keys;
  console.log(
    `[refresh] 存量刷新名单 ${limited.length} 条` +
      `（现榜 ${board.repos.length}，上限 ${REFRESH_LIMIT || "不限"}，最久未采优先）`,
  );
  return limited;
}

/**
 * 定向重采：只刷新选中仓库的数值，结果进候选池等发布。
 *
 * 与全量采集的区别（后台「更新选中」用的就是这条）：
 *   - 不跑搜索、不建候选缓存，N 个仓库就是 N 次请求，几秒到一分钟；
 *   - 不清空候选池，只 upsert 这几条 —— 全量那条路会 clearCandidates 之后
 *     重写两千行，为了刷新十条数据把整池重灌一遍毫无必要；
 *   - 基线快照 board 保持不动，否则「发布前名次」会被这次刷新污染。
 *
 * 已发布的 README / 中文情报一律保留，只覆盖数值字段，和全量采集同口径。
 */
async function refreshRepos(keys: string[], auto = false): Promise<void> {
  const startedAt = Date.now();
  const board = loadBoard();
  const prev = loadStaging();
  const rejected = new Set(prev?.rejected ?? []);
  for (const row of await listCandidates("github", "rejected")) rejected.add(row.itemKey);

  const boardByKey = new Map(board.repos.map((r) => [r.fullName.toLowerCase(), r]));
  const candidateByKey = new Map(
    (prev?.candidates ?? []).map((c) => [c.repo.fullName.toLowerCase(), c]),
  );

  const updates: StagingUpdate[] = [];
  const done: BoardItemInput[] = [];
  const failed: string[] = [];

  for (const [i, key] of keys.entries()) {
    if (rejected.has(key)) {
      console.log(`[refresh] ${key} 在拒绝名单里，跳过`);
      continue;
    }
    /* 节流：1500 条一口气打出去会撞二级限流，按 4 次/秒匀速最稳 */
    if (i > 0 && REFRESH_DELAY > 0) await sleep(REFRESH_DELAY);
    if (auto && i > 0 && i % 200 === 0) {
      console.log(`[refresh] 进度 ${i}/${keys.length}（失败 ${failed.length}）`);
    }
    /* 全名大小写以正式榜 / 用户勾选的原始写法为准 */
    const full = boardByKey.get(key)?.fullName ?? key;
    const d = await fetchRepo(full);
    if (!d) {
      failed.push(full);
      continue;
    }

    const fresh = toRepo(d);
    const check = checkRankable({ ...d, full_name: full } as SearchItem);
    const old = boardByKey.get(key);
    const merged: GitHubRepo = old
      ? {
          ...old,
          stars: fresh.stars,
          forks: fresh.forks,
          openIssues: fresh.openIssues,
          pushedAt: fresh.pushedAt,
          description: fresh.description ?? old.description,
          homepage: fresh.homepage ?? old.homepage,
          topics: fresh.topics.length ? fresh.topics : old.topics,
          categories: fresh.topics.length ? fresh.categories : old.categories,
          heatScore: fresh.heatScore,
          lastCrawledAt: fresh.lastCrawledAt,
        }
      : fresh;
    merged.productScore = computeProductScore(merged);
    const score = merged.productScore;

    const candidate: StagingCandidate = {
      /* 候选池不存 README 全文（体积），已有条目发布时会保留线上那份 */
      repo: { ...merged, readme: "", readmeSummary: merged.readmeSummary },
      score: score.score,
      grade: score.grade,
      /* 定向刷新不重排名次：后台预览会用候选池 + 榜单快照重新推演 */
      estimatedRank: null,
      check,
    };
    candidateByKey.set(key, candidate);

    updates.push({
      fullName: merged.fullName,
      stars: merged.stars,
      forks: merged.forks,
      openIssues: merged.openIssues,
      pushedAt: merged.pushedAt,
      description: merged.description,
      homepage: merged.homepage,
      /* 采集时间一起带上：发布时它就是 board_listed.last_crawled_at */
      lastCrawledAt: merged.lastCrawledAt,
      score: score.score,
      grade: score.grade,
    });

    done.push({
      itemKey: key,
      name: merged.fullName,
      url: merged.htmlUrl ?? null,
      status: "candidate",
      /* 线上词的刷新，发布时按「覆盖同仓库」处理，走增量写库 */
      kind: "refresh",
      judge: { score: score.score, grade: score.grade, check },
      card: candidate,
    });
  }

  console.log(
    `[refresh] 命中 ${done.length} / ${keys.length} 个（失败 ${failed.length}）` +
      `${failed.length ? `：${failed.slice(0, 5).join(", ")}` : ""}`,
  );
  if (done.length === 0) {
    console.log(`##GH_STAGING_RESULT##${JSON.stringify({ ok: false, error: "no_repo_refreshed" })}`);
    process.exitCode = 1;
    return;
  }

  if (!DRY) {
    const staging: RepoStagingFile = {
      ...(prev ?? {
        updatedAt: new Date().toISOString(),
        ruleVersion: RANKING_RULE_VERSION,
        scoreModel: "pps-v4",
        target: TARGET,
        board: { rows: [] },
        candidates: [],
        updates: [],
        rejected: [...rejected],
        preview: null,
      }),
      updatedAt: new Date().toISOString(),
      /*
       * 人工「更新选中」把刷到的仓库并进候选池（后台要看预览）；
       * 自动通道（--refresh-all）只产出数值更新 —— 1500 条 refresh 候选
       * 会把后台候选列表整页刷掉，那些仓库本来就已经在榜上了。
       */
      candidates: auto
        ? (prev?.candidates ?? [])
        : [...candidateByKey.values()].sort(
            (a, b) => (a.estimatedRank ?? 9999) - (b.estimatedRank ?? 9999),
          ),
      /*
       * 自动通道覆盖上一轮的更新（本轮就是全量）；
       * 人工通道继续累积，连点几次「更新选中」再统一发布时不会丢。
       */
      updates: auto ? updates : [...(prev?.updates ?? []), ...updates],
      rejected: [...rejected],
    };
    fs.writeFileSync(STAGING_PATH, JSON.stringify(staging, null, 2) + "\n", "utf-8");
    console.log(`[refresh] 已写入 ${STAGING_PATH}`);

    if (!auto) {
      /* 只 upsert 这几条：clearCandidates + 全量重写是「更新十条写两千行」的老毛病 */
      const n = await syncCandidates("github", done);
      console.log(`[refresh] 候选池 upsert ${n} 条（未清空其它条目）`);
    }
  }

  console.log(
    `##GH_STAGING_RESULT##${JSON.stringify({
      ok: true,
      mode: "refresh",
      refreshed: done.length,
      failed: failed.length,
      elapsedMs: Date.now() - startedAt,
    })}`,
  );
}

async function main(): Promise<void> {
  /* 存量定期刷新：名单取自现榜，只产出数值更新，不碰候选池 */
  if (REFRESH_ALL) {
    let keys = await refreshAllKeys();
    if (keys.length === 0) {
      console.log("[refresh] 现榜为空，没有可刷新的仓库");
      console.log(`##GH_STAGING_RESULT##${JSON.stringify({ ok: false, error: "empty_board" })}`);
      process.exitCode = 1;
      return;
    }
    /*
     * 配额预检，必须发生在进循环之前。
     *
     * 名单是现榜自身（1500 条），而个人账号下的 GITHUB_TOKEN 只有 1000/h。
     * 超出的部分每条约要 15+30+45 秒退避才肯放弃，500 条就是 12 小时 ——
     * 远早于此的 timeout 会先杀掉进程，而 updates 是在循环全部结束后才
     * 落盘的，被杀等于这一轮一条都没写，纯白跑两小时。
     *
     * /rate_limit 本身不消耗配额，一次请求换一个可靠的批大小：
     * 配了 PAT（5000/h）就照刷全榜，只有 GITHUB_TOKEN 就截到余量以内，
     * 靠 lastCrawledAt 升序，剩下的下一轮从头接着刷。
     */
    const remaining = await coreRemainingOrNull();
    if (remaining === null) {
      /* 查询失败不等于没配额：照全量刷，最坏也只是退回到原来的退避行为 */
      console.warn("[refresh] 配额查询失败，本轮按全量名单继续");
    } else {
      const budget = Math.max(0, remaining - QUOTA_RESERVE);
      if (keys.length > budget) {
        console.warn(
          `[refresh] API 余量 ${remaining}（预留 ${QUOTA_RESERVE}）：` +
            `本轮刷 ${budget} 条，其余 ${keys.length - budget} 条顺延到下一轮`,
        );
        keys = keys.slice(0, budget);
      }
      if (keys.length === 0) {
        /* 余量连一条都不够：跳过比硬跑一次注定 403 的循环干净，也别触发部署 */
        console.error(`[refresh] API 余量不足以支撑本轮（剩余 ${remaining}），跳过`);
        console.log(
          `##GH_STAGING_RESULT##${JSON.stringify({
            ok: false,
            error: "quota_exhausted",
            remaining,
          })}`,
        );
        process.exitCode = 1;
        return;
      }
    }
    await refreshRepos(keys, true);
    return;
  }

  /* 定向重采是另一条路：不搜索、不清池，直接返回 */
  if (REPOS.length > 0) {
    await refreshRepos(REPOS);
    return;
  }

  const startedAt = Date.now();
  const board = loadBoard();
  const prevStaging = loadStaging();
  const rejected = new Set(prevStaging?.rejected ?? []);

  /* 后台点的「拒绝」只写库，这里把库里的拒绝名单并进来，避免下次采集又抓一遍 */
  for (const row of await listCandidates("github", "rejected")) rejected.add(row.itemKey);

  console.log(
    `[staging] 当前榜 ${board.repos.length} 条，目标 ${TARGET} 条，商品页数据不动`,
  );

  /* 现榜按全名索引：同一个仓库再次被搜到时，只更新数值不重建 */
  const prevByKey = new Map(board.repos.map((r) => [r.fullName.toLowerCase(), r]));

  const candidates = await collectCandidates();
  console.log(`[staging] 候选池 ${candidates.size} 个`);

  const rankable: { item: SearchItem; repo: GitHubRepo }[] = [];
  const dropped: Record<string, number> = {};
  for (const item of candidates.values()) {
    const key = item.full_name.toLowerCase();
    if (rejected.has(key)) {
      dropped["人工拒绝"] = (dropped["人工拒绝"] ?? 0) + 1;
      continue;
    }
    const check = checkRankable(item);
    if (!check.ok) {
      dropped[check.reason] = (dropped[check.reason] ?? 0) + 1;
      continue;
    }
    rankable.push({ item, repo: toRepo(item) });
  }
  console.log(
    `[staging] 通过收录原则 ${rankable.length} 个；未通过：${
      Object.entries(dropped)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([k, v]) => `${k} ${v}`)
        .join(" / ")
    }`,
  );

  /* 现榜条目：用最新数值覆盖，README / insight / derivative / history 全部保留 */
  const refreshed: GitHubRepo[] = [];
  const updates: StagingUpdate[] = [];
  const freshKeys = new Set<string>();

  for (const { item, repo } of rankable) {
    const key = repo.fullName.toLowerCase();
    const old = prevByKey.get(key);
    if (old) {
      freshKeys.add(key);
      /* 本次采到的真实存量必须落进 history —— 这是曲线能持续更新的唯一入口。
         同日若已有 api 回溯点，snapshot 会覆盖它（真实存量比回溯值准），
         这样日常发布就能把回填出来的曲线逐步修正成当天真实值。 */
      const today = (repo.lastCrawledAt ?? new Date().toISOString()).slice(0, 10);
      const history = upsertSnapshot(
        old.history,
        { date: today, stars: repo.stars, forks: repo.forks, openIssues: repo.openIssues },
        "snapshot",
      );
      const merged: GitHubRepo = {
        ...old,
        stars: repo.stars,
        forks: repo.forks,
        openIssues: repo.openIssues,
        pushedAt: repo.pushedAt,
        description: repo.description ?? old.description,
        homepage: repo.homepage ?? old.homepage,
        topics: repo.topics.length ? repo.topics : old.topics,
        categories: repo.topics.length ? repo.categories : old.categories,
        heatScore: repo.heatScore,
        lastCrawledAt: repo.lastCrawledAt,
        history,
        /* 透传回填标记：这里是日常采集，不能让 historyMeta 重算把 backfilledAt 抹掉 */
        historyMeta: historyMeta(history, old.historyMeta?.backfilledAt),
      };
      merged.productScore = computeProductScore(merged);
      refreshed.push(merged);
      updates.push({
        fullName: merged.fullName,
        stars: merged.stars,
        forks: merged.forks,
        openIssues: merged.openIssues,
        pushedAt: merged.pushedAt,
        description: merged.description,
        homepage: merged.homepage,
        score: merged.productScore.score,
        grade: merged.productScore.grade,
      });
    } else {
      refreshed.push(repo);
    }
  }
  /* 本次没搜到的现榜条目原样保留：它仍然在榜上，只是这轮搜索没覆盖到 */
  for (const old of board.repos) {
    const key = old.fullName.toLowerCase();
    if (!freshKeys.has(key) && !refreshed.some((r) => r.fullName.toLowerCase() === key)) {
      refreshed.push(old);
    }
  }

  /* 只有新候选才需要补 README：现榜条目的 README 早就有 */
  const newcomers = refreshed.filter((r) => !prevByKey.has(r.fullName.toLowerCase()));
  const budget = { left: Math.min(README_BUDGET, await coreRemaining()) };
  console.log(
    `[staging] 新候选 ${newcomers.length} 个，本次可补 README ${budget.left} 个（API 余量）`,
  );

  let enriched = 0;
  for (const [i, repo] of newcomers.entries()) {
    if (!repo.readme && budget.left > 0) {
      repo.readme = await fetchReadme(repo.fullName, budget);
      repo.readmeSummary = repo.readme ? repo.readme.slice(0, 400) : undefined;
      enriched++;
    }
    if (repo.contributors === undefined && budget.left > 0) {
      budget.left--;
      repo.contributors = await fetchContributors(repo.fullName);
    }
    if (!repo.commitActivity && budget.left > 0) {
      budget.left--;
      /* 批量采集，每条只探一次：202 的先留着，后面 fill-github-stats 会补 */
      repo.commitActivity = await fetchCommitActivity(repo.fullName, headers(), {
        retries: 1,
        delayMs: 1500,
      });
    }
    repo.productScore = computeProductScore(repo);
    if ((i + 1) % 50 === 0) {
      console.log(`[staging] 补 README ${i + 1}/${newcomers.length}（余量 ${budget.left}）`);
    }
  }

  /* 排序取前 TARGET：容量就是靠这一刀兜住的 */
  const beforeRows: RepoRankRow[] = board.repos.map(toRepoRankRow);
  const afterRowsAll: RepoRankRow[] = refreshed.map(toRepoRankRow);
  const afterRows = pickTopRepoRows(afterRowsAll, TARGET);
  const keptKeys = new Set(afterRows.map((r) => r.fullName.toLowerCase()));

  const report = diffRepoRanks(beforeRows, afterRows);

  /* 新候选清单：只保留挤进前 TARGET 的，榜外的存了也不会发布 */
  const freshCandidates: StagingCandidate[] = refreshed
    .filter((r) => !prevByKey.has(r.fullName.toLowerCase()))
    .map((r) => {
      const score = r.productScore ?? computeProductScore(r);
      const rank = afterRows.findIndex((x) => x.fullName === r.fullName) + 1;
      return {
        repo: {
          ...r,
          /* staging 里不存 README 全文：2000 条的 README 会把文件撑到几十 MB，
             超过 GitHub contents API 的 1MB 上限，后台就存不进去了。
             发布时由 publish-github.ts 补回。 */
          readme: "",
          readmeSummary: r.readme ? r.readme.replace(/\s+/g, " ").trim().slice(0, 400) : undefined,
        },
        score: score.score,
        grade: score.grade,
        estimatedRank: rank || null,
        check: { ok: true, reason: "通过收录原则" },
      };
    })
    .filter((c) => keptKeys.has(c.repo.fullName.toLowerCase()))
    .sort((a, b) => (a.estimatedRank ?? 9999) - (b.estimatedRank ?? 9999));

  const shortfall = Math.max(0, TARGET - afterRows.length);

  const staging: RepoStagingFile = {
    updatedAt: new Date().toISOString(),
    ruleVersion: RANKING_RULE_VERSION,
    scoreModel: "pps-v4",
    target: TARGET,
    board: { updatedAt: board.updatedAt, rows: beforeRows },
    candidates: freshCandidates,
    updates,
    rejected: [...rejected],
    preview: report,
    lastRun: {
      at: new Date().toISOString(),
      candidates: candidates.size,
      qualified: rankable.length,
      fresh: freshCandidates.length,
      entered: report.entered.length,
      exited: report.exited.length,
      shortfall,
      elapsedMs: Date.now() - startedAt,
    },
    lastPublish: prevStaging?.lastPublish,
    /* 发布流水必须原样带过来：整份重建 staging 时漏掉会把「今日速览」清空 */
    boardLog: prevStaging?.boardLog,
  };

  console.log(
    `[staging] 预计发布后：${afterRows.length} 条（缺口 ${shortfall}）· 进榜 ${report.entered.length} · 出榜 ${report.exited.length} · 上升 ${report.ups.length} · 下降 ${report.downs.length} · 显著 ${report.significant.length}`,
  );

  if (DRY) {
    console.log("[staging] --dry：未写入文件");
  } else {
    fs.writeFileSync(STAGING_PATH, JSON.stringify(staging, null, 2) + "\n", "utf-8");
    console.log(`[staging] 已写入 ${STAGING_PATH}`);
    await syncStagingToD1(staging);
  }

  console.log(
    `##GH_STAGING_RESULT##${JSON.stringify({
      ok: true,
      candidates: candidates.size,
      qualified: rankable.length,
      fresh: freshCandidates.length,
      total: afterRows.length,
      target: TARGET,
      shortfall,
      entered: report.entered.length,
      exited: report.exited.length,
      significant: report.significant.length,
      elapsedMs: Date.now() - startedAt,
    })}`,
  );
}

main().catch((e) => {
  console.error("[staging] 失败：", e);
  console.log(`##GH_STAGING_RESULT##${JSON.stringify({ ok: false, error: String(e) })}`);
  process.exitCode = 1;
});