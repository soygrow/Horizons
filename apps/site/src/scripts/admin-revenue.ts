/**
 * 后台「收入榜」页签：重算 → 预览 → 发布。
 *
 * 流程和工具榜一样（按钮只负责派发 GitHub Actions，结果写 D1 批次），
 * 但**数据是独立的一套**：收入榜不共用全局版本号，发布只切 app_config
 * 里的 `revenue.current_batch` 指针，所以发布它永远不会让别的榜变空。
 *
 * 页面上只出现「批次 / 条数 / 时间 / 收款覆盖」这类运行状态，
 * 信号怎么算的一个字都不写 —— 那是服务端脚本里的口径。
 */

import { $, apiDelete, apiGet, apiPost, esc, fmtNum, fmtTime } from "./admin-shared";

/* --------------------------------- 类型 --------------------------------- */

interface BatchStats {
  scale: number;
  growth: number;
  median: number;
  source: { version?: string | null } | string | null;
  payments: unknown;
}

interface Batch {
  id: string;
  status: string;
  note: string | null;
  actor: string;
  createdAt: number;
  publishedAt: number | null;
  stats: BatchStats;
}

interface Job {
  id: string;
  kind: string;
  status: string;
  params: string;
  run_url: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

interface Drift {
  /** 已下榜/拉黑、但还在这一期里展示的域名数 */
  domains: number;
  scale: number;
  growth: number;
  sample: string[];
  /** 新上榜、但还没进这一期的域名数 */
  missing: number;
}

interface StatusRes {
  ok: boolean;
  live: Batch | null;
  liveRows: { scale: number; growth: number };
  draft: Batch | null;
  batches: Batch[];
  jobs: Job[];
  payments: { checked: number; withProvider: number };
  drift: Drift;
  secretsMissing: string[];
}

/* --------------------------------- 状态 --------------------------------- */

let mounted = false;
let latest: StatusRes | null = null;
let busy = false;
let pollTimer: number | undefined;
/** 轮询次数上限：重算正常两分钟内跑完，再多就是真出问题了，别一直转 */
let pollLeft = 0;

const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  published: "线上",
  archived: "已归档",
  queued: "排队中",
  running: "运行中",
  success: "成功",
  failure: "失败",
  cancelled: "已取消",
};

const STATUS_CLASS: Record<string, string> = {
  draft: "border-amber-500/40 text-amber-400",
  published: "border-emerald-500/40 text-emerald-400",
  archived: "border-border text-ink-muted",
  queued: "border-border text-ink-secondary",
  running: "border-primary/40 text-primary",
  success: "border-emerald-500/40 text-emerald-400",
  failure: "border-danger/40 text-danger",
  cancelled: "border-border text-ink-muted",
};

/* --------------------------------- 渲染 --------------------------------- */

function chip(status: string): string {
  return `<span class="rounded border px-1.5 py-0.5 text-[11px] ${STATUS_CLASS[status] ?? "border-border text-ink-muted"}">${esc(STATUS_LABEL[status] ?? status)}</span>`;
}

function card(label: string, value: string, sub = ""): string {
  return `<div class="rounded-xl border border-border bg-surface-2 px-3 py-2.5">
    <div class="text-[11px] text-ink-muted">${esc(label)}</div>
    <div class="mt-1 text-lg font-semibold tabular-nums tracking-tight">${esc(value)}</div>
    ${sub ? `<div class="mt-0.5 text-[11px] text-ink-muted">${esc(sub)}</div>` : ""}
  </div>`;
}

/** 批次 id 是 UTC 的 ISO 串（2026-12-03T01:20:17），原样显示并标明 UTC，避免被当成本地时间 */
function batchTime(batch: Batch): string {
  if (batch.publishedAt) return `发布 ${fmtTime(batch.publishedAt)}`;
  return `${batch.id.slice(0, 16).replace("T", " ")} UTC`;
}

function renderLive(res: StatusRes): void {
  const live = res.live;
  $("rev-live").innerHTML = [
    card("线上批次", live ? live.id.slice(0, 10) : "无", live ? batchTime(live) : "还没有发布过"),
    card("规模榜", fmtNum(res.liveRows.scale), "条"),
    card("增长榜", fmtNum(res.liveRows.growth), "条"),
    card(
      "收款覆盖",
      `${fmtNum(res.payments.withProvider)} / ${fmtNum(res.payments.checked)}`,
      "已识别收款服务商的站",
    ),
  ].join("");

  const note = $("rev-live-note");
  if (res.secretsMissing.length > 0) {
    note.textContent = `缺少 GitHub 配置：${res.secretsMissing.join("、")}，重算与收款检测点了会失败。`;
    note.className = "mt-2 text-xs text-danger";
  } else if (live) {
    note.textContent = `批次 ${live.id} · 规模榜 ${live.stats.scale} / 增长榜 ${live.stats.growth} 条 · ${
      live.note ? `备注：${live.note}` : "无备注"
    }`;
    note.className = "mt-2 text-xs text-ink-muted";
  } else {
    note.textContent = "线上为空：先「重新计算」出草稿，预览无误后再「发布」。";
    note.className = "mt-2 text-xs text-ink-muted";
  }
}

