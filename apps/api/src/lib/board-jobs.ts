/**
 * 后台任务记录（github_jobs 表）。
 *
 * 趋势、工具、GitHub、模型这几条流水线都是「Worker 派发 GitHub Actions、表里记一行」，
 * 表结构和状态机完全一样，所以放在这里共享 —— 之前只有 GitHub 榜路由里有一份，
 * 别的榜想显示「上一次跑了什么」就得复制粘贴。
 *
 * 状态只有四种：queued / running / success / failure（外加 cancelled）。
 * 前端轮询的活跃判断只认 queued 和 running，所以中间态一律归到 queued。
 */
import type { Env } from "../env";
import { fetchRun, ghConfig, mapStatus, type WorkflowRun } from "./github";

export interface JobRow {
  id: string;
  kind: string;
  status: string;
  params: string;
  gh_run_id: number | null;
  run_url: string | null;
  summary: string | null;
  /**
   * 逐条结果（JSON 字符串），目前只有拒绝池重查在写：
   * `{"revived":[...],"still":[...],"broken":[...]}`。
   *
   * 可选是因为它来自 0026 迁移：迁移还没跑时 `SELECT *` 不会返回这个字段，
   * 类型上必须容得下 undefined，否则读取方会被类型骗着直接解引用。
   */
  result?: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export async function refreshJob(
  env: Env,
  cfg: ReturnType<typeof ghConfig>,
  row: JobRow,
): Promise<JobRow> {
  if (!cfg || !row.gh_run_id) return row;
  if (["success", "failure", "cancelled"].includes(row.status)) return row;

  const run = await fetchRun(cfg, row.gh_run_id);
  if (!run) return row;
  const status = mapStatus(run, row.status);
  if (status === row.status) return row;

  const now = Date.now();
  await env.DB.prepare("UPDATE github_jobs SET status = ?, run_url = ?, updated_at = ? WHERE id = ?")
    .bind(status, run.html_url ?? row.run_url, now, row.id)
    .run();
  return { ...row, status, run_url: run.html_url ?? row.run_url, updated_at: now };
}

/**
 * 最近的任务，按创建时间倒序。
 *
 * `kindPrefix` 用来只看某条流水线（比如模型榜只关心 models-*）。
 * `excludePrefixes` 是它的反面：GitHub 榜的 job kind 没有前缀（fetch / refresh / publish），
 * 没法用正向前缀挑出来，只能把别的流水线（models-* / opps-*）挡掉 ——
 * 否则 GitHub 榜的运行记录里会冒出 opps-generate，看着像自己跑了个同名任务。
 */
export interface JobPage {
  rows: JobRow[];
  total: number;
}

/**
 * 一页任务 + 总数，给后台「查看更多」弹框翻页用。
 *
 * 总数单独 COUNT 一次：前端分页器要显示「第 2 / 7 页」，靠「这一页有没有满」猜
 * 会在尾页多出一个空页，用户点到就以为坏了。
 */
export async function listJobsPage(
  env: Env,
  opts: { limit: number; offset?: number; kindPrefix?: string; excludePrefixes?: string[] },
): Promise<JobPage> {
  const { where, binds } = jobFilter(opts.kindPrefix, opts.excludePrefixes ?? []);
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));

  const [countRow, listRes] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM github_jobs${where}`)
      .bind(...binds)
      .first<{ n: number }>(),
    env.DB.prepare(`SELECT * FROM github_jobs${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .bind(...binds, opts.limit, offset)
      .all<JobRow>(),
  ]);

  const rows = listRes.results ?? [];
  const cfg = ghConfig(env);
  const refreshed = await Promise.all(rows.map((r) => refreshJob(env, cfg, r).catch(() => r)));
  return { rows: refreshed, total: Number(countRow?.n ?? 0) };
}

function jobFilter(kindPrefix?: string, excludePrefixes: string[] = []) {
  const conds: string[] = [];
  const binds: unknown[] = [];
  if (kindPrefix) {
    conds.push("kind LIKE ?");
    binds.push(`${kindPrefix}%`);
  }
  for (const prefix of excludePrefixes) {
    conds.push("kind NOT LIKE ?");
    binds.push(`${prefix}%`);
  }
  return { where: conds.length ? ` WHERE ${conds.join(" AND ")}` : "", binds };
}

export async function listJobs(
  env: Env,
  limit: number,
  kindPrefix?: string,
  excludePrefixes: string[] = [],
): Promise<JobRow[]> {
  /* 卡片上的最近 N 条不需要总数，别为它多跑一次 COUNT */
  const { where, binds } = jobFilter(kindPrefix, excludePrefixes);
  const { results } = await env.DB.prepare(
    `SELECT * FROM github_jobs${where} ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(...binds, limit)
    .all<JobRow>();

  const rows = results ?? [];
  const cfg = ghConfig(env);
  return Promise.all(rows.map((r) => refreshJob(env, cfg, r).catch(() => r)));
}

export async function insertJob(
  env: Env,
  kind: string,
  params: Record<string, unknown>,
  run: WorkflowRun | null,
  error: string | null,
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO github_jobs (id, kind, status, params, gh_run_id, run_url, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      kind,
      error ? "failure" : mapStatus(run, "queued"),
      JSON.stringify(params),
      run?.id ?? null,
      run?.html_url ?? null,
      error,
      now,
      now,
    )
    .run();
}