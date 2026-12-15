/**
 * 后台「首页精选」：挑哪些条目上首页、按什么顺序。
 *
 * 三个接口，都只是「读现状 / 写配置 / 让构建生效」，不做任何渲染：
 *
 *   GET  /config  当前配置 + 与线上榜单的一致性（哪些精选已下榜）
 *   GET  /items   挑选用候选（当前版本该榜全量，带名次与分数）
 *   GET  /jobs    最近几次整站重建的运行记录
 *   PUT  /config  校验 → 写 app_config → 派发 deploy-site
 *
 * 两个刻意的设计：
 *
 * 1. **下榜不静默**。保存时若发现某条 key 已不在当前版本，直接 400 并把 key 列出来，
 *    而不是悄悄丢掉：后台要据此标红提醒人替换，丢掉等于瞒报。
 * 2. **保存 ≠ 生效**。写库后必须重建（约 20 分钟），接口明确返回 deploying，
 *    前端据此提示「已提交重建」，不让人误以为立刻上线。
 */
import { Hono } from "hono";
import {
  DEFAULT_FEATURED,
  FEATURED_BOARDS,
  FEATURED_CONFIG_KEY,
  isFeaturedBoard,
  normalizeFeaturedConfig,
  type FeaturedBoard,
} from "@horizons/shared";
import type { Env } from "../env";
import { readConfig, writeConfig } from "../lib/db";
import { scheduleDeploy } from "../lib/deploy";
import { failedJob, ghConfig, listWorkflowRunsPage, mapStatus } from "../lib/github";
import { invalidateFeaturedKeys } from "../lib/featured-keys";
import { currentVersion } from "../lib/versions";

export const adminFeatured = new Hono<{ Bindings: Env }>();

/**
 * 候选列表一次最多回多少条。
 *
 * 必须覆盖整张榜：后台是要「浏览着挑」，截断了就只能靠搜索，
 * 想选第 400 名附近的条目根本翻不到。当前各榜 570 条上下，
 * 全量返回约 70KB，后台一次性拿完最省事（前端有滚动容器，不做虚拟列表也够）。
 * 1000 只是防御未来的上限，触发时前端会提示总数与实际条数不一致。
 */
const MAX_CANDIDATES = 1000;

interface Candidate {
  key: string;
  rank: number;
  name: string;
  url: string | null;
  score: number | null;
  tier: string | null;
}

/** 收入榜不在 board_listed：它自己是批次制，读取口径必须单独写 */
async function revenueBatch(db: D1Database): Promise<string | null> {
  const val = await readConfig(db, "revenue.current_batch");
  return val && val.length > 0 ? val : null;
}

/** 当前线上每个榜的主键集合，用于「精选是否已下榜」 */
async function liveKeys(db: D1Database, version: string | null) {
  const out = {} as Record<FeaturedBoard, Set<string>>;
  for (const board of FEATURED_BOARDS) out[board] = new Set<string>();
  if (!version) return out;

  try {
    const { results } = await db
      .prepare("SELECT board, item_key FROM board_listed WHERE version = ?")
      .bind(version)
      .all<{ board: string; item_key: string }>();
    for (const row of results ?? []) {
      if (isFeaturedBoard(row.board)) out[row.board].add(row.item_key);
    }
  } catch {
    /* 读不到就当空集合：GET 只是提示，PUT 的校验会因 0 命中而全部报错 ——
       所以 PUT 里对「空集合」有单独兜底，见下 */
  }

  const batch = await revenueBatch(db);
  if (batch) {
    try {
      const { results } = await db
        .prepare("SELECT domain FROM revenue_items WHERE batch_id = ? AND board = 'scale'")
        .bind(batch)
        .all<{ domain: string }>();
      for (const row of results ?? []) out.revenue.add(row.domain);
    } catch {
      /* 同上 */
    }
  }

  return out;
}