function renderDraft(res: StatusRes): void {
  const draft = res.draft;
  const box = $("rev-draft");

  if (!draft) {
    box.innerHTML = `<p class="rounded-xl border border-dashed border-border px-3 py-6 text-center text-xs text-ink-muted">
      还没有草稿。点「重新计算…」会根据库里最新的工具数据生成一版，线上不受影响。
    </p>`;
  } else {
    box.innerHTML = `<div class="rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-3">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        ${chip("draft")}
        <span class="font-medium">${esc(draft.id)}</span>
        <span class="text-ink-muted">规模榜 ${fmtNum(draft.stats.scale)} 条 · 增长榜 ${fmtNum(draft.stats.growth)} 条</span>
        <span class="text-ink-muted">信号中位 ${fmtNum(draft.stats.median)}</span>
      </div>
      <p class="mt-1.5 text-[11px] text-ink-muted">
        ${esc(draft.note || "无备注")} · 生成于 ${esc(fmtTime(draft.createdAt))}
      </p>
    </div>`;
  }

  // 预览一定带上批次，否则预览会退回到「最新草稿」，回看历史草稿就对不上了
  const preview = $("rev-preview") as HTMLAnchorElement;
  const target = draft?.id ?? res.live?.id ?? "";
  preview.href = target ? `/preview/revenue?batch=${encodeURIComponent(target)}` : "/preview/revenue";
  const usable = !!target;
  preview.classList.toggle("pointer-events-none", !usable);
  preview.classList.toggle("opacity-50", !usable);

  const publish = $("rev-publish") as HTMLButtonElement;
  publish.disabled = busy || !draft;

  const discard = $("rev-discard") as HTMLButtonElement;
  discard.disabled = busy || !draft;
}

function renderBatches(res: StatusRes): void {
  const box = $("rev-batches");
  if (res.batches.length === 0) {
    box.innerHTML = `<p class="text-xs text-ink-muted">还没有任何批次。</p>`;
    return;
  }

  box.innerHTML = res.batches
    .map((b) => {
      const isLive = res.live?.id === b.id;
      const actions = [
        `<a href="/preview/revenue?batch=${encodeURIComponent(b.id)}" target="_blank" rel="noreferrer"
           class="rounded-lg border border-border px-2 py-1 text-[11px] text-ink-secondary transition hover:border-primary hover:text-primary">预览</a>`,
        isLive
          ? ""
          : `<button type="button" data-rev-action="rollback" data-batch="${esc(b.id)}"
               class="rounded-lg border border-border px-2 py-1 text-[11px] text-ink-secondary transition hover:border-primary hover:text-primary">回滚到此期</button>`,
        b.status === "draft"
          ? `<button type="button" data-rev-action="discard" data-batch="${esc(b.id)}"
               class="rounded-lg border border-border px-2 py-1 text-[11px] text-danger transition hover:border-danger">丢弃</button>`
          : "",
      ]
        .filter(Boolean)
        .join("");

      return `<div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border px-3 py-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            ${chip(b.status)}
            <span class="font-medium">${esc(b.id)}</span>
            <span class="text-ink-muted">规模 ${fmtNum(b.stats.scale)} · 增长 ${fmtNum(b.stats.growth)}</span>
          </div>
          <p class="mt-1 text-[11px] text-ink-muted">
            ${esc(b.publishedAt ? `发布于 ${fmtTime(b.publishedAt)}` : `创建于 ${fmtTime(b.createdAt)}`)}
            ${b.note ? ` · ${esc(b.note)}` : ""}
          </p>
        </div>
        <div class="flex shrink-0 flex-wrap gap-1.5">${actions}</div>
      </div>`;
    })
    .join("");
}

