/**
 * 收入榜的浏览器端筛选与翻页。
 *
 * 为什么搬到这里：`/revenue` 从 SSR 改成静态后，URL 上的查询参数不再有服务端
 * 接手；同时 351 行全量渲染会产出 4MB 级 HTML（撞过 1102），所以首屏只出 20 行。
 * 做法与 AI 工具榜保持一致：
 *
 *   1. 行 HTML 在构建期就预渲染好（`h`），这里只做拼接，不重新实现模板；
 *   2. 全量数据懒加载 `/data/revenue.json`，参数名与原来完全一致，旧链接照旧可用；
 *   3. 首屏无筛选时不发请求、不重渲染，避免无谓的 2.7MB 下载和闪动。
 */
import {
  FILTER_KEYS,
  hasFilter,
  matchRevenueRow,
  readFilterState,
  type FilterBoard,
  type FilterState,
} from "../lib/revenue-filter-core";
import type { RevenueIndex } from "../lib/types";
/* chip 的尺寸/激活色与 Astro 组件共用一份常量，否则点击后重绘会把样式打回旧版 */
import { chipClass } from "../lib/filter-styles";

/**
 * 全量 JSON 已下线（Worker 对 /data/revenue.json 回 410）。
 * 只有后台预览用的 dynamic 分支还会读它，线上静态页不会走到那里。
 */
const DATA_URL = "/data/revenue.json";

/** 检索接口：数据在 R2，每次只回 20 行 */
const SEARCH_URL = "/revenue/search";

type Board = FilterBoard;
type State = FilterState;

/** 参数名与共享模块同源，分享链接不会失效 */
const readState = readFilterState;
const matchRow = matchRevenueRow;

const btnCls = (active: boolean) =>
  active
    ? "rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-white"
    : "rounded-lg border border-border bg-surface px-3 py-1.5 text-sm text-ink-secondary transition hover:text-ink";

function pagerHtml(page: number, total: number): string {
  if (total <= 1) return "";
  const pages = Array.from({ length: total }, (_, i) => i + 1);
  const visible = pages.filter((p) => p === 1 || p === total || Math.abs(p - page) <= 1);

  let html = `<nav class="flex items-center justify-center gap-1.5">`;
  if (page > 1) html += `<a href="#" data-page="${page - 1}" class="${btnCls(false)}">上一页</a>`;
  visible.forEach((p, i) => {
    const prev = visible[i - 1];
    if (prev && p - prev > 1) html += `<span class="text-ink-muted">…</span>`;
    html += `<a href="#" data-page="${p}" class="${btnCls(p === page)}">${p}</a>`;
  });
  if (page < total) html += `<a href="#" data-page="${page + 1}" class="${btnCls(false)}">下一页</a>`;
  html += `</nav>`;
  return html;
}

function pageHref(basePath: string, page: number, qs: string): string {
  return `${page <= 1 ? basePath : `${basePath}/page/${page}`}${qs ? `?${qs}` : ""}`;
}

/**
 * 静态页的分页器：翻页是另一张构建好的页面（`/revenue/page/N`），所以链接必须是
 * 真地址，不能像上面那样 `href="#"` + 客户端重渲染 —— 静态页上没有第二页的数据，
 * 拦下点击只会原地重排这 20 行。
 *
 * 样式与 Pagination.astro 保持一致，脚本接管前后视觉不变。
 */
function pagerLinks(page: number, pages: number, basePath: string, qs: string): string {
  if (pages <= 1) return "";
  const href = (p: number) => pageHref(basePath, p, qs);
  const visible = Array.from({ length: pages }, (_, i) => i + 1).filter(
    (p) => p === 1 || p === pages || Math.abs(p - page) <= 1,
  );

  let html = `<nav class="flex items-center justify-center gap-1.5">`;
  if (page > 1) html += `<a href="${href(page - 1)}" class="${btnCls(false)}">上一页</a>`;
  visible.forEach((p, i) => {
    const prev = visible[i - 1];
    if (prev && p - prev > 1) html += `<span class="text-ink-muted">…</span>`;
    html += `<a href="${href(p)}" class="${btnCls(p === page)}">${p}</a>`;
  });
  if (page < pages) html += `<a href="${href(page + 1)}" class="${btnCls(false)}">下一页</a>`;
  html += `</nav>`;
  return html;
}

