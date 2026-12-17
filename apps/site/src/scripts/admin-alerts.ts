/**
 * 后台「待确认」面板：链接失效 / 采集缺失 / 条目消失，全部由人拍板。
 *
 * 这个页签的存在理由跟告警系统是同一个：自动化（发布脚本、每日巡检）无权
 * 决定「谁下榜」，它只能把证据摆出来。所以这里只有三个动作，且都有明确后果：
 *
 *   保留      → 记 kept，30 天内同类不再提醒（条目继续留在榜上）
 *   确认下榜  → 真的删 board_listed + 写 board_changes + 派发构建
 *   忽略      → 记 ignored，除非状态变化否则不再出现
 *
 * 三种动作都写 resolved_at / resolved_by，保证「谁在什么时候放过的」可追溯。
 */
import { $, apiGet, apiPost, esc, fmtNum, fmtStamp } from "./admin-shared";

/**
 * kind → 中文。与 scripts/lib/alerts.ts 的 KIND_LABEL 一一对应：
 * 那边是发钉钉时的措辞，这边是后台列表的措辞，两处必须同义，
 * 否则手机上说「站点打不开」、后台上写「site_down」，对不上号。
 */
const KIND_LABEL: Record<string, string> = {
  data_missing: "本期无数据",
  site_down: "站点打不开",
  repo_gone: "仓库已失效",
  featured_gone: "精选失效",
  drop_request: "条目消失",
  board_shrink: "榜单缩水",
  job_failed: "任务失败",
  quota: "写入配额",
};

const BOARD_LABEL: Record<string, string> = {
  tools: "工具榜",
  github: "GitHub 榜",
  trends: "趋势榜",
  models: "模型榜",
  opps: "机会榜",
  featured: "首页精选",
};

/** detail 里值得展示的键 → 中文。其余字段忽略，JSON 直接倒出来没人看 */
const DETAIL_LABEL: Record<string, string> = {
  httpStatus: "HTTP 状态",
  lastVisits: "上次月访问",
  lastRank: "上次名次",
  lastDataAt: "上次数据",
  days: "连续天数",
  count: "涉及条数",
  reason: "详情",
};

interface AlertItem {
  id: number;
  board: string;
  item_key: string;
  kind: string;
  level: string;
  title: string;
  detail: Record<string, unknown> | null;
  status: string;
  hits: number;
  last_seen_at: number;
}

interface AlertsResponse {
  rows: AlertItem[];
  counts: { pending: number; critical: number; warn: number };
  migrated?: boolean;
}

let bound = false;
/** 正在请求中：连点两下「确认下榜」会发两次，第二次报 409 反而吓人 */
let busy = false;

function levelTag(level: string, kind: string): string {
  const cls =
    level === "critical"
      ? "bg-danger-soft text-danger"
      : level === "warn"
        ? "bg-warning-soft text-warning"
        : "bg-surface-2 text-ink-secondary";
  return `<span class="rounded-md ${cls} px-2 py-0.5 text-[11px] font-medium">${esc(KIND_LABEL[kind] ?? kind)}</span>`;
}

function detailList(detail: Record<string, unknown> | null): string {
  if (!detail) return "";
  const items: string[] = [];
  for (const [key, label] of Object.entries(DETAIL_LABEL)) {
    const value = detail[key];
    if (value === undefined || value === null || value === "") continue;
    const text = typeof value === "number" ? fmtNum(value) : String(value);
    items.push(
      `<div><dt class="inline text-ink-muted">${esc(label)} </dt><dd class="inline text-ink-secondary">${esc(text)}</dd></div>`,
    );
  }
  return items.length ? `<dl class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">${items.join("")}</dl>` : "";
}

