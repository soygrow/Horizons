/**
 * 收入榜的客户端交互：tab 切换、筛选、分页。
 *
 * 为什么不用服务端筛选：榜单每期只有三百行左右，全量渲染后只做
 * display 切换是毫秒级的；而服务端筛选要为每种组合维护 URL 与查询，
 * 还会让「点一下筛选」变成一次往返。这里把复杂度留在客户端，代价很小。
 *
 * 一个站会渲染两份行（桌面 grid + 移动卡片），两者 data-* 完全一致，
 * 所以按 domain 判定可见性，再统一作用到两份节点上，避免分页错位。
 */

const PAGE_SIZE = 50;

interface State {
  tab: "scale" | "growth";
  q: string;
  cat: string;
  tier: string;
  models: string;
  pay: string;
  visits: number;
  page: number;
}

/** 搜索框直接复用站内 SearchInput，它的输入用 data-search 标记，这里两种都认 */
const SEARCH_SELECTOR = '[data-filter="q"], [data-search]';

function readState(root: HTMLElement): State {
  const get = (k: string) => (root.querySelector<HTMLSelectElement | HTMLInputElement>(`[data-filter="${k}"]`)?.value ?? "").trim();
  const q = root.querySelector<HTMLInputElement>(SEARCH_SELECTOR)?.value ?? "";
  return {
    tab: (root.dataset.activeTab as State["tab"]) ?? "scale",
    q: q.trim().toLowerCase(),
    cat: get("cat"),
    tier: get("tier"),
    models: get("models"),
    pay: get("pay"),
    visits: Number(get("visits") || 0) || 0,
    page: 1,
  };
}

function matchRow(el: HTMLElement, s: State): boolean {
  if (s.q && !(el.dataset.name ?? "").includes(s.q)) return false;
  // 多值一律用「|」分隔：分类名本身带空格（AI Chat / Data & Analytics），
  // 用空格当分隔符会把一个分类拆成两个词，筛选直接筛不出东西。
  if (s.cat && !(el.dataset.cat ?? "").split("|").includes(s.cat)) return false;
  if (s.tier && el.dataset.tier !== s.tier) return false;

  // 「无付费入口」是 models 为空的那批站：筛选值用 none 表达，避免和「没有该筛选」混淆
  if (s.models === "none") {
    if ((el.dataset.models ?? "").trim() !== "") return false;
  } else if (s.models && !(el.dataset.models ?? "").split("|").includes(s.models)) {
    return false;
  }

  if (s.pay) {
    // 一个站可能同时挂 Stripe 和 Paddle，data-pay 是空格分隔的多值；
    // 直接等值比较会让「筛选 Stripe」漏掉这类站，所以按 token 匹配。
    if (!(el.dataset.pay ?? "").split("|").includes(s.pay)) return false;
  }

  if (s.visits > 0 && Number(el.dataset.visits ?? 0) < s.visits) return false;
  return true;
}