/* 规模榜/增长榜的切换：选中态与全站其它「已选中」同为 bg-primary */
const TAB_ON = "rounded-md bg-primary px-3 py-1.5 text-sm text-white transition";
const TAB_OFF = "rounded-md px-3 py-1.5 text-sm text-ink-secondary transition hover:text-ink";

export function initRevenueFilter(): void {
  const rowsBox = document.getElementById("list-rows");
  const meta = document.getElementById("list-meta");
  const empty = document.getElementById("list-empty");
  const pager = document.getElementById("list-pager");
  if (!rowsBox || !meta || !pager) return;

  /*
   * 静态页（RevenueListStatic）：两榜的行在构建期就渲染好了，筛选与切榜全在
   * DOM 里做，一个请求都不发。
   *
   * 之前这里是指向 /data/revenue.json 的：那个文件属于会员门禁，匿名 403，
   * 会员要下几 MB；而点「增长榜」要等这一趟请求回来才有任何视觉变化，
   * 看起来就是「点了没反应」。现在切榜只是显隐两个容器。
   */
  const growthBox = document.getElementById("list-rows-growth");
  const staticMode = rowsBox.hasAttribute("data-static-rows");

  /* 首屏快照：清空搜索条件后直接还原，不必再跑一趟接口，也没有闪烁 */
  const snapshot = {
    scale: rowsBox.innerHTML,
    growth: growthBox?.innerHTML ?? "",
  };
  /** 当前 DOM 是否被服务端检索结果替换过 —— 只有这时才需要还原快照 */
  let remoteActive = false;
  /** 这一页属于哪个批次：接口返回别的批次时整页刷新，避免半新半旧 */
  const batchId = rowsBox.dataset.batch || "";
  /** 远程翻页用：静态页的 pageNow 是构建期页码，检索结果的页码由接口给 */
  let inflight: AbortController | null = null;

  const pageSize = Number(pager.dataset.pageSize || 20);
  /* 分页页是 /revenue/page/N，一旦改条件就该回到不带页码的规范地址，
     否则会出现 /revenue/page/2?q=xx 这种「路径说第 2 页、内容却是第 1 页」 */
  const basePath = pager.dataset.basePath || location.pathname;
  /* 静态页上「当前是第几页」由构建期的路径决定，脚本不能默认第 1 页 */
  const pageNow = Math.max(1, Number(pager.dataset.page || 1) || 1);

  /*
   * 控件必须限定在筛选条里。
   *
   * 行模板把判定值挂在行元素上（`data-q` / `data-cat`），跟检索控件的选择器
   * 同名。不限定作用域时，点表格里任意一行都会同时命中 `[data-cat]` 的
   * click 处理器：它把行的分类写进 URL（`replaceState` 改的就是历史里这一页），
   * 于是列表先闪成「没有符合条件的站」，跳到详情页再返回，那个空结果还在，
   * 右上角还多出一个「重置筛选」。
   */
  const filtersBox = document.querySelector<HTMLElement>("[data-revenue-filters]");
  const scope: ParentNode = filtersBox ?? document;
  const search = scope.querySelector<HTMLInputElement>("[data-search]");
  /* 分类 chips 走 FilterGroup：data-filter-btn + data-value，与其余四榜同名 */
  const catBtns = [...scope.querySelectorAll<HTMLAnchorElement>("[data-filter-btn]")];
  const selects = [...scope.querySelectorAll<HTMLSelectElement>("[data-filter]")];
  const boardBtns = [...document.querySelectorAll<HTMLButtonElement>("[data-board]")];
  const resets = [...document.querySelectorAll<HTMLButtonElement>("[data-reset]")];
  const heads = [...document.querySelectorAll<HTMLElement>("[data-head]")];

  let cache: RevenueIndex | null = null;

  async function load(): Promise<RevenueIndex> {
    if (!cache) {
      const res = await fetch(DATA_URL);
      if (!res.ok) throw new Error(`加载榜单数据失败：${res.status}`);
      cache = (await res.json()) as RevenueIndex;
    }
    return cache;
  }

  /** 控件回填：从 URL 反推当前状态，刷新/分享链接后界面与结果一致 */
  function syncControls(p: URLSearchParams): void {
    const s = readState(p);
    if (search) search.value = s.q;
    for (const b of catBtns) b.setAttribute("aria-current", b.dataset.value === s.cat ? "true" : "false");
    for (const sel of selects) {
      const key = sel.dataset.filter as keyof State;
      sel.value = (s[key] as string) || "";
    }
    for (const b of boardBtns) b.setAttribute("aria-selected", b.dataset.board === s.board ? "true" : "false");
  }

  function paintControls(s: State): void {
    for (const b of boardBtns) {
      const on = b.dataset.board === s.board;
      b.className = on ? TAB_ON : TAB_OFF;
      b.setAttribute("aria-selected", on ? "true" : "false");
    }
    for (const b of catBtns) {
      const on = (b.dataset.value || "") === s.cat;
      b.className = chipClass(on);
      b.setAttribute("aria-current", on ? "true" : "false");
    }
    for (const b of resets) {
      const dirty = Boolean(s.q || s.cat || s.tier || s.models || s.pay || s.visits);
      b.classList.toggle("hidden", !dirty);
    }
  }

  /**
   * 表头用 `hidden` 属性切换，不能用 class。
   *
   * `TABLE_HEAD_DESKTOP` 自带 `hidden`（收入榜表头在移动端不出，改走卡片行），
   * 所以 class 里永远有一个 hidden，加/减它分不清「哪一榜」。而站内的
   * `[hidden]{display:none!important}` 只认属性 —— 增长榜那份表头一开始就是
   * 属性 hidden，脚本用 class 去切，永远切不回来，切到增长榜就成了没表头。
   */
  function paintHeads(board: Board): void {
    for (const h of heads) h.hidden = h.dataset.head !== board;
  }

  /**
   * 服务端检索：数据在 R2（私有对象），这里只拿到当前页 20 行。
   *
   * 触发条件只有一个 —— 用户真的填了条件。无筛选时仍然走 renderStatic，
   * 一个请求都不发，所以「打开页面 / 翻静态页 / 切榜」与改造前完全一致。
   */
  async function renderRemote(s: State): Promise<void> {
    paintHeads(s.board);
    paintControls(s);

    /* 结果统一放进 #list-rows：growthBox 是构建期那两份快照的容器，检索态隐藏 */
    rowsBox.hidden = false;
    if (growthBox) growthBox.hidden = true;

    const params = new URLSearchParams(location.search);
    params.delete("page");
    if (s.page > 1) params.set("page", String(s.page));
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
      location.reload();
      return;
    }
    if (!res.ok) {
      meta.textContent =
        res.status === 403 ? "搜索仅对会员开放" : `检索失败（${res.status}），请稍后重试`;
      return;
    }

    const data = (await res.json()) as {
      batchId: string;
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
    const p = new URLSearchParams(location.search);
    const s = readState(p);

    if (staticMode) {
      /* 有筛选才走接口；否则完全是原来的「本地显隐 + 静态分页」 */
      if (hasFilter(s)) await renderRemote(s);
      else renderStatic(s);
      return;
    }

    const data = await load();

    const source = s.board === "growth" ? data.growth : data.scale;
    const filtered = source.filter((r) => matchRow(r, s));

    const total = Math.max(1, Math.ceil(filtered.length / pageSize));
    const page = Math.min(Math.max(1, Number(p.get("page") || 1)), total);
    const slice = filtered.slice((page - 1) * pageSize, page * pageSize);

    paintHeads(s.board);
    paintControls(s);

    rowsBox.innerHTML = slice.map((r) => r.h).join("");
    if (empty) empty.classList.toggle("hidden", slice.length > 0);
    meta.textContent = `共 ${filtered.length} 项 · 第 ${page}/${total} 页`;
    pager.innerHTML = pagerHtml(page, total);
  }

  /**
   * 静态页的本地判定：值来自构建期挂在行上的 data-*（见 lib/row-html.ts），
   * 语义与 matchRow 一一对应 —— 两处口径必须一致，否则同一组条件在
   * 「首屏静态行」和「客户端重渲染」下会筛出不同的结果。
   */
  function rowMatches(el: HTMLElement, s: State): boolean {
    const d = el.dataset;
    if (s.q && !(d.q || "").includes(s.q.toLowerCase())) return false;
    if (s.cat && !(d.cat || "").split("|").includes(s.cat)) return false;
    if (s.tier && d.tier !== s.tier) return false;

    if (s.models) {
      const keys = (d.model || "").split("|").filter(Boolean);
      if (s.models === "none") {
        if (keys.length > 0) return false;
      } else if (!keys.includes(s.models)) return false;
    }

    if (s.pay) {
      if (s.pay === "self-serve" || s.pay === "contact") {
        const want = s.pay === "self-serve" ? "self-serve" : "sales-led";
        if (d.checkout !== want) return false;
      } else if (!(d.pay || "").split("|").includes(s.pay)) return false;
    }

    if (s.visits) {
      const v = Number(d.visits || "");
      if (!Number.isFinite(v) || v < Number(s.visits)) return false;
    }

    return true;
  }

  /** 每行有桌面/移动两段（href 相同），按 href 去重才不会把 20 项数成 40 项 */
  function countVisible(box: HTMLElement): number {
    const seen = new Set<string>();
    for (const el of box.querySelectorAll<HTMLAnchorElement>(".revenue-row:not(.hidden)")) {
      seen.add(el.getAttribute("href") || "");
    }
    return seen.size;
  }

  /** 静态页只有当前页这 20 行，总数只能从构建期挂上的 data-total 读 */
  function staticTotal(board: Board): number {
    const box = board === "growth" ? growthBox : rowsBox;
    const n = Number(box?.dataset.total || "");
    return Number.isFinite(n) ? n : 0;
  }

  function renderStatic(s: State): void {
    /*
     * 从检索态退回静态态：把构建期的 20 行原样贴回去。
     * 不重新请求、不重新渲染，连滚动位置都还在 —— 清空搜索的手感是「瞬间」。
     */
    if (remoteActive) {
      if (rowsBox.innerHTML !== snapshot.scale) rowsBox.innerHTML = snapshot.scale;
      if (growthBox && growthBox.innerHTML !== snapshot.growth) growthBox.innerHTML = snapshot.growth;
      remoteActive = false;
    }

    paintHeads(s.board);
    paintControls(s);

    const box = s.board === "growth" ? growthBox : rowsBox;
    rowsBox.hidden = s.board !== "scale";
    if (growthBox) growthBox.hidden = s.board !== "growth";
    if (!box) return;

    for (const el of box.querySelectorAll<HTMLElement>(".revenue-row")) {
      el.classList.toggle("hidden", !rowMatches(el, s));
    }

    const shown = countVisible(box);
    if (empty) empty.classList.toggle("hidden", shown > 0);

    const total = staticTotal(s.board);
    const pages = Math.max(1, Math.ceil(total / pageSize));

    /*
     * 走到这里的唯一前提是「没有任何筛选条件」（有筛选已在 render() 里分流到
     * renderRemote，由接口按全量数据分页）。所以分页器永远可以给真链接，
     * 不再有「筛选只在当前页生效」这种半残状态。
     */
    const p = new URLSearchParams(location.search);
    p.delete("page");
    const qs = p.toString();

    /*
     * 两榜条数不同（规模 1026 / 增长 682），页数也不同：从规模榜末页切到增长榜
     * 会落在一个不存在的页码上。空表不能读成「没有符合条件的站」。
     */
    if (pageNow > pages) {
      if (empty) empty.classList.add("hidden");
      meta.textContent = `本页超出${s.board === "growth" ? "增长榜" : "规模榜"}范围（共 ${total} 项 · ${pages} 页）`;
      pager.innerHTML = `<nav class="flex items-center justify-center gap-1.5"><a href="${pageHref(basePath, 1, qs)}" class="${btnCls(false)}">回到第 1 页</a></nav>`;
      return;
    }

    meta.textContent = `共 ${total} 项 · 第 ${pageNow}/${pages} 页`;
    pager.innerHTML = pagerLinks(pageNow, pages, basePath, qs);
  }

  /**
   * 静态页的地址就是当前路径（`/revenue/page/3`），不能再拼 basePath：
   * 那样 URL 说第 1 页、内容却还是第 3 页那 20 行。
   */
  function writeUrl(p: URLSearchParams): void {
    /*
     * 有筛选时一律落在 /revenue：/revenue/page/N 是构建期静态页，
     * 它不认识 q/cat/tier 这些参数，带着筛选条件留在 /page/3 会变成一个
     * 「地址说第 3 页、内容是检索第 1 页」的假链接。
     */
    const filtered = staticMode && hasFilter(readState(p));
    const base = filtered ? basePath : staticMode ? location.pathname : basePath;
    history.replaceState(null, "", p.toString() ? `${base}?${p}` : base);
  }

  /** 改条件时回第一页；改页码时保留条件 */
  function setParam(key: string, value: string, resetPage = true): void {
    const p = new URLSearchParams(location.search);
    const isDefault = (key === "board" && value === "scale") || !value;
    if (isDefault) p.delete(key);
    else p.set(key, value);
    if (resetPage) p.delete("page");
    writeUrl(p);
    void render();
  }

  /* ---- 交互绑定 ---- */
  let timer: number | undefined;
  search?.addEventListener("input", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => setParam("q", search.value.trim()), 200);
  });

  catBtns.forEach((b) =>
    b.addEventListener("click", (e) => {
      e.preventDefault();
      setParam("cat", b.dataset.value || "");
    }),
  );

  boardBtns.forEach((b) =>
    b.addEventListener("click", () => setParam("board", b.dataset.board || "scale")),
  );

  selects.forEach((s) =>
    s.addEventListener("change", () => setParam(s.dataset.filter || "", s.value)),
  );

  resets.forEach((b) =>
    b.addEventListener("click", () => {
      const p = new URLSearchParams(location.search);
      for (const k of FILTER_KEYS) p.delete(k);
      p.delete("page");
      writeUrl(p);
      void render();
    }),
  );

  pager.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("a[data-page]");
    if (!a) return;

    /* 无筛选时静态分页器是真链接（换一张 /revenue/page/N），交给浏览器跳 */
    if (staticMode && !hasFilter(readState(new URLSearchParams(location.search)))) return;

    e.preventDefault();
    const p = new URLSearchParams(location.search);
    p.set("page", (a as HTMLElement).dataset.page || "1");
    writeUrl(p);
    void render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  /* ---- 首屏 ---- */
  const params = new URLSearchParams(location.search);
  syncControls(params);
  const dirty =
    FILTER_KEYS.some((k) => params.get(k)) ||
    (Number(params.get("page") || 1) > 1);

  /*
   * 静态页：无筛选时按本页样本跑一次（分页器收敛、`?board=growth` 生效）；
   * 带筛选的分享链接/刷新则直接走接口，把首屏那 20 行换成检索结果。
   */
  if (staticMode) {
    const s = readState(params);
    if (hasFilter(s)) void renderRemote(s);
    else renderStatic(s);
    return;
  }

  /* 默认状态（无参数、规模榜第 1 页）首屏已经是正确内容，不再拉数据重渲染 */
  if (dirty) void render();
}