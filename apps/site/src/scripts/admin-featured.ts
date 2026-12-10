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
import { $, apiGet, esc } from "./admin-shared";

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