/**
 * 站内通知铃：徽标、面板、详情层。
 *
 * 三个前置约束决定了这里的写法：
 * 1. 站点是静态产物、进 CDN 缓存，所以喇叭与内容全部由 JS 渲染（同 nav-auth）。
 * 2. 未读数搭 `/api/me` 的车回来（见 scripts/session.ts），只有**点开面板**才拉正文，
 *    安静期零额外请求；不轮询，只在切回标签页时（超过 1 分钟）重拉一次。
 * 3. 已读用水位线语义：打开面板即全部已读，服务端把 users.notice_seen_at 推到现在。
 *    所以这里没有逐条「标已读」的请求，item.read 只用于渲染圆点。
 *
 * 正文一律 textContent / pre-line 渲染，绝不拼 HTML：通知内容来自后台输入，
 * 一旦用 innerHTML 就等于给自己开了一个存储型 XSS 的口子。
 */
import { getSession, refreshSession } from "./session";

interface NoticeItem {
  id: string;
  title: string | null;
  body: string;
  imageUrl: string | null;
  linkUrl: string | null;
  level: "info" | "important";
  pinned: boolean;
  /** 服务端按水位线算出的「我读过没有」，只影响圆点样式 */
  read: boolean;
  at: number;
}

interface NoticeCounts {
  unread: number;
  total: number;
}

interface Ui {
  bell: HTMLButtonElement;
  badge: HTMLElement;
  panel: HTMLElement;
  list: HTMLElement;
  backdrop: HTMLElement;
  detail: HTMLElement;
  detailTitle: HTMLElement;
  detailTime: HTMLElement;
  detailBody: HTMLElement;
  detailImageWrap: HTMLElement;
  detailImage: HTMLImageElement;
  detailFoot: HTMLElement;
  detailLink: HTMLAnchorElement;
}

const DESKTOP_QUERY = "(min-width: 640px)";
/** 切回标签页时的最小重拉间隔：切来切去不该每次都打接口 */
const MIN_REFRESH_MS = 60_000;
/** 与服务端 DEFAULT_LIST_LIMIT 对齐，只用来判断「还有更早的」 */
const LIST_LIMIT = 20;

