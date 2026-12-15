/**
 * 后台「GitHub 榜」API：采集、审核、发布。
 *
 * 与工具榜、趋势榜的分工完全一致 —— Worker 跑不动采集（要打 700 多次 GitHub 接口、
 * 还要读写几十 MB 的榜单数据），这里只做编排：
 *   1. 点「采集」→ 触发 fetch-github.yml，候选只写进候选池；
 *   2. 读候选池，逐个仓库看分数、星标、预计名次，决定收还是拒；
 *   3. 点「发布」前先算一遍位次变化 —— 谁进榜、谁被挤出去、前 50 谁动了；
 *   4. 确认后触发 publish-github.yml，那边才真正写 D1 的当前版本。
 *
 * 数据全部来自 D1：候选池读 board_items，发布期快照读 board_reports:github-meta。
 * 鉴权与 CSRF 由 admin.ts 的 `admin.use("*")` 统一兜住。
 */
import { Hono } from "hono";
import type { RepoRankReport, RepoRankRow, RepoStagingFile, StagingCandidate } from "@horizons/shared";
import { diffRepoRanks, pickTopRepoRows, rankRepos, toRepoRankRow } from "@horizons/shared";
import type { Env } from "../env";
import { insertJob, listJobs, listJobsPage } from "../lib/board-jobs";
import { dispatchWorkflow, ghConfig, missingSecrets, type WorkflowRun } from "../lib/github";
import { readBoardStats, type BoardStats } from "../lib/board-stats";
import { listWorkspace, setItemsStatus, setItemStatus } from "../lib/board-items";
import { readReport } from "../lib/reports";
import { listDataDays, resolveListedVersion } from "../lib/versions";

const github = new Hono<{ Bindings: Env }>();

const FETCH_WORKFLOW = "fetch-github.yml";
const PUBLISH_WORKFLOW = "publish-github.yml";
/** 发布期快照（当前榜 1500 行 + 上次采集/发布摘要）在 board_reports 里的 key */
const META_KEY = "github-meta";

/** 与实际写文件的脚本保持同一默认值 */
const DEFAULT_TARGET = 2000;

/**
 * GitHub 榜的运行记录。
 *
 * github_jobs 是 GitHub / 模型 / 机会三条流水线共用的表，而 GitHub 榜的 kind
 * 没有前缀（fetch / refresh / publish），没法正向挑，只能把别的流水线挡掉。
 * 不挡就会出现：机会生成的任务显示在「GitHub 榜」的运行记录里，
 * 看起来像 GitHub 榜自己跑了个 opps-generate。
 */
const listGithubJobs = (env: Env, limit: number) =>
  listJobs(env, limit, undefined, ["models", "opps"]);

/* --------------------------------- 计算 --------------------------------- */

interface CandidateView {
  fullName: string;
  owner: string;
  description?: string;
  /** 中文简介（发布时翻译），后台列表优先显示它 */
  descriptionZh?: string;
  language?: string;
  topics: string[];
  stars: number;
  forks: number;
  score: number;
  grade: string;
  /** 加工空间 0-10 */
  dv: number | null;
  /** 现在是否已在榜 */
  inBoard: boolean;
  /** 在榜时的当前名次 */
  currentRank: number | null;
  /** 发布后的预计名次 */
  estimatedRank: number | null;
  /** 名次变化（正数上升）；不在榜为 null */
  delta: number | null;
  /** 综合分变化 */
  scoreDelta: number;
  rejected: boolean;
  check: { ok: boolean; reason: string };
}

/**
 * 把候选池推演成「发布后会怎样」。
 *
 * 注意和采集脚本的区别：那边是预计值（基于当时的正式榜），
 * 这里是后台实时算的（基于候选池里的 board 快照 + 当前拒绝列表），
 * 所以用户拒掉一个候选后，预览会立刻跟着变。
 */
function buildView(file: RepoStagingFile): {
  candidates: CandidateView[];
  report: RepoRankReport;
  boardRank: Map<string, number>;
  afterRows: RepoRankRow[];
} {
  const rejected = new Set((file.rejected ?? []).map((k) => k.toLowerCase()));
  const boardRows = file.board?.rows ?? [];
  const boardRank = rankRepos(boardRows);
  const boardByKey = new Map(boardRows.map((r) => [r.fullName.toLowerCase(), r]));
  const target = file.target || DEFAULT_TARGET;

  const kept = boardRows.filter((r) => !rejected.has(r.fullName.toLowerCase()));
  const incoming = (file.candidates ?? []).filter(
    (c) => !rejected.has(c.repo.fullName.toLowerCase()),
  );

  /* 容量是硬约束：推演时必须和发布脚本一样截断，
     否则会出现「预览说能进、发布却没进」的错位。 */
  const afterRows = pickTopRepoRows(
    [...kept, ...incoming.map((c) => ({ ...toRepoRankRow(c.repo), score: c.score }))],
    target,
  );
  const afterRank = rankRepos(afterRows);
  const report = diffRepoRanks(boardRows, afterRows);

  const changeByKey = new Map(report.changes.map((c) => [c.fullName, c]));

  const candidates: CandidateView[] = (file.candidates ?? []).map((c: StagingCandidate) => {
    const key = c.repo.fullName.toLowerCase();
    const current = boardByKey.get(key) ?? null;
    const change = changeByKey.get(c.repo.fullName) ?? null;
    return {
      fullName: c.repo.fullName,
      owner: c.repo.owner,
      description: c.repo.description,
      descriptionZh: c.repo.descriptionZh,
      language: c.repo.language,
      topics: c.repo.topics ?? [],
      stars: c.repo.stars,
      forks: c.repo.forks,
      score: c.score,
      grade: c.grade,
      dv: typeof c.repo.derivative?.space === "number" ? c.repo.derivative.space : null,
      inBoard: Boolean(current),
      currentRank: current ? (boardRank.get(current.fullName) ?? null) : null,
      estimatedRank: rejected.has(key) ? null : (afterRank.get(c.repo.fullName) ?? null),
      delta: change ? change.delta : null,
      scoreDelta: change ? change.scoreDelta : 0,
      rejected: rejected.has(key),
      check: c.check ?? { ok: true, reason: "通过收录原则" },
    };
  });

  return { candidates, report, boardRank, afterRows };
}

