/**
 * 后台「每日情报」。
 *
 * 采集与成稿都不在本地做：本地到 reddit、bbc 等源不通，采集会静默少收
 * 几十条，而且这类缺失不报错，只体现为当天头条质量变差。所以三个环节
 * 全部交给 GitHub Actions，这里只负责触发与核对。
 *
 * 情报的全部数据都在 D1 的 digest_issues 里（一期一整份 payload），这里不再读仓库：
 * 往期列表、单期全文、草稿状态、手改都只跟库打交道。站点构建前由
 * scripts/admin/hydrate-digest.ts 把库里的期还原成 content/digest/<date>.json，
 * 那是构建缓存，仓库不再跟踪。
 */
import { Hono } from "hono";
import type { Env } from "../env";
import {
  dispatchWorkflow,
  failedJob,
  ghConfig,
  latestRun,
  listWorkflowRunsPage,
  mapStatus,
  missingSecrets,
  type WorkflowRun,
} from "../lib/github";
import { currentVersion } from "../lib/versions";

export const adminDaily = new Hono<{ Bindings: Env }>();

const WORKFLOW = "daily.yml";
const MAX_ISSUES = 12;
const MODES = ["fetch", "build", "compose", "publish", "regen", "all"];

interface DigestItem {
  id: string;
  title: string;
  headline?: string;
  status?: "drafted" | "discarded";
  tier?: "headline" | "brief";
  detail?: { background?: string; coreEvent?: string; keyChange?: string; keyData?: string[] };
  why?: { coreValue?: string; industryImpact?: string; trend?: string; opportunity?: string; action?: string } | string;
  summary?: string;
  score?: number;
  category?: string;
  evidence?: string;
  heat?: number;
  missing?: string;
  [k: string]: unknown;
}

interface DigestModule {
  key: string;
  name?: string;
  items: DigestItem[];
}

interface DigestFile {
  date: string;
  generatedAt?: string;
  modules?: DigestModule[];
  [k: string]: unknown;
}

function notConfigured(env: Env) {
  return { error: "github_not_configured", missing: missingSecrets(env) };
}

/* ------------------------------ 运行的期号 ------------------------------ */

/**
 * daily.yml 里写了 `run-name: 情报 <mode> <date>`，会落到 run 的 display_title。
 *
 * 为什么不用 inputs：REST 的「列 runs」接口不返回 inputs（那是 webhook 事件里的字段），
 * 之前 code 里读 `run.inputs` 永远拿到空对象 —— 于是运行记录里每一行都是
 * 「全流程 · 当期（按今天 UTC+8）」，既看不出跑的是哪一期，也看不出这次到底
 * 是生成还是发布。run-name 是官方给「让人在列表里认得出这次跑的是什么」的入口。
 */
const RUN_TITLE_RE = /^情报\s+([a-z]+)(?:\s+(\d{4}-\d{2}-\d{2}))?/;

/**
 * 定时任务没有期号 input：期号就是 run 开始时刻的 UTC+8 日历日。
 * cron 是 00:00 UTC = 08:00（UTC+8），换算后正好是「今天这一期」。
 */
function issueDateOf(run: WorkflowRun): string {
  const t = Date.parse(run.run_started_at ?? run.created_at ?? "");
  if (!Number.isFinite(t)) return "";
  return new Date(t + 8 * 3600_000).toISOString().slice(0, 10);
}

function describeRun(run: WorkflowRun): { mode: string; date: string } {
  const inputs = run.inputs ?? {};
  const parsed = RUN_TITLE_RE.exec(String(run.display_title ?? ""));
  // 定时触发要单独标出来，别显示成「全流程」让人以为是手点的
  const mode =
    run.event === "schedule" ? "schedule" : String(inputs.mode ?? parsed?.[1] ?? "all");
  const raw = String(inputs.date ?? parsed?.[2] ?? "").trim();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : issueDateOf(run);
  return { mode, date };
}

/* --------------------------------- 期次 --------------------------------- */

/**
 * 最近若干期的概要。
 *
 * 期次清单来自 D1 的 digest_issues（整期 JSON 原样存一份），
 * 一次查询就能拿到模块构成，不用再逐期打 GitHub Contents API。
 */