let ui: Ui | null = null;
let items: NoticeItem[] = [];
let loaded = false;
let loading = false;
let lastSync = 0;
/** 游客点喇叭不弹空面板，直接唤登录弹窗；登录态由 /api/me 决定 */
let signedIn = false;
/** 无图通知点开后原地展开的 id 集合 */
const expanded = new Set<string>();

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 相对时间：面板里「3 小时前」比绝对时间好读，超过一周才退回日期 */
function relTime(ms: number): string {
  const diff = Date.now() - ms;
  if (!Number.isFinite(diff) || diff < 60_000) return "刚刚";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天前`;
  const d = new Date(ms);
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

/** 详情层用绝对时间：看到「3 小时前」还得自己算，不如直接给到分钟 */
function absTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 后台填错的协议不该变成可点的链接 */
function safeLink(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/* --------------------------------- 渲染 --------------------------------- */

function hint(text: string): HTMLElement {
  const p = document.createElement("p");
  p.className = "px-4 py-10 text-center text-xs text-ink-muted";
  p.textContent = text;
  return p;
}

function importantPill(): HTMLElement {
  const pill = document.createElement("span");
  pill.className =
    "shrink-0 rounded-full bg-danger-soft px-1.5 py-px text-[10px] font-medium leading-4 text-danger";
  pill.textContent = "重要";
  return pill;
}

function renderItem(item: NoticeItem): HTMLElement {
  const row = document.createElement("button");
  row.type = "button";
  row.className = [
    "block w-full border-b border-border/60 px-4 py-3 text-left align-top transition last:border-b-0 hover:bg-surface-2",
    item.read ? "" : "bg-surface-2/50",
  ]
    .filter(Boolean)
    .join(" ");

  const inner = document.createElement("div");
  inner.className = "flex items-start gap-3";

  // 未读圆点：已读也占位，避免两种状态的行首不对齐
  const dot = document.createElement("span");
  dot.className = `mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${item.read ? "bg-transparent" : "bg-primary"}`;
  dot.setAttribute("aria-hidden", "true");
  inner.append(dot);

  const main = document.createElement("div");
  main.className = "min-w-0 flex-1";

  const head = document.createElement("div");
  head.className = "flex items-baseline gap-2";
  if (item.title) {
    const title = document.createElement("p");
    title.className = "min-w-0 flex-1 truncate text-sm font-medium text-ink";
    title.textContent = item.title;
    head.append(title);
  }
  if (item.level === "important") head.append(importantPill());
  const time = document.createElement("span");
  time.className = `shrink-0 text-[11px] text-ink-muted ${item.title ? "" : "ml-auto"}`;
  time.textContent = relTime(item.at);
  head.append(time);
  main.append(head);

  const body = document.createElement("p");
  const open = expanded.has(item.id);
  body.className = [
    "mt-1 whitespace-pre-line text-[13px] leading-relaxed",
    item.read ? "text-ink-muted" : "text-ink-secondary",
    open ? "" : "line-clamp-3",
  ]
    .filter(Boolean)
    .join(" ");
  body.textContent = item.body;
  main.append(body);

  inner.append(main);

  if (item.imageUrl) {
    // 缩略图只是「这条有图」的信号，扫码要去详情层看大图
    const thumb = document.createElement("span");
    thumb.className =
      "mt-0.5 block h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-border bg-surface-2";
    const img = document.createElement("img");
    img.src = item.imageUrl;
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.className = "h-full w-full object-cover";
    // 图挂了就留一个空方块，别让整条通知看起来是坏的
    img.addEventListener("error", () => img.remove(), { once: true });
    thumb.append(img);
    inner.append(thumb);
  }

  row.append(inner);
  row.addEventListener("click", () => {
    if (item.imageUrl) openDetail(item);
    else {
      if (expanded.has(item.id)) expanded.delete(item.id);
      else expanded.add(item.id);
      render();
    }
  });
  return row;
}

function render(): void {
  if (!ui) return;
  ui.list.replaceChildren();
  if (!items.length) {
    ui.list.append(hint("暂时没有通知"));
    return;
  }
  for (const item of items) ui.list.append(renderItem(item));
  if (items.length >= LIST_LIMIT) ui.list.append(hint("更早的通知已归档"));
}

/* -------------------------------- 徽标/面板 ------------------------------- */

function setBadge(count: number): void {
  if (!ui) return;
  if (count <= 0) {
    ui.badge.textContent = "";
    ui.badge.hidden = true;
    return;
  }
  const text = count > 9 ? "9+" : String(count);
  const changed = ui.badge.hidden || ui.badge.textContent !== text;
  ui.badge.textContent = text;
  ui.badge.hidden = false;

  if (changed && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    ui.badge.animate(
      [{ transform: "scale(0.6)" }, { transform: "scale(1.15)" }, { transform: "scale(1)" }],
      { duration: 260, easing: "ease-out" },
    );
  }
}

/**
 * 用 /api/me 带回来的计数更新徽标。
 *
 * 喇叭本身常显（不做「有没有通知」的开关）：入口忽隐忽现更难找，
 * 没有通知时就是一个安静的铃铛，有未读才在右上角挂红点数字。
 */
function applyCounts(counts?: NoticeCounts): void {
  if (!ui) return;
  const total = counts?.total ?? 0;
  if (total === 0) closePanel();
  setBadge(counts?.unread ?? 0);
}

/** 游客点喇叭：直接把登录弹窗叫起来，而不是弹一个空面板 */
function openLogin(): void {
  const opener = document.querySelector<HTMLElement>("[data-login-open]");
  if (opener) {
    opener.click();
    return;
  }
  // 兜底：老浏览器没 showModal 时 LoginDialog 不接管，直接跳账号页
  const dialog = document.getElementById("login-dialog") as HTMLDialogElement | null;
  if (dialog && typeof dialog.showModal === "function") dialog.showModal();
  else location.href = "/account";
}

/** 桌面端按喇叭的实际位置摆面板；窄屏交回 CSS 的贴底抽屉 */
function placePanel(): void {
  if (!ui) return;
  const { panel, bell } = ui;
  if (!window.matchMedia(DESKTOP_QUERY).matches) {
    for (const prop of ["top", "right", "left", "bottom"] as const) {
      panel.style.removeProperty(prop);
    }
    return;
  }
  const rect = bell.getBoundingClientRect();
  panel.style.top = `${Math.round(rect.bottom + 8)}px`;
  panel.style.right = `${Math.max(12, Math.round(window.innerWidth - rect.right))}px`;
  panel.style.left = "auto";
  panel.style.bottom = "auto";
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== "Escape" || !ui) return;
  if (!ui.detail.hidden) {
    closeDetail();
    return;
  }
  closePanel();
}

function onPointerDown(event: PointerEvent): void {
  if (!ui) return;
  const target = event.target as Node | null;
  if (!target) return;
  if (ui.panel.hidden) return;
  // 点在面板或喇叭上不算「外面」；喇叭的 click 自己会切开关
  if (ui.panel.contains(target) || ui.bell.contains(target)) return;
  if (!ui.detail.hidden && ui.detail.contains(target)) return;
  closePanel();
}

function onResize(): void {
  if (ui && !ui.panel.hidden) placePanel();
}

async function openPanel(): Promise<void> {
  if (!ui) return;
  placePanel();
  ui.panel.hidden = false;
  ui.backdrop.hidden = false;
  ui.bell.setAttribute("aria-expanded", "true");
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("resize", onResize);
  if (!loaded) await load();
}

function closePanel(): void {
  if (!ui) return;
  ui.panel.hidden = true;
  ui.backdrop.hidden = true;
  ui.bell.setAttribute("aria-expanded", "false");
  document.removeEventListener("keydown", onKeydown, true);
  document.removeEventListener("pointerdown", onPointerDown, true);
  window.removeEventListener("resize", onResize);
  // 下次打开重新拉一遍，保证「有没有新通知」是准的；只在打开时发生，成本可控
  loaded = false;
}

async function toggle(): Promise<void> {
  if (!ui) return;
  if (!signedIn) {
    openLogin();
    return;
  }
  if (ui.panel.hidden) await openPanel();
  else closePanel();
}

/* --------------------------------- 数据 --------------------------------- */

/** 打开面板即已读：水位线交给服务端推进，这里只把徽标清掉 */
async function markSeen(): Promise<void> {
  try {
    const res = await fetch("/api/notices/seen", {
      method: "POST",
      headers: { accept: "application/json" },
      credentials: "same-origin",
    });
    if (res.ok) setBadge(0);
  } catch {
    /* 失败就留着徽标，下次页面加载会重新算 */
  }
}

async function load(): Promise<void> {
  if (!ui || loading) return;
  loading = true;
  ui.list.replaceChildren(hint("加载中…"));

  try {
    const res = await fetch("/api/notices", {
      headers: { accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
    });
    if (res.status === 401) {
      // 会话过期：喇叭留着（点了会重新走登录），面板关掉即可
      signedIn = false;
      closePanel();
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    signedIn = true;

    const data = (await res.json()) as { items?: NoticeItem[]; unread?: number };
    items = Array.isArray(data.items) ? data.items : [];
    loaded = true;
    render();

    const unread = typeof data.unread === "number" ? data.unread : 0;
    if (unread > 0) void markSeen();
  } catch {
    if (ui) ui.list.replaceChildren(hint("加载失败，稍后再试"));
  } finally {
    loading = false;
  }
}

/* -------------------------------- 详情层 -------------------------------- */

function openDetail(item: NoticeItem): void {
  if (!ui) return;
  ui.detailTitle.textContent = item.title ?? "通知";
  ui.detailTime.textContent = absTime(item.at);
  ui.detailTime.hidden = !ui.detailTime.textContent;
  ui.detailBody.textContent = item.body;

  if (item.imageUrl) {
    ui.detailImage.src = item.imageUrl;
    ui.detailImageWrap.hidden = false;
  } else {
    ui.detailImage.removeAttribute("src");
    ui.detailImageWrap.hidden = true;
  }

  const link = safeLink(item.linkUrl);
  if (link) {
    ui.detailLink.href = link;
    ui.detailFoot.hidden = false;
  } else {
    ui.detailLink.removeAttribute("href");
    ui.detailFoot.hidden = true;
  }

  ui.detail.hidden = false;
}

function closeDetail(): void {
  if (!ui) return;
  ui.detail.hidden = true;
}

/* --------------------------------- 启动 --------------------------------- */

export async function initNotices(): Promise<void> {
  const bell = byId<HTMLButtonElement>("notice-bell");
  const badge = byId<HTMLElement>("notice-badge");
  const panel = byId<HTMLElement>("notice-panel");
  const list = byId<HTMLElement>("notice-list");
  const backdrop = byId<HTMLElement>("notice-backdrop");
  const detail = byId<HTMLElement>("notice-detail");
  const detailTitle = byId<HTMLElement>("notice-detail-title");
  const detailTime = byId<HTMLElement>("notice-detail-time");
  const detailBody = byId<HTMLElement>("notice-detail-body");
  const detailImageWrap = byId<HTMLElement>("notice-detail-image-wrap");
  const detailImage = byId<HTMLImageElement>("notice-detail-image");
  const detailFoot = byId<HTMLElement>("notice-detail-foot");
  const detailLink = byId<HTMLAnchorElement>("notice-detail-link");
  const closeBtn = byId<HTMLElement>("notice-close");
  const detailClose = byId<HTMLElement>("notice-detail-close");
  if (
    !bell ||
    !badge ||
    !panel ||
    !list ||
    !backdrop ||
    !detail ||
    !detailTitle ||
    !detailTime ||
    !detailBody ||
    !detailImageWrap ||
    !detailImage ||
    !detailFoot ||
    !detailLink
  ) {
    return;
  }

  ui = {
    bell,
    badge,
    panel,
    list,
    backdrop,
    detail,
    detailTitle,
    detailTime,
    detailBody,
    detailImageWrap,
    detailImage,
    detailFoot,
    detailLink,
  };

  bell.setAttribute("aria-expanded", "false");
  bell.addEventListener("click", () => void toggle());
  closeBtn?.addEventListener("click", () => closePanel());
  backdrop.addEventListener("click", () => closePanel());
  detailClose?.addEventListener("click", () => closeDetail());
  // 点遮罩空白处关详情；卡片本身在遮罩里，点卡片不会命中这里
  detail.addEventListener("click", (event) => {
    if (event.target === detail) closeDetail();
  });

  // 切回标签页才可能有新通知（不做轮询）；超过 1 分钟才真的重拉
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (Date.now() - lastSync < MIN_REFRESH_MS) return;
    void refreshSession().then((data) => {
      lastSync = Date.now();
      signedIn = Boolean(data.user);
      applyCounts(data.notices);
    });
  });

  const session = await getSession();
  lastSync = Date.now();
  signedIn = Boolean(session.user);
  applyCounts(session.notices);
}
