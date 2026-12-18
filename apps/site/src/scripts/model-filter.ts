/**
 * AI 模型榜：浏览器端筛选 / 搜索 / 排序 / 分页
 *
 * 设计（五个榜同一套）：
 *  - 首屏是构建期渲染好的静态 HTML：无筛选、默认排序时一个请求都不发；
 *  - 一旦有筛选、非默认排序或非首屏页码，才向 Worker 要数据（/models/search），
 *    数据在 R2，每次只回当前页 20 行 —— 浏览器手里不会出现全量榜单；
 *  - 清空条件后把首屏快照贴回去，不重新请求、不闪烁；
 *  - URL 仍是 ?q=&mod=&type=…，可直接分享 / 刷新，兼容旧站链接。
 *
 * 与工具榜/GitHub 榜的差异：模型榜没有 /models/page/N 静态分页页，
 * 分页器上每一页（含第 2 页）都必须走接口，所以这里不放过任何一次点击。
 *
 * 匹配与排序规则不在这里：统一在 lib/model-filter-core.ts，与 Worker 共用一份。
 */
import {
  MODEL_DEFAULT_SORT,
  hasModelFilter,
  readModelQuery,
  type ModelQuery,
} from "../lib/model-filter-core";
import { pagerHtml } from "../lib/pager";
/* chip / 下拉的样式与 Astro 组件共用一份常量，否则点击后重绘会把样式打回旧版 */
import { chipClass, SELECT_ON_BORDER, SELECT_ON_TEXT } from "../lib/filter-styles";

const SEARCH_URL = "/models/search";
const BASE_PATH = "/models";