adminDaily.get("/issues", async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 6) || 6, 1), MAX_ISSUES);

  try {
    const { results } = await c.env.DB.prepare(
      "SELECT date, payload FROM digest_issues ORDER BY date DESC LIMIT ?",
    )
      .bind(limit)
      .all<{ date: string; payload: string }>();

    const issues = (results ?? []).flatMap((row) => {
      try {
        const data = JSON.parse(row.payload) as DigestFile;
        const modules = Array.isArray(data.modules) ? data.modules : [];
        const counts: Record<string, number> = {};
        for (const mod of modules) {
          counts[mod.key] = Array.isArray(mod.items) ? mod.items.length : 0;
        }
        return [
          {
            date: row.date,
            generatedAt: data.generatedAt ?? null,
            total: Object.values(counts).reduce((a, b) => a + b, 0),
            modules: counts,
            /*
             * 第一个模块就是今日头条。后台要判断「这期值不值得发」，
             * 只看标题不够——情报的价值就在那几句话里，所以带上摘要。
             */
            top: (modules[0]?.items ?? []).slice(0, 3).map((i) => ({
              title: i.headline ?? i.title,
              summary: i.detail?.coreEvent ?? i.summary ?? "",
            })),
          },
        ];
      } catch {
        // 单期存坏了不能拖垮整页
        return [
          { date: row.date, error: "read_failed", total: 0, modules: {}, top: [], generatedAt: null },
        ];
      }
    });

    return c.json({ issues });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return c.json({ error: "read_failed", detail }, 502);
  }
});

/** 单期全文，用于在后台直接看这一期长什么样 */
adminDaily.get("/issues/:date", async (c) => {
  const date = c.req.param("date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: "bad_date", detail: "日期格式应为 YYYY-MM-DD" }, 400);
  }

  try {
    const row = await c.env.DB.prepare("SELECT payload FROM digest_issues WHERE date = ?")
      .bind(date)
      .first<{ payload: string }>();
    if (!row) return c.json({ error: "not_found" }, 404);
    return c.json(JSON.parse(row.payload) as DigestFile);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return c.json({ error: "read_failed", detail }, 502);
  }
});

/**
 * 废弃一期 —— 只对「成稿了但还没发」的草稿有效。
 *
 * 采错日期、头条明显不行、同一期连生成两版，都需要一个「丢掉」的出口；
 * 没有出口就只能留着占列表，或者在库里手删。
 *
 * 发布过的一律不删：`board_listed` 里留着那一期的名次行，payload 删了会变成
 * 「榜单里有、页面上没有」，比多留一期难查得多。要下架得先撤榜，不在这一步。
 */
adminDaily.delete("/issues/:date", async (c) => {
  const date = c.req.param("date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: "bad_date", detail: "日期格式应为 YYYY-MM-DD" }, 400);
  }

  // 任意版本里出现过这一期的名次行，就算「发布过」
  const listed = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM board_listed WHERE board = 'digest' AND item_key LIKE ? LIMIT 1",
  )
    .bind(`${date}:%`)
    .first<{ ok: number }>()
    .catch(() => null);

  if (listed) {
    return c.json(
      { error: "already_published", detail: `${date} 已经发布过，不能直接废弃` },
      409,
    );
  }

  try {
    const res = await c.env.DB.prepare("DELETE FROM digest_issues WHERE date = ?").bind(date).run();
    const changed = (res.meta as { changes?: number } | undefined)?.changes ?? 0;
    if (!changed) {
      return c.json({ error: "not_found", detail: `库里没有 ${date} 这一期` }, 404);
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return c.json({ error: "delete_failed", detail }, 502);
  }

  // 预览页是构建期从库里还原的，删完要重新部署才会消失
  const cfg = ghConfig(c.env);
  if (cfg) {
    try {
      c.executionCtx.waitUntil(
        dispatchWorkflow(cfg, "deploy-site.yml", { reason: `废弃 ${date}` }).catch(() => undefined),
      );
    } catch {
      // 本地 node 预览没有 executionCtx
    }
  }

  return c.json({
    ok: true,
    date,
    detail: cfg
      ? `已废弃 ${date}，站点重新构建后这一期就不在了。`
      : `已废弃 ${date}；未配置 GitHub Token，需手动触发一次部署。`,
  });
});