function card(row: AlertItem): string {
  const board = row.board ? (BOARD_LABEL[row.board] ?? row.board) : "全局";
  const hits = row.hits > 1 ? ` · 连续 ${row.hits} 次` : "";
  const canDelist = Boolean(row.board);
  return `
    <article class="rounded-2xl border border-border bg-surface p-4" data-id="${row.id}">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            ${levelTag(row.level, row.kind)}
            <span class="truncate text-sm font-semibold">${esc(row.item_key)}</span>
            <span class="text-xs text-ink-muted">${esc(board)}${hits} · 最近 ${esc(fmtStamp(row.last_seen_at))}</span>
          </div>
          <p class="mt-1.5 text-xs text-ink-secondary">${esc(row.title)}</p>
          ${detailList(row.detail)}
        </div>
        <div class="flex shrink-0 flex-wrap items-center gap-2">
          <button type="button" data-act="keep"
            class="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-ink-secondary transition hover:border-primary hover:text-ink">
            保留
          </button>
          ${
            canDelist
              ? `<button type="button" data-act="delist"
                   class="rounded-lg border border-danger px-3 py-1.5 text-xs font-medium text-danger transition hover:bg-danger-soft">
                   确认下榜
                 </button>`
              : ""
          }
          <button type="button" data-act="ignore"
            class="rounded-lg border border-border px-3 py-1.5 text-xs text-ink-muted transition hover:border-border-strong hover:text-ink">
            忽略
          </button>
        </div>
      </div>
    </article>`;
}

async function load(): Promise<void> {
  const list = $("alerts-list");
  const summary = $("alerts-summary");
  if (!list) return;

  const status = ($("alerts-status") as HTMLSelectElement | null)?.value ?? "pending";
  list.innerHTML = `<p class="px-1 py-6 text-xs text-ink-muted">读取中…</p>`;

  try {
    const data = await apiGet<AlertsResponse>(`/alerts?status=${encodeURIComponent(status)}`);

    if (data.migrated === false) {
      summary.textContent = "告警表还没建：先应用迁移 0035_admin_alerts.sql";
      list.innerHTML = "";
      return;
    }

    summary.textContent =
      status === "pending"
        ? `待办 ${fmtNum(data.counts.pending)} 条（紧急 ${fmtNum(data.counts.critical)}／警告 ${fmtNum(data.counts.warn)}）`
        : `共 ${fmtNum(data.rows.length)} 条`;

    if (!data.rows.length) {
      list.innerHTML = `<p class="rounded-2xl border border-dashed border-border px-4 py-10 text-center text-xs text-ink-muted">${
        status === "pending" ? "没有待办。榜单是干净的。" : "这个状态下没有记录。"
      }</p>`;
      return;
    }

    list.innerHTML = data.rows.map(card).join("");
    void refreshAlertBadge();
  } catch (e) {
    list.innerHTML = `<p class="rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger">${
      esc(e instanceof Error ? e.message : "读取失败")
    }</p>`;
  }
}

async function act(row: HTMLElement, action: "keep" | "ignore" | "delist"): Promise<void> {
  if (busy) return;
  const id = row.dataset.id;
  if (!id) return;

  if (action === "delist") {
    const key = row.querySelector(".font-semibold")?.textContent?.trim() ?? "";
    // 下榜会真的删行并重建站点，值得一次确认
    if (!window.confirm(`确认把 ${key} 从榜单上摘掉？\n\n这会删除当前版本的该条目，写入下榜记录，并触发一次站点重建。`)) {
      return;
    }
  }

  busy = true;
  try {
    await apiPost(`/alerts/${id}/resolve`, { action });
    row.style.opacity = "0.4";
    await load();
  } catch (e) {
    window.alert(e instanceof Error ? e.message : "操作失败");
  } finally {
    busy = false;
  }
}

/** 顶栏红点：任何页签都能看到「有东西等你决定」 */
export async function refreshAlertBadge(): Promise<void> {
  const badge = $("alerts-badge");
  if (!badge) return;
  try {
    const { pending } = await apiGet<{ pending: number }>("/alerts/count");
    badge.hidden = pending <= 0;
    badge.textContent = pending > 99 ? "99+" : String(pending);
  } catch {
    // 红点失败不打扰人，面板里还有明细
    badge.hidden = true;
  }
}

export function mountAdminAlerts(): void {
  if (!bound) {
    bound = true;
    $("alerts-refresh")?.addEventListener("click", () => void load());
    $("alerts-status")?.addEventListener("change", () => void load());

    /*
     * 事件委托：列表会被整块重渲染，逐个绑监听会漏掉新插入的行。
     * 顺带支持「直接点卡片右半边空白」不做任何事 —— 危险操作只认按钮。
     */
    $("alerts-list")?.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-act]");
      if (!btn) return;
      const row = btn.closest<HTMLElement>("article[data-id]");
      const act_ = btn.dataset.act;
      if (!row || (act_ !== "keep" && act_ !== "ignore" && act_ !== "delist")) return;
      void act(row, act_);
    });
  }
  void load();
  void refreshAlertBadge();
}
