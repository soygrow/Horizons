/**
 * 后台「首页精选」。
 *
 * 交互只有三件事：勾选、排序、保存。所有写操作都落在 `site.featured` 这一份配置上，
 * 首页读取的是构建期快照，所以保存后必须重建（约 20 分钟）才生效 —— 页面上要写清楚。
 *
 * 一个不能省的状态：`missing`。精选条目会随榜单重算而下榜，配置里留着它的 key，
 * 首页会跳过它。后台必须把它标红并说明「公开版会少一条」，否则会出现
 * 「我明明配了 8 条，线上只有 6 条」这种查不出原因的问题。
 */
import { $, apiGet, esc, fmtTime } from "./admin-shared";
import { openJobHistory } from "./admin-jobs-history";

type Board = "tools" | "revenue" | "github" | "trends" | "models";

const BOARDS: { key: Board; label: string; keyField: string }[] = [
  { key: "tools", label: "AI 工具榜", keyField: "domain" },
  { key: "revenue", label: "收入信号榜", keyField: "domain" },
  { key: "github", label: "GitHub 榜", keyField: "fullName" },
  { key: "trends", label: "趋势词榜", keyField: "slug" },
  { key: "models", label: "模型榜", keyField: "slug" },
];

interface Candidate {
  key: string;
  rank: number;
  name: string;
  url: string | null;
  score: number | null;
  tier: string | null;
}

interface BoardRule {
  on: boolean;
  items: string[];
}

interface ConfigResponse {
  config: { version: 1; boards: Record<Board, BoardRule> };
  version: string | null;
  savedAt: number | null;
  missing: Partial<Record<Board, string[]>>;
}

interface ItemsResponse {
  board: Board;
  version: string | null;
  total: number;
  items: Candidate[];
}

/** 一次整站重建（deploy-site.yml 的一条 run） */
interface DeployJob {
  id: number;
  status: string;
  event: string;
  /** run-name 渲染出的标题，用来还原触发原因 */
  title: string;
  createdAt: string;
  startedAt: string;
  updatedAt: string;
  url: string;
}

interface JobsResponse {
  /** 没配 Actions 凭据时为 false：本地 / 预览环境没有重建能力 */
  configured?: boolean;
  jobs: DeployJob[];
  /** 最新一次失败时，卡住的 job、步骤，以及那个 job 的日志地址 */
  failure?: { job: string; step: string | null; url?: string } | null;
}

/**
 * 后台「看一眼详情」的跳转目标。
 *
 * 刻意只拼线上公开路径，不加任何 /preview 或后台专用取数接口：
 * 同一个 URL 对谁可见，仍然由站点 Worker 按身份判定 —— 会员看到全量，
 * 非会员看到公开版或锁页。所以后台多这个链接，不会给非会员多开一条路。
 *
 * 反过来，如果这里改成「后台接口直出详情字段」，那道口子的鉴权只要漏一处
 * 就是全量泄露；判断值不值得上首页，看当前身份能看到的版本已经够用。
 */
const DETAIL: Record<Board, (key: string) => string> = {
  tools: (k) => `/tools/${encodeURIComponent(k)}`,
  revenue: (k) => `/revenue/${encodeURIComponent(k)}`,
  // GitHub 的 key 是 owner/repo，斜杠要留成路径分隔，逐段编码
  github: (k) => `/github/${k.split("/").map(encodeURIComponent).join("/")}`,
  trends: (k) => `/trends/${encodeURIComponent(k)}`,
  models: (k) => `/models/${encodeURIComponent(k)}`,
};

let mounted = false;
let state: ConfigResponse | null = null;
let board: Board = "tools";
/** 每个榜的候选缓存：切榜/搜索时按 board 复用，避免反复打接口 */
const candidates: Partial<Record<Board, Candidate[]>> = {};
const totals: Partial<Record<Board, number>> = {};
/**
 * key → 展示信息，渲染「已选」列表时用（候选没加载到的条目退化成只显示 key）。
 *
 * 必须按榜分桶，不能共用一个 Map：工具榜和收入榜的主键都是域名，
 * 共用一个 Map 会让后加载的收入榜名次覆盖工具榜名次 —— 右侧会显示成
 * 另一个榜的 #名次（例如工具榜 #121 被显示成收入榜 #149），
 * 而且「按名次落位」也会插错位置。
 */
