/**
 * 运行记录「查看更多」弹框。
 *
 * 后台各页签的「运行记录」卡片只显示最近 4~5 次 —— 那个位置回答的是「刚才点的那下
 * 跑完没有」，不是台账。要往上翻历史，得开一个够宽、能翻页的地方，所以统一成一个
 * 弹框：每页 15 条、可翻页。
 *
 * 行渲染交给调用方：各榜的字段并不一样（日报看模式与期号，工具榜看 kind 与 params，
 * 模型榜看 keys），硬塞进同一套模板反而丢信息。这里只负责骨架、取数与分页。
 *
 *   openJobHistory({
 *     title: "工具榜运行记录",
 *     load: (page, pageSize) =>
 *       apiGet<{ jobs: Job[]; total: number }>(`/tools/jobs?page=${page}&pageSize=${pageSize}`)
 *         .then((r) => ({ items: r.jobs ?? [], total: r.total ?? 0 })),
 *     row: (job) => jobRowHtml(job),
 *   });
 */
import { esc } from "./admin-shared";

const DIALOG_ID = "hzn-jobs-history";
/** 每页条数。15 是一屏能扫完、又不用滚太多次的折中 */
const PAGE_SIZE = 15;

const PAGE_BUTTON =
  "inline-flex h-8 items-center justify-center rounded-lg border border-border px-2.5 text-[12px] font-medium text-ink-secondary transition hover:border-border-strong hover:bg-surface-2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40";

export interface JobHistoryPage<T> {
  items: T[];
  total: number;
}

export interface JobHistoryOptions<T> {
  /** 弹框标题，例如「工具榜运行记录」 */
  title: string;
  /** 拉第 page 页（从 1 开始），返回该页条目与总条数 */
  load: (page: number, pageSize: number) => Promise<JobHistoryPage<T>>;
  /** 把一条记录渲染成一行 HTML */
  row: (item: T) => string;
  /** 空列表文案 */
  empty?: string;
}

let dlg: HTMLDialogElement | null = null;

/* 各字段在每次打开时重置，所以不放进闭包，避免多次打开互相串数据 */
let current: JobHistoryOptions<unknown> | null = null;
let page = 1;
let total = 0;
let loading = false;
/** 打开次数：慢响应回来时如果已经翻页/重开，就丢弃这次结果 */
let generation = 0;

function ensureDialog(): HTMLDialogElement {
  if (dlg) return dlg;

  const el = document.createElement("dialog");
  el.id = DIALOG_ID;
  el.setAttribute("aria-labelledby", `${DIALOG_ID}-title`);
  // 原生 dialog 自带 padding / border，视觉全部交给内层卡片
  el.className =
    "fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-[46rem] overflow-visible border-0 bg-transparent p-0 text-ink backdrop:bg-black/50";
  el.innerHTML = `
    <div class="relative flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden rounded-[20px] border border-border bg-surface shadow-[0_30px_80px_-32px_rgba(12,31,80,0.5)]">
      <div class="h-1 w-full shrink-0" style="background-image: var(--brand-gradient);"></div>
      <div class="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3.5">
        <h2 id="${DIALOG_ID}-title" data-jobs-title class="text-[15px] font-semibold tracking-tight text-ink"></h2>
        <button
          type="button"
          data-jobs-close
          aria-label="关闭"
          class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[18px] leading-none text-ink-muted transition hover:bg-surface-2 hover:text-ink focus:outline-none focus-visible:ring-4 focus-visible:ring-primary/20"
        >×</button>
      </div>
      <div data-jobs-body class="min-h-[7rem] flex-1 overflow-y-auto"></div>
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3">
        <span data-jobs-total class="text-[11px] text-ink-muted"></span>
        <div class="flex items-center gap-1.5">
          <button type="button" data-jobs-prev class="${PAGE_BUTTON}">上一页</button>
          <span data-jobs-page class="min-w-[4.5rem] text-center text-[11px] tabular-nums text-ink-secondary"></span>
          <button type="button" data-jobs-next class="${PAGE_BUTTON}">下一页</button>
        </div>
      </div>
    </div>`;

  const close = () => {
    if (el.open) el.close();
  };

  el.querySelector("[data-jobs-close]")?.addEventListener("click", close);
  // 点遮罩关闭：只有点在 dialog 自身（而不是内层卡片）时成立
  el.addEventListener("click", (e) => {
    if (e.target === el) close();
  });
  el.querySelector("[data-jobs-prev]")?.addEventListener("click", () => {
    if (!loading && page > 1) void loadPage(page - 1);
  });
  el.querySelector("[data-jobs-next]")?.addEventListener("click", () => {
    if (!loading && page < maxPage()) void loadPage(page + 1);
  });

  document.body.appendChild(el);
  dlg = el;
  return el;
}

