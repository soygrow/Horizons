/**
 * 后台「每日情报」页签。
 * 参照机会榜拆成两个子页签：
 *   - 线上情报：读 D1 的 digest_issues，点「看全文」展开这一期四个模块。
 *   - 情报生成：生成（compose，采集+成稿+落库）→ 预览（读库里这份 payload，
 *     可以就地改几句话）→ 发布（publish，只建名次，不重新成稿）。
 * 三个动作都在 GitHub Actions（daily.yml）跑，这里只触发与核对。
 */
import { $, apiDelete, apiGet, apiPost, esc, fmtTime } from "./admin-shared";
import { openJobHistory } from "./admin-jobs-history";

/* --------------------------------- 类型 --------------------------------- */

interface IssueTop {
  title: string;
  summary?: string;
}

interface Issue {
  date: string;
  generatedAt: string | null;
  total: number;
  modules: Record<string, number>;
  top: IssueTop[];
  error?: string;
}

interface IssuesRes {
  issues: Issue[];
}

interface DigestItem {
  id: string;
  title: string;
  headline?: string;
  status?: "drafted" | "discarded";
  tier?: "headline" | "brief";
  detail?: { background?: string; coreEvent?: string; keyChange?: string; keyData?: string[] };
  why?: { coreValue?: string; industryImpact?: string; trend?: string; opportunity?: string; action?: string } | string;
  summary?: string;
  category?: string;
  evidence?: string;
  heat?: number;
  missing?: string;
}

interface DigestModule {
  key: string;
  items: DigestItem[];
}

interface DigestFile {
  date: string;
  generatedAt?: string;
  stats?: { candidates: number; merged: number; verified: number; published: number };
  modules?: DigestModule[];
}

interface DraftRes {
  date: string;
  status: "published" | "draft" | "missing";
  draft: DigestFile | null;
  published: DigestFile | null;
}

/** 一次 GitHub Actions 运行（情报没有本地任务表，一次运行就是一个 run） */
interface DailyJob {
  id: number;
  status: string;
  /** fetch / build / compose / publish / all / schedule */
  mode: string;
  /** 这次跑的是哪一期（YYYY-MM-DD）；定时触发由后端按 run 开始时刻补算 */
  date: string;
  event: string;
  createdAt: string;
  /** 真正开始跑的时间（排队不算），「运行时间」从这一刻起算 */
  startedAt: string;
  /** 结束时间；运行中的 run 这里是最后一次状态变更时间 */
  updatedAt: string;
  url: string;
}

interface JobsRes {
  jobs: DailyJob[];
  failure?: { job: string; step: string | null; url: string } | null;
}

/* --------------------------------- 常量 --------------------------------- */

const MODULE_ORDER = [
  "headline",
  "model",
  "github",
  "money",
  "monetize",
  "pick",
  // 旧期只有 tools / action，列仍要显示（值为空就显示 0），便于对比新旧期
  "tools",
  "action",
] as const;
const MODULE_LABEL: Record<string, string> = {
  headline: "头条",
  model: "模型论文",
  github: "GitHub",
  money: "资本",
  monetize: "一人",
  pick: "推荐",
  tools: "开源（旧）",
  action: "行动（旧）",
};

/** 触发方式的说法，和「情报生成」里按钮的文字保持一致 */
const MODE_LABEL: Record<string, string> = {
  fetch: "只采集",
  build: "只成稿",
  compose: "生成",
  publish: "发布",
  all: "全流程",
  schedule: "定时",
};

const JOB_ROWS_VISIBLE = 4;
const isLiveJob = (s: string): boolean => s === "queued" || s === "running";

let mounted = false;
let pollTimer: number | null = null;

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function setStatus(id: string, text: string, tone: "idle" | "busy" | "ok" | "bad" = "idle"): void {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.className =
    tone === "bad" ? "text-xs text-red-600"
    : tone === "ok" ? "text-xs text-emerald-600"
    : tone === "busy" ? "text-xs text-amber-600"
    : "text-xs text-ink-muted";
}