export function initRevenueBoard() {
  const root = document.querySelector<HTMLElement>("[data-revenue-board]");
  if (!root) return;

  const panels = Array.from(root.querySelectorAll<HTMLElement>("[data-panel]"));
  const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-tab]"));
  const pager = root.querySelector<HTMLElement>("[data-pager]");
  const empty = root.querySelector<HTMLElement>("[data-empty]");
  const hint = root.querySelector<HTMLElement>("[data-total-hint]");
  const reset = root.querySelector<HTMLButtonElement>("[data-filter-reset]");

  let state = readState(root);

  const panelOf = (tab: State["tab"]) => panels.find((p) => p.dataset.panel === tab) ?? null;

  function setTab(tab: State["tab"], push = true) {
    state.tab = tab;
    state.page = 1;
    root!.dataset.activeTab = tab;
    for (const t of tabs) {
      const active = t.dataset.tab === tab;
      t.setAttribute("aria-selected", String(active));
      t.classList.toggle("border-primary", active);
      t.classList.toggle("text-ink", active);
      t.classList.toggle("font-semibold", active);
      t.classList.toggle("border-transparent", !active);
      t.classList.toggle("text-ink-muted", !active);
      t.classList.toggle("font-medium", !active);
    }
    for (const p of panels) p.classList.toggle("hidden", p.dataset.panel !== tab);
    if (push) history.replaceState(null, "", tab === "growth" ? "#growth" : location.pathname + location.search);
    render();
  }

  function render() {
    const panel = panelOf(state.tab);
    if (!panel) return;

    const rows = Array.from(panel.querySelectorAll<HTMLElement>(".revenue-row"));

    // 按 domain 归并：同一站的桌面行与移动行共用一次判定
    const order: string[] = [];
    const visible = new Set<string>();
    for (const el of rows) {
      const d = el.dataset.domain ?? "";
      if (!d) continue;
      if (!order.includes(d)) order.push(d);
      if (matchRow(el, state)) visible.add(d);
    }

    const list = order.filter((d) => visible.has(d));
    const pageCount = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (state.page > pageCount) state.page = pageCount;
    const start = (state.page - 1) * PAGE_SIZE;
    const pageSet = new Set(list.slice(start, start + PAGE_SIZE));

    for (const el of rows) {
      const d = el.dataset.domain ?? "";
      el.style.display = pageSet.has(d) ? "" : "none";
    }

    empty?.toggleAttribute("hidden", list.length > 0);
    if (hint) hint.textContent = list.length > 0 ? `共 ${list.length} 个站` : "";

    renderPager(pager, state.page, pageCount, (p) => {
      state.page = p;
      render();
      root!.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  // tab
  for (const t of tabs) {
    t.addEventListener("click", () => setTab((t.dataset.tab as State["tab"]) ?? "scale"));
  }

  // 筛选：输入防抖，选择器即时
  let timer: number | undefined;
  root.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-filter]").forEach((el) => {
    const handler = () => {
      const next = readState(root!);
      state = { ...next, tab: state.tab, page: 1 };
      render();
    };
    if (el instanceof HTMLInputElement) {
      el.addEventListener("input", () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(handler, 160);
      });
    } else {
      el.addEventListener("change", handler);
    }
  });

  reset?.addEventListener("click", () => {
    root.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-filter], [data-search]").forEach((el) => {
      el.value = "";
    });
    state = { ...readState(root!), tab: state.tab, page: 1 };
    render();
  });

  // 直接带 #growth 进来时打开增长榜
  if (location.hash === "#growth") setTab("growth", false);

  render();
}

/**
 * 页码窗口：总页数不多时全列；多了就用 1 … 4 5 6 … N，
 * 避免三十个按钮把手机屏挤满。
 */
function renderPager(
  pager: HTMLElement | null,
  page: number,
  pageCount: number,
  go: (p: number) => void,
) {
  if (!pager) return;
  pager.innerHTML = "";
  if (pageCount <= 1) return;

  const btn = (label: string, target: number, opts: { active?: boolean; disabled?: boolean } = {}) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.disabled = !!opts.disabled;
    b.className = [
      "min-w-8 rounded-md px-2.5 py-1.5 text-sm tabular-nums transition",
      opts.active
        ? "bg-primary font-semibold text-white"
        : "text-ink-secondary hover:bg-surface-2 disabled:opacity-40 disabled:hover:bg-transparent",
    ].join(" ");
    if (!opts.disabled && !opts.active) b.addEventListener("click", () => go(target));
    pager.appendChild(b);
  };

  btn("上一页", page - 1, { disabled: page === 1 });

  const window = 1;
  const pages: (number | "…")[] = [];
  for (let p = 1; p <= pageCount; p++) {
    if (p === 1 || p === pageCount || Math.abs(p - page) <= window) pages.push(p);
    else if (pages[pages.length - 1] !== "…") pages.push("…");
  }

  for (const p of pages) {
    if (p === "…") {
      const span = document.createElement("span");
      span.textContent = "…";
      span.className = "px-1 text-sm text-ink-muted";
      pager.appendChild(span);
    } else {
      btn(String(p), p, { active: p === page });
    }
  }

  btn("下一页", page + 1, { disabled: page === pageCount });
}