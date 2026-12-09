/**
 * 后台「收入榜」：重算 / 预览 / 发布。
 *
 * 和工具榜的流程保持一致（同样派发 GitHub Actions、同样记 github_jobs、
 * 同样在后台里看得到历史），但数据是独立的：
 *
 *   重算  → revenue-recompute.yml 跑计算，产出一个 draft 批次
 *   预览  → /preview/revenue 读 draft（Worker 已做管理员鉴权）
 *   发布  → 把 draft 切成 published，只动 config.revenue_batch 一个指针
 *
 * 为什么不推进全局 config.current_version：那是所有榜共用的版本号，
 * 收入榜每天都能重算，推进它会让其他榜在新版本下没有行、当场空榜。
 * 收入榜自己一套批次，物理隔离，发布它永远不会影响别的榜。
 */
import { Hono, type Context } from "hono";
import type { Env } from "../env";
import { insertJob, listJobs } from "../lib/board-jobs";
import { dispatchWorkflow, ghConfig, missingSecrets } from "../lib/github";
import { findDrift, pruneBatch } from "../lib/revenue-sync";

export const adminRevenue = new Hono<{ Bindings: Env }>();

const RECOMPUTE_WORKFLOW = "revenue-recompute.yml";
const PAYMENT_WORKFLOW = "revenue-payment.yml";
/** 收入榜现在是构建期固化的静态页：切完指针必须重建，否则线上仍是上一期 */
const DEPLOY_WORKFLOW = "deploy-site.yml";
const LIVE_KEY = "revenue.current_batch";
/** 发布前的最低条数：空榜上线比不发更糟，读者会看到一张空表 */
const MIN_ROWS = 10;

interface BatchRow {
  id: string;
  status: string;
  stats: string | null;
  note: string | null;
  actor: string;
  created_at: number;
  published_at: number | null;
}