function getGenDate(): string {
  return (($("daily-date") as HTMLInputElement | null)?.value ?? "").trim();
}

/* -------------------------------- 渲染 --------------------------------- */

/**
 * 后台看稿要和前台一致：三句话读下来就知道这条能不能发。
 * 所以这里只排 summary / why / missing，不再贴「为什么重要」这类字段名。
 */
function renderDigestBody(
  digest: DigestFile,
  badge: string,
  badgeClass: string,
  scope: "issue" | "preview",
): string {
  const modules = MODULE_ORDER.map((key) => {
    const items = (digest.modules ?? []).find((m) => m.key === key)?.items ?? [];
    const cards = items
      .map((it) => {
        const discarded = it.status === "discarded";
        const why = typeof it.why === "object" && it.why ? it.why : { coreValue: typeof it.why === "string" ? it.why : "" };
        const coreEvent = it.detail?.coreEvent ?? it.summary ?? "";
        const headline = it.headline ?? it.title;
        return `<li class="rounded-lg border border-border p-3 ${discarded ? "opacity-50" : ""}" data-item="${esc(it.id)}">
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium text-ink">${esc(headline)}</div>
              ${it.headline && it.title !== it.headline ? `<div class="mt-0.5 truncate text-[11px] text-ink-muted" title="${esc(it.title)}">原文：${esc(it.title)}</div>` : ""}
              ${coreEvent ? `<p class="mt-1.5 text-[13px] leading-relaxed text-ink">${esc(coreEvent)}</p>` : ""}
              ${why.coreValue ? `<p class="mt-1 text-[13px] leading-relaxed text-ink-secondary">${esc(why.coreValue)}</p>` : ""}
              ${discarded ? `<p class="mt-1.5 text-[11px] text-red-600">已废弃（发布时会被过滤）</p>` : ""}
              <div class="mt-2 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  class="text-[11px] text-primary transition hover:underline"
                  data-edit-item="${esc(it.id)}"
                  data-edit-date="${esc(digest.date)}"
                  data-edit-scope="${scope}"
                  data-edit-headline="${esc(headline)}"
                  data-edit-coreevent="${esc(coreEvent)}"
                  data-edit-corevalue="${esc(why.coreValue ?? "")}"
                >改这几句</button>
                ${
                  discarded
                    ? ""
                    : `<button type="button" class="text-[11px] text-amber-600 transition hover:underline" data-discard-item="${esc(it.id)}" data-discard-date="${esc(digest.date)}">废弃此条</button>
                <button type="button" class="text-[11px] text-primary transition hover:underline" data-regen-item="${esc(it.id)}" data-regen-date="${esc(digest.date)}">重新生成</button>`
                }
              </div>
              <div data-edit-form hidden></div>
            </div>
            <div class="shrink-0 text-right text-[11px] leading-relaxed text-ink-muted">
              ${it.category ? `<div>${esc(it.category)}</div>` : ""}
              ${it.heat != null ? `<div>热度 ${it.heat}/5</div>` : ""}
              ${it.tier ? `<div>${it.tier === "headline" ? "深度" : "简洁"}</div>` : ""}
            </div>
          </div>
        </li>`;
      })
      .join("");

    return `<div>
      <div class="mb-2 flex items-baseline gap-2">
        <h4 class="text-xs font-semibold text-ink">${MODULE_LABEL[key] ?? key}</h4>
        <span class="text-[11px] text-ink-muted">${items.length} 条</span>
      </div>
      ${items.length ? `<ol class="space-y-2">${cards}</ol>` : `<p class="text-xs text-ink-muted">—</p>`}
    </div>`;
  }).join("");

  const stats = digest.stats
    ? `<p class="text-[11px] text-ink-muted">候选 ${digest.stats.candidates} · 合并 ${digest.stats.merged} · 核实 ${digest.stats.verified} · 发布 ${digest.stats.published}</p>`
    : "";

  return `<div class="space-y-4">
    <div class="flex flex-wrap items-center gap-2">
      <span class="text-xs font-medium ${badgeClass}">${badge}</span>
      ${digest.generatedAt ? `<span class="text-[11px] text-ink-muted">成稿于 ${esc(fmtTime(digest.generatedAt))}</span>` : ""}
    </div>
    ${stats}
    ${modules}
  </div>`;
}