/** GET /api/admin/featured/config */
adminFeatured.get("/config", async (c) => {
  const db = c.env.DB;
  const version = await currentVersion(db);

  const raw = await readConfig(db, FEATURED_CONFIG_KEY);
  let config = normalizeFeaturedConfig(null);
  if (raw) {
    try {
      config = normalizeFeaturedConfig(JSON.parse(raw));
    } catch {
      /* 脏 JSON 回落默认，不抛：后台要能打开并重存 */
    }
  }

  const meta = await db
    .prepare("SELECT updated_at FROM app_config WHERE key = ?")
    .bind(FEATURED_CONFIG_KEY)
    .first<{ updated_at: number }>();

  const keys = await liveKeys(db, version);
  const missing: Partial<Record<FeaturedBoard, string[]>> = {};
  for (const board of FEATURED_BOARDS) {
    const gone = config.boards[board].items.filter((k) => !keys[board].has(k));
    // 只有确实读到过线上数据才报缺失，避免 D1 抖动时满屏红标
    if (gone.length > 0 && keys[board].size > 0) missing[board] = gone;
  }

  return c.json({
    config,
    defaults: DEFAULT_FEATURED,
    version,
    savedAt: meta?.updated_at ?? null,
    missing,
  });
});

/** GET /api/admin/featured/items?board=tools&q=cursor */
adminFeatured.get("/items", async (c) => {
  const board = c.req.query("board") ?? "";
  if (!isFeaturedBoard(board)) {
    return c.json({ error: "invalid_board", allowed: FEATURED_BOARDS }, 400);
  }

  const db = c.env.DB;
  const q = (c.req.query("q") ?? "").trim().slice(0, 60);
  const like = `%${q}%`;

  if (board === "revenue") {
    const batch = await revenueBatch(db);
    if (!batch) return c.json({ board, items: [], total: 0, version: null });

    const where = q ? "AND (name LIKE ? OR domain LIKE ?)" : "";
    const binds = q ? [batch, like, like] : [batch];

    const { results } = await db
      .prepare(
        `SELECT domain AS key, rank, name, rank AS score, tier
         FROM revenue_items
         WHERE batch_id = ? AND board = 'scale' ${where}
         ORDER BY rank LIMIT ${MAX_CANDIDATES}`,
      )
      .bind(...binds)
      .all<{ key: string; rank: number; name: string | null; score: number | null; tier: string | null }>();

    const totalRow = await db
      .prepare(`SELECT COUNT(*) AS n FROM revenue_items WHERE batch_id = ? AND board = 'scale' ${where}`)
      .bind(...binds)
      .first<{ n: number }>();

    const items: Candidate[] = (results ?? []).map((r) => ({
      key: r.key,
      rank: r.rank,
      name: r.name ?? r.key,
      url: `https://${r.key}`,
      score: null,
      tier: r.tier ?? null,
    }));
    return c.json({ board, version: batch, total: totalRow?.n ?? items.length, items });
  }

  const version = await currentVersion(db);
  if (!version) return c.json({ board, items: [], total: 0, version: null });

  const where = q ? "AND (name LIKE ? OR item_key LIKE ?)" : "";
  const binds = q ? [version, board, like, like] : [version, board];

  const { results } = await db
    .prepare(
      `SELECT item_key AS key, rank, name, url, score, tier
       FROM board_listed
       WHERE version = ? AND board = ? ${where}
       ORDER BY rank LIMIT ${MAX_CANDIDATES}`,
    )
    .bind(...binds)
    .all<Candidate>();

  const idx = await db
    .prepare("SELECT total FROM board_version_index WHERE version = ? AND board = ?")
    .bind(version, board)
    .first<{ total: number }>();

  return c.json({
    board,
    version,
    total: idx?.total ?? results?.length ?? 0,
    items: results ?? [],
  });
});

/** 站点重建都跑这一个 workflow，「重建记录」列的就是它的最近几次运行 */
const DEPLOY_WORKFLOW = "deploy-site.yml";