export function initModelsFilter(): void {
  const rowsBox = document.getElementById("models-rows");
  const meta = document.getElementById("models-meta");
  const empty = document.getElementById("models-empty");
  const pager = document.getElementById("models-pager");
  if (!rowsBox || !meta || !pager) return;

  /** 构建期渲染的静态行：清空条件后贴回来用的就是它 */
  const snapshot = { rows: rowsBox.innerHTML, meta: meta.innerHTML, pager: pager.innerHTML };
  let remoteActive = false;
  let inflight: AbortController | null = null;

  /** 这一页属于哪一批：接口返回别的批次时整页刷新，避免半新半旧 */
  const batchId = rowsBox.dataset.batch || "";

  const search = document.querySelector<HTMLInputElement>("[data-search]");
  const chips = [...document.querySelectorAll<HTMLAnchorElement>("[data-filter-btn]")];
  const selects = [...document.querySelectorAll<HTMLSelectElement>("[data-filter]")];
  const sortBtns = [...document.querySelectorAll<HTMLAnchorElement>("[data-sort]")];
  const resetBtn = document.querySelector<HTMLElement>("[data-reset-button]");

  function paintControls(s: ModelQuery): void {
    if (search && document.activeElement !== search) search.value = s.q;

    chips.forEach((c) => {
      c.className = chipClass((s as unknown as Record<string, string>)[c.dataset.filterBtn || ""] === c.dataset.value);
    });
    sortBtns.forEach((b) => {
      b.className = chipClass(s.sort === b.dataset.sort);
    });

    selects.forEach((el) => {
      /* 缺省值取第一个 option（"All" 或 "all"），不能硬编码，否则小写档的 select 会渲染空白 */
      const fallback = el.options[0]?.value || "";
      const desired = (s as unknown as Record<string, string>)[el.dataset.filter || ""] || fallback;
      if (el.value !== desired) el.value = desired;

      /* 已生效的筛选项用主色描边，一眼看出哪几项在起作用 */
      const active = el.value !== fallback;
      el.classList.toggle("border-border", !active);
      el.classList.toggle(SELECT_ON_BORDER, active);
      el.classList.toggle("text-ink-secondary", !active);
      el.classList.toggle(SELECT_ON_TEXT, active);
    });

    resetBtn?.classList.toggle("hidden", !hasModelFilter(s));
  }

  /** 退回静态态：把构建期那 20 行、计数文案、分页器原样贴回 */
  function renderStatic(): void {
    if (remoteActive) {
      if (rowsBox.innerHTML !== snapshot.rows) rowsBox.innerHTML = snapshot.rows;
      if (meta.innerHTML !== snapshot.meta) meta.innerHTML = snapshot.meta;
      if (pager.innerHTML !== snapshot.pager) pager.innerHTML = snapshot.pager;
      remoteActive = false;
      if (empty) empty.classList.add("hidden");
    }
  }

  /** 服务端检索：只拿到当前页 20 行 */
  async function renderRemote(s: ModelQuery): Promise<void> {
    paintControls(s);

    const params = new URLSearchParams(location.search);
    if (batchId) params.set("batch", batchId);

    inflight?.abort();
    const ac = new AbortController();
    inflight = ac;

    meta.textContent = "正在检索…";

    let res: Response;
    try {
      res = await fetch(`${SEARCH_URL}?${params}`, {
        signal: ac.signal,
        headers: { accept: "application/json" },
      });
    } catch (err) {
      /* 被下一次输入打断：静默退出，不要覆盖新结果 */
      if ((err as Error)?.name === "AbortError") return;
      meta.textContent = "检索暂时不可用，请稍后重试";
      return;
    }
    if (ac.signal.aborted) return;

    if (res.status === 409) {
      /* 页面与 R2 不是同一批：刷新一次；刷新后还是对不上就停手，别死循环 */
      const guard = "board-batch-reload";
      if (sessionStorage.getItem(guard) === batchId) {
        meta.textContent = "数据已更新，请手动刷新页面";
        return;
      }
      sessionStorage.setItem(guard, batchId);
      location.reload();
      return;
    }

    if (!res.ok) {
      meta.textContent =
        res.status === 403 ? "搜索仅对会员开放" : `检索失败（${res.status}），请稍后重试`;
      return;
    }

    const data = (await res.json()) as {
      page: number;
      pages: number;
      total: number;
      rows: string;
    };
    if (ac.signal.aborted) return;

    rowsBox.innerHTML = data.rows;
    remoteActive = true;
    if (empty) empty.classList.toggle("hidden", data.total > 0);
    meta.textContent = `共 ${data.total} 项 · 第 ${data.page}/${data.pages} 页`;
    pager.innerHTML = pagerHtml(data.page, data.pages);
  }

  async function render(): Promise<void> {
    const s = readModelQuery(new URLSearchParams(location.search));
    paintControls(s);

    /* 静态首屏只能表达「默认排序的第 1 页」，其余情况一律问后端 */
    if (hasModelFilter(s) || s.page > 1) await renderRemote(s);
    else renderStatic();
  }

  /** 有筛选时 URL 收敛到 /models（分页页不存在，筛选参数只挂在根路径上） */
  function writeUrl(p: URLSearchParams): void {
    const filtered = hasModelFilter(readModelQuery(p));
    const base = filtered ? BASE_PATH : location.pathname;
    history.replaceState(null, "", p.toString() ? `${base}?${p}` : base);
  }

  const setParam = (key: string, value: string): void => {
    const p = new URLSearchParams(location.search);
    if (!value || value === "all" || value === "All") p.delete(key);
    else p.set(key, value);
    p.delete("page");
    writeUrl(p);
    void render();
  };

  // ---- 交互绑定 ----
  let timer: number | undefined;
  search?.addEventListener("input", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => setParam("q", search.value.trim()), 200);
  });

  chips.forEach((c) =>
    c.addEventListener("click", (e) => {
      e.preventDefault();
      setParam(c.dataset.filterBtn || "", c.dataset.value || "All");
    }),
  );

  sortBtns.forEach((b) =>
    b.addEventListener("click", (e) => {
      e.preventDefault();
      setParam("sort", b.dataset.sort || MODEL_DEFAULT_SORT);
    }),
  );

  selects.forEach((el) =>
    el.addEventListener("change", () => setParam(el.dataset.filter || "", el.value)),
  );

  /* 检索栏的「重置筛选」与空状态里的复位链接走同一条路径 */
  document
    .querySelectorAll<HTMLAnchorElement>("[data-reset], [data-reset-button]")
    .forEach((a) =>
      a.addEventListener("click", (e) => {
        e.preventDefault();
        history.replaceState(null, "", BASE_PATH);
        void render();
      }),
    );

  pager.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("a[data-page]");
    if (!a) return;

    /* 没有 /models/page/N 静态页，任何一页都得自己渲染 */
    e.preventDefault();
    const p = new URLSearchParams(location.search);
    p.set("page", (a as HTMLElement).dataset.page || "1");
    writeUrl(p);
    void render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  /* 静态页带筛选参数（分享链接 / 刷新）时，首屏那 20 行要换成检索结果 */
  const initial = readModelQuery(new URLSearchParams(location.search));
  if (hasModelFilter(initial) || initial.page > 1) void renderRemote(initial);
  else paintControls(initial);
}