function renderIssues(issues: Issue[]): void {
  const body = $("daily-list");
  if (!body) return;

  if (!issues.length) {
    body.innerHTML = `<tr><td colspan="8" class="px-3 py-6 text-center text-xs text-ink-muted">还没有任何一期</td></tr>`;
    return;
  }

  body.innerHTML = issues
    .map((issue) => {
      const top = issue.top.length
        ? issue.top
            .map(
              (t) => `<div class="min-w-0 py-0.5" title="${esc(t.title)}">
                <div class="truncate text-xs font-medium text-ink">${esc(t.title)}</div>
                ${t.summary ? `<div class="truncate text-[11px] text-ink-muted">${esc(t.summary)}</div>` : ""}
              </div>`,
            )
            .join("")
        : `<span class="text-xs text-ink-muted">—</span>`;
      const cells = MODULE_ORDER.map((key) => {
        const n = issue.modules[key] ?? 0;
        return `<td class="px-2 py-1.5 text-center ${n === 0 ? "text-ink-muted" : "text-ink"}">${n}</td>`;
      }).join("");
      return `<tr class="border-t border-border">
        <td class="px-3 py-2 font-mono text-xs text-ink">${esc(issue.date)}</td>
        ${cells}
        <td class="px-3 py-1.5 text-center text-xs font-medium text-ink">${issue.total}</td>
        <td class="max-w-md px-3 py-2">${top}</td>
        <td class="px-3 py-2 text-right">
          <button type="button" data-issue-date="${esc(issue.date)}" class="rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-ink-secondary transition hover:border-border-strong hover:text-ink">看全文</button>
        </td>
      </tr>`;
    })
    .join("");
}

async function loadIssues(): Promise<void> {
  const body = $("daily-list");
  if (!body) return;
  try {
    const res = await apiGet<IssuesRes>("/daily/issues?limit=8");
    renderIssues(res?.issues ?? []);
  } catch (e) {
    body.innerHTML = `<tr><td colspan="8" class="px-3 py-4 text-center text-xs text-red-600">读取失败：${esc(msg(e))}</td></tr>`;
  }
}

async function loadIssueDetail(date: string): Promise<void> {
  const box = $("daily-issue-detail");
  if (!box) return;
  box.hidden = false;
  box.innerHTML = `<div class="px-5 py-4 text-center text-xs text-ink-muted">读取中…</div>`;
  try {
    const digest = await apiGet<DigestFile>(`/daily/issues/${date}`);
    box.innerHTML = `<div class="px-5 py-4">${renderDigestBody(digest, "已发布", "text-emerald-600", "issue")}</div>`;
  } catch (e) {
    box.innerHTML = `<div class="px-5 py-4 text-center text-xs text-red-600">读取失败：${esc(msg(e))}</div>`;
  }
}

/* ------------------------------ 情报生成 -------------------------------- */

