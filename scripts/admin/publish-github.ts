/**
 * 后台「发布 GitHub 榜」入口（由 .github/workflows/publish-github.yml 调用）。
 *
 * 必须由人点「发布」触发。
 *
 * 流程：
 *   读现榜（D1 当前版本快照）+ 读候选池 → 应用数值更新 → 合并新候选（补 README）
 *   → 按综合分排序取前 TARGET 名 → 与旧榜对比 → 写回 D1 → 打印位次变化
 *
 * 只写库：`content/github.json` 不再入库（.gitignore），它是构建缓存，
 * 由 `hydrate-github.ts` 从库里还原。本脚本跑完由 workflow 触发站点重建。
 *
 * 注意：
 *   - 现榜条目只更新星标/issue/推送时间并重算分数，README 与中文情报原样保留；
 *   - 新候选的 README 在这里补（候选池里为了控制文件体积没有存全文）；
 *   - 容量是硬约束：多出来的直接截断，被挤掉的在报告里算「出榜」。
 *
 * 用法：
 *   pnpm tsx scripts/admin/publish-github.ts            # 正式发布
 *   pnpm tsx scripts/admin/publish-github.ts --dry      # 只打印报告，不写库
 *   GITHUB_TOKEN=ghp_xxx pnpm tsx scripts/admin/publish-github.ts
 */
import fs from "node:fs";
import path from "node:path";
import { computeProductScore, diffRepoRanks, toRepoRankRow } from "@horizons/shared";
import type { GitHubRepo, RepoRankRow, RepoStagingFile, StagingCandidate } from "@horizons/shared";
import { config } from "../fetch/config"; // 顺带加载 .env.local
import { historyMeta, upsertSnapshot } from "../fetch/github-utils";
import { translateGithubDescriptions } from "../fetch/translate-github-desc";
import { RANKING_RULE_VERSION } from "../fetch/github-ranking-rules";
import { clearCandidates, listCandidates, syncCandidates } from "./board-items";
import { syncBoardToD1 } from "./board-sync";
import { d1Configured } from "./d1-client";
import { readListedGithub } from "./hydrate-github";
import type { PublishRow } from "./publish-board";
import { saveReport } from "./reports";

const ROOT = path.resolve(import.meta.dirname, "../..");
const GITHUB_PATH = path.join(ROOT, "content/github.json");
const STAGING_PATH = path.join(ROOT, "content/github-staging.json");

const TOKEN = process.env.GITHUB_TOKEN;
const DRY = process.argv.includes("--dry");
// --no-d1 / --strict-d1 由 board-sync 统一解析，这里不再重复判断
/** 报告里最多列多少条明细：后台表格是分页的，但 Actions 日志刷几百行没人看 */
const REPORT_LIMIT = 60;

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

async function fetchReadme(full: string): Promise<string> {
  const [owner, repo] = full.split("/");
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/readme`, {
        headers: headers({ Accept: "application/vnd.github.raw+json" }),
      });
      if (res.ok) return await res.text();
      if (res.status === 403 || res.status === 429) {
        await sleep(15_000 * attempt);
        continue;
      }
      return "";
    } catch {
      await sleep(2000 * attempt);
    }
  }
  return "";
}

/** 与 score.ts 的 compareByScore 完全一致 */
function compareRepos(a: GitHubRepo, b: GitHubRepo): number {
  const sa = a.productScore?.score ?? 0;
  const sb = b.productScore?.score ?? 0;
  if (sb !== sa) return sb - sa;
  if (b.stars !== a.stars) return b.stars - a.stars;
  return a.fullName.localeCompare(b.fullName);
}

/* ------------------------------ D1 同步 ------------------------------ */

/**
 * 卡片 = 仓库去掉 readme 与 history。
 * readme 平均 30KB 最大 421KB，history 是每日快照数组 —— 都不该进列表查询。
 */
function toCard(repo: GitHubRepo): Record<string, unknown> {
  const card: Record<string, unknown> = { ...repo };
  delete card.readme;
  delete card.history;
  return card;
}

/** 构造名次表：kept 的顺序就是名次，不再重排 */
function toRows(kept: readonly GitHubRepo[]): PublishRow[] {
  return kept.map((repo, i) => {
    const rank = i + 1;
    return {
      key: repo.fullName,
      rank,
      score: repo.productScore?.score ?? 0,
      // github 榜不分层，全部进主榜
      tier: "core",
      name: repo.fullName,
      url: repo.htmlUrl,
      cats: repo.categories?.length ? repo.categories : null,
      card: { rank, ...toCard(repo) },
      detail: repo,
    };
  });
}

/**
 * 读「现榜」基线。
 *
 * 库是唯一真源：从当前版本快照还原，README 与中文情报都在 detail 里。
 * 没有 D1 通道时才回落到构建缓存文件（本地离线调试）。
 */
async function loadCurrentBoard(): Promise<{
  updatedAt?: string;
  ruleVersion?: string;
  scoreModel?: string;
  repos: GitHubRepo[];
}> {
  if (d1Configured()) {
    const { repos, meta } = await readListedGithub();
    return {
      updatedAt: typeof meta.updatedAt === "string" ? meta.updatedAt : undefined,
      ruleVersion: typeof meta.ruleVersion === "string" ? meta.ruleVersion : undefined,
      scoreModel: typeof meta.scoreModel === "string" ? meta.scoreModel : undefined,
      repos,
    };
  }
  if (!fs.existsSync(GITHUB_PATH)) {
    throw new Error(
      "既没有 D1 通道，也没有 content/github.json 缓存：先配置 D1，或跑一次 hydrate-github",
    );
  }
  console.log("[publish] 无 D1 通道，现榜回落到 content/github.json 缓存");
  return JSON.parse(fs.readFileSync(GITHUB_PATH, "utf-8")) as {
    updatedAt?: string;
    ruleVersion?: string;
    scoreModel?: string;
    repos: GitHubRepo[];
  };
}

/**
 * --refresh-only：只把候选池里的「数值更新」并进现榜，直接写库。
 *
 * 定时存量刷新走这条（refresh-github.yml）。与默认发布的区别有三处，
 * 和趋势榜 refresh-trends 的边界完全同构：
 *   1. 不合并新候选 —— 哪个仓库该进榜属于人工判断；
 *   2. 不排序、不截断、不下架 —— 条数与结构一点不动，名次只随更新后的分数微调；
 *   3. 不补 README、不调 LLM —— 纯数值刷新。
 *
 * 没有可更新的行时不写库：patch 虽然不会建新版本，但白写一遍会让
 * 「数据日」整体跳到今天，看起来像刷新过一轮，实际一个仓库都没抓到。
 */
async function refreshOnly(): Promise<void> {
  if (!fs.existsSync(STAGING_PATH)) {
    throw new Error("候选池不存在，先跑 fetch-github-staging --refresh-all");
  }
  const board = await loadCurrentBoard();
  const staging = JSON.parse(fs.readFileSync(STAGING_PATH, "utf-8")) as RepoStagingFile;
  const repos = board.repos ?? [];

  if (repos.length === 0) throw new Error("现榜是空的，没有可刷新的条目");
  if (staging.updates.length === 0) {
    console.log("[publish] refresh-only：候选池里没有数值更新，跳过写入");
    console.log(
      `##GH_PUBLISH_RESULT##${JSON.stringify({
        ok: true,
        mode: "refresh-only",
        total: repos.length,
        updated: 0,
        missing: 0,
        skipped: true,
      })}`,
    );
    return;
  }

  const byKey = new Map(repos.map((r) => [r.fullName.toLowerCase(), r]));
  let updated = 0;
  let missing = 0;

  for (const u of staging.updates) {
    const repo = byKey.get(u.fullName.toLowerCase());
    if (!repo) {
      /* 刷新名单来自现榜，正常不会缺；缺了多半是这期间有人手工改过榜 */
      missing++;
      continue;
    }
    repo.stars = u.stars;
    repo.forks = u.forks;
    repo.openIssues = u.openIssues;
    if (u.pushedAt) repo.pushedAt = u.pushedAt;
    if (u.description) repo.description = u.description;
    if (u.homepage) repo.homepage = u.homepage;
    if (u.lastCrawledAt) repo.lastCrawledAt = u.lastCrawledAt;
    /* 曲线与数据日必须跟着走，否则线上还写着上次采集日 */
    const today = (u.lastCrawledAt ?? new Date().toISOString()).slice(0, 10);
    repo.history = upsertSnapshot(
      repo.history,
      { date: today, stars: u.stars, forks: u.forks, openIssues: u.openIssues },
      "snapshot",
    );
    repo.historyMeta = historyMeta(repo.history, repo.historyMeta?.backfilledAt);
    repo.productScore = computeProductScore(repo);
    updated++;
  }

  console.log(
    `[publish] refresh-only：现榜 ${repos.length} 条 · 应用更新 ${updated} 条 · 找不到 ${missing} 条`,
  );

  /* 顺序就是名次：这里不重新排序，避免一次纯数值刷新把结构也改了 */
  const rows = toRows(repos);
  /* 后台预览要的是名次表（RepoRankRow），不是发布行（PublishRow），两套结构别混 */
  const rankRows = repos.map(toRepoRankRow);
  const updatedAt = new Date().toISOString();

  if (DRY) {
    console.log("[publish] --dry：不写库");
    return;
  }

  const d1 = await syncBoardToD1({
    board: "github",
    rows,
    actor: process.env.GITHUB_ACTOR ?? "cron",
    /*
     * patch：原地改差异行。每日刷新一次建一个完整版本，一次两万多行写入，
     * 免费额度（10 万行/天）撑不住。每周的人工/门禁发布用 --full 建可回滚版本。
     */
    patch: true,
    meta: {
      updatedAt: board.updatedAt,
      ruleVersion: board.ruleVersion,
      scoreModel: board.scoreModel,
    },
  });
  if (!d1.ok) {
    throw new Error(
      `[publish] refresh-only 写库失败（${d1.error ?? "未知原因"}）：github 榜以 D1 为真源，不允许只写本地`,
    );
  }

  /* 候选池：只摘掉本轮的数值更新，候选与拒绝名单原样保留 */
  const nextStaging: RepoStagingFile = {
    ...staging,
    updatedAt,
    updates: [],
    board: { updatedAt, rows: rankRows },
    preview: null,
  };
  fs.writeFileSync(STAGING_PATH, JSON.stringify(nextStaging, null, 2) + "\n", "utf-8");

  await saveReport(
    "github-meta",
    {
      updatedAt,
      ruleVersion: nextStaging.ruleVersion,
      scoreModel: nextStaging.scoreModel,
      target: nextStaging.target,
      board: nextStaging.board,
      lastRun: nextStaging.lastRun ?? null,
      lastPublish: nextStaging.lastPublish ?? null,
      preview: null,
      /* 后台概览据此显示「上次自动刷新」，失败时能看出是哪一轮断的 */
      lastAutoRefresh: {
        at: updatedAt,
        updated,
        missing,
        total: repos.length,
        version: d1.version ?? null,
      },
    },
    "refresh-github",
  );

  console.log(
    `##GH_PUBLISH_RESULT##${JSON.stringify({
      ok: true,
      mode: "refresh-only",
      total: repos.length,
      updated,
      missing,
      version: d1.version ?? null,
    })}`,
  );
}

async function main(): Promise<void> {
  /*
   * --resync：只把现有 JSON 重灌进 D1，不动榜单与候选池。
   *
   * 走的是默认的增量路径：只写与库里不同的行。整版发布要新建版本、继承其余五个榜、
   * 剪掉旧版本，一次两万多行，重灌一份现有数据不值得。
   * 代价是不产生新版本 —— 反正内容本来就来自库，没有什么可回滚的。
   *
   * 现在 github.json 已不入库，这个模式只在本地有缓存文件时可用，
   * 属于历史补偿手段，日常发布不再需要。
   */
  if (process.argv.includes("--resync")) {
    if (!fs.existsSync(GITHUB_PATH)) {
      throw new Error(
        "--resync 需要本地 content/github.json 缓存，但它已不入库。\n" +
          "先跑 pnpm tsx scripts/admin/hydrate-github.ts 从库还原，或直接用正常发布流程。",
      );
    }
    const board = JSON.parse(fs.readFileSync(GITHUB_PATH, "utf-8")) as { repos?: GitHubRepo[] };
    const rows = toRows(board.repos ?? []);
    console.log(`[publish] resync：按现有 ${rows.length} 条重灌 D1（不改榜单 / 候选池）`);
    await syncBoardToD1({
      board: "github",
      rows,
      actor: process.env.GITHUB_ACTOR ?? "manual",
    });
    return;
  }

  /*
   * --repost：把「已经 hydrate 到本地的现榜文件」整榜写回库，不碰候选池、不算位次。
   *
   * 用于发布之后的人工补写：发布只写库，而中文情报富化（enrich-github-insight）
   * 仍然是对文件动手 —— 补完再用这个模式推回库，库与文件就一致了。
   */
  if (process.argv.includes("--repost")) {
    if (!fs.existsSync(GITHUB_PATH)) {
      throw new Error("--repost 需要先 hydrate-github 还原出 content/github.json");
    }
    const board = JSON.parse(fs.readFileSync(GITHUB_PATH, "utf-8")) as {
      updatedAt?: string;
      ruleVersion?: string;
      scoreModel?: string;
      repos: GitHubRepo[];
    };
    const rows = toRows(board.repos ?? []);
    console.log(`[publish] repost：按本地 ${rows.length} 条回写 D1（不动候选池、不算位次）`);
    const res = await syncBoardToD1({
      board: "github",
      rows,
      actor: process.env.GITHUB_ACTOR ?? "manual",
      patch: true,
      meta: {
        updatedAt: board.updatedAt,
        ruleVersion: board.ruleVersion,
        scoreModel: board.scoreModel,
      },
    });
    /*
     * 这一步在发布流水线里固定排在合并之后，只负责把补完中文情报的文件推回库。
     * 合并已经写过一遍，这里通常「未变 0 行」—— 那是在说「库已是最新」，
     * 不是「这次没更新」。日志里把这句话写清楚，免得和小结里的更新数对不上。
     */
    console.log(
      `[publish] repost 完成：库内 ${res.listed} 条；与库一致的行不会重写，` +
        `「未变 / 实际写入 0 行」属正常（合并步骤已经写过一遍）`,
    );
    return;
  }

  /*
   * --refresh-only：定时存量刷新（refresh-github.yml 的落点）。
   * 必须排在上面两个人工补偿模式之后、正式发布之前。
   */
  if (process.argv.includes("--refresh-only")) {
    await refreshOnly();
    return;
  }

  if (!fs.existsSync(STAGING_PATH)) throw new Error("候选池不存在，请先点「采集」");

  const board = await loadCurrentBoard();
  const staging = JSON.parse(fs.readFileSync(STAGING_PATH, "utf-8")) as RepoStagingFile;

  /* 后台的审核只写 D1：候选与拒绝名单以库为准，库里空了才回落到文件 */
  const dbItems = await listCandidates<StagingCandidate>("github");
  if (dbItems.length > 0) {
    staging.candidates = dbItems
      .filter((r) => r.status !== "rejected" && r.card)
      .map((r) => r.card as StagingCandidate);
    const dbRejected = dbItems.filter((r) => r.status === "rejected").map((r) => r.itemKey);
    staging.rejected = [...new Set([...(staging.rejected ?? []), ...dbRejected])];
  }

  const beforeRepos = board.repos ?? [];
  const target = staging.target || 2000;
  const rejected = new Set(staging.rejected ?? []);

  if (!staging.candidates.length && !staging.updates.length) {
    throw new Error("候选池是空的，没有可发布的内容");
  }

  console.log(
    `[publish] 正式榜 ${beforeRepos.length} 条 · 候选 ${staging.candidates.length} 个 · 数值更新 ${staging.updates.length} 条 · 容量 ${target}`,
  );

  const byKey = new Map(beforeRepos.map((r) => [r.fullName.toLowerCase(), r]));

  /* 1) 应用现榜条目的数值更新（只动数值，不动 README / 中文情报） */
  let updated = 0;
  for (const u of staging.updates) {
    const repo = byKey.get(u.fullName.toLowerCase());
    if (!repo) continue;
    repo.stars = u.stars;
    repo.forks = u.forks;
    repo.openIssues = u.openIssues;
    if (u.pushedAt) repo.pushedAt = u.pushedAt;
    if (u.description) repo.description = u.description;
    if (u.homepage) repo.homepage = u.homepage;
    /*
     * 采集时间必须跟着走：`board_listed.last_crawled_at` 就是取它的。
     * 漏了这一步，行内「更新时间」还写着上次采集日，后台「7 天未更新」
     * 永远是满榜，按数据日分组也永远只有老的那一天 —— 看起来像没生效。
     */
    if (u.lastCrawledAt) repo.lastCrawledAt = u.lastCrawledAt;
    /* 发布是写库的最后一环：这里也要落当日真实快照，否则「采了没写」照样断线 */
    const today = (u.lastCrawledAt ?? new Date().toISOString()).slice(0, 10);
    repo.history = upsertSnapshot(
      repo.history,
      { date: today, stars: u.stars, forks: u.forks, openIssues: u.openIssues },
      "snapshot",
    );
    repo.historyMeta = historyMeta(repo.history, repo.historyMeta?.backfilledAt);
    repo.productScore = computeProductScore(repo);
    updated++;
  }
  console.log(`[publish] 数值更新 ${updated} 条`);

  /* 2) 合并新候选：缺 README 的在这里补（候选池为控制体积没有存全文） */
  let added = 0;
  let readmeFetched = 0;
  for (const c of staging.candidates) {
    const key = c.repo.fullName.toLowerCase();
    if (rejected.has(key)) continue;
    const existing = byKey.get(key);
    if (existing) {
      /* 已经存在：只更新数值，避免覆盖已生成的中文情报 */
      existing.stars = c.repo.stars;
      existing.forks = c.repo.forks;
      existing.openIssues = c.repo.openIssues;
      existing.pushedAt = c.repo.pushedAt;
      /* 定向刷新走的是候选这条路，采集时间同样要带过来（见 StagingUpdate 注释） */
      if (c.repo.lastCrawledAt) existing.lastCrawledAt = c.repo.lastCrawledAt;
      const today = (c.repo.lastCrawledAt ?? new Date().toISOString()).slice(0, 10);
      existing.history = upsertSnapshot(
        existing.history,
        {
          date: today,
          stars: c.repo.stars,
          forks: c.repo.forks,
          openIssues: c.repo.openIssues,
        },
        "snapshot",
      );
      existing.historyMeta = historyMeta(existing.history, existing.historyMeta?.backfilledAt);
      existing.productScore = computeProductScore(existing);
      continue;
    }
    const repo: GitHubRepo = { ...c.repo };
    /* 新进榜也要有第一个真实点：候选池里的 history 是空的，不写就永远「趋势积累中」 */
    const today = (repo.lastCrawledAt ?? new Date().toISOString()).slice(0, 10);
    repo.history = upsertSnapshot(
      repo.history,
      { date: today, stars: repo.stars, forks: repo.forks, openIssues: repo.openIssues },
      "snapshot",
    );
    repo.historyMeta = historyMeta(repo.history, repo.historyMeta?.backfilledAt);
    if (!repo.readme) {
      repo.readme = await fetchReadme(repo.fullName);
      if (repo.readme) readmeFetched++;
    }
    repo.productScore = computeProductScore(repo);
    byKey.set(key, repo);
    added++;
  }
  console.log(`[publish] 新增 ${added} 条（补 README ${readmeFetched} 次请求）`);

  /* 3) 排序后硬截断到 target */
  const merged = [...byKey.values()].sort(compareRepos);
  const kept = merged.slice(0, target);
  const truncated = merged.length - kept.length;

  /* 4) 与旧榜对比：这就是后台要提醒用户的「榜单变化」 */
  const beforeRows: RepoRankRow[] = beforeRepos.map(toRepoRankRow);
  const afterRows: RepoRankRow[] = kept.map(toRepoRankRow);
  const report = diffRepoRanks(beforeRows, afterRows);

  const line = (c: { fullName: string; from: number | null; to: number | null }) =>
    `  ${c.from === null ? "NEW" : c.from} → ${c.to === null ? "OUT" : c.to}`.padEnd(16) + c.fullName;

  console.log(`\n[publish] 榜单变化 ${beforeRows.length} → ${afterRows.length} 条`);
  if (truncated > 0) console.log(`[publish] 超出容量的 ${truncated} 条已截断`);
  console.log(`  新进榜 ${report.entered.length} · 出榜 ${report.exited.length}`);
  console.log(`  上升 ${report.ups.length} · 下降 ${report.downs.length} · 显著变动 ${report.significant.length}`);
  if (report.entered.length) {
    console.log("\n  新进榜：");
    for (const c of report.entered.slice(0, REPORT_LIMIT)) console.log(line(c));
  }
  if (report.exited.length) {
    console.log("\n  出榜：");
    for (const c of report.exited.slice(0, REPORT_LIMIT)) console.log(line(c));
  }
  if (report.top.length) {
    console.log("\n  前 50 名变动：");
    for (const c of report.top.slice(0, REPORT_LIMIT)) console.log(line(c));
  }

  /* 5) 组装新榜：只写库，不落文件（文件由构建时的 hydrate-github 从库还原） */
  const out = {
    updatedAt: new Date().toISOString(),
    ruleVersion: RANKING_RULE_VERSION,
    scoreModel: "pps-v4",
    repos: kept,
  };

  if (!DRY) {
    console.log(`\n[publish] 新榜 ${kept.length} 条，写入 D1`);

    /* 候选池清空，只留一份「上次发布」摘要供后台展示 */
    const nextStaging: RepoStagingFile = {
      ...staging,
      updatedAt: new Date().toISOString(),
      candidates: [],
      updates: [],
      board: { updatedAt: out.updatedAt, rows: afterRows },
      /*
       * 发布流水：榜单页「今日速览」的今日新进 / 近 7 天只认这个。
       * 有一进一出才记一条 —— 纯数值刷新不改结构，记了也只是噪音，
       * 60 条滚动 ≈ 半年的真实换血记录，够画柱状图。
       */
      boardLog:
        report.entered.length || report.exited.length
          ? [
              {
                at: out.updatedAt,
                entered: report.entered.map((c) => ({
                  fullName: c.fullName,
                  name: c.fullName,
                })),
                exited: report.exited.map((c) => ({
                  fullName: c.fullName,
                  name: c.fullName,
                })),
              },
              ...(staging.boardLog ?? []),
            ].slice(0, 60)
          : staging.boardLog,
      preview: null,
      lastPublish: {
        at: out.updatedAt,
        total: kept.length,
        source: "manual",
        report: {
          entered: report.entered.length,
          exited: report.exited.length,
          ups: report.ups.length,
          downs: report.downs.length,
          significant: report.significant.length,
        },
      },
    };
    fs.writeFileSync(STAGING_PATH, JSON.stringify(nextStaging, null, 2) + "\n", "utf-8");
    console.log(`[publish] 候选池已清空，发布摘要已记录`);

    /* 后台只读库：发布后的榜快照与摘要同步一份 */
    await saveReport(
      "github-meta",
      {
        updatedAt: nextStaging.updatedAt,
        ruleVersion: nextStaging.ruleVersion,
        scoreModel: nextStaging.scoreModel,
        target: nextStaging.target,
        board: nextStaging.board,
        lastRun: nextStaging.lastRun ?? null,
        lastPublish: nextStaging.lastPublish ?? null,
        preview: null,
      },
      "publish-github",
    );

    /* 库里同步清空，只保留拒绝名单 —— 后台刷新后不该再看到已发布的候选 */
    await clearCandidates("github");
    const n = await syncCandidates(
      "github",
      (nextStaging.rejected ?? []).map((key) => ({
        itemKey: key,
        name: key,
        status: "rejected" as const,
      })),
    );
    if (n > 0) console.log(`[publish] D1 候选池已清空，保留拒绝名单 ${n} 条`);
  } else {
    console.log("\n[publish] --dry：未写入库");
  }

  /* 中文简介：整榜口径是 descriptionZh ?? description，这里补齐中文再写库。
     存量首次发布一次翻完，之后只翻新进榜和源侧改过简介的条目（见 translate-github-desc.ts）。
     dry 不调 LLM：试跑不该花 token。 */
  if (!DRY) {
    const zh = await translateGithubDescriptions(kept);
    if (zh.translated || zh.failed) {
      console.log(
        `[publish] 简介中文化：新译 ${zh.translated} 条${zh.failed ? `，失败 ${zh.failed} 条（下轮重试）` : ""}`,
      );
    }
  }

  /* 6) 同步 D1：这是唯一落点，写不进去就等于没发布 */
  const d1 = DRY
    ? { ok: true }
    : await syncBoardToD1({
        board: "github",
        rows: toRows(kept),
        actor: process.env.GITHUB_ACTOR ?? "manual",
        /* updatedAt / ruleVersion / scoreModel 不是条目字段，存进 board_stats.meta */
        meta: {
          updatedAt: out.updatedAt,
          ruleVersion: out.ruleVersion,
          scoreModel: out.scoreModel,
        },
      });

  const freshNames = report.entered.map((c) => c.fullName);

  /* 给下游 enrich 步骤用：一行一个仓库全名。
     用 GNU 参数传 300 个全名会超出命令行长度，Actions 里改成读文件更稳。 */
  try {
    fs.writeFileSync(path.join(ROOT, ".gh-entered.txt"), freshNames.join("\n") + "\n", "utf-8");
  } catch {
    /* 写不了就算了，不影响发布本身 */
  }

  console.log(
    `##GH_PUBLISH_RESULT##${JSON.stringify({
      ok: true,
      total: kept.length,
      target,
      added,
      updated,
      truncated,
      entered: report.entered.length,
      exited: report.exited.length,
      ups: report.ups.length,
      downs: report.downs.length,
      significant: report.significant.length,
      /* D1 冷备的写入结果，后台据此提示「D1 未同步」 */
      d1: {
        ok: d1.ok,
        version: d1.version ?? null,
        listed: d1.listed ?? 0,
        error: d1.error ?? null,
      },
      /* 供下一步 enrich 用：新入榜的条目没有中文情报 */
      enteredNames: freshNames.slice(0, 300),
    })}`,
  );
}

main().catch((e) => {
  console.error("[publish] 失败：", e);
  console.log(`##GH_PUBLISH_RESULT##${JSON.stringify({ ok: false, error: String(e) })}`);
  process.exitCode = 1;
});