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

let mounted = false;
let state: ConfigResponse | null = null;
let board: Board = "tools";
/** 每个榜的候选缓存：切榜/搜索时按 board 复用，避免反复打接口 */
const candidates: Partial<Record<Board, Candidate[]>> = {};
const totals: Partial<Record<Board, number>> = {};
/** key → 展示信息，渲染「已选」列表时用（候选没加载到的条目退化成只显示 key） */
const meta = new Map<string, Candidate>();

function rule(): BoardRule {
  return state!.config.boards[board];
}

function isMissing(key: string): boolean {
  return (state?.missing[board] ?? []).includes(key);
}

/* --------------------------------- 渲染 ---------------------------------- */

function renderTabs(): void {
  const host = $("featured-board-tabs");
  host.innerHTML = BOARDS.map((b) => {
    const n = state!.config.boards[b.key].items.length;
    const off = !state!.config.boards[b.key].on;
    const active = b.key === board;
    return `<button type="button" data-board="${b.key}" class="admin-tab" data-active="${
      active ? "true" : "false"
    }">${esc(b.label)}<span class="ml-1.5 text-[11px] ${off ? "text-ink-muted line-through" : "text-ink-muted"}">${n}</span></button>`;
  }).join("");
  for (const el of host.querySelectorAll<HTMLButtonElement>("[data-board]")) {
    el.onclick = () => {
      board = el.dataset.board as Board;
      renderAll();
    };
  }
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

function renderCandidates(): void {
  const host = $("featured-candidates");
  const rows = candidates[board];
  if (!rows) {
    host.innerHTML = `<div class="px-4 py-6 text-xs text-ink-muted">加载中…</div>`;
    return;
  }
  if (rows.length === 0) {
    host.innerHTML = `<div class="px-4 py-6 text-xs text-ink-muted">没有匹配的条目</div>`;
    return;
  }
  const chosen = new Set(rule().items);
  host.innerHTML = rows
    .map((r) => {
      const on = chosen.has(r.key);
      return `<button type="button" data-add="${esc(r.key)}" class="flex w-full items-center gap-3 border-b border-border px-4 py-2 text-left transition last:border-b-0 hover:bg-surface-2/60">
        <span class="w-12 shrink-0 text-xs tabular-nums text-ink-muted">#${r.rank}</span>
        <span class="min-w-0 flex-1">
          <span class="block truncate text-[13px] font-medium ${on ? "text-primary" : "text-ink"}">${esc(r.name)}</span>
          <span class="block truncate text-[11px] text-ink-muted">${esc(r.key)}${r.tier ? ` · ${esc(r.tier)}` : ""}</span>
        </span>
        <span class="shrink-0 text-xs ${on ? "text-primary" : "text-ink-muted"}">${on ? "✓ 已选" : "+ 加入"}</span>
      </button>`;
    })
    .join("");

  for (const el of host.querySelectorAll<HTMLButtonElement>("[data-add]")) {
    el.onclick = () => toggle(el.dataset.add!);
  }
}

function renderSelected(): void {
  const host = $("featured-selected");
  const items = rule().items;
  const total = totals[board] ?? 0;

  $("featured-selected-count").textContent = items.length
    ? `已选 ${items.length} 条${total > 0 ? ` / 全榜 ${total} 条` : ""}`
    : "还没选任何条目（该榜会回落显示前 10 名）";

  const pct = total > 0 ? (items.length / total) * 100 : 0;
  $("featured-ratio").textContent =
    total > 0 && items.length > 0 ? `${pct.toFixed(1)}%` : "";
  $("featured-ratio").className =
    pct > 50
      ? "text-xs font-medium text-warning"
      : "text-xs font-medium text-ink-muted";

  if (items.length === 0) {
    host.innerHTML = `<div class="px-4 py-6 text-xs text-ink-muted">从左侧勾选条目，顺序即首页顺序</div>`;
    return;
  }

  host.innerHTML = items
    .map((key, i) => {
      const m = meta.get(key);
      const gone = isMissing(key);
      return `<div draggable="true" data-row="${esc(key)}" data-index="${i}" class="flex items-center gap-2 border-b border-border px-3 py-2 last:border-b-0 ${
        gone ? "bg-danger-soft/50" : ""
      }">
        <span class="cursor-grab select-none text-xs text-ink-muted" title="拖动排序">≡</span>
        <span class="w-5 shrink-0 text-xs tabular-nums text-ink-muted">${i + 1}</span>
        <span class="min-w-0 flex-1">
          <span class="block truncate text-[13px] font-medium text-ink">${esc(m?.name ?? key)}</span>
          <span class="block truncate text-[11px] ${gone ? "text-danger" : "text-ink-muted"}">${esc(key)}${
            m ? ` · #${m.rank}` : ""
          }${gone ? " · 已下榜" : ""}</span>
        </span>
        <span class="flex shrink-0 items-center gap-1">
          <button type="button" data-move="up" class="rounded px-1.5 py-0.5 text-xs text-ink-muted hover:bg-surface-2" title="上移">↑</button>
          <button type="button" data-move="down" class="rounded px-1.5 py-0.5 text-xs text-ink-muted hover:bg-surface-2" title="下移">↓</button>
          <button type="button" data-remove class="rounded px-1.5 py-0.5 text-xs text-danger hover:bg-danger-soft" title="移除">✕</button>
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

function renderOn(): void {
  const box = $<HTMLInputElement>("featured-on");
  box.checked = rule().on;
}

function renderAll(): void {
  renderTabs();
  renderBanner();
  renderOn();
  renderSelected();
  renderCandidates();
  if (!candidates[board]) void ensureCandidates(board);
}

/* -------------------------------- 操作 ---------------------------------- */

function toggle(key: string): void {
  const items = rule().items;
  const i = items.indexOf(key);
  if (i >= 0) items.splice(i, 1);
  else items.push(key);
  renderAll();
}

function remove(key: string): void {
  const items = rule().items;
  const i = items.indexOf(key);
  if (i >= 0) items.splice(i, 1);
  renderAll();
}

function move(key: string, delta: number): void {
  const items = rule().items;
  const i = items.indexOf(key);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= items.length) return;
  [items[i], items[j]] = [items[j], items[i]];
  renderAll();
}

function reorder(from: string, to: string): void {
  const items = rule().items;
  const i = items.indexOf(from);
  const j = items.indexOf(to);
  if (i < 0 || j < 0 || i === j) return;
  items.splice(i, 1);
  items.splice(j, 0, from);
  renderAll();
}

async function ensureCandidates(target: Board, q = ""): Promise<void> {
  const query = q ? `&q=${encodeURIComponent(q)}` : "";
  try {
    const res = await apiGet<ItemsResponse>(`/featured/items?board=${target}${query}`);
    candidates[target] = res.items;
    totals[target] = res.total;
    for (const item of res.items) meta.set(item.key, item);
    if (target === board) renderCandidates();
    renderSelected();
  } catch (err) {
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
    renderTabs();
  };

  $("featured-save").onclick = () => void save();

  void (async () => {
    try {
      state = await apiGet<ConfigResponse>("/featured/config");
      renderStatus();
      renderAll();
    } catch (err) {
      $("featured-candidates").innerHTML = `<div class="px-4 py-6 text-xs text-danger">加载失败：${esc(
        (err as Error).message,
      )}</div>`;
    }
  })();
}