async function loadDraft(date: string): Promise<void> {
  const box = $("daily-preview");
  const publishBtn = $("daily-run-publish") as HTMLButtonElement | null;
  const discardBtn = $("daily-discard") as HTMLButtonElement | null;
  if (!box) return;

  // 只有「已落库、未发榜」的草稿才有这两个动作：已发布的不让再发，废弃也不许
  const actions = (publish: boolean, discard: boolean): void => {
    if (publishBtn) publishBtn.disabled = !publish;
    if (discardBtn) discardBtn.hidden = !discard;
  };

  const d = date.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    box.innerHTML = `<p class="text-xs text-ink-muted">期号须是 YYYY-MM-DD（留空=今天，先点「看本期」或直接「生成」）。</p>`;
    setStatus("daily-gen-status", "等待输入期号", "idle");
    actions(false, false);
    return;
  }

  box.innerHTML = `<p class="text-xs text-ink-muted">读取中…</p>`;
  actions(false, false);
  try {
    const res = await apiGet<DraftRes>(`/daily/draft/${d}`);
    const digest = res.published ?? res.draft;
    if (res.status === "published" && digest) {
      box.innerHTML = renderDigestBody(digest, "已发布", "text-emerald-600", "preview");
      setStatus("daily-gen-status", "这一期已发布，前台已可见。", "ok");
    } else if (res.status === "draft" && digest) {
      box.innerHTML = renderDigestBody(digest, "已成稿·未发布", "text-amber-600", "preview");
      setStatus(
        "daily-gen-status",
        "已成稿、还没发榜；改完文案再点「发布本期」，发布不会再重新成稿。",
        "busy",
      );
      actions(true, true);
    } else {
      box.innerHTML = `<p class="text-xs text-ink-muted">这一期还没生成；点「生成」起采集+成稿任务。</p>`;
      setStatus("daily-gen-status", "还没成稿。", "idle");
    }
  } catch (e) {
    box.innerHTML = `<p class="text-xs text-red-600">读取失败：${esc(msg(e))}</p>`;
    setStatus("daily-gen-status", `预览失败：${msg(e)}`, "bad");
  }
}