function reportSummary(report: RepoRankReport): {
  boardBefore: number;
  boardAfter: number;
  entered: number;
  exited: number;
  up: number;
  down: number;
  significant: number;
  shifted: number;
} {
  return {
    boardBefore: report.boardBefore,
    boardAfter: report.boardAfter,
    entered: report.entered.length,
    exited: report.exited.length,
    up: report.ups.length,
    down: report.downs.length,
    significant: report.significant.length,
    shifted: report.shifted,
  };
}

/** board_reports:github-meta 的结构（采集/发布脚本写入） */
type GithubMeta = {
  updatedAt?: string;
  ruleVersion?: string;
  scoreModel?: string;
  target?: number;
  board?: NonNullable<RepoStagingFile["board"]>;
  /** updates 是 repo 元数据刷新队列，476KB 不进库，后台只需要条数 */
  updatesCount?: number;
  lastRun?: NonNullable<RepoStagingFile["lastRun"]>;
  lastPublish?: NonNullable<RepoStagingFile["lastPublish"]>;
  /**
   * 定时存量刷新（refresh-github.yml → publish-github --refresh-only）的最近一次结果。
   *
   * 它不建版本、也不进 github_jobs（无人值守跑的任务不该占「运行记录」），
   * 后台只能从这里回答「自动刷新还活着吗、上一轮刷了几条」。
   * 超过一天没更新基本可以判定定时任务挂了。
   */
  lastAutoRefresh?: {
    at: string;
    updated: number;
    missing: number;
    total: number;
    /** patch 模式通常不产生新版本，这里多半是 null */
    version?: string | null;
  };
};

/**
 * 候选池与发布期快照都来自 D1：
 *   - 候选 / 拒绝名单 → board_items（后台会改，库就是真相）
 *   - 当前榜快照 / 上次采集 / 上次发布 → board_reports:github-meta（脚本只写）
 * 两者都没有才算「还没采集过」，返回 null 让页面显示空态。
 */
async function loadStaging(
  env: Env,
): Promise<{ file: RepoStagingFile | null; updatesCount: number; meta: GithubMeta | null }> {
  const [ws, meta] = await Promise.all([
    listWorkspace<StagingCandidate>(env.DB, "github"),
    readReport<GithubMeta>(env.DB, META_KEY),
  ]);

  if (!meta && ws.items.length === 0 && ws.rejected.length === 0) {
    return { file: null, updatesCount: 0, meta: null };
  }

  const m = meta?.data;
  return {
    updatesCount: m?.updatesCount ?? 0,
    meta: m ?? null,
    file: {
      updatedAt: ws.updatedAt ?? m?.updatedAt ?? new Date(0).toISOString(),
      ruleVersion: m?.ruleVersion ?? "",
      scoreModel: m?.scoreModel ?? "",
      target: m?.target ?? DEFAULT_TARGET,
      board: m?.board ?? { rows: [] },
      candidates: ws.items,
      updates: [],
      rejected: ws.rejected,
      preview: null,
      ...(m?.lastRun ? { lastRun: m.lastRun } : {}),
      ...(m?.lastPublish ? { lastPublish: m.lastPublish } : {}),
    },
  };
}

/* ---------------------------------- 路由 ---------------------------------- */

