/**
 * AI 工具榜：浏览器端筛选 / 搜索 / 分页
 *
 * 设计（五个榜同一套）：
 *  - 首屏是构建期渲染好的静态 HTML：无筛选、默认排序时一个请求都不发；
 *  - 一旦有筛选、非默认排序或非首屏页码，才向 Worker 要数据（/tools/search），
 *    数据在 R2，每次只回当前页 20 行 —— 浏览器手里不会出现全量榜单；
 *  - 清空条件后把首屏快照贴回去，不重新请求、不闪烁；
 *  - URL 仍是 ?q=&cat=&visits=…，可直接分享 / 刷新，兼容旧站链接。
 *
 * 匹配与排序规则不在这里：统一在 lib/tool-filter-core.ts，与 Worker 共用一份。
 */
import { hasToolFilter, readToolQuery, type ToolQuery } from "../lib/tool-filter-core";
import { pagerHtml } from "../lib/pager";
/* chip 的尺寸/激活色与 Astro 组件共用一份常量，否则点击后重绘会把样式打回旧版 */
import { chipClass } from "../lib/filter-styles";

const SEARCH_URL = "/tools/search";
const BASE_PATH = "/tools";

export function initToolsFilter(): void {
  const rowsBox = document.getElementById("list-rows");
  const meta = document.getElementById("list-meta");
  const empty = document.getElementById("list-empty");
  const pager = document.getElementById("list-pager");
  if (!rowsBox || !meta || !pager) return;

  /** 构建期渲染的静态行：清空条件后贴回来用的就是它 */
  const snapshot = { rows: rowsBox.innerHTML, meta: meta.innerHTML, pager: pager.innerHTML };
  let remoteActive = false;
  let inflight: AbortController | null = null;

  /** 这一页属于哪一批：接口返回别的批次时整页刷新，避免半新半旧 */
  const batchId = rowsBox.dataset.batch || "";

  /**
   * 静态首屏也可能长在 /tools/page/N 上。那种页面的「静态态」是第 N 页，
   * 一路清空条件后不能把第 N 页的行留在 /tools 这个地址上。
   */
  const pagedPath = location.pathname.replace(/\/+$/, "") !== BASE_PATH;

  const search = document.querySelector<HTMLInputElement>("[data-search]");
  /* 分类 chips 走 FilterGroup：data-filter-btn + data-value，与其余四榜同名 */
  const catBtns = [...document.querySelectorAll<HTMLAnchorElement>("[data-filter-btn]")];
  const selects = [...document.querySelectorAll<HTMLSelectElement>("[data-filter]")];
  const resetBtn = document.querySelector<HTMLElement>("[data-reset-button]");

  function paintControls(s: ToolQuery): void {
    if (search && document.activeElement !== search) search.value = s.q;

    catBtns.forEach((b) => {
      b.className = chipClass((b.dataset.value || "All") === s.cat);
    });

    const values: Record<string, string> = {
      visits: s.visits,
      growth: s.growth,
      org: s.org,
      reg: s.reg,
      sort: s.sort,
    };
    selects.forEach((el) => {
      const v = values[el.dataset.filter || ""] || "all";
      if (el.value !== v) el.value = v;
    });

    resetBtn?.classList.toggle("hidden", !hasToolFilter(s));
  }

  /**
   * 退回静态态：把构建期那 20 行、计数文案、真链接分页器原样贴回。
   * 不重新请求、不重新渲染，清空搜索的手感是「瞬间」。
   */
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
  async function renderRemote(s: ToolQuery): Promise<void> {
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
    const s = readToolQuery(new URLSearchParams(location.search));
    paintControls(s);

    /*
     * 静态首屏只能表达「默认排序的第 1 页」。其余情况一律问后端：
     * 筛选、非默认排序、以及手写在 /tools 上的 ?page=N。
     */
    if (hasToolFilter(s) || s.page > 1) {
      await renderRemote(s);
      return;
    }

    /* 在 /tools/page/N 上清空条件：回基础路径重新取第一页，别把快照贴错地址 */
    if (pagedPath) {
      location.replace(BASE_PATH);
      return;
    }

    renderStatic();
  }

  /** 有筛选时 URL 收敛到 /tools（/tools/page/N 不认识筛选参数） */
  function writeUrl(p: URLSearchParams): void {
    const filtered = hasToolFilter(readToolQuery(p));
    const base = filtered ? BASE_PATH : location.pathname;
    history.replaceState(null, "", p.toString() ? `${base}?${p}` : base);
  }

  const setParam = (key: string, value: string): void => {
    const p = new URLSearchParams(location.search);
    // 默认排序不写进 URL：?sort=heat 与不带 sort 是同一个结果，避免脏链接
    if (!value || value === "all" || value === "All" || (key === "sort" && value === "heat")) {
      p.delete(key);
    } else p.set(key, value);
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

  catBtns.forEach((b) =>
    b.addEventListener("click", (e) => {
      e.preventDefault();
      setParam("cat", b.dataset.value || "All");
    }),
  );

  selects.forEach((s) => s.addEventListener("change", () => setParam(s.dataset.filter || "", s.value)));

  resetBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    history.replaceState(null, "", BASE_PATH);
    void render();
  });

  pager.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("a[data-page]");
    if (!a) return;

    /* 无筛选时静态分页器是真链接（换一张 /tools/page/N），交给浏览器跳 */
    if (!hasToolFilter(readToolQuery(new URLSearchParams(location.search)))) return;

    e.preventDefault();
    const p = new URLSearchParams(location.search);
    p.set("page", (a as HTMLElement).dataset.page || "1");
    writeUrl(p);
    void render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  /* 静态页带筛选参数（分享链接 / 刷新）时，首屏那 20 行要换成检索结果 */
  const initial = readToolQuery(new URLSearchParams(location.search));
  if (hasToolFilter(initial) || initial.page > 1) void renderRemote(initial);
  else paintControls(initial);
}