/** 废弃一期草稿：库里删掉这份 payload，重新部署后预览页消失 */
async function discardIssue(): Promise<void> {
  const date = getGenDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    setStatus("daily-gen-status", "先填期号再废弃", "bad");
    return;
  }
  if (!window.confirm(`废弃 ${date} 这一期？库里的这份草稿会删除，重新构建后预览页也不再出现。`)) {
    return;
  }

  const btn = $("daily-discard") as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  setStatus("daily-gen-status", "正在废弃…", "busy");
  try {
    const res = await apiDelete<{ ok: boolean; detail?: string }>(`/daily/issues/${date}`);
    setStatus("daily-gen-status", res?.detail ?? "已废弃", "ok");
    await loadDraft(date);
    void loadIssues();
    void loadJobs();
  } catch (e) {
    setStatus("daily-gen-status", `废弃失败：${msg(e)}`, "bad");
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ------------------------------ 手改几句话 ------------------------------ */

/**
 * 后台的核心动作不是「发」，是「改那两句话」。
 *
 * 模板给的事实句通常能用，但「所以呢」经常差半句人话：要么是通用判断套在
 * 具体条目上，要么把「还缺什么」又说了一遍。每天总有那么两三条需要顺手改掉，
 * 以前只能改脚本重跑，现在直接在这里改，保存即写回仓库成稿文件。
 */
function editFormHtml(btn: HTMLElement): string {
  const field = (name: string, label: string, value: string, rows: number): string =>
    `<div>
      <label class="mb-1 block text-[11px] text-ink-muted">${label}</label>
      <textarea data-field="${name}" rows="${rows}"
        class="w-full rounded-md border border-border bg-surface px-2 py-1.5 text-xs leading-relaxed text-ink outline-none focus:border-primary">${esc(value)}</textarea>
    </div>`;

  return `<div class="mt-3 space-y-2 rounded-lg border border-border bg-surface-2/60 p-3">
    ${field("headline", "标题（一句话说清发生了什么 + 对谁有影响）", btn.dataset.editHeadline ?? "", 2)}
    ${field("coreEvent", "核心事件（具体发生了什么）", btn.dataset.editCoreevent ?? "", 3)}
    ${field("coreValue", "核心价值（这件事为什么重要）", btn.dataset.editCorevalue ?? "", 2)}
    <div class="flex items-center gap-2">
      <button type="button" data-edit-save class="rounded-lg bg-primary px-3 py-1 text-[11px] font-medium text-white">保存</button>
      <button type="button" data-edit-cancel class="rounded-lg border border-border px-3 py-1 text-[11px] text-ink-secondary">取消</button>
      <span data-edit-tip class="text-[11px] text-ink-muted"></span>
    </div>
  </div>`;
}

/** 废弃单条：库里把这条标成 discarded，重新部署后不再出现 */
async function discardItem(date: string, id: string): Promise<void> {
  if (!window.confirm(`废弃这一条（${id}）？发布时会被过滤掉，其余条不受影响。`)) return;
  setStatus("daily-gen-status", "正在废弃这一条…", "busy");
  try {
    const res = await apiPost<{ ok: boolean; detail?: string }>("/daily/items/discard", { date, id });
    setStatus("daily-gen-status", res?.detail ?? "已废弃", "ok");
    await loadDraft(date);
    void loadIssues();
  } catch (e) {
    setStatus("daily-gen-status", `废弃失败：${msg(e)}`, "bad");
  }
}

/** 重新生成单条：触发 Actions 重跑这一条的深度分析 */
async function regenItem(date: string, id: string): Promise<void> {
  if (!window.confirm(`重新生成这一条（${id}）？会重新调模型分析，覆盖当前内容。`)) return;
  setStatus("daily-gen-status", "正在触发重新生成…", "busy");
  try {
    await apiPost("/daily/run", { mode: "regen", date, ids: id });
    setStatus("daily-gen-status", "重新生成已提交，等待启动…", "busy");
    pollJobs(true);
    window.setTimeout(() => void loadDraft(date), 30_000);
  } catch (e) {
    setStatus("daily-gen-status", `重新生成触发失败：${msg(e)}`, "bad");
  }
}

/** 补采 N 条：触发 Actions 从 raw 里补采当前一期没有的高分事件 */
async function regenMore(date: string, count: number): Promise<void> {
  if (!Number.isFinite(count) || count <= 0) {
    setStatus("daily-gen-status", "补采条数需是正整数", "bad");
    return;
  }
  setStatus("daily-gen-status", `正在触发补采 ${count} 条…`, "busy");
  try {
    await apiPost("/daily/run", { mode: "regen", date, count });
    setStatus("daily-gen-status", `补采 ${count} 条已提交，等待启动…`, "busy");
    pollJobs(true);
    window.setTimeout(() => void loadDraft(date), 30_000);
  } catch (e) {
    setStatus("daily-gen-status", `补采触发失败：${msg(e)}`, "bad");
  }
}

function bindDigestEditing(): void {
  document.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement;

    const discardBtn = target.closest<HTMLElement>("[data-discard-item]");
    if (discardBtn?.dataset.discardDate) {
      void discardItem(discardBtn.dataset.discardDate, discardBtn.dataset.discardItem ?? "");
      return;
    }

    const regenBtn = target.closest<HTMLElement>("[data-regen-item]");
    if (regenBtn?.dataset.regenDate) {
      void regenItem(regenBtn.dataset.regenDate, regenBtn.dataset.regenItem ?? "");
      return;
    }

    const editBtn = target.closest<HTMLElement>("[data-edit-item]");
    if (editBtn) {
      const li = editBtn.closest<HTMLElement>("li[data-item]");
      const holder = li?.querySelector<HTMLElement>("[data-edit-form]");
      if (!holder) return;
      holder.hidden = false;
      holder.innerHTML = editFormHtml(editBtn);
      editBtn.hidden = true;
      return;
    }

    const cancel = target.closest<HTMLElement>("[data-edit-cancel]");
    if (cancel) {
      const li = cancel.closest<HTMLElement>("li[data-item]");
      const holder = li?.querySelector<HTMLElement>("[data-edit-form]");
      if (holder) {
        holder.hidden = true;
        holder.innerHTML = "";
      }
      const btn = li?.querySelector<HTMLElement>("[data-edit-item]");
      if (btn) btn.hidden = false;
      return;
    }

    const save = target.closest<HTMLElement>("[data-edit-save]");
    if (!save) return;

    void (async () => {
      const li = save.closest<HTMLElement>("li[data-item]");
      const btn = li?.querySelector<HTMLElement>("[data-edit-item]");
      const tip = li?.querySelector<HTMLElement>("[data-edit-tip]");
      if (!li || !btn || !tip) return;

      const read = (name: string): string =>
        (li.querySelector<HTMLTextAreaElement>(`[data-field="${name}"]`)?.value ?? "").trim();
      const headline = read("headline");
      const coreEvent = read("coreEvent");
      const coreValue = read("coreValue");

      if (!headline || !coreEvent) {
        tip.textContent = "标题和核心事件不能空——这两项就是这条情报本身";
        tip.className = "text-[11px] text-red-600";
        return;
      }

      const date = btn.dataset.editDate ?? "";
      const scope = btn.dataset.editScope;
      save.setAttribute("disabled", "true");
      tip.textContent = "保存中…";
      tip.className = "text-[11px] text-ink-muted";

      try {
        const res = await apiPost<{ ok: boolean; detail?: string }>("/daily/items", {
          date,
          id: btn.dataset.editItem,
          headline,
          coreEvent,
          coreValue,
        });
        if (scope === "issue") await loadIssueDetail(date);
        else await loadDraft(date);
        setStatus("daily-gen-status", res?.detail ?? "已保存", "ok");
      } catch (e) {
        save.removeAttribute("disabled");
        tip.textContent = msg(e);
        tip.className = "text-[11px] text-red-600";
      }
    })();
  });
}