const meta: Record<Board, Map<string, Candidate>> = {
  tools: new Map(),
  revenue: new Map(),
  github: new Map(),
  trends: new Map(),
  models: new Map(),
};

/** 当前榜的展示信息表 */
function metaOf(): Map<string, Candidate> {
  return meta[board];
}

function rule(): BoardRule {
  return state!.config.boards[board];
}

function isMissing(key: string): boolean {
  return (state?.missing[board] ?? []).includes(key);
}

function rankOf(key: string): number | null {
  const r = metaOf().get(key)?.rank;
  return typeof r === "number" ? r : null;
}

/** 分数要紧凑，但不能被读成名次 */
function fmtScore(score: number | null): string {
  if (typeof score !== "number" || !Number.isFinite(score)) return "";
  return score.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/** 有未保存的改动：只做提示，不拦离开页面（后台多是开一个页签慢慢配） */
function markDirty(): void {
  $("featured-dirty").classList.remove("hidden");
  $("featured-dirty").classList.add("flex");
}

function clearDirty(): void {
  $("featured-dirty").classList.add("hidden");
  $("featured-dirty").classList.remove("flex");
}

/* --------------------------------- 渲染 ---------------------------------- */

function renderTabs(): void {
  const host = $("featured-board-tabs");
  host.innerHTML = BOARDS.map((b) => {
    const r = state!.config.boards[b.key];
    const n = r.items.length;
    const total = totals[b.key];
    const off = !r.on;
    const active = b.key === board;
    // 有全榜总数时显示「已选/全榜」，没有就只显示已选数
    const badge = total && total > 0 ? `${n}/${total}` : `${n}`;
    return `<button type="button" role="tab" aria-selected="${active}" data-board="${b.key}" class="fx-seg" data-active="${active}">
      <span class="${off ? "line-through opacity-60" : ""}">${esc(b.label)}</span>
      <span class="ml-1.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
        n > 0 ? "bg-primary-soft text-primary" : "bg-surface-2 text-ink-muted"
      }">${badge}</span>
    </button>`;
  }).join("");
  for (const el of host.querySelectorAll<HTMLButtonElement>("[data-board]")) {
    el.onclick = () => {
      board = el.dataset.board as Board;
      // 换榜是换了另一张列表，从头看
      $("featured-candidates").scrollTop = 0;
      renderAll();
    };
  }
  $<HTMLInputElement>("featured-on").checked = rule().on;
}

function renderBanner(): void {
  const host = $("featured-banner");
  const missing = state!.missing[board] ?? [];
  if (missing.length === 0) {
    host.classList.add("hidden");
    host.innerHTML = "";
    return;
  }
  host.classList.remove("hidden");
  host.className =
    "rounded-xl border border-danger/40 bg-danger-soft px-4 py-3 text-xs text-danger";
  host.innerHTML = `<strong>${missing.length} 条精选已不在当前榜单</strong>（可能已下榜或改名）：${missing
    .map((k) => `<code class="mx-0.5 rounded bg-white/60 px-1">${esc(k)}</code>`)
    .join("")}<br />首页会跳过它们。请移除或换成当前榜单里的条目，否则线上会少显示 ${missing.length} 条。`;
}

function renderPoolCount(): void {
  const el = $("featured-pool-count");
  const rows = candidates[board];
  const total = totals[board];
  if (!rows) {
    el.textContent = "加载中…";
    return;
  }
  const q = $<HTMLInputElement>("featured-search").value.trim();
  if (q) {
    el.textContent = `匹配 ${rows.length} 条${total ? ` · 全榜 ${total} 条` : ""}`;
    return;
  }
  // 接口只回前 300 条：总数和已加载数不一致时要说明，否则会以为列表被截断出了 bug
  const shown = rows.length;
  el.textContent =
    total && total > shown
      ? `共 ${total} 条 · 显示前 ${shown} 名（超出用搜索定位）`
      : `共 ${total ?? shown} 条 · 按名次排列`;
}

/**
 * 左卡渲染。570 条的长列表里，点一次「加入」就整表重绘，
 * 如果不管滚动位置，列表会弹回顶部 —— 翻到第 400 名选一条就被打回开头，
 * 等于还是选不到。所以除了切榜/搜索，其余重绘都原地保留 scrollTop。
 */
function renderCandidates(resetScroll = false): void {
  const host = $("featured-candidates");
  const keep = host.scrollTop;
  const rows = candidates[board];

  if (!rows) {
    // 骨架屏而不是「加载中…」：切榜时列表高度不跳
    host.innerHTML = Array.from({ length: 6 })
      .map(
        () => `<div class="flex items-center gap-3 border-b border-border px-4 py-3 last:border-b-0">
          <span class="h-3 w-6 animate-pulse rounded bg-surface-2"></span>
          <span class="min-w-0 flex-1 space-y-1.5">
            <span class="block h-3 w-1/2 animate-pulse rounded bg-surface-2"></span>
            <span class="block h-2.5 w-1/3 animate-pulse rounded bg-surface-2"></span>
          </span>
        </div>`,
      )
      .join("");
    host.scrollTop = 0;
    return;
  }
  if (rows.length === 0) {
    const q = $<HTMLInputElement>("featured-search").value.trim();
    host.innerHTML = `<div class="px-4 py-10 text-center text-xs text-ink-muted">${
      q ? `没有匹配「${esc(q)}」的条目` : "这个榜还没有线上数据"
    }</div>`;
    host.scrollTop = 0;
    return;
  }

  const chosen = new Set(rule().items);
  host.innerHTML = rows
    .map((r) => {
      const on = chosen.has(r.key);
      const score = fmtScore(r.score);
      return `<div class="group flex items-stretch border-b border-border transition last:border-b-0 hover:bg-surface-2/60">
        <button type="button" data-add="${esc(r.key)}" class="flex min-w-0 flex-1 items-center gap-3 px-4 py-2.5 text-left focus-visible:bg-surface-2 focus-visible:outline-none">
          <span class="w-8 shrink-0 text-[11px] font-medium tabular-nums ${r.rank <= 3 ? "text-primary" : "text-ink-muted"}">#${r.rank}</span>
          <span class="min-w-0 flex-1">
            <span class="flex items-center gap-1.5">
              <span class="truncate text-[13px] font-medium ${on ? "text-primary" : "text-ink"}">${esc(r.name)}</span>
              ${on ? `<span class="shrink-0 rounded-full bg-primary-soft px-1.5 py-0.5 text-[10px] font-semibold text-primary">已选</span>` : ""}
            </span>
            <span class="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-ink-muted">
              <span class="truncate">${esc(r.key)}</span>
              ${r.tier ? `<span class="shrink-0 rounded bg-surface-2 px-1 text-[10px]">${esc(r.tier)}</span>` : ""}
              ${score ? `<span class="shrink-0 tabular-nums">· ${score}</span>` : ""}
            </span>
          </span>
          <span class="shrink-0 text-xs text-ink-muted group-hover:text-primary">${on ? "移除" : "+ 加入"}</span>
        </button>
        <a
          href="${DETAIL[board](r.key)}"
          target="_blank"
          rel="noopener noreferrer"
          title="新窗口打开详情页：看到的是当前身份对应的版本（会员看全量，非会员看公开版）"
          class="flex shrink-0 items-center gap-0.5 px-3 text-[11px] text-ink-muted transition hover:text-primary"
        >详情<span aria-hidden="true">↗</span></a>
      </div>`;
    })
    .join("");

  host.scrollTop = resetScroll ? 0 : keep;

  for (const el of host.querySelectorAll<HTMLButtonElement>("[data-add]")) {
    el.onclick = () => toggle(el.dataset.add!);
  }
}

/** 顺序是否已经偏离名次（说明被手动调过） */
function rankOrdered(): boolean {
  const ranks = rule()
    .items.map((k) => rankOf(k))
    .filter((r): r is number => typeof r === "number");
  if (ranks.length < 2) return true;
  for (let i = 1; i < ranks.length; i += 1) if (ranks[i] < ranks[i - 1]) return false;
  return true;
}

function renderSelected(): void {
  const host = $("featured-selected");
  const items = rule().items;
  const total = totals[board] ?? 0;

  $("featured-selected-count").textContent = items.length
    ? `已选 ${items.length} 条${total > 0 ? ` / 全榜 ${total} 条` : ""}`
    : "还没选 · 该榜会回落显示前 10 名";

  const pct = total > 0 ? (items.length / total) * 100 : 0;
  const ratio = $("featured-ratio");
  ratio.textContent = total > 0 && items.length > 0 ? `占全榜 ${pct.toFixed(1)}%` : "";
  ratio.className =
    pct > 50 ? "text-[11px] font-medium text-warning" : "text-[11px] font-medium text-ink-muted";

  // 手动调过顺序时给一个「自定义」标记和一个复位出口
  const custom = items.length > 1 && !rankOrdered();
  $("featured-custom-badge").classList.toggle("hidden", !custom);
  $<HTMLButtonElement>("featured-rank-sort").disabled = items.length < 2;

  if (items.length === 0) {
    host.innerHTML = `<div class="flex min-h-[18rem] flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      <span class="flex h-9 w-9 items-center justify-center rounded-full bg-surface-2 text-sm text-ink-muted">☆</span>
      <p class="text-xs font-medium text-ink">还没选条目</p>
      <p class="max-w-[18rem] text-[11px] leading-relaxed text-ink-muted">不选时该榜回落显示前 10 名。也可以直接按当前排名填入前 10，再逐条替换。</p>
      <button id="featured-fill-top" type="button" class="mt-1 rounded-lg border border-border px-3 py-1.5 text-[11px] font-medium text-ink-secondary transition hover:border-border-strong hover:text-ink">按排名填入前 10</button>
    </div>`;
    $("featured-fill-top").onclick = () => fillTop(10);
    return;
  }

  host.innerHTML = items
    .map((key, i) => {
      const m = metaOf().get(key);
      const gone = isMissing(key);
      const rank = rankOf(key);
      return `<div draggable="true" data-row="${esc(key)}" data-index="${i}" class="group flex items-center gap-2 border-b border-border px-3 py-2.5 transition last:border-b-0 hover:bg-surface-2/50 ${
        gone ? "bg-danger-soft/40" : ""
      }">
        <span class="cursor-grab select-none text-ink-muted opacity-40 transition group-hover:opacity-100" title="拖动排序" aria-hidden="true">≡</span>
        <span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-surface-2 text-[11px] font-semibold tabular-nums text-ink-secondary">${i + 1}</span>
        <span class="min-w-0 flex-1">
          <span class="flex items-center gap-1.5">
            <span class="truncate text-[13px] font-medium text-ink">${esc(m?.name ?? key)}</span>
            ${rank !== null ? `<span class="shrink-0 rounded bg-surface-2 px-1 text-[10px] tabular-nums text-ink-muted" title="当前榜名次">#${rank}</span>` : ""}
            ${gone ? `<span class="shrink-0 rounded-full bg-danger px-1.5 py-0.5 text-[10px] font-semibold text-white">已下榜</span>` : ""}
          </span>
          <span class="block truncate text-[11px] ${gone ? "text-danger" : "text-ink-muted"}">${esc(key)}</span>
        </span>
        <span class="flex shrink-0 items-center gap-0.5">
          <a
            href="${DETAIL[board](key)}"
            target="_blank"
            rel="noopener noreferrer"
            title="新窗口打开详情页：看到的是当前身份对应的版本（会员看全量，非会员看公开版）"
            class="rounded px-1.5 py-1 text-[11px] text-ink-muted transition hover:bg-surface-2 hover:text-primary"
          >详情<span aria-hidden="true">↗</span></a>
          <button type="button" data-move="up" class="rounded px-1.5 py-1 text-xs text-ink-muted transition hover:bg-surface-2 hover:text-ink disabled:opacity-30" title="上移" ${
            i === 0 ? "disabled" : ""
          }>↑</button>
          <button type="button" data-move="down" class="rounded px-1.5 py-1 text-xs text-ink-muted transition hover:bg-surface-2 hover:text-ink disabled:opacity-30" title="下移" ${
            i === items.length - 1 ? "disabled" : ""
          }>↓</button>
          <button type="button" data-remove class="rounded px-1.5 py-1 text-xs text-ink-muted transition hover:bg-danger-soft hover:text-danger" title="移除">✕</button>
        </span>
      </div>`;
    })
    .join("");

  for (const el of host.querySelectorAll<HTMLElement>("[data-row]")) {
    const key = el.dataset.row!;
    el.querySelector<HTMLButtonElement>("[data-remove]")!.onclick = (e) => {
      e.stopPropagation();
      remove(key);
    };
    el.querySelector<HTMLButtonElement>('[data-move="up"]')!.onclick = () => move(key, -1);
    el.querySelector<HTMLButtonElement>('[data-move="down"]')!.onclick = () => move(key, 1);

    el.ondragstart = (e) => {
      e.dataTransfer?.setData("text/plain", key);
      el.classList.add("opacity-40");
    };
    el.ondragend = () => el.classList.remove("opacity-40");
    el.ondragover = (e) => {
      e.preventDefault();
      el.classList.add("border-t-2", "border-t-primary");
    };
    el.ondragleave = () => el.classList.remove("border-t-2", "border-t-primary");
    el.ondrop = (e) => {
      e.preventDefault();
      el.classList.remove("border-t-2", "border-t-primary");
      const from = e.dataTransfer?.getData("text/plain");
      if (from) reorder(from, key);
    };
  }
}

function renderAll(): void {
  renderTabs();
  renderBanner();
  renderSelected();
  renderPoolCount();
  renderCandidates();
  if (!candidates[board]) void ensureCandidates(board);
}

/* -------------------------------- 操作 ---------------------------------- */

/**
 * 加入时按名次落位，而不是无条件追加到末尾 —— 这是「右侧默认就是排名顺序」的实现。
 * 已经手动排过序的榜，新条目也只插到它该在的名次位置，不打乱其余相对顺序。
 * 候选还没加载到（没有 rank）时退回追加，避免静默丢条目。
 */
function insertByRank(key: string): void {
  const items = rule().items;
  const rank = rankOf(key);
  if (rank === null) {
    items.push(key);
    return;
  }
  let at = items.length;
  for (let i = 0; i < items.length; i += 1) {
    const r = rankOf(items[i]);
    if (r !== null && r > rank) {
      at = i;
      break;
    }
  }
  items.splice(at, 0, key);
}

function toggle(key: string): void {
  const items = rule().items;
  const i = items.indexOf(key);
  if (i >= 0) items.splice(i, 1);
  else insertByRank(key);
  markDirty();
  renderAll();
}

function remove(key: string): void {
  const items = rule().items;
  const i = items.indexOf(key);
  if (i >= 0) items.splice(i, 1);
  markDirty();
  renderAll();
}

function move(key: string, delta: number): void {
  const items = rule().items;
  const i = items.indexOf(key);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= items.length) return;
  [items[i], items[j]] = [items[j], items[i]];
  markDirty();
  renderAll();
}

function reorder(from: string, to: string): void {
  const items = rule().items;
  const i = items.indexOf(from);
  const j = items.indexOf(to);
  if (i < 0 || j < 0 || i === j) return;
  items.splice(i, 1);
  items.splice(j, 0, from);
  markDirty();
  renderAll();
}

/** 手动调乱之后的复位键：按当前榜名次重排；已下榜的条目（没有名次）排最后，不丢 */
function reorderByRank(): void {
  rule().items.sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra === null && rb === null) return 0;
    if (ra === null) return 1;
    if (rb === null) return -1;
    return ra - rb;
  });
  markDirty();
  renderAll();
}

/** 空态里的快捷入口：把左侧当前列表的前 N 名直接填进去（覆盖已有选择） */
function fillTop(n: number): void {
  const rows = candidates[board];
  if (!rows || rows.length === 0) return;
  rule().items = rows.slice(0, n).map((r) => r.key);
  markDirty();
  renderAll();
}

async function ensureCandidates(
  target: Board,
  q = "",
  opts: { prefetch?: boolean } = {},
): Promise<void> {
  const query = q ? `&q=${encodeURIComponent(q)}` : "";
  try {
    const res = await apiGet<ItemsResponse>(`/featured/items?board=${target}${query}`);
    for (const item of res.items) meta[target].set(item.key, item);
    // 搜索命中的数量不能当成「全榜总数」，否则右侧占比会算错
    if (!q) totals[target] = res.total;

    if (opts.prefetch) {
      // 预取只补名字与名次，不覆盖用户此刻正在看（甚至正在搜索）的那份列表
      if (target === board && !candidates[target]) {
        candidates[target] = res.items;
        renderCandidates();
      }
    } else {
      candidates[target] = res.items;
      // 搜索结果是另一份列表，从顶部看起
      if (target === board) renderCandidates(true);
    }

    if (target === board) {
      renderTabs();
      renderPoolCount();
    }
    // 预取回来的名次会让「默认按排名落位」变准，右侧要跟着刷新
    renderSelected();
  } catch (err) {
    if (target !== board) return;
    $("featured-candidates").innerHTML = `<div class="px-4 py-6 text-xs text-danger">加载失败：${esc(
      (err as Error).message,
    )}</div>`;
  }
}

function setMsg(text: string, tone: "ok" | "warn" | "error" | "muted" = "muted"): void {
  const el = $("featured-msg");
  el.textContent = text;
  el.className =
    {
      ok: "text-xs font-medium text-success",
      warn: "text-xs font-medium text-warning",
      error: "text-xs font-medium text-danger",
      muted: "text-xs text-ink-muted",
    }[tone] ?? "text-xs text-ink-muted";
}

async function save(): Promise<void> {
  const btn = $<HTMLButtonElement>("featured-save");
  btn.disabled = true;
  setMsg("保存中…");

  try {
    const res = await fetch("/api/admin/featured/config", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-requested-with": "horizons-admin" },
      body: JSON.stringify(state!.config),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      deploying?: boolean;
      error?: string;
      message?: string;
      unknown?: Partial<Record<Board, string[]>>;
    };

    if (!res.ok) {
      if (body.error === "unknown_items") {
        // 把后端判定为「已下榜」的 key 直接并进 missing，让行变红
        state!.missing = { ...state!.missing, ...(body.unknown ?? {}) };
        renderBanner();
        renderSelected();
        setMsg("保存失败：有条目已不在当前榜单，请先移除标红的条目", "error");
        return;
      }
      setMsg(`保存失败：${body.message ?? body.error ?? res.status}`, "error");
      return;
    }

    state!.savedAt = Date.now();
    clearDirty();
    setMsg(
      body.deploying
        ? "已保存，正在重建整站（约 20 分钟生效）"
        : "已保存。当前环境没有重建凭据，需要手动触发部署才会生效",
      body.deploying ? "ok" : "warn",
    );
    renderStatus();

    // 点完立刻进入「等新记录」：dispatch 到 GitHub 建 run 有秒级延迟，
    // 这一刻刷新拿到的还是上一次，靠轮询等新的那次冒出来
    if (body.deploying) {
      awaitingSince = Date.now();
      $("featured-jobs-meta").textContent = "已提交重建，等待新记录…";
      void loadJobs();
    }
  } catch (err) {
    setMsg(`保存失败：${(err as Error).message}`, "error");
  } finally {
    btn.disabled = false;
  }
}

function renderStatus(): void {
  const parts: string[] = [];
  if (state?.version) parts.push(`线上版本 ${state.version}`);
  if (state?.savedAt) {
    parts.push(`上次保存 ${new Date(state.savedAt).toLocaleString("zh-CN")}`);
  }
  $("featured-status").textContent = parts.join(" · ") || "尚未保存过配置";
}

/* ------------------------------- 重建记录 ------------------------------- */

const JOB_ROWS = 5;
/** 有任务在跑时的轮询间隔；整站构建约 20 分钟，打太密只会把 GitHub 接口刷到限流 */
const JOB_POLL_MS = 12_000;
/** 保存后最多等这么久新记录出现：再晚就不是「延迟」，是压根没触发 */
const AWAIT_MS = 180_000;

let jobsTimer: number | undefined;
/**
 * 「已提交重建，但新的一次 run 还没出现在列表里」。
 *
 * dispatch 只是把请求交给 GitHub，run 的创建有秒级延迟（deploy.ts 里也是靠
 * 对比前后两次最新 run 才拿到 id）。保存成功立刻刷新，看到的往往还是上一次 ——
 * 那会让人以为没触发。所以记下保存时刻，等出现更晚的 run 再停。
 */
let awaitingSince: number | null = null;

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

function isLive(job: DeployJob): boolean {
  return job.status === "queued" || job.status === "running";
}

/**
 * 这次重建是谁触发的。
 *
 * 优先用 run-name 渲染出的标题（后台触发时带着原因，如「重建整站 · 更新首页精选」），
 * 退回事件类型。历史 run 没有 run-name，标题是默认的 "Deploy Site"，不给人看那个。
 */
function jobLabel(job: DeployJob): string {
  if (job.title && job.title !== "Deploy Site") return job.title;
  switch (job.event) {
    case "workflow_dispatch":
      return "后台触发的重建";
    case "push":
      return "代码推送";
    case "schedule":
      return "定时重建";
    default:
      return job.event || "重建";
  }
}

/** 用时：运行中的随轮询往前走，结束后定格 */
function jobElapsed(job: DeployJob): string {
  const start = Date.parse(job.startedAt || job.createdAt);
  if (!Number.isFinite(start)) return "—";
  const end = isLive(job) ? Date.now() : Date.parse(job.updatedAt);
  const secs = ((Number.isFinite(end) ? end : Date.now()) - start) / 1000;
  if (!Number.isFinite(secs) || secs < 0) return "—";
  if (secs < 60) return `${Math.max(1, Math.round(secs))} 秒`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} 分`;
  const h = Math.floor(mins / 60);
  return mins % 60 ? `${h} 时 ${mins % 60} 分` : `${h} 时`;
}

/** 一行重建记录：卡片与「查看更多」弹框共用，避免两边文案走偏 */
function jobRowHtml(job: DeployJob): string {
  const badge = jobBadge(job.status);
  return `<div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2.5 text-xs last:border-b-0">
      <span class="min-w-0 flex-1 truncate font-medium text-ink">${esc(jobLabel(job))}</span>
      <span class="shrink-0 whitespace-nowrap text-ink-muted">${esc(
        fmtTime(job.startedAt || job.createdAt),
      )} 起 · ${isLive(job) ? "已 " : "用时 "}${esc(jobElapsed(job))}</span>
      <span class="shrink-0 rounded-full px-2 py-0.5 font-semibold ${badge.cls}">${badge.label}</span>
      <span class="w-10 shrink-0 text-right"><a href="${esc(job.url)}" target="_blank" rel="noopener" class="text-primary hover:underline">日志</a></span>
    </div>`;
}

function renderJobs(res: JobsResponse): void {
  const box = $("featured-jobs");
  const meta = $("featured-jobs-meta");
  const failBox = $("featured-jobs-failure");
  const jobs = res.jobs ?? [];

  const live = jobs.filter(isLive).length;
  meta.textContent =
    awaitingSince !== null
      ? "已提交重建，等待新记录…"
      : live
        ? `最近 ${JOB_ROWS} 次 · 运行中 ${live}`
        : `最近 ${JOB_ROWS} 次`;

  // 失败原因单独一行：整站构建几十个步骤，只写「失败」还得点进日志里翻
  const fail = res.failure;
  if (fail) {
    failBox.hidden = false;
    const link = fail.url
      ? `<a href="${esc(fail.url)}" target="_blank" rel="noopener" class="ml-1 text-primary hover:underline">看那一步的日志</a>`
      : "";
    failBox.innerHTML = `<p class="px-4 py-2.5 text-xs text-danger">最近一次失败在「${esc(fail.job)}${
      fail.step ? ` · ${esc(fail.step)}` : ""
    }」，整站构建有几十个步骤，别从头翻。${link}</p>`;
  } else {
    failBox.hidden = true;
    failBox.innerHTML = "";
  }

  if (jobs.length === 0) {
    box.innerHTML = `<p class="px-4 py-4 text-xs text-ink-muted">还没有重建记录。点「保存并重建」或推送代码后这里会出现。</p>`;
    return;
  }

  box.innerHTML = jobs.map((job) => jobRowHtml(job)).join("");
}

async function loadJobs(): Promise<void> {
  const box = $("featured-jobs");
  let jobs: DeployJob[] = [];

  try {
    const res = await apiGet<JobsResponse>(`/featured/jobs?limit=${JOB_ROWS}`);

    if (res.configured === false) {
      $("featured-jobs-meta").textContent = "未启用";
      box.innerHTML = `<p class="px-4 py-4 text-xs text-ink-muted">当前环境没有 Actions 凭据（本地 / 预览），保存后需要手动触发 deploy-site.yml 才会生效。</p>`;
      return;
    }

    // 新的一次 run 出现了（给 60 秒时钟容差），或等够久仍没出现，都停止「等待」
    if (awaitingSince !== null) {
      const latest = Date.parse(res.jobs?.[0]?.createdAt ?? "");
      if (Number.isFinite(latest) && latest >= awaitingSince - 60_000) awaitingSince = null;
      else if (Date.now() - awaitingSince > AWAIT_MS) awaitingSince = null;
    }

    renderJobs(res);
    jobs = res.jobs ?? [];
  } catch (err) {
    // 出错不轮询：否则每 12 秒往页面上刷一次红字
    box.innerHTML = `<p class="px-4 py-4 text-xs text-danger">重建记录读取失败：${esc(
      (err as Error).message,
    )}</p>`;
    return;
  }

  pollJobs(jobs);
}

function pollJobs(jobs: DeployJob[]): void {
  if (jobsTimer !== undefined) window.clearTimeout(jobsTimer);
  const active = awaitingSince !== null || jobs.some(isLive);
  if (!active) return;
  jobsTimer = window.setTimeout(() => void loadJobs(), JOB_POLL_MS);
}

/* --------------------------------- 挂载 ---------------------------------- */

export function mountAdminFeatured(): void {
  if (mounted) return;
  mounted = true;

  const search = $<HTMLInputElement>("featured-search");
  let timer: ReturnType<typeof setTimeout> | undefined;
  search.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      void ensureCandidates(board, search.value.trim());
    }, 300);
  };

  $<HTMLInputElement>("featured-on").onchange = (e) => {
    rule().on = (e.target as HTMLInputElement).checked;
    markDirty();
    renderTabs();
  };

  $("featured-rank-sort").onclick = () => reorderByRank();
  $("featured-save").onclick = () => void save();
  $("featured-jobs-refresh").onclick = () => void loadJobs();

  /* 卡片只留最近 5 次，翻历史走弹框：每页 15 条，和卡片共用 jobRowHtml */
  $("featured-jobs-more").onclick = () => {
    openJobHistory<DeployJob>({
      title: "重建记录",
      load: async (page, pageSize) => {
        const r = await apiGet<{ jobs: DeployJob[]; total?: number }>(
          `/featured/jobs?page=${page}&pageSize=${pageSize}`,
        );
        return { items: r.jobs ?? [], total: r.total ?? 0 };
      },
      row: (job) => jobRowHtml(job),
      empty: "还没有重建记录。保存精选、发布都会触发一次整站重建。",
    });
  };

  // 运行记录独立加载：配置读失败也不该让这块跟着空白
  void loadJobs();

  void (async () => {
    try {
      state = await apiGet<ConfigResponse>("/featured/config");
      renderStatus();
      renderAll();
      // 预取其余榜单：右侧才能显示名字与名次，加入时也才能按排名落位
      // （当前榜已由 renderAll 拉过，不重复请求）
      for (const b of BOARDS) {
        if (b.key !== board) void ensureCandidates(b.key, "", { prefetch: true });
      }
    } catch (err) {
      $("featured-candidates").innerHTML = `<div class="px-4 py-6 text-xs text-danger">加载失败：${esc(
        (err as Error).message,
      )}</div>`;
    }
  })();
}