function renderJobs(res: StatusRes): void {
  const box = $("rev-jobs");
  if (res.jobs.length === 0) {
    box.innerHTML = `<p class="text-xs text-ink-muted">还没有任务记录。</p>`;
    return;
  }

  box.innerHTML = res.jobs
    .map((j) => {
      const label = j.kind.replace("revenue-", "");
      const name =
        label === "recompute"
          ? "重新计算"
          : label === "payments"
            ? "收款检测"
            : label === "publish"
              ? "发布"
              : label === "rollback"
                ? "回滚"
                : label === "sync"
                  ? "同步下架"
                  : label;
      return `<div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border px-3 py-2 text-xs">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          ${chip(j.status)}
          <span class="font-medium">${esc(name)}</span>
          <span class="text-ink-muted">${esc(fmtTime(j.created_at))}</span>
          ${j.error ? `<span class="text-danger">${esc(j.error.slice(0, 120))}</span>` : ""}
        </div>
        ${
          j.run_url
            ? `<a href="${esc(j.run_url)}" target="_blank" rel="noreferrer"
                 class="text-[11px] text-primary hover:underline">Actions 日志</a>`
            : `<span class="text-[11px] text-ink-muted">—</span>`
        }
      </div>`;
    })
    .join("");
}

/**
 * 与 AI 工具榜的对齐状态。
 *
 * 两个方向要分开说，因为处理动作不一样：
 *   已经下榜但还在展示 → 删（sync，改的是线上批次内容）
 *   新上榜但还没进来   → 重算（recompute，产出新草稿）
 */
function renderDrift(res: StatusRes): void {
  const box = $("rev-drift");
  const d = res.drift;

  if (!res.live) {
    box.innerHTML = "";
    return;
  }

  if (d.domains === 0 && d.missing === 0) {
    box.innerHTML = `<p class="text-xs text-emerald-400">名册与 AI 工具榜一致。</p>`;
    return;
  }

  const stale =
    d.domains > 0
      ? `<div class="rounded-xl border border-danger/40 bg-danger/5 px-3 py-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="min-w-0">
              <p class="text-xs text-danger">
                ${fmtNum(d.domains)} 个站已下榜/拉黑，这一期仍在展示（规模榜 ${fmtNum(d.scale)} 条 · 增长榜 ${fmtNum(d.growth)} 条）
              </p>
              ${d.sample.length > 0 ? `<p class="mt-1 text-[11px] text-ink-muted">例如 ${esc(d.sample.join("、"))}</p>` : ""}
            </div>
            <button
              type="button"
              data-rev-action="sync"
              class="shrink-0 rounded-lg border border-danger/50 px-2.5 py-1 text-[11px] font-medium text-danger transition hover:bg-danger/10"
            >
              一键同步下架
            </button>
          </div>
        </div>`
      : "";

  const fresh =
    d.missing > 0
      ? `<p class="text-xs text-ink-muted">
          ${fmtNum(d.missing)} 个新上榜的工具还没进这一期，点上面的「重新计算…」生成。
        </p>`
      : "";

  box.innerHTML = `<div class="space-y-2">${stale}${fresh}</div>`;
}

function render(res: StatusRes): void {
  latest = res;
  renderLive(res);
  renderDrift(res);
  renderDraft(res);
  renderBatches(res);
  renderJobs(res);
}

/* --------------------------------- 数据 --------------------------------- */

function setBusy(next: boolean): void {
  busy = next;
  for (const id of ["rev-recompute", "rev-payments", "rev-discard", "rev-refresh", "rev-publish"]) {
    const el = $(id) as HTMLButtonElement;
    el.disabled = next;
    el.classList.toggle("opacity-60", next);
  }
  if (!next && latest) renderDraft(latest);
}

function note(text: string, kind: "muted" | "ok" | "err" = "muted"): void {
  const el = $("rev-note");
  el.textContent = text;
  el.className =
    kind === "err" ? "text-xs text-danger" : kind === "ok" ? "text-xs text-emerald-400" : "text-xs text-ink-muted";
}

async function load(): Promise<void> {
  try {
    note("加载中…");
    const res = await apiGet<StatusRes>("/revenue/status");
    render(res);
    const active = res.jobs.some((j) => j.status === "queued" || j.status === "running");
    note(active ? "有任务在跑，正在等待结果…" : "状态已是最新");
    if (active) startPolling();
  } catch (e) {
    note(`加载失败：${e instanceof Error ? e.message : String(e)}`, "err");
  }
}

/**
 * 轮询：只为了「点完之后不用手动刷新」。
 * 达到上限就停，把最后一次状态留在页面上，别把请求堆成无底洞。
 */
function startPolling(): void {
  pollLeft = 60;
  if (pollTimer) return;
  pollTimer = window.setInterval(() => {
    pollLeft -= 1;
    if (pollLeft <= 0) {
      stopPolling();
      note("任务还在跑，稍后点「刷新」看结果。");
      return;
    }
    void tick();
  }, 5000);
}

function stopPolling(): void {
  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = undefined;
}