/* ------------------------------- 运行记录 ------------------------------- */

/** 状态徽章跟其它榜同一套配色，别在这里另起一套 */
function jobBadge(status: string): { label: string; cls: string } {
  switch (status) {
    case "success":
      return { label: "成功", cls: "bg-accent-soft text-accent" };
    case "running":
      return { label: "运行中", cls: "bg-primary-soft text-primary" };
    case "failure":
      return { label: "失败", cls: "bg-danger-soft text-danger" };
    case "cancelled":
      return { label: "已取消", cls: "bg-surface-2 text-ink-muted" };
    default:
      return { label: "排队中", cls: "bg-surface-2 text-ink-muted" };
  }
}

/** 触发方式：定时 / 只采集 / 生成 … */
function jobModeLabel(job: DailyJob): string {
  return MODE_LABEL[job.mode] ?? job.mode ?? "—";
}

function fmtDuration(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return "—";
  if (secs < 60) return `${Math.max(1, Math.round(secs))} 秒`;
  const total = Math.round(secs / 60);
  const m = total % 60;
  const h = Math.floor(total / 60);
  if (h > 0) return m ? `${h} 时 ${m} 分` : `${h} 时`;
  return `${total} 分`;
}

/**
 * 运行时间：从真正开跑算起（排队时间不算）。
 * 运行中的 run 没有结束时间，就用「现在」，随轮询往前走。
 */
function jobElapsed(job: DailyJob): string {
  const start = Date.parse(job.startedAt || job.createdAt || "");
  if (!Number.isFinite(start)) return "—";
  const live = isLiveJob(job.status);
  const end = live ? Date.now() : Date.parse(job.updatedAt || "");
  const secs = ((Number.isFinite(end) ? end : Date.now()) - start) / 1000;
  return `${live ? "已 " : ""}${fmtDuration(secs)}`;
}

/** 这一期是什么时候跑的 */
function jobTiming(job: DailyJob): string {
  const start = job.startedAt || job.createdAt;
  return start ? `${fmtTime(start)} 起 · 用时 ${jobElapsed(job)}` : "—";
}

function syncJobsMeta(jobs: DailyJob[]): void {
  const el = $("daily-jobs-meta");
  if (!el) return;
  const active = jobs.filter((j) => isLiveJob(j.status)).length;
  el.textContent = active ? `最近 ${JOB_ROWS_VISIBLE} 次 · 运行中 ${active}` : `最近 ${JOB_ROWS_VISIBLE} 次`;
}