/** 至少 1 页：total 还没回来时也不能让「下一页」先亮着 */
function maxPage(): number {
  return Math.max(1, Math.ceil(total / PAGE_SIZE));
}

function syncPager(): void {
  const el = dlg;
  if (!el) return;
  const totalEl = el.querySelector<HTMLElement>("[data-jobs-total]");
  const pageEl = el.querySelector<HTMLElement>("[data-jobs-page]");
  const prev = el.querySelector<HTMLButtonElement>("[data-jobs-prev]");
  const next = el.querySelector<HTMLButtonElement>("[data-jobs-next]");

  if (totalEl) {
    totalEl.textContent = total > 0 ? `共 ${total} 条 · 每页 ${PAGE_SIZE} 条` : "";
  }
  if (pageEl) pageEl.textContent = total > 0 ? `第 ${page} / ${maxPage()} 页` : "";
  if (prev) prev.disabled = loading || page <= 1;
  if (next) next.disabled = loading || page >= maxPage();
}

async function loadPage(target: number): Promise<void> {
  const el = dlg;
  const opts = current;
  if (!el || !opts) return;

  page = Math.max(1, target);
  loading = true;
  syncPager();

  const body = el.querySelector<HTMLElement>("[data-jobs-body]");
  if (body) {
    body.innerHTML = `<p class="px-5 py-6 text-center text-xs text-ink-muted">正在读取…</p>`;
  }

  const mine = generation;
  try {
    const res = await opts.load(page, PAGE_SIZE);
    // 期间被关掉又打开（或翻到了别的页）：这次结果已经过期，丢掉
    if (mine !== generation) return;
    const items = res.items ?? [];
    /*
     * total 取「接口给的」与「本页条数」的较大值：个别接口还在用旧的
     * `{ jobs }` 形状（没有 total），这时至少能翻到当前这页，不会立刻把
     * 「下一页」置灰成一片死水。
     */
    total = Math.max(Number(res.total ?? 0) || 0, (page - 1) * PAGE_SIZE + items.length);
    if (!body) return;
    body.innerHTML = items.length
      ? items.map((item) => opts.row(item)).join("")
      : `<p class="px-5 py-8 text-center text-xs text-ink-muted">${esc(
          opts.empty ?? "还没有运行记录。",
        )}</p>`;
  } catch (e) {
    if (mine !== generation) return;
    total = 0;
    if (body) {
      body.innerHTML = `<p class="px-5 py-6 text-center text-xs text-danger">读取失败：${esc(
        e instanceof Error ? e.message : String(e),
      )}</p>`;
    }
  } finally {
    if (mine === generation) {
      loading = false;
      syncPager();
    }
  }
}

/**
 * 打开弹框并载入第一页。
 *
 * 同一时刻只有一个弹框：再次调用会替换掉上一次的取数函数并从第一页重来
 * （后台 8 个页签都是同一个 DOM，不存在两个同时开着的情况）。
 */
export function openJobHistory<T>(opts: JobHistoryOptions<T>): void {
  if (typeof document === "undefined") return;

  const el = ensureDialog();
  current = opts as JobHistoryOptions<unknown>;
  generation += 1;
  total = 0;
  page = 1;
  loading = true;

  const title = el.querySelector<HTMLElement>("[data-jobs-title]");
  if (title) title.textContent = opts.title;

  syncPager();
  if (el.open) {
    // 已经开着（理论上不会）就先关再开，否则 showModal 会抛 InvalidStateError
    el.close();
  }
  el.showModal();
  void loadPage(1);
}