/** 概览：候选数、容量缺口、上次采集/发布结果、最近任务 */
github.get("/overview", async (c) => {
  // configured 只表示「能派发流水线」，数据本身不需要 GitHub 凭据就能读
  const configured = Boolean(ghConfig(c.env));
  const missing = missingSecrets(c.env);
  const jobs = await listGithubJobs(c.env, 5);

  try {
    const [{ file, updatesCount, meta }, boardStats] = await Promise.all([
      loadStaging(c.env),
      // 在榜数字查库；失败只影响这一个数字，不能拖垮整页
      readBoardStats(c.env.DB).catch(() => ({}) as BoardStats),
    ]);
    const board = boardStats.github ?? null;
    if (!file) {
      return c.json({ configured, missing, staging: null, jobs, empty: true, board });
    }
    const { candidates, report, afterRows } = buildView(file);
    const target = file.target || DEFAULT_TARGET;
    return c.json({
      configured,
      missing,
      jobs,
      board,
      staging: {
        updatedAt: file.updatedAt,
        ruleVersion: file.ruleVersion,
        scoreModel: file.scoreModel,
        target,
        /*
         * 快照可能是「有 updatedAt 但 rows 为空」的壳（发布后清空、CI 没还原榜单文件），
         * 所以按「有内容才算」判断，0 继续回退到上次发布、最后到正式榜统计。
         */
        boardRows: file.board?.rows.length || file.lastPublish?.total || board?.total || 0,
        boardUpdatedAt: file.board?.rows.length
          ? file.board.updatedAt
          : (file.lastPublish?.at ?? board?.updatedAt ?? null),
        candidates: candidates.length,
        pending: candidates.filter((x) => !x.rejected).length,
        rejected: file.rejected?.length ?? 0,
        updates: updatesCount,
        lastRun: file.lastRun ?? null,
        lastPublish: file.lastPublish ?? null,
        /** 定时存量刷新的最近一次（不建版本、不进运行记录，只能从报告里看） */
        lastAutoRefresh: meta?.lastAutoRefresh ?? null,
        /** 发布后预计能凑到多少条；< target 说明候选池不够，得先扩池 */
        projected: afterRows.length,
        shortfall: Math.max(0, target - afterRows.length),
        ...reportSummary(report),
      },
    });
  } catch (e) {
    return c.json({
      configured,
      missing,
      staging: null,
      jobs,
      error: e instanceof Error ? e.message : String(e),
    });
  }
});

/** 候选明细：每个仓库的分数、星标、当前名次与预计名次 */
github.get("/staging", async (c) => {
  const { file } = await loadStaging(c.env);
  if (!file) return c.json({ empty: true, candidates: [], report: null });

  const { candidates, report } = buildView(file);
  return c.json({
    updatedAt: file.updatedAt,
    target: file.target || DEFAULT_TARGET,
    lastRun: file.lastRun ?? null,
    lastPublish: file.lastPublish ?? null,
    candidates,
    report: reportSummary(report),
  });
});

/**
 * 收录 / 拒绝。
 *
 * 用 body 传 fullName 而不是路径参数：仓库全名里带 `/`（owner/repo），
 * 放路径里要编码成 %2F，Hono 的 :param 默认不匹配斜杠，容易踩坑。
 */
github.post("/staging/reject", async (c) => {
  const body = await c.req
    .json<{ fullName?: string; rejected?: boolean }>()
    .catch(() => ({}) as { fullName?: string; rejected?: boolean });
  const fullName = String(body.fullName ?? "").trim();
  if (!fullName) return c.json({ error: "full_name_required" }, 400);
  const wantReject = body.rejected !== false;
  const key = fullName.toLowerCase();

  // 只改库：采集脚本读库里的 rejected 名单，下次抓取自动跳过
  const changed = await setItemStatus(
    c.env.DB,
    "github",
    key,
    wantReject ? "rejected" : "candidate",
  );
  if (!changed) return c.json({ error: "not_found" }, 404);

  return c.json({ ok: true, fullName, rejected: wantReject });
});

/* -------------------------------- 线上榜单 -------------------------------- */

/** 线上榜单行：只取列表要显示的字段，不把整张卡片捞出来 */
interface ListedRepoRow {
  item_key: string;
  rank: number;
  score: number;
  name: string;
  url: string | null;
  stars: number | null;
  forks: number | null;
  language: string | null;
  description: string | null;
  /** 卡片里的中文简介；存量行没有这个字段，为 null */
  description_zh: string | null;
  pushed_at: string | null;
  last_crawled: string | null;
  grade: string | null;
}

/**
 * 一次最多重采多少个。
 *
 * 定向重采是「一个仓库一次 /repos/{full}」，100 个 ≈ 两分钟，远低于
 * token 限额（5000/h）；真正花钱的是发布那一步，所以上限配合增量写库一起用。
 */
const MAX_REFRESH_REPOS = 100;

/**
 * 线上榜单：名次 + 数值 + 上次采集时间 + 候选池状态。
 *
 * 与趋势榜 /trends/listed 同一思路：更新时间用来判断该不该重采，
 * staging 用来避免「已经在队列里了又提交一遍」。
 */