/** 一行运行记录：卡片与「查看更多」弹框共用，避免两边文案走偏 */
function jobRowHtml(job: DailyJob): string {
  const badge = jobBadge(job.status);
  // 三列固定宽度对齐：模式 | 期号 | 运行时间，剩下的给状态和日志
  return `<div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2.5 text-xs last:border-b-0">
      <span class="w-14 shrink-0 text-ink-muted">${esc(jobModeLabel(job))}</span>
      <span class="w-28 shrink-0 whitespace-nowrap"><span class="text-ink-muted">期号 </span><span class="font-mono text-ink">${esc(job.date || "—")}</span></span>
      <span class="min-w-0 flex-1 truncate text-ink-secondary">${esc(jobTiming(job))}</span>
      <span class="shrink-0 rounded-full px-2 py-0.5 font-semibold ${badge.cls}">${badge.label}</span>
      <span class="w-10 shrink-0 text-right"><a href="${esc(job.url)}" target="_blank" rel="noopener" class="text-primary hover:underline">日志</a></span>
    </div>`;
}

function renderJobs(jobs: DailyJob[]): void {
  const box = $("daily-jobs");
  if (!box) return;

  syncJobsMeta(jobs);
  if (!jobs.length) {
    box.innerHTML = `<p class="px-4 py-4 text-xs text-ink-muted">还没有运行记录。点「生成」或等每天 08:00 的定时任务。</p>`;
    pollJobs(false);
    return;
  }

  // 轮询看全量：被截断的行数不影响「还有任务在跑」的判断
  pollJobs(jobs.some((j) => isLiveJob(j.status)));

  box.innerHTML = jobs.slice(0, JOB_ROWS_VISIBLE).map((job) => jobRowHtml(job)).join("");
}

async function loadJobs(): Promise<void> {
  const box = $("daily-jobs");
  try {
    const res = await apiGet<JobsRes>(`/daily/jobs?limit=${JOB_ROWS_VISIBLE}`);
    renderJobs(res?.jobs ?? []);

    // 最新一条失败：把失败 job / 步骤名写进生成面板的提示行，省得点进日志翻十几个步骤
    const failure = res?.failure;
    if (failure) {
      setStatus(
        "daily-gen-status",
        `最近一次运行失败（${failure.job}${failure.step ? ` · 卡在「${failure.step}」` : ""}）；改完再点「生成」重跑。`,
        "bad",
      );
    }
  } catch (e) {
    if (box) {
      box.innerHTML = `<p class="px-4 py-4 text-xs text-red-600">运行记录读取失败：${esc(msg(e))}</p>`;
    }
  }
}

function pollJobs(active: boolean): void {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  if (!active) return;
  pollTimer = window.setTimeout(() => void loadJobs(), 12_000);
}

/* -------------------------------- 触发 --------------------------------- */

async function run(mode: "fetch" | "build" | "compose" | "publish" | "all", label: string): Promise<void> {
  const date = getGenDate();
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    setStatus("daily-gen-status", "日期格式应为 YYYY-MM-DD，留空表示今天", "bad");
    return;
  }

  // 采集类模式会重写同一天的数据（采集原文 + 落库都是幂等覆盖）。
  // 提交前先查这一期是否已有数据，有就二次确认，避免误覆盖已发布 / 已成稿的一期。
  if ((mode === "fetch" || mode === "compose" || mode === "all") && date) {
    try {
      const draft = await apiGet<DraftRes>(`/daily/draft/${date}`);
      if (draft?.status !== "missing") {
        const kind = draft.status === "published" ? "已发布" : "已成稿（草稿）";
        const ok = window.confirm(
          `${date} 这一期已有数据（${kind}），重新「${label}」会覆盖上一次采集/成稿的内容。确认覆盖？`,
        );
        if (!ok) {
          setStatus("daily-gen-status", "已取消，未覆盖已有数据。", "idle");
          return;
        }
      }
    } catch {
      // 状态读不到（网络抖动等）不拦截；覆盖由脚本侧的幂等逻辑兜底
    }
  }

  const ids = [
    "daily-run-fetch",
    "daily-run-build",
    "daily-run-compose",
    "daily-run-publish",
    "daily-discard",
  ] as const;
  for (const id of ids) {
    const btn = $(id) as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
  }

  setStatus("daily-gen-status", `正在触发「${label}」…`, "busy");
  try {
    await apiPost("/daily/run", { mode, date });
    setStatus("daily-gen-status", `${label}已提交，等待启动…`, "busy");
    // 先按「有任务在跑」把轮询打开：刚 dispatch 完列表里可能还是上一条的终态
    pollJobs(true);
    window.setTimeout(() => void loadJobs(), 5000);
    window.setTimeout(() => void loadDraft(date), 30_000);
    window.setTimeout(() => void loadIssues(), 90_000);
  } catch (e) {
    setStatus("daily-gen-status", `${label}触发失败：${msg(e)}`, "bad");
  } finally {
    for (const id of ids) {
      const btn = $(id) as HTMLButtonElement | null;
      if (btn) btn.disabled = false;
    }
    void loadDraft(date);
  }
}