function parseStats(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function shape(row: BatchRow) {
  const stats = parseStats(row.stats);
  const ri = (stats.ri ?? {}) as Record<string, number>;
  return {
    id: row.id,
    status: row.status,
    note: row.note,
    actor: row.actor,
    createdAt: row.created_at,
    publishedAt: row.published_at,
    stats: {
      scale: Number(stats.scale ?? 0),
      growth: Number(stats.growth ?? 0),
      median: Number(ri.p50 ?? 0),
      source: stats.source ?? null,
      payments: stats.payments ?? null,
    },
  };
}

async function readBatch(
  env: Env,
  where: string,
  ...binds: unknown[]
): Promise<BatchRow | null> {
  return env.DB.prepare(
    `SELECT id, status, stats, note, actor, created_at, published_at
       FROM revenue_batches WHERE ${where} LIMIT 1`,
  )
    .bind(...binds)
    .first<BatchRow>();
}

async function liveBatchId(env: Env): Promise<string | null> {
  const cfg = await env.DB.prepare("SELECT val FROM app_config WHERE key = ?")
    .bind(LIVE_KEY)
    .first<{ val: string }>();
  if (cfg?.val) return cfg.val;
  const row = await readBatch(
    env,
    "status = 'published' ORDER BY published_at DESC",
  );
  return row?.id ?? null;
}

/**
 * 发布/回滚后重建整站。
 *
 * 收入榜已从 SSR 改成静态页（与其余榜一致）：页面数据在构建期从 D1 的当前批次
 * 还原成 content/revenue.json，再固化成 HTML。所以切了指针不等于线上生效，
 * 必须派发一次 deploy-site 才会重新生成 —— 约 20 分钟。
 *
 * 用 waitUntil 而不是 await：dispatch 要轮询几秒才能确认 run id，没必要让
 * 发布按钮多等；重建失败也不该把已经成功的发布标成失败。
 */
function scheduleDeploy(c: Context<{ Bindings: Env }>, reason: string): boolean {
  const cfg = ghConfig(c.env);
  if (!cfg) return false;
  try {
    c.executionCtx.waitUntil(
      dispatchWorkflow(cfg, DEPLOY_WORKFLOW, { reason }).catch(() => undefined),
    );
    return true;
  } catch {
    /* 本地 node 预览没有 executionCtx，忽略即可 */
    return false;
  }
}

/**
 * 工具榜当前版本里、收入榜没有的站。
 *
 * 和信息流的方向相反：新工具上榜时收入榜不会自动出现它（要重算），
 * 后台把数量报出来，操作者才知道该点「重新计算」。
 */
async function countMissing(db: D1Database, batchId: string): Promise<number> {
  /*
   * 用「工具榜条数 − 交集」推算，而不是对 382 行逐个 NOT EXISTS。
   *
   * 反向写法（board_listed 出发，每行去 revenue_items 里找）在 EXPLAIN 里
   * 只用到 (batch_id) 前缀，等于 382 × 525 行的嵌套扫描；而 revenue_items
   * 的域名去 IN 一把 382 行的临时集合，总读量在千行级。
   */
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM board_listed
           WHERE board = 'tools'
             AND version = (SELECT val FROM app_config WHERE key = 'config.current_version')) AS listed,
         (SELECT COUNT(DISTINCT domain) FROM revenue_items
           WHERE batch_id = ?
             AND domain IN (
               SELECT json_extract(card, '$.domain') FROM board_listed
                WHERE board = 'tools'
                  AND version = (SELECT val FROM app_config WHERE key = 'config.current_version')
             )) AS overlap`,
    )
    .bind(batchId)
    .first<{ listed: number; overlap: number }>();
  return Math.max(0, (row?.listed ?? 0) - (row?.overlap ?? 0));
}

/** 后台首页：当前线上、最新草稿、最近批次、最近任务，一次取全 */
adminRevenue.get("/status", async (c) => {
  const env = c.env;

  const liveId = await liveBatchId(env);
  const live = liveId ? await readBatch(env, "id = ?", liveId) : null;
  const draft = await readBatch(
    env,
    "status = 'draft' ORDER BY created_at DESC",
  );

  const batches = await env.DB.prepare(
    `SELECT id, status, stats, note, actor, created_at, published_at
       FROM revenue_batches ORDER BY created_at DESC LIMIT 10`,
  ).all<BatchRow>();

  // 记了但没跑完的任务要能看见，否则「点了没反应」无从排查
  const jobs = await listJobs(env, 8, "revenue-");

  const rowCounts = live
    ? await env.DB.prepare(
        "SELECT board, COUNT(*) AS n FROM revenue_items WHERE batch_id = ? GROUP BY board",
      )
        .bind(live.id)
        .all<{ board: string; n: number }>()
    : { results: [] as { board: string; n: number }[] };

  const payments = await env.DB.prepare(
    `SELECT COUNT(*) AS n,
            SUM(CASE WHEN providers <> '[]' THEN 1 ELSE 0 END) AS with_provider
       FROM tool_payments`,
  ).first<{ n: number; with_provider: number }>();

  // 两个方向的对齐情况，后台一进来就能看见：
  //   drift   还在展示、但已经下榜/拉黑的站（该删）
  //   missing 新上榜、但收入榜里没有的站（该重新计算）
  const drift = live
    ? { ...(await findDrift(env.DB, live.id)), missing: await countMissing(env.DB, live.id) }
    : { domains: 0, scale: 0, growth: 0, sample: [] as string[], missing: 0 };

  return c.json({
    ok: true,
    live: live ? shape(live) : null,
    liveRows: {
      scale: rowCounts.results.find((r) => r.board === "scale")?.n ?? 0,
      growth: rowCounts.results.find((r) => r.board === "growth")?.n ?? 0,
    },
    drift,
    draft: draft ? shape(draft) : null,
    batches: batches.results.map(shape),
    jobs,
    payments: {
      checked: payments?.n ?? 0,
      withProvider: payments?.with_provider ?? 0,
    },
    secretsMissing: missingSecrets(env),
  });
});

/** 一键重算：派发 workflow，脚本跑完写一个 draft 批次 */
adminRevenue.post("/recompute", async (c) => {
  const env = c.env;
  const cfg = ghConfig(env);
  if (!cfg) {
    return c.json(
      {
        ok: false,
        error: `缺少 GitHub 配置：${missingSecrets(env).join("、")}`,
      },
      400,
    );
  }

  const body = await c.req
    .json<{ note?: string }>()
    .catch(() => ({}) as { note?: string });
  const note = (body.note ?? "").slice(0, 200);

  try {
    const run = await dispatchWorkflow(cfg, RECOMPUTE_WORKFLOW, { note });
    await insertJob(env, "revenue-recompute", { note }, run, null);
    return c.json({ ok: true, runUrl: run?.html_url ?? null });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await insertJob(env, "revenue-recompute", { note }, null, msg);
    return c.json({ ok: false, error: msg }, 502);
  }
});

/** 重新检测收款渠道（可选动作：新站上线后想补渠道时用） */
adminRevenue.post("/payments", async (c) => {
  const env = c.env;
  const cfg = ghConfig(env);
  if (!cfg) {
    return c.json(
      {
        ok: false,
        error: `缺少 GitHub 配置：${missingSecrets(env).join("、")}`,
      },
      400,
    );
  }
  const body = await c.req
    .json<{ staleDays?: number }>()
    .catch(() => ({}) as { staleDays?: number });
  const stale = Number(body.staleDays ?? 0);

  try {
    const run = await dispatchWorkflow(cfg, PAYMENT_WORKFLOW, {
      stale_days: String(stale),
    });
    await insertJob(env, "revenue-payments", { staleDays: stale }, run, null);
    return c.json({ ok: true, runUrl: run?.html_url ?? null });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await insertJob(env, "revenue-payments", { staleDays: stale }, null, msg);
    return c.json({ ok: false, error: msg }, 502);
  }
});

/**
 * 对齐工具榜：把已下榜/拉黑的站从批次里删掉，并重排名次。
 *
 * 这是唯一会改「已发布批次内容」的接口（publish 只切指针），所以单独做成
 * 一个动作、不混在发布里：删掉的行不可撤回，得是操作者明确点的。
 */
adminRevenue.post("/sync", async (c) => {
  const env = c.env;
  const body = await c.req
    .json<{ batch?: string }>()
    .catch(() => ({}) as { batch?: string });

  const batchId = body.batch ?? (await liveBatchId(env));
  if (!batchId) return c.json({ ok: false, error: "还没有线上批次" }, 400);

  const batch = await readBatch(env, "id = ?", batchId);
  if (!batch) return c.json({ ok: false, error: "批次不存在" }, 404);

  const result = await pruneBatch(env.DB, batch.id);
  if (result.removed > 0) {
    await insertJob(env, "revenue-sync", { batch: batch.id, ...result }, null, null);
  }
  return c.json({ ok: true, batch: batch.id, ...result });
});

/** 发布：把草稿切成线上。只切指针，不改任何行 */
adminRevenue.post("/publish", async (c) => {
  const env = c.env;
  const body = await c.req
    .json<{ batch?: string }>()
    .catch(() => ({}) as { batch?: string });

  const batch = body.batch
    ? await readBatch(env, "id = ?", body.batch)
    : await readBatch(env, "status = 'draft' ORDER BY created_at DESC");

  if (!batch)
    return c.json(
      { ok: false, error: "没有可发布的草稿，先点「重新计算」" },
      400,
    );
  if (batch.status === "published")
    return c.json({ ok: true, batch: shape(batch), noop: true });

  const counts = await env.DB.prepare(
    "SELECT board, COUNT(*) AS n FROM revenue_items WHERE batch_id = ? GROUP BY board",
  )
    .bind(batch.id)
    .all<{ board: string; n: number }>();
  const scale = counts.results.find((r) => r.board === "scale")?.n ?? 0;
  const growth = counts.results.find((r) => r.board === "growth")?.n ?? 0;
  if (scale < MIN_ROWS || growth < MIN_ROWS) {
    return c.json(
      {
        ok: false,
        error: `批次不完整（规模榜 ${scale} / 增长榜 ${growth}），拒绝发布`,
      },
      400,
    );
  }

  /*
   * 跨榜一致性：收入榜的站必须还在 AI 工具榜当前版本上。
   *
   * 收入榜是独立批次（0028），下榜只改 board_listed，不会回头清理
   * revenue_items。所以工具榜清过一批站之后，只要没人重算，收入榜就会
   * 继续展示它们 —— 实测 2026-12-06 线上 525 条里 174 个站早已下榜。
   *
   * 发布是唯一的上线闸口，拦在这里最省事：不让过期批次被发布，
   * 并直接告诉操作者该点哪个按钮。自动删数据不做 —— 发布只切指针。
   */
  const stale = await env.DB.prepare(
    `WITH cur AS (
       SELECT json_extract(card, '$.domain') AS d FROM board_listed
       WHERE board = 'tools' AND version = (SELECT val FROM app_config WHERE key = 'config.current_version')
     )
     SELECT COUNT(DISTINCT domain) AS n FROM revenue_items
     WHERE batch_id = ? AND domain NOT IN (SELECT d FROM cur)`,
  )
    .bind(batch.id)
    .first<{ n: number }>();

  const staleN = stale?.n ?? 0;
  if (staleN > 0) {
    return c.json(
      {
        ok: false,
        stale: staleN,
        error: `这一期有 ${staleN} 个站已经不在 AI 工具榜上（下榜/拉黑），先点「重新计算」再发布`,
      },
      400,
    );
  }

  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE revenue_batches SET status = 'archived' WHERE status = 'published'",
    ),
    env.DB.prepare(
      "UPDATE revenue_batches SET status = 'published', published_at = ? WHERE id = ?",
    ).bind(now, batch.id),
    env.DB.prepare(
      `INSERT INTO app_config (key, val, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
    ).bind(LIVE_KEY, batch.id, now),
    // 发布动作本身也要留痕：后台「最近任务」里能看到谁在什么时候发了哪一期
    env.DB.prepare(
      `INSERT INTO github_jobs (id, kind, status, params, gh_run_id, run_url, error, created_at, updated_at)
       VALUES (?, 'revenue-publish', 'success', ?, NULL, NULL, NULL, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      JSON.stringify({ batch: batch.id, scale, growth }),
      now,
      now,
    ),
  ]);

  const deploying = scheduleDeploy(c, `发布收入榜 ${batch.id}`);

  return c.json({
    ok: true,
    batch: shape({ ...batch, status: "published", published_at: now }),
    deploying,
  });
});

/** 回滚到某一期：发布出问题时唯一要按的按钮 */
adminRevenue.post("/rollback", async (c) => {
  const env = c.env;
  const body = await c.req
    .json<{ batch?: string }>()
    .catch(() => ({}) as { batch?: string });
  if (!body.batch) return c.json({ ok: false, error: "缺少批次 id" }, 400);

  const batch = await readBatch(env, "id = ?", body.batch);
  if (!batch) return c.json({ ok: false, error: "批次不存在" }, 404);

  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE revenue_batches SET status = 'archived' WHERE status = 'published'",
    ),
    env.DB.prepare(
      "UPDATE revenue_batches SET status = 'published', published_at = ? WHERE id = ?",
    ).bind(now, batch.id),
    env.DB.prepare(
      `INSERT INTO app_config (key, val, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
    ).bind(LIVE_KEY, batch.id, now),
    env.DB.prepare(
      `INSERT INTO github_jobs (id, kind, status, params, gh_run_id, run_url, error, created_at, updated_at)
       VALUES (?, 'revenue-rollback', 'success', ?, NULL, NULL, NULL, ?, ?)`,
    ).bind(crypto.randomUUID(), JSON.stringify({ batch: batch.id }), now, now),
  ]);

  const deploying = scheduleDeploy(c, `回滚收入榜到 ${batch.id}`);

  return c.json({
    ok: true,
    batch: shape({ ...batch, status: "published", published_at: now }),
    deploying,
  });
});

/** 丢弃草稿：重算几次会攒下几个没用的草稿，后台要能清 */
adminRevenue.delete("/draft/:id", async (c) => {
  const env = c.env;
  const id = c.req.param("id");
  const batch = await readBatch(env, "id = ?", id);
  if (!batch) return c.json({ ok: false, error: "批次不存在" }, 404);
  if (batch.status !== "draft")
    return c.json({ ok: false, error: "只能丢弃草稿" }, 400);

  await env.DB.batch([
    env.DB.prepare("DELETE FROM revenue_items WHERE batch_id = ?").bind(id),
    env.DB.prepare("DELETE FROM revenue_batches WHERE id = ?").bind(id),
  ]);
  return c.json({ ok: true });
});