async function tick(): Promise<void> {
  try {
    const res = await apiGet<StatusRes>("/revenue/status");
    render(res);
    const active = res.jobs.some((j) => j.status === "queued" || j.status === "running");
    if (!active) {
      stopPolling();
      note("任务已结束，核对草稿后即可预览/发布。", "ok");
    }
  } catch {
    // 轮询失败不值得打断人：下一次 tick 继续，真失败会写进任务记录
  }
}

/* --------------------------------- 动作 --------------------------------- */

async function run(action: () => Promise<void>, okText: string): Promise<void> {
  if (busy) return;
  setBusy(true);
  try {
    await action();
    note(okText, "ok");
    await load();
  } catch (e) {
    note(e instanceof Error ? e.message : String(e), "err");
  } finally {
    setBusy(false);
  }
}

function bind(): void {
  $("rev-refresh").addEventListener("click", () => void load());

  $("rev-recompute").addEventListener("click", () => {
    if (!confirm("按库里最新的工具数据重算一版草稿？当前草稿会被覆盖，线上不受影响。")) return;
    void run(async () => {
      await apiPost("/revenue/recompute", { note: "" });
      startPolling();
    }, "已派发重算任务，跑完会自动刷新。");
  });

  $("rev-payments").addEventListener("click", () => {
    if (!confirm("重新检测所有工具站的收款服务商？会抓官网首页与定价页，跑完写回数据库。")) return;
    void run(async () => {
      await apiPost("/revenue/payments", { staleDays: 7 });
      startPolling();
    }, "已派发收款检测任务。跑完后再点「重新计算」，收款方式才会进榜单。");
  });

  $("rev-publish").addEventListener("click", () => {
    const draft = latest?.draft;
    if (!draft) return;
    // 收入榜是构建期固化的静态页：切完指针还要重建整站（约 20 分钟），不是立即生效
    if (
      !confirm(
        `发布批次 ${draft.id}？\n规模榜 ${draft.stats.scale} 条 / 增长榜 ${draft.stats.growth} 条。\n\n` +
          `发布后会自动触发整站重建，线上约 20 分钟后生效（构建完成前仍是上一期）。`,
      )
    )
      return;
    void run(async () => {
      await apiPost("/revenue/publish", { batch: draft.id });
    }, "已发布，正在重建站点，约 20 分钟后生效。");
  });

  $("rev-discard").addEventListener("click", () => {
    const draft = latest?.draft;
    if (!draft) return;
    if (!confirm(`丢弃草稿 ${draft.id}？行数据会一并删除，不可恢复。`)) return;
    void run(async () => {
      await apiDelete(`/revenue/draft/${encodeURIComponent(draft.id)}`);
    }, "草稿已丢弃。");
  });

  // 漂移提示里的「同步下架」也是动态渲染的
  $("rev-drift").addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-rev-action="sync"]');
    if (!btn || busy) return;
    const d = latest?.drift;
    if (!d || d.domains === 0) return;
    if (
      !confirm(
        `从线上批次里删掉 ${d.domains} 个已下榜/拉黑的站？\n规模榜 ${d.scale} 条、增长榜 ${d.growth} 条，删完会重排名次并刷新统计。\n这一期是不可逆的，只影响当前批次。`,
      )
    )
      return;

    setBusy(true);
    note("正在同步…");
    void (async () => {
      try {
        const r = await apiPost<{ removed: number; reindexed: number }>("/revenue/sync", {});
        note(`已删掉 ${r.removed} 行、重排 ${r.reindexed} 行。`, "ok");
        await load();
      } catch (e) {
        note(e instanceof Error ? e.message : String(e), "err");
      } finally {
        setBusy(false);
      }
    })();
  });

  // 历史批次里的按钮是动态渲染的，用事件委托，避免每次重渲染都重绑
  $("rev-batches").addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("button[data-rev-action]");
    if (!btn) return;
    const id = btn.dataset.batch ?? "";
    const action = btn.dataset.revAction;

    if (action === "rollback") {
      if (
        !confirm(
          `回滚到批次 ${id}？只切指针、不动数据，\n但线上是构建期固化的静态页，重建完成（约 20 分钟）后才生效。`,
        )
      )
        return;
      void run(async () => {
        await apiPost("/revenue/rollback", { batch: id });
      }, `已回滚到 ${id}，正在重建站点，约 20 分钟后生效。`);
      return;
    }
    if (action === "discard") {
      if (!confirm(`丢弃草稿 ${id}？不可恢复。`)) return;
      void run(async () => {
        await apiDelete(`/revenue/draft/${encodeURIComponent(id)}`);
      }, "草稿已丢弃。");
    }
  });
}

/* --------------------------------- 入口 --------------------------------- */

export function mountAdminRevenue(): void {
  if (mounted) {
    void load();
    return;
  }
  mounted = true;
  bind();
  void load();
}