/**
 * 某期当前状态：已发布（published）/ 已成稿未发布（draft）/ 还不存在（missing）。
 *
 * 三种状态都只看库：
 *   - `digest_issues` 有 payload = 这一期成稿了（compose 阶段就会写进去）；
 *   - 当前生效版本的 `board_listed` 里有 `date:` 开头的行 = 这一期已进榜（publish）。
 *
 * 以前 draft 是去 GitHub 读 `content/digest/<date>.json`，而那个文件从这一版起
 * 不再入库 —— 真源只有 D1，读仓库只会读到上一版残留。
 */
adminDaily.get("/draft/:date", async (c) => {
  const date = c.req.param("date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: "bad_date", detail: "日期格式应为 YYYY-MM-DD" }, 400);
  }

  let payload: DigestFile | null = null;
  try {
    const row = await c.env.DB.prepare("SELECT payload FROM digest_issues WHERE date = ?")
      .bind(date)
      .first<{ payload: string }>();
    if (row) payload = JSON.parse(row.payload) as DigestFile;
  } catch {
    // 单期存坏不拖垮整页
    payload = null;
  }

  let listed = false;
  if (payload) {
    const version = await currentVersion(c.env.DB);
    if (version) {
      const hit = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM board_listed
          WHERE version = ? AND board = 'digest' AND item_key LIKE ?
          LIMIT 1`,
      )
        .bind(version, `${date}:%`)
        .first<{ ok: number }>();
      listed = Boolean(hit);
    }
  }

  const status = listed ? "published" : payload ? "draft" : "missing";
  return c.json({ date, status, draft: payload, published: listed ? payload : null });
});

/**
 * 手改一条的「几句话」。
 *
 * 模板拼出来的事实句是准的，但「所以呢」经常差半句人话 —— 每天都有那么两三条
 * 需要人来补一刀。以前只能改脚本重跑，等于整期重来。
 *
 * 现在直接改 D1 里的 `digest_issues.payload`：这一期的主副本只有这一份，
 * 改完顺手派一次站点部署（静态页要重新构建才看得到），不用再点「发布本期」。
 *
 * 只允许改标题 / 核心事件 / 核心价值三个纯文本字段。分数、热度、来源是
 * 算法与可核实事实，手改会让人分不清哪句是机器判断、哪个数字是材料给的。
 */
adminDaily.post("/items", async (c) => {
  type EditBody = {
    date?: string;
    id?: string;
    headline?: string;
    coreEvent?: string;
    coreValue?: string;
  };
  const body = await c.req.json<EditBody>().catch(() => ({} as EditBody));

  const date = String(body.date ?? "").trim();
  const id = String(body.id ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: "bad_date", detail: "日期格式应为 YYYY-MM-DD" }, 400);
  }
  if (!id) return c.json({ error: "bad_id", detail: "缺少条目 id" }, 400);

  const headline = body.headline === undefined ? undefined : String(body.headline).trim();
  const coreEvent = body.coreEvent === undefined ? undefined : String(body.coreEvent).trim();
  const coreValue = body.coreValue === undefined ? undefined : String(body.coreValue).trim();

  const row = await c.env.DB.prepare("SELECT payload FROM digest_issues WHERE date = ?")
    .bind(date)
    .first<{ payload: string }>()
    .catch(() => null);
  if (!row) {
    return c.json({ error: "not_found", detail: `库里没有 ${date} 这一期，先点「生成」` }, 404);
  }

  let digest: DigestFile;
  try {
    digest = JSON.parse(row.payload) as DigestFile;
  } catch {
    return c.json({ error: "read_failed", detail: `${date} 这一期的 payload 不是合法 JSON` }, 502);
  }

  let hit = false;
  for (const mod of digest.modules ?? []) {
    for (const item of mod.items) {
      if (item.id !== id) continue;
      if (headline !== undefined && headline !== "") item.headline = headline;
      if (coreEvent !== undefined && coreEvent !== "") {
        item.detail = { ...(item.detail ?? {}), coreEvent };
      }
      if (coreValue !== undefined && coreValue !== "") {
        item.why =
          typeof item.why === "object" && item.why !== null
            ? { ...item.why, coreValue }
            : { coreValue };
      }
      hit = true;
    }
  }
  if (!hit) {
    return c.json({ error: "item_not_found", detail: `${date} 这一期里没有这条` }, 404);
  }

  try {
    await c.env.DB.prepare("UPDATE digest_issues SET payload = ?, updated_at = ? WHERE date = ?")
      .bind(JSON.stringify(digest), Date.now(), date)
      .run();
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return c.json({ error: "write_failed", detail }, 502);
  }

  const cfg = ghConfig(c.env);
  if (cfg) {
    try {
      c.executionCtx.waitUntil(
        dispatchWorkflow(cfg, "deploy-site.yml", { reason: `手改 ${date} 第 ${id} 条` }).catch(
          () => undefined,
        ),
      );
    } catch {
      // 非 Workers 运行时（本地 node 预览）没有 executionCtx，忽略即可
    }
  }

  return c.json({
    ok: true,
    syncedToD1: true,
    deployed: Boolean(cfg),
    detail: cfg
      ? "已写入 D1，并已请求重新部署站点（约 20 分钟生效）。"
      : "已写入 D1；未配置 GitHub Token，需手动触发一次部署才能在前台看到。",
  });
});

/**
 * 废弃单条：把该条 status 标记为 discarded，发布时被过滤掉。
 *
 * 与「废弃整期」不同，这里只动一期里的一条，其余条照常预览/发布。
 * 已发布的期也可以废弃单条 —— 但需要重新发布一期才会从榜单消失，
 * 这一步只改草稿态（digest_issues），不动已建的榜单名次。
 */
adminDaily.post("/items/discard", async (c) => {
  const body = await c.req
    .json<{ date?: string; id?: string }>()
    .catch(() => ({}) as { date?: string; id?: string });
  const date = String(body.date ?? "").trim();
  const id = String(body.id ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: "bad_date", detail: "日期格式应为 YYYY-MM-DD" }, 400);
  }
  if (!id) return c.json({ error: "bad_id", detail: "缺少条目 id" }, 400);

  const row = await c.env.DB.prepare("SELECT payload FROM digest_issues WHERE date = ?")
    .bind(date)
    .first<{ payload: string }>()
    .catch(() => null);
  if (!row) return c.json({ error: "not_found", detail: `库里没有 ${date} 这一期` }, 404);

  let digest: DigestFile;
  try {
    digest = JSON.parse(row.payload) as DigestFile;
  } catch {
    return c.json({ error: "read_failed", detail: `${date} 这一期的 payload 不是合法 JSON` }, 502);
  }

  let hit = false;
  for (const mod of digest.modules ?? []) {
    for (const item of mod.items) {
      if (item.id !== id) continue;
      item.status = "discarded";
      hit = true;
    }
  }
  if (!hit) return c.json({ error: "item_not_found", detail: `${date} 这一期里没有这条` }, 404);

  try {
    await c.env.DB.prepare("UPDATE digest_issues SET payload = ?, updated_at = ? WHERE date = ?")
      .bind(JSON.stringify(digest), Date.now(), date)
      .run();
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return c.json({ error: "write_failed", detail }, 502);
  }

  const cfg = ghConfig(c.env);
  if (cfg) {
    try {
      c.executionCtx.waitUntil(
        dispatchWorkflow(cfg, "deploy-site.yml", { reason: `废弃 ${date} 第 ${id} 条` }).catch(
          () => undefined,
        ),
      );
    } catch {
      // 非 Workers 运行时（本地 node 预览）没有 executionCtx，忽略即可
    }
  }

  return c.json({
    ok: true,
    detail: cfg ? `已废弃 ${id}，站点重新构建后不再出现。` : `已废弃 ${id}；需手动触发部署。`,
  });
});

/* --------------------------------- 触发 --------------------------------- */

adminDaily.get("/run-status", async (c) => {
  const cfg = ghConfig(c.env);
  if (!cfg) return c.json(notConfigured(c.env), 400);

  const run = await latestRun(cfg, WORKFLOW);
  const status = mapStatus(run, "idle");
  // 失败时多查一次 jobs：给出失败 job / 失败步骤，省得再去十几个步骤里翻
  const failure = run && status === "failure" ? await failedJob(cfg, run.id) : null;

  return c.json({
    status,
    run: run
      ? { id: run.id, url: run.html_url, status: run.status, conclusion: run.conclusion }
      : null,
    failure,
  });
});

/**
 * 最近几次运行，给后台的「运行记录」用。
 *
 * 和别的榜不一样，情报没有本地任务表 —— 一次运行就是 GitHub 上的一个 run，
 * 所以直接列 workflow runs：
 *   - 期号（这次采的是哪一天的情报）与模式（生成 / 发布 / 定时）由 run-name 还原，
 *     定时触发按 run 开始时刻的 UTC+8 日期补算；
 *   - 运行时间给两端（startedAt / updatedAt），耗时由前端算 —— 运行中的耗时要
 *     跟着时钟走，后端算死了会停在「0 秒」。
 *
 * 最新一条失败时附带失败 job 与步骤名：列表只写「失败」两个字，
 * 还是得点进日志翻十几个步骤才知道卡在哪。
 */
/*
 * 卡片默认取最近 4 次；「查看更多」弹框带 page/pageSize 来翻历史，
 * 所以上限从 10 放宽到 50（GitHub per_page 的合理区间），但绝不无限放大。
 */
adminDaily.get("/jobs", async (c) => {
  const cfg = ghConfig(c.env);
  if (!cfg) return c.json(notConfigured(c.env), 400);

  const page = Math.max(1, Math.trunc(Number(c.req.query("page") ?? 1)) || 1);
  const raw = Number(c.req.query("pageSize") ?? c.req.query("limit") ?? 4);
  const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 50) : 4;

  const { runs, total } = await listWorkflowRunsPage(cfg, WORKFLOW, { perPage: limit, page });
  if (!runs.length) return c.json({ jobs: [], failure: null, total });

  const jobs = runs.map((run) => {
    const { mode, date } = describeRun(run);
    return {
      id: run.id,
      status: mapStatus(run, "queued"),
      mode,
      date,
      event: run.event ?? "",
      createdAt: run.created_at ?? "",
      startedAt: run.run_started_at ?? run.created_at ?? "",
      updatedAt: run.updated_at ?? "",
      url: run.html_url,
    };
  });

  // 失败详情只对最新一条有意义：翻到第 3 页还在追「最新那次为什么挂」是错位的
  const failure =
    page === 1 && jobs[0]?.status === "failure" ? await failedJob(cfg, jobs[0].id) : null;
  return c.json({ jobs, failure, total });
});

adminDaily.post("/run", async (c) => {
  const cfg = ghConfig(c.env);
  if (!cfg) return c.json(notConfigured(c.env), 400);

  const body = await c.req
    .json<{ mode?: string; date?: string; ids?: string; count?: number }>()
    .catch(() => ({}) as { mode?: string; date?: string; ids?: string; count?: number });

  const mode = String(body.mode ?? "all");
  if (!MODES.includes(mode)) {
    return c.json({ error: "bad_mode", detail: "mode 只接受 fetch / build / compose / publish / regen / all" }, 400);
  }

  // 日期为空表示「今天」，由 workflow 按 UTC+8 计算；给了就必须是完整日期
  const date = String(body.date ?? "").trim();
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: "bad_date", detail: "日期格式应为 YYYY-MM-DD" }, 400);
  }

  // regen 需要指明重新生成哪几条：ids 给具体事件 id（逗号分隔），count 给「补采 N 条」
  const ids = String(body.ids ?? "").trim();
  const count = Number(body.count ?? 0) || 0;
  if (mode === "regen" && !ids && count <= 0) {
    return c.json({ error: "bad_regen", detail: "regen 需要 ids（逗号分隔）或 count（补采条数）" }, 400);
  }

  try {
    const inputs: Record<string, string> = { mode, date };
    if (ids) inputs.ids = ids;
    if (count > 0) inputs.count = String(count);
    const run = await dispatchWorkflow(cfg, WORKFLOW, inputs);
    return c.json({ ok: true, mode, date: date || null, ids: ids || null, count: count || null, run });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return c.json({ error: "dispatch_failed", detail }, 502);
  }
});