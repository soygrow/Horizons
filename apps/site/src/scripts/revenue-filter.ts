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
import type { RevenueIndex, RevenueRow } from "../lib/types";

const DATA_URL = "/data/revenue.json";

type Board = "scale" | "growth";

interface State {
  board: Board;
  q: string;
  cat: string;
  tier: string;
  models: string;
  pay: string;
  visits: string;
}

/** 与 lib/revenue-query.ts 的 readQuery 保持同名参数，分享出去的链接不会失效 */
const FILTER_KEYS = ["q", "cat", "tier", "models", "pay", "visits", "board"] as const;

function readState(p: URLSearchParams): State {
  return {
    board: p.get("board") === "growth" ? "growth" : "scale",
    q: (p.get("q") || "").trim(),
    cat: p.get("cat") || "",
    tier: p.get("tier") || "",
    models: p.get("models") || "",
    pay: p.get("pay") || "",
    visits: p.get("visits") || "",
  };
}

function matchVisits(v: number | null, sel: string): boolean {
  if (!sel) return true;
  if (v === null) return false;
  const min = Number(sel);
  return Number.isFinite(min) ? v >= min : true;
}

function matchRow(r: RevenueRow, s: State): boolean {
  if (s.q) {
    const hay = `${r.name} ${r.domain} ${r.desc}`.toLowerCase();
    if (!hay.includes(s.q.toLowerCase())) return false;
  }

  /* category 是多值（逗号拼接后已拆成数组），命中其一即算 */
  if (s.cat && !r.cats.includes(s.cat)) return false;

  if (s.tier && r.tier !== s.tier) return false;

  if (s.models) {
    if (s.models === "none") {
      if (r.modelKeys.length > 0) return false;
    } else if (!r.modelKeys.includes(s.models)) {
      return false;
    }
  }

  if (s.pay) {
    if (s.pay === "self-serve" || s.pay === "contact") {
      const want = s.pay === "self-serve" ? "self-serve" : "sales-led";
      if (r.checkout !== want) return false;
    } else if (!r.pay.includes(s.pay)) {
      return false;
    }
  }

  return matchVisits(r.visits, s.visits);
}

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

const TAB_ON = "rounded-md bg-ink px-3 py-1.5 text-sm text-surface transition";
const TAB_OFF = "rounded-md px-3 py-1.5 text-sm text-ink-secondary transition hover:text-ink";
const PILL_ON = ["bg-primary", "text-white"];
const PILL_OFF = ["border", "border-border", "bg-surface"];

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

  const pageSize = Number(pager.dataset.pageSize || 20);
  /* 分页页是 /revenue/page/N，一旦改条件就该回到不带页码的规范地址，
     否则会出现 /revenue/page/2?q=xx 这种「路径说第 2 页、内容却是第 1 页」 */
  const basePath = pager.dataset.basePath || location.pathname;

  const search = document.querySelector<HTMLInputElement>("[data-q]");
  const catBtns = [...document.querySelectorAll<HTMLButtonElement>("[data-cat]")];
  const boardBtns = [...document.querySelectorAll<HTMLButtonElement>("[data-board]")];
  const selects = [...document.querySelectorAll<HTMLSelectElement>("[data-f]")];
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
    for (const b of catBtns) b.setAttribute("aria-current", b.dataset.cat === s.cat ? "true" : "false");
    for (const sel of selects) {
      const key = sel.dataset.f as keyof State;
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
      const on = (b.dataset.cat || "") === s.cat;
      b.classList.remove(...PILL_ON, ...PILL_OFF);
      b.classList.add(...(on ? PILL_ON : PILL_OFF));
      if (on) b.classList.add("text-white");
      else b.classList.remove("text-white");
      b.setAttribute("aria-current", on ? "true" : "false");
    }
    for (const b of resets) {
      const dirty = Boolean(s.q || s.cat || s.tier || s.models || s.pay || s.visits);
      b.classList.toggle("hidden", !dirty);
    }
  }

  function paintHeads(board: Board): void {
    for (const h of heads) {
      const on = h.dataset.head === board;
      h.classList.toggle("hidden", !on);
      h.classList.toggle("md:grid", on);
    }
  }

  async function render(): Promise<void> {
    const p = new URLSearchParams(location.search);
    const s = readState(p);

    if (staticMode) {
      renderStatic(s);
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

  function renderStatic(s: State): void {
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
    /* 只有当前页这一批行，翻页是另一张静态页；这里的分页器留着只会误导 */
    meta.textContent = `共 ${shown} 项`;
    pager.innerHTML = "";
  }

  /** 改条件时回第一页；改页码时保留条件 */
  function setParam(key: string, value: string, resetPage = true): void {
    const p = new URLSearchParams(location.search);
    const isDefault = (key === "board" && value === "scale") || !value;
    if (isDefault) p.delete(key);
    else p.set(key, value);
    if (resetPage) p.delete("page");
    history.replaceState(null, "", p.toString() ? `${basePath}?${p}` : basePath);
    void render();
  }

  /* ---- 交互绑定 ---- */
  let timer: number | undefined;
  search?.addEventListener("input", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => setParam("q", search.value.trim()), 200);
  });

  catBtns.forEach((b) =>
    b.addEventListener("click", () => setParam("cat", b.dataset.cat || "")),
  );

  boardBtns.forEach((b) =>
    b.addEventListener("click", () => setParam("board", b.dataset.board || "scale")),
  );

  selects.forEach((s) =>
    s.addEventListener("change", () => setParam(s.dataset.f || "", s.value)),
  );

  resets.forEach((b) =>
    b.addEventListener("click", () => {
      const p = new URLSearchParams(location.search);
      for (const k of FILTER_KEYS) p.delete(k);
      p.delete("page");
      history.replaceState(null, "", p.toString() ? `${basePath}?${p}` : basePath);
      void render();
    }),
  );

  pager.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("a[data-page]");
    if (!a) return;
    e.preventDefault();
    const p = new URLSearchParams(location.search);
    p.set("page", (a as HTMLElement).dataset.page || "1");
    history.replaceState(null, "", `${basePath}?${p}`);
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
   * 静态页无论带不带参数都跑一次：分页器要按本页样本收掉，
   * `?board=growth` 这类分享链接也要在首屏就生效。
   */
  if (staticMode) {
    renderStatic(readState(params));
    return;
  }

  /* 默认状态（无参数、规模榜第 1 页）首屏已经是正确内容，不再拉数据重渲染 */
  if (dirty) void render();
}