/**
 * GET /api/admin/featured/jobs
 *
 * 保存只写库，「看到效果」要等一次整站重建（约 20 分钟）。「保存成功」和
 * 「重建成功」是两件事，中间隔着一次 Actions 运行 —— 没有这块记录，
 * 后台只能靠「过二十分钟去刷首页」猜它到底跑没跑完。
 */
adminFeatured.get("/jobs", async (c) => {
  const cfg = ghConfig(c.env);
  // 本地 / 预览环境没有 Actions 凭据：明确告知，而不是给一个永远空着的列表
  if (!cfg) return c.json({ configured: false, jobs: [], failure: null, total: 0 });

  /* 卡片默认 5 条；弹框带 page/pageSize 翻历史，上限放到 50 */
  const page = Math.max(1, Math.trunc(Number(c.req.query("page") ?? 1)) || 1);
  const raw = Number(c.req.query("pageSize") ?? c.req.query("limit") ?? 5);
  const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 50) : 5;

  const { runs, total } = await listWorkflowRunsPage(cfg, DEPLOY_WORKFLOW, { perPage: limit, page });
  const jobs = runs.map((run) => ({
    id: run.id,
    status: mapStatus(run, "queued"),
    event: run.event ?? "",
    /*
     * 触发原因只能靠 workflow 的 run-name 还原：REST 的「列 runs」接口
     * 不返回 inputs。push 触发的 run 标题是默认的 "Deploy Site"，前端据此
     * 回落到「代码推送」，不给用户看一串英文。
     */
    title: run.display_title ?? "",
    createdAt: run.created_at ?? "",
    startedAt: run.run_started_at ?? run.created_at ?? "",
    updatedAt: run.updated_at ?? "",
    url: run.html_url,
  }));

  // 构建失败时给出卡住的 job / 步骤：整站构建有几十个步骤，
  // 只写「失败」等于让人自己点进日志里翻。只对最新一页有意义
  const failure =
    page === 1 && jobs[0]?.status === "failure" ? await failedJob(cfg, jobs[0].id) : null;
  return c.json({ configured: true, jobs, failure, total });
});

/** PUT /api/admin/featured/config */
adminFeatured.put("/config", async (c) => {
  const db = c.env.DB;

  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return c.json({ error: "invalid_body" }, 400);
  }

  const config = normalizeFeaturedConfig(body);
  const version = await currentVersion(db);
  if (!version) {
    return c.json({ error: "no_version", message: "还没有发布过榜单，无法保存精选" }, 409);
  }

  /*
   * 校验精选 key 真实存在。
   *
   * 空集合要区分对待：`keys[board].size === 0` 说明这个榜根本没有线上数据
   * （或者读失败），此时不能把所有 key 判成「不存在」——那会让后台永远存不进去。
   * 这种情况直接跳过该榜校验，把问题留给人看（GET /config 会显示 consistency）。
   */
  const keys = await liveKeys(db, version);
  const unknown: Partial<Record<FeaturedBoard, string[]>> = {};
  for (const board of FEATURED_BOARDS) {
    if (keys[board].size === 0) continue;
    const gone = config.boards[board].items.filter((k) => !keys[board].has(k));
    if (gone.length > 0) unknown[board] = gone;
  }
  if (Object.keys(unknown).length > 0) {
    return c.json(
      {
        error: "unknown_items",
        message: "有条目不在当前榜单（可能已下榜或改名），请先移除后再保存",
        unknown,
        version,
      },
      400,
    );
  }

  await writeConfig(db, FEATURED_CONFIG_KEY, JSON.stringify(config));
  // API 侧的精选名单缓存立即失效，否则最多一分钟内收入信号仍按旧名单放行
  invalidateFeaturedKeys();
  const deploying = scheduleDeploy(c, "更新首页精选");

  return c.json({ ok: true, config, deploying, version });
});