/* -------------------------------- 挂载 --------------------------------- */

export function mountAdminDaily(): void {
  if (mounted) {
    void loadIssues();
    void loadJobs();
    return;
  }
  mounted = true;

  bindDigestEditing();

  /* 卡片只留最近 4 次，翻历史走弹框：每页 15 条，和卡片共用 jobRowHtml */
  $("daily-jobs-more")?.addEventListener("click", () => {
    openJobHistory<DailyJob>({
      title: "日报运行记录",
      load: async (page, pageSize) => {
        const r = await apiGet<{ jobs: DailyJob[]; total?: number }>(
          `/daily/jobs?page=${page}&pageSize=${pageSize}`,
        );
        return { items: r.jobs ?? [], total: r.total ?? 0 };
      },
      row: (job) => jobRowHtml(job),
      empty: "还没有运行记录。点「生成」或等每天 08:00 的定时任务。",
    });
  });

  // 默认今天（东八区）
  const input = $("daily-date") as HTMLInputElement | null;
  if (input) input.value = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  // 子页签切换
  document.querySelectorAll<HTMLElement>("[data-daily-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.dataset.dailyView ?? "listed";
      document.querySelectorAll<HTMLElement>("[data-daily-view]").forEach((b) => (b.dataset.active = String(b === btn)));
      const listed = $("daily-view-listed");
      const generate = $("daily-view-generate");
      if (listed) listed.hidden = view !== "listed";
      if (generate) generate.hidden = view !== "generate";
      if (view === "generate") void loadDraft(getGenDate());
    });
  });

  const bind = (id: string, mode: "fetch" | "build" | "compose" | "publish" | "all", label: string): void => {
    $(id)?.addEventListener("click", () => void run(mode, label));
  };
  bind("daily-run-compose", "compose", "生成");
  bind("daily-run-publish", "publish", "发布本期");
  bind("daily-run-fetch", "fetch", "只采集");
  bind("daily-run-build", "build", "只成稿");

  $("daily-discard")?.addEventListener("click", () => void discardIssue());
  $("daily-regen-more")?.addEventListener("click", () => {
    const date = getGenDate();
    const raw = window.prompt("补采几条？（从 raw 里挑当前一期没有的高分事件）", "3");
    const n = Number(raw ?? 0);
    if (raw && Number.isFinite(n) && n > 0) void regenMore(date, n);
  });
  $("daily-gen-reload")?.addEventListener("click", () => void loadDraft(getGenDate()));
  $("daily-refresh")?.addEventListener("click", () => {
    void loadIssues();
    void loadJobs();
  });

  // 线上情报里点「看全文」
  $("daily-list")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-issue-date]");
    if (btn?.dataset.issueDate) void loadIssueDetail(btn.dataset.issueDate);
  });

  void loadJobs();
  void loadIssues();
  void loadDraft(getGenDate());
}

export function refreshAdminDaily(): void {
  if (!mounted) return;
  void loadIssues();
  void loadJobs();
}