github.get("/listed", async (c) => {
  const { version, current, versions } = await resolveListedVersion(
    c.env.DB,
    "github",
    c.req.query("version"),
  );
  if (!version) {
    return c.json({
      version: "",
      current,
      versions,
      days: [],
      total: 0,
      items: [],
      refreshPending: 0,
      detail: "库里还没有发布过 GitHub 榜",
    });
  }

  /* 版本下拉列的是这一版内部的数据日分布：1500 行可能横跨几次采集，
     按行分组各天条数之和才等于 total，行内「更新时间」也才和它一致 */
  const days = await listDataDays(c.env.DB, "github", version);

  const [{ results }, ws] = await Promise.all([
    /* 0021 起这些标量是列：不再对 1500 行各做 7 次 json_extract（一次 2–4MB） */
    c.env.DB.prepare(
      `SELECT item_key, rank, score, name, url,
              stars, forks, language, description,
              json_extract(card, '$.descriptionZh') AS description_zh,
              pushed_at,
              COALESCE(last_crawled_at, json_extract(card, '$.lastCrawledAt')) AS last_crawled,
              grade
       FROM board_listed
       WHERE version = ? AND board = 'github'
       ORDER BY rank ASC, name ASC`,
    )
      .bind(version)
      .all<ListedRepoRow>(),
    listWorkspace<StagingCandidate>(c.env.DB, "github"),
  ]);

  const staging = new Map<string, string>();
  for (const t of ws.items) {
    const stage = (t as unknown as { stage?: string }).stage;
    if (stage) staging.set(t.repo.fullName.toLowerCase(), stage);
  }

  const items = (results ?? []).map((r) => ({
    fullName: r.name,
    owner: r.name.split("/")[0] ?? "",
    rank: r.rank,
    score: r.score,
    stars: r.stars ?? 0,
    forks: r.forks ?? 0,
    language: r.language,
    description: r.description,
    descriptionZh: r.description_zh,
    grade: r.grade,
    pushedAt: r.pushed_at,
    /**
     * 上次真正采到数据的日期：判断「该不该更新」就看它。
     *
     * 不再回落到 pushed_at —— 那是仓库最后一次 push 的日期，拿它冒充
     * 「我们什么时候采的」会让列表里出现一堆和采集无关的时间。
     */
    lastCrawledAt: r.last_crawled,
    /* board_listed 的 item_key 是原样的 fullName，工作区用小写，这里要转一道 */
    staging: staging.get(r.name.toLowerCase()) ?? null,
  }));

  /* 队列里有多少是「线上词的重采」——发布时这些走增量，不算新进榜 */
  const onBoard = new Set(items.map((i) => i.fullName.toLowerCase()));
  const refreshPending = ws.items.filter((t) => onBoard.has(t.repo.fullName.toLowerCase())).length;

  return c.json({ version, current, versions, days, total: items.length, refreshPending, items });
});

/**
 * 一键探活：批量确认榜上仓库的 GitHub 页面是否已经 404。
 *
 * 榜单里混进已删除 / 已转私有的仓库时，前台详情页会变成空壳 —— 用户点进去
 * 只看到一个 404。这里用 `GET /repos/{owner}/{repo}` 逐个确认：
 *   · 404 → 仓库确实没了（删除、改名未跟随、转私有）
 *   · 200 但 full_name 变了 → 改名，提示「已改名」而不是判死
 *
 * 为什么必须分批：Workers 单次请求的子请求数有硬上限（免费版 50），
 * 1502 条一次探完一定失败。前端按 40 条一批推进，进度可见、中途断了能续。
 */
const PROBE_BATCH = 40;
/** 并发 8：40 条一批约 5 轮往返，配合前端 3 批并行，全榜约十几秒 */
const PROBE_CONCURRENCY = 8;

github.post("/probe", async (c) => {
  const cfg = ghConfig(c.env);
  if (!cfg) return c.json({ error: "github_not_configured", missing: missingSecrets(c.env) }, 400);

  const body = await c.req
    .json<{ items?: unknown }>()
    .catch(() => ({}) as { items?: unknown });
  const raw = Array.isArray(body.items) ? body.items : [];
  const items = [
    ...new Set(
      raw
        .map((r) => String(r).trim())
        .filter((r) => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(r)),
    ),
  ];
  if (items.length === 0) return c.json({ error: "items_required" }, 400);
  if (items.length > PROBE_BATCH) {
    return c.json({ error: "too_many_items", limit: PROBE_BATCH }, 400);
  }

  const dead: { fullName: string; code: number }[] = [];
  const renamed: { from: string; to: string }[] = [];
  let remaining = -1;
  let rateLimited = false;

  for (let i = 0; i < items.length; i += PROBE_CONCURRENCY) {
    const slice = items.slice(i, i + PROBE_CONCURRENCY);
    await Promise.all(
      slice.map(async (full) => {
        let res: Response;
        try {
          res = await fetch(`https://api.github.com/repos/${full}`, {
            headers: {
              Authorization: `Bearer ${cfg.token}`,
              Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "horizons-admin-probe",
            },
          });
        } catch {
          /* 网络抖动不能算「死」：宁可漏报，也不能把好仓库标成 404 */
          return;
        }
        const rl = res.headers.get("x-ratelimit-remaining");
        if (rl !== null && Number.isFinite(Number(rl))) remaining = Number(rl);
        if (res.status === 404) {
          dead.push({ fullName: full, code: 404 });
          return;
        }
        if (res.status === 403 || res.status === 429) {
          const text = await res.text().catch(() => "");
          if (res.status === 429 || /rate limit/i.test(text)) rateLimited = true;
          return;
        }
        if (!res.ok) return;
        const data = (await res.json().catch(() => null)) as { full_name?: string } | null;
        /* 改名之后地址仍返回 200，只有 full_name 能看出变化 */
        if (data?.full_name && data.full_name.toLowerCase() !== full.toLowerCase()) {
          renamed.push({ from: full, to: data.full_name });
        }
      }),
    );
    if (rateLimited) break;
  }

  return c.json({ checked: items.length, dead, renamed, remaining, rateLimited });
});

/** 一次改名最多处理多少个：每行要改 4 处、detail 可能几十 KB，50 条一批 */
const RENAME_BATCH = 50;

/**
 * 跟随改名：把榜单里的旧地址换成 GitHub 上的新地址。
 *
 * 为什么必须一次改四张表：同一条仓库散在 board_listed / board_listed_details /
 * board_release_items / 候选池 board_items 里。只改第一张，详情页就成了孤儿；
 * 漏了候选池，下次发布又从旧名把链接带回来 —— 和 delist 踩的是同一个坑。
 *
 * 三种结局：
 *   - 新名已经在本期榜上 → 合并：删旧行，同一仓库不该占两个名次
 *   - 否则 → 迁移：item_key 换成新名，同时改写 detail / release_items 里的地址
 *   - GitHub 那边已经不是这个名字了（又改回去、或已 404）→ 跳过并回报，
 *     由操作者重新探活；绝不在旧名上硬写一个来路不明的地址
 *
 * 名次不重排：与发布脚本一致，下次全量发布整体重算。
 */
github.post("/rename", async (c) => {
  const cfg = ghConfig(c.env);
  if (!cfg) return c.json({ error: "github_not_configured", missing: missingSecrets(c.env) }, 400);

  const body = await c.req.json<{ items?: unknown }>().catch(() => ({}) as { items?: unknown });
  const raw = Array.isArray(body.items) ? body.items : [];
  const valid = (s: string): boolean => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(s);
  const pairs: { from: string; to: string }[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const from = String((r as { from?: unknown }).from ?? "").trim();
    const to = String((r as { to?: unknown }).to ?? "").trim();
    if (!valid(from) || !valid(to) || from.toLowerCase() === to.toLowerCase()) continue;
    if (seen.has(from.toLowerCase())) continue;
    seen.add(from.toLowerCase());
    pairs.push({ from, to });
  }
  if (!pairs.length) return c.json({ error: "items_required" }, 400);
  if (pairs.length > RENAME_BATCH) return c.json({ error: "too_many_items", limit: RENAME_BATCH }, 400);

  const { version } = await resolveListedVersion(c.env.DB, "github", null);
  if (!version) return c.json({ error: "no_version" }, 400);

  /*
   * 以 GitHub 为准再确认一次：探活到点执行之间，仓库可能又改了一次名、
   * 也可能刚被删。宁可多花几十个请求，也不把数据迁到一个不存在的地址上。
   */
  const skipped: { from: string; reason: string }[] = [];
  const adjusted: { from: string; to: string }[] = [];
  const confirmed: { from: string; to: string }[] = [];
  let rateLimited = false;

  for (let i = 0; i < pairs.length; i += PROBE_CONCURRENCY) {
    await Promise.all(
      pairs.slice(i, i + PROBE_CONCURRENCY).map(async (pair) => {
        let res: Response;
        try {
          res = await fetch(`https://api.github.com/repos/${pair.from}`, {
            headers: {
              Authorization: `Bearer ${cfg.token}`,
              Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "horizons-admin-rename",
            },
          });
        } catch {
          skipped.push({ from: pair.from, reason: "network" });
          return;
        }
        if (res.status === 404) {
          skipped.push({ from: pair.from, reason: "404" });
          return;
        }
        if (res.status === 403 || res.status === 429) {
          const text = await res.text().catch(() => "");
          if (res.status === 429 || /rate limit/i.test(text)) rateLimited = true;
          skipped.push({ from: pair.from, reason: "rate_limited" });
          return;
        }
        if (!res.ok) {
          skipped.push({ from: pair.from, reason: `http_${res.status}` });
          return;
        }
        const data = (await res.json().catch(() => null)) as { full_name?: string } | null;
        const actual = typeof data?.full_name === "string" ? data.full_name : "";
        if (!actual) {
          skipped.push({ from: pair.from, reason: "unresolved" });
          return;
        }
        if (actual.toLowerCase() === pair.from.toLowerCase()) {
          /* 已经改回原名（或探活结果过期），没有可迁的 */
          skipped.push({ from: pair.from, reason: "name_unchanged" });
          return;
        }
        if (actual.toLowerCase() !== pair.to.toLowerCase()) adjusted.push({ from: pair.from, to: actual });
        confirmed.push({ from: pair.from, to: actual });
      }),
    );
    if (rateLimited) break;
  }

  if (!confirmed.length) {
    return c.json({ ok: true, version, renamed: 0, merged: 0, rejected: 0, skipped, adjusted, rateLimited });
  }

  /*
   * 一次取回本期全部 item_key 与显示名：1502 行只有几十 KB。
   * 按 to 拼 IN 更省，但大小写不一致时会漏判重复，宁可全量拉回来在内存里比。
   */
  const listedRows = await c.env.DB.prepare(
    "SELECT item_key, name, card FROM board_listed WHERE version = ? AND board = 'github'",
  )
    .bind(version)
    .all<{ item_key: string; name: string; card: string | null }>();
  const listed = new Map(
    (listedRows.results ?? []).map((r) => [
      r.item_key.toLowerCase(),
      { key: r.item_key, name: r.name, card: r.card },
    ]),
  );

  const fromKeys = confirmed.map((p) => p.from);
  const marks = fromKeys.map(() => "?").join(", ");
  const detailRows = await c.env.DB.prepare(
    `SELECT item_key, detail FROM board_listed_details WHERE version = ? AND board = 'github' AND item_key IN (${marks})`,
  )
    .bind(version, ...fromKeys)
    .all<{ item_key: string; detail: string }>();
  const detailByKey = new Map((detailRows.results ?? []).map((r) => [r.item_key, r.detail]));

  const releaseRows = await c.env.DB.prepare(
    `SELECT item_key, name FROM board_release_items WHERE version = ? AND board = 'github' AND item_key IN (${marks})`,
  )
    .bind(version, ...fromKeys)
    .all<{ item_key: string; name: string }>();
  const releaseByKey = new Map((releaseRows.results ?? []).map((r) => [r.item_key, r.name]));

  /* 显示名可能存的是 fullName，也可能只是 repo 名，按实际值换 */
  const nextName = (name: string, from: string, to: string): string => {
    const fromRepo = from.split("/")[1];
    const toRepo = to.split("/")[1];
    if (name.toLowerCase() === from.toLowerCase()) return to;
    if (name === fromRepo) return toRepo;
    return name.includes(from) ? name.replace(from, to) : name;
  };

  /*
   * detail 和 card 用同一套字段名，改名时把地址相关的那几处一起重写。
   * 解析失败就原样返回 —— 地址列和 item_key 已经是新的，页面不至于散架。
   */
  const rewriteJson = (raw: string | null, from: string, to: string): string | null => {
    if (!raw) return raw;
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const [toOwner, toRepo] = to.split("/");
      obj.fullName = to;
      obj.owner = toOwner;
      obj.repo = toRepo;
      obj.name = toRepo;
      obj.htmlUrl = `https://github.com/${to}`;
      return JSON.stringify(obj);
    } catch {
      return raw;
    }
  };

  const byteLength = (s: string): number => new TextEncoder().encode(s).length;

  const stmts: ReturnType<typeof c.env.DB.prepare>[] = [];
  const now = Date.now();
  let merged = 0;
  let renamed = 0;
  let notListed = 0;

  for (const { from, to } of confirmed) {
    const row = listed.get(from.toLowerCase());
    if (!row) {
      /* 榜上已经没这一行（别处删过），没什么可迁的 */
      notListed += 1;
      skipped.push({ from, reason: "not_listed" });
      continue;
    }
    const isMerge = listed.has(to.toLowerCase());
    const url = `https://github.com/${to}`;

    if (isMerge) {
      merged += 1;
      stmts.push(
        c.env.DB.prepare("DELETE FROM board_listed WHERE version = ? AND board = 'github' AND item_key = ?").bind(
          version,
          from,
        ),
        c.env.DB.prepare(
          "DELETE FROM board_listed_details WHERE version = ? AND board = 'github' AND item_key = ?",
        ).bind(version, from),
        c.env.DB.prepare(
          "DELETE FROM board_release_items WHERE version = ? AND board = 'github' AND item_key = ?",
        ).bind(version, from),
      );
    } else {
      renamed += 1;
      /* card 是列表和详情页直接渲染的那份 JSON，里面的 fullName/url 也得跟着换 */
      const card = rewriteJson(row.card, from, to);
      stmts.push(
        c.env.DB.prepare(
          "UPDATE board_listed SET item_key = ?, name = ?, url = ?, card = ? WHERE version = ? AND board = 'github' AND item_key = ?",
        ).bind(to, nextName(row.name, from, to), url, card, version, from),
      );

      const releaseName = releaseByKey.get(from);
      if (releaseName !== undefined) {
        stmts.push(
          c.env.DB.prepare(
            "UPDATE board_release_items SET item_key = ?, name = ? WHERE version = ? AND board = 'github' AND item_key = ?",
          ).bind(to, nextName(releaseName, from, to), version, from),
        );
      }

      const rawDetail = detailByKey.get(from);
      if (rawDetail) {
        const detail = rewriteJson(rawDetail, from, to) ?? rawDetail;
        stmts.push(
          c.env.DB.prepare(
            "UPDATE board_listed_details SET item_key = ?, detail = ?, bytes = ? WHERE version = ? AND board = 'github' AND item_key = ?",
          ).bind(to, detail, byteLength(detail), version, from),
        );
      }
    }

    stmts.push(
      c.env.DB.prepare(
        "INSERT INTO board_changes (version, board, item_key, action, diff, applied, actor, created_at) " +
          "VALUES (?, 'github', ?, 'rename', ?, 1, 'admin', ?)",
      ).bind(version, to, JSON.stringify({ from, to, merged: isMerge }), now),
    );
  }

  if (stmts.length) await c.env.DB.batch(stmts);

  /* 旧名在候选池里必须拒绝：下次发布从 candidates 合并时会把旧地址原样带回 */
  const rejected = await setItemsStatus(
    c.env.DB,
    "github",
    confirmed.map((p) => p.from.toLowerCase()),
    "rejected",
  ).catch(() => 0);

  c.executionCtx.waitUntil(
    dispatchWorkflow(cfg, "deploy-site.yml", {
      reason: `跟随改名 ${renamed} 个${merged ? `（合并 ${merged} 个）` : ""}`,
    }).catch(() => undefined),
  );

  return c.json({
    ok: true,
    version,
    renamed,
    merged,
    notListed,
    rejected,
    skipped,
    adjusted,
    rateLimited,
    rebuild: true,
  });
});

/**
 * 下榜：把指定仓库从当前生效版本里删掉。
 *
 * 三张表一起删，口径与 publish-board 的 dropped 分支一致 ——
 * 只删 board_listed 会留下孤儿详情；漏了 board_release_items，
 * 下一期名次基准还带着它，相当于没下。
 *
 * 同时在候选池里标 rejected：下次发布从 candidates 合并时会把死链带回来，
 * 这是唯一能挡住它的地方。名次不重排（与发布脚本一致，下次全量发布整体重算）。
 */
github.post("/delist", async (c) => {
  const body = await c.req
    .json<{ items?: unknown; reason?: unknown }>()
    .catch(() => ({}) as { items?: unknown; reason?: unknown });
  const raw = Array.isArray(body.items) ? body.items : [];
  const items = [
    ...new Set(
      raw
        .map((r) => String(r).trim())
        .filter((r) => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(r)),
    ),
  ];
  if (items.length === 0) return c.json({ error: "items_required" }, 400);
  /* 每行要发 4 条语句（三表删除 + 审计），50 条正好 200 条语句，D1 单次 batch 扛得住 */
  if (items.length > 50) return c.json({ error: "too_many_items", limit: 50 }, 400);

  const { version } = await resolveListedVersion(c.env.DB, "github", null);
  if (!version) return c.json({ error: "no_version" }, 400);

  const marks = items.map(() => "?").join(", ");
  const reason = typeof body.reason === "string" ? body.reason.slice(0, 80) : "404";
  const now = Date.now();

  await c.env.DB.batch([
    c.env.DB.prepare(
      `DELETE FROM board_listed_details WHERE version = ? AND board = 'github' AND item_key IN (${marks})`,
    ).bind(version, ...items),
    c.env.DB.prepare(
      `DELETE FROM board_listed WHERE version = ? AND board = 'github' AND item_key IN (${marks})`,
    ).bind(version, ...items),
    c.env.DB.prepare(
      `DELETE FROM board_release_items WHERE version = ? AND board = 'github' AND item_key IN (${marks})`,
    ).bind(version, ...items),
    ...items.map((key) =>
      c.env.DB.prepare(
        "INSERT INTO board_changes (version, board, item_key, action, diff, applied, actor, created_at) " +
          "VALUES (?, 'github', ?, 'drop', ?, 1, ?, ?)",
      ).bind(version, key, JSON.stringify({ reason }), "admin", now),
    ),
  ]);

  /* board_items 的 item_key 是小写（board_listed 存原样 fullName） */
  const rejected = await setItemsStatus(
    c.env.DB,
    "github",
    items.map((k) => k.toLowerCase()),
    "rejected",
  ).catch(() => 0);

  /*
   * 站点是静态产物，删行之后必须重建才看得到效果。
   * 派发要等 GitHub 建 run（约 1~11 秒），别让它拖慢这个请求：
   * 用 waitUntil 在响应发出后继续跑，失败也只影响「是否立刻可见」，不影响下榜本身。
   */
  const cfg = ghConfig(c.env);
  if (cfg) {
    c.executionCtx.waitUntil(
      dispatchWorkflow(cfg, "deploy-site.yml", {
        reason: `下榜 ${items.length} 个已 404 仓库`,
      }).catch(() => undefined),
    );
  }

  return c.json({ ok: true, version, removed: items.length, rejected, rebuild: !!cfg });
});

/**
 * 更新选中：对指定仓库做定向重采。
 *
 * 和「采集」的区别是这条路不打搜索、不重置候选池：N 个仓库就是 N 次请求，
 * 结果按「在榜刷新」写进候选池，发布时只改写这几行（patchBoard）。
 * 以前没有这条路，想刷新十几个仓库只能跑一次全量采集（700+ 请求、近 50 分钟），
 * 发布时还要重写全榜两万三千行 —— 成本完全不成比例。
 */
github.post("/refresh", async (c) => {
  const cfg = ghConfig(c.env);
  if (!cfg) return c.json({ error: "github_not_configured", missing: missingSecrets(c.env) }, 400);

  const body = await c.req
    .json<{ repos?: unknown }>()
    .catch(() => ({}) as { repos?: unknown });
  const raw = Array.isArray(body.repos) ? body.repos : [];
  const repos = [
    ...new Set(
      raw
        .map((r) => String(r).trim())
        .filter((r) => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(r))
        .map((r) => r),
    ),
  ];
  if (repos.length === 0) return c.json({ error: "repos_required" }, 400);
  if (repos.length > MAX_REFRESH_REPOS) {
    return c.json({ error: "too_many_repos", limit: MAX_REFRESH_REPOS }, 400);
  }

  /* 先标「更新中」，避免同一条被连点两次扔进两条流水线 */
  await setItemsStatus(
    c.env.DB,
    "github",
    repos.map((r) => r.toLowerCase()),
    "enriching",
  ).catch(() => 0);

  try {
    const run = await dispatchWorkflow(cfg, FETCH_WORKFLOW, {
      target: String(DEFAULT_TARGET),
      refresh_cache: "0",
      repos: repos.join(","),
    });
    await insertJob(c.env, "refresh", { count: repos.length, repos: repos.slice(0, 5) }, run, null);
    return c.json({ ok: true, run, count: repos.length });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await setItemsStatus(
      c.env.DB,
      "github",
      repos.map((r) => r.toLowerCase()),
      "candidate",
    ).catch(() => 0);
    await insertJob(c.env, "refresh", { count: repos.length }, null, msg);
    return c.json({ error: "dispatch_failed", detail: msg }, 502);
  }
});

/** 发布预览：谁进榜、谁被挤出去、前 50 谁动了 */
github.get("/publish/preview", async (c) => {
  const { file } = await loadStaging(c.env);
  if (!file) return c.json({ empty: true, preview: null });

  const { candidates, report, afterRows } = buildView(file);
  const target = file.target || DEFAULT_TARGET;
  const active = candidates.filter((x) => !x.rejected);

  return c.json({
    preview: {
      updatedAt: file.updatedAt,
      target,
      incoming: active.length,
      inBoardRefresh: active.filter((x) => x.inBoard).length,
      projected: afterRows.length,
      shortfall: Math.max(0, target - afterRows.length),
      ...reportSummary(report),
      /** 前 50 名的变动，发布前最需要看的就是这个 */
      top: report.top.slice(0, 40),
      /** 显著变动：进榜、出榜、自身分数变化 ≥0.5、涉及前 50 */
      named: report.significant.slice(0, 60),
      /** 发布后候选池会被清空，带上上一次发布的记录，方便回答「刚才动了谁」 */
      lastPublish: file.lastPublish ?? null,
    },
  });
});

/* -------------------------------- 触发流水线 -------------------------------- */

/** 采集：只写候选池，正式榜不动；autoPublish=true 时采集完自动发布 */
github.post("/fetch", async (c) => {
  const cfg = ghConfig(c.env);
  if (!cfg) return c.json({ error: "github_not_configured", missing: missingSecrets(c.env) }, 400);

  const body = await c.req
    .json<{ target?: number; refreshCache?: boolean; autoPublish?: boolean }>()
    .catch(() => ({}) as { target?: number; refreshCache?: boolean; autoPublish?: boolean });

  /* 容量卡在 500-3000：低于 500 不像榜，高于 3000 时 59MB 的正式榜会涨到失控 */
  const target = Math.min(Math.max(Number(body.target ?? DEFAULT_TARGET) || DEFAULT_TARGET, 500), 3000);
  const refreshCache = body.refreshCache === true;
  const autoPublish = body.autoPublish === true;

  try {
    const run = await dispatchWorkflow(cfg, FETCH_WORKFLOW, {
      target: String(target),
      refresh_cache: refreshCache ? "1" : "0",
      auto_publish: autoPublish ? "1" : "0",
    });
    await insertJob(c.env, "fetch", { target, refreshCache, autoPublish }, run, null);
    return c.json({ ok: true, run, target, refreshCache, autoPublish });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await insertJob(c.env, "fetch", { target, refreshCache, autoPublish }, null, msg);
    return c.json({ error: "dispatch_failed", detail: msg }, 502);
  }
});

/** 发布：把候选池合并进正式榜，随后重建站点 */
github.post("/publish", async (c) => {
  const cfg = ghConfig(c.env);
  if (!cfg) return c.json({ error: "github_not_configured" }, 400);

  const { file, updatesCount } = await loadStaging(c.env);
  if (!file) return c.json({ error: "staging_empty" }, 400);

  const rejected = new Set((file.rejected ?? []).map((k) => k.toLowerCase()));
  const pending = (file.candidates ?? []).filter(
    (x) => !rejected.has(x.repo.fullName.toLowerCase()),
  );
  if (pending.length === 0) {
    return c.json({ error: "nothing_to_publish" }, 400);
  }

  const { report } = buildView(file);

  /*
   * 一律增量。
   *
   * 整版发布要建新快照 = 全榜两万三千行 rows_written，只刷新十几个星标
   * 也这么干太亏；patch 只改变动行，新增的仓库同样是插入几行。
   * 需要留一个可回滚的版本时，手动在 Actions 里传 patch=0。
   */
  const patch = true;

  try {
    const run = await dispatchWorkflow(cfg, PUBLISH_WORKFLOW, {
      incoming: String(pending.length),
      /** 这份摘要会回传到 Actions，发布后与真实结果对账 */
      expected_significant: String(report.significant.length),
      patch: patch ? "1" : "0",
    });
    await insertJob(
      c.env,
      "publish",
      { incoming: pending.length, updates: updatesCount, patch },
      run,
      null,
    );
    return c.json({
      ok: true,
      run,
      incoming: pending.length,
      updates: updatesCount,
      patch,
      /** 发布前的预计变化，方便用户核对 */
      expected: reportSummary(report),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await insertJob(c.env, "publish", { incoming: pending.length }, null, msg);
    return c.json({ error: "dispatch_failed", detail: msg }, 502);
  }
});

/**
 * 任务列表。
 *
 * 卡片位置默认只给最近 5 次：一天能跑十几轮采集/更新/发布，列表拉长了根本翻不到
 * 要看的那条。翻历史走「查看更多」弹框，它带 page/pageSize 来，所以这里不再是死值 ——
 * 但上限仍然卡在 50，避免有人把整个表拉到前端。
 */
github.get("/jobs", async (c) => {
  const page = Math.max(1, Math.trunc(Number(c.req.query("page") ?? 1)) || 1);
  const rawSize = Number(c.req.query("pageSize") ?? c.req.query("limit") ?? 5) || 5;
  const pageSize = Math.min(Math.max(Math.trunc(rawSize), 1), 50);
  const { rows, total } = await listJobsPage(c.env, {
    limit: pageSize,
    offset: (page - 1) * pageSize,
    excludePrefixes: ["models", "opps"],
  });
  return c.json({ jobs: rows, total });
});

export { github };