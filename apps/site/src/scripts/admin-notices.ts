/**
 * 后台「通知」页签：列表 + 编辑器 + 预览。
 *
 * 两种通知在同一张表里，靠 trigger 区分：
 * - `manual`：点发布才投放，受众可选「全部注册用户 / 仅 Pro / 指定用户」。
 * - `on_subscribe`：用户订阅或买断生效时自动投递，全局只保留一条在架。
 *
 * 已读是水位线语义（users.notice_seen_at），所以「已读 N」只是大概值：
 * 有人打开过面板就算读过，无论看的是哪一条。这里把它当参考数字展示，
 * 不假装是精确漏斗。
 */
import { apiDelete, apiGet, apiPost, apiPut, debounce, esc, fmtStamp } from "./admin-shared";

type Trigger = "manual" | "on_subscribe";
type Audience = "all" | "pro" | "custom";

interface AdminNotice {
  id: string;
  trigger: Trigger;
  audience: string;
  title: string | null;
  body: string;
  imageKey: string | null;
  imageUrl: string | null;
  linkUrl: string | null;
  level: "info" | "important";
  status: string;
  pinned: boolean;
  publishedAt: number | null;
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** 受众规模：订阅类 = 台账行数，其余按受众条件实时算 */
  reach: number;
  /** 水位线已越过本条发布时刻的用户数（参考值） */
  seen: number;
  targets: Array<{ id: string; email: string | null }>;
}

interface UserHit {
  id: string;
  email: string;
  name: string | null;
}

const MAX_TARGETS = 200;

let bound = false;
let items: AdminNotice[] = [];
let loadingList = false;
let editingId: string | null = null;
/** 编辑器里当前的配图（key 用于保存，url 用于预览） */
let imageKey: string | null = null;
let imageUrl: string | null = null;
/** 指定用户名单：id → 展示用文案（邮箱优先） */
let targets = new Map<string, string>();
/** 打开编辑器时的原值，用来判断「受众/过期时间变了」 */
let baseline: { audience: string; expiresAt: number | null; status: string } | null = null;

function opt(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function msg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** 毫秒 → datetime-local 需要的本地时间串 */
function toLocalInput(ms: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function fromLocalInput(value: string): number | null {
  const s = value.trim();
  if (!s) return null;
  const ms = new Date(s).getTime();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/* --------------------------------- 列表 --------------------------------- */

function statusBadge(item: AdminNotice): string {
  if (item.status === "published") {
    return `<span class="rounded-full bg-primary-soft px-1.5 py-px text-[10px] font-medium leading-4 text-primary">在架</span>`;
  }
  if (item.status === "draft") {
    return `<span class="rounded-full bg-surface-2 px-1.5 py-px text-[10px] font-medium leading-4 text-ink-muted">草稿</span>`;
  }
  return `<span class="rounded-full bg-surface-2 px-1.5 py-px text-[10px] font-medium leading-4 text-ink-muted">已下架</span>`;
}

function audienceLabel(item: AdminNotice): string {
  if (item.trigger === "on_subscribe") return "订阅者（自动投递）";
  if (item.audience === "pro") return "仅 Pro 用户";
  if (item.audience === "custom") return `指定 ${item.targets.length} 人`;
  return "全部注册用户";
}

function rowHtml(item: AdminNotice): string {
  const head = item.title?.trim() || item.body.split("\n")[0] || "（无标题）";
  const level =
    item.level === "important"
      ? `<span class="rounded-full bg-danger-soft px-1.5 py-px text-[10px] font-medium leading-4 text-danger">重要</span>`
      : "";
  const pin = item.pinned
    ? `<span class="rounded-full bg-surface-2 px-1.5 py-px text-[10px] font-medium leading-4 text-ink-muted">置顶</span>`
    : "";
  const trigger =
    item.trigger === "on_subscribe"
      ? `<span class="rounded-full bg-surface-2 px-1.5 py-px text-[10px] font-medium leading-4 text-ink-secondary">订阅自动</span>`
      : "";

  const thumb = item.imageUrl
    ? `<img src="${esc(item.imageUrl)}" alt="" class="h-10 w-10 shrink-0 rounded-md border border-border object-cover" />`
    : "";

  const times = [
    item.publishedAt ? `发布 ${fmtStamp(item.publishedAt)}` : "未发布",
    item.expiresAt ? `过期 ${fmtStamp(item.expiresAt)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const actions = [
    `<button type="button" data-act="edit" data-id="${esc(item.id)}" class="rounded-lg border border-border px-2 py-1 text-[11px] text-ink-secondary transition hover:border-border-strong hover:text-ink">编辑</button>`,
    item.trigger === "on_subscribe" && item.status === "published"
      ? `<button type="button" data-act="backfill" data-id="${esc(item.id)}" class="rounded-lg border border-border px-2 py-1 text-[11px] text-ink-secondary transition hover:border-border-strong hover:text-ink">补给现有 Pro</button>`
      : "",
    item.status === "published"
      ? `<button type="button" data-act="archive" data-id="${esc(item.id)}" class="rounded-lg border border-border px-2 py-1 text-[11px] text-ink-secondary transition hover:border-border-strong hover:text-ink">下架</button>`
      : `<button type="button" data-act="publish" data-id="${esc(item.id)}" class="rounded-lg border border-border px-2 py-1 text-[11px] text-ink-secondary transition hover:border-primary hover:text-primary">发布</button>`,
    `<button type="button" data-act="delete" data-id="${esc(item.id)}" class="rounded-lg border border-border px-2 py-1 text-[11px] text-ink-muted transition hover:border-danger hover:text-danger">删除</button>`,
  ]
    .filter(Boolean)
    .join("");

  return `<div class="flex items-start gap-3 border-b border-border/60 px-5 py-3 last:border-b-0">
    ${thumb}
    <div class="min-w-0 flex-1">
      <div class="flex flex-wrap items-center gap-1.5">
        ${statusBadge(item)}${trigger}${level}${pin}
        <span class="min-w-0 truncate text-xs font-medium text-ink">${esc(head)}</span>
      </div>
      <p class="mt-1 whitespace-pre-line text-[11px] leading-relaxed text-ink-muted line-clamp-2">${esc(item.body)}</p>
      <p class="mt-1 text-[11px] text-ink-muted">
        ${esc(audienceLabel(item))} · 送达 ${item.reach} / 已读约 ${item.seen} · ${esc(times)}
      </p>
    </div>
    <div class="flex shrink-0 flex-wrap items-center justify-end gap-1.5">${actions}</div>
  </div>`;
}

function renderList(): void {
  const box = opt("notices-list");
  if (!box) return;
  if (!items.length) {
    box.innerHTML = `<p class="px-5 py-6 text-xs text-ink-muted">还没有通知。点「新建通知」发第一条。</p>`;
    return;
  }
  box.innerHTML = items.map(rowHtml).join("");
}

async function loadList(): Promise<void> {
  if (loadingList) return;
  loadingList = true;
  const box = opt("notices-list");
  if (box && !items.length) box.innerHTML = `<p class="px-5 py-6 text-xs text-ink-muted">读取中…</p>`;
  try {
    const data = await apiGet<{ items: AdminNotice[] }>("/notices");
    items = data.items ?? [];
    renderList();
  } catch (error) {
    if (box) box.innerHTML = `<p class="px-5 py-6 text-xs text-danger">读取失败：${esc(msg(error))}</p>`;
  } finally {
    loadingList = false;
  }
}

/* -------------------------------- 编辑器 -------------------------------- */

function setError(text: string): void {
  const box = opt("notice-form-error");
  if (!box) return;
  box.textContent = text;
  box.hidden = !text;
}

function currentTrigger(): Trigger {
  const sel = opt("ne-trigger") as HTMLSelectElement | null;
  return sel?.value === "on_subscribe" ? "on_subscribe" : "manual";
}

function syncAudienceVisibility(): void {
  const trigger = currentTrigger();
  const audienceWrap = opt("notice-field-audience");
  const targetsWrap = opt("notice-field-targets");
  const audienceSel = opt("ne-audience") as HTMLSelectElement | null;
  // 订阅通知的受众是「订阅者本人」，受众与名单都不该出现
  if (audienceWrap) audienceWrap.hidden = trigger === "on_subscribe";
  if (targetsWrap) {
    targetsWrap.hidden = trigger === "on_subscribe" || audienceSel?.value !== "custom";
  }
}

function renderChips(): void {
  const box = opt("ne-targets-chips");
  if (!box) return;
  if (!targets.size) {
    box.innerHTML = `<span class="text-[11px] text-ink-muted">还没选人</span>`;
    return;
  }
  box.innerHTML = [...targets.entries()]
    .map(
      ([id, label]) =>
        `<span class="inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[11px] text-ink-secondary">${esc(label)}<button type="button" data-untarget="${esc(id)}" class="text-ink-muted transition hover:text-danger">×</button></span>`,
    )
    .join("");
}

function renderTargetResults(hits: UserHit[]): void {
  const box = opt("ne-targets-results");
  if (!box) return;
  const usable = hits.filter((u) => !targets.has(u.id));
  if (!usable.length) {
    box.innerHTML = `<p class="px-1 py-2 text-[11px] text-ink-muted">没有匹配的用户</p>`;
    return;
  }
  box.innerHTML = usable
    .map(
      (u) =>
        `<button type="button" data-target-id="${esc(u.id)}" data-target-label="${esc(u.email)}" class="flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-[11px] text-ink-secondary transition hover:bg-surface">${esc(u.email)}<span class="truncate text-ink-muted">${esc(u.name ?? "")}</span></button>`,
    )
    .join("");
}

function setImage(key: string | null, url: string | null): void {
  imageKey = key;
  imageUrl = url;
  const wrap = opt("ne-image-preview");
  const img = opt("ne-image-preview-img") as HTMLImageElement | null;
  const clear = opt("ne-image-clear");
  if (wrap) wrap.hidden = !url;
  if (img) {
    if (url) img.src = url;
    else img.removeAttribute("src");
  }
  if (clear) clear.hidden = !url;
  renderPreview();
}

function openEditor(item: AdminNotice | null): void {
  const editor = opt("notice-editor");
  if (!editor) return;
  editingId = item?.id ?? null;
  baseline = item
    ? { audience: item.audience, expiresAt: item.expiresAt, status: item.status }
    : null;

  const title = opt("notice-editor-title");
  if (title) title.textContent = item ? "编辑通知" : "新建通知";

  const triggerSel = opt("ne-trigger") as HTMLSelectElement | null;
  const triggerField = opt("notice-field-trigger");
  if (triggerSel) {
    triggerSel.value = item?.trigger ?? "manual";
    // 类型决定投递方式，改类型等于换一条通知，不允许改
    triggerSel.disabled = !!item;
  }
  if (triggerField) triggerField.hidden = false;

  const audienceSel = opt("ne-audience") as HTMLSelectElement | null;
  if (audienceSel) {
    audienceSel.value =
      item && ["all", "pro", "custom"].includes(item.audience) ? item.audience : "all";
  }

  targets = new Map(
    (item?.targets ?? []).map((t) => [t.id, t.email ?? t.id] as const),
  );
  renderChips();
  renderTargetResults([]);

  const search = opt("ne-targets-search") as HTMLInputElement | null;
  if (search) search.value = "";

  const titleInput = opt("ne-title") as HTMLInputElement | null;
  const bodyInput = opt("ne-body") as HTMLTextAreaElement | null;
  const linkInput = opt("ne-link") as HTMLInputElement | null;
  const levelSel = opt("ne-level") as HTMLSelectElement | null;
  const expiresInput = opt("ne-expires") as HTMLInputElement | null;
  const pinnedInput = opt("ne-pinned") as HTMLInputElement | null;
  const publishWrap = opt("notice-field-publish");
  const publishInput = opt("ne-publish") as HTMLInputElement | null;
  const imageInput = opt("ne-image") as HTMLInputElement | null;

  if (titleInput) titleInput.value = item?.title ?? "";
  if (bodyInput) bodyInput.value = item?.body ?? "";
  if (linkInput) linkInput.value = item?.linkUrl ?? "";
  if (levelSel) levelSel.value = item?.level ?? "info";
  if (expiresInput) expiresInput.value = toLocalInput(item?.expiresAt ?? null);
  if (pinnedInput) pinnedInput.checked = item?.pinned ?? false;
  // 发布/下架在列表行里单独做，这里只管「新建时要不要立刻上架」
  if (publishWrap) publishWrap.hidden = !!item;
  if (publishInput) publishInput.checked = true;
  if (imageInput) imageInput.value = "";

  setImage(item?.imageKey ?? null, item?.imageUrl ?? null);
  setError("");
  syncAudienceVisibility();
  editor.hidden = false;
  editor.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function closeEditor(): void {
  const editor = opt("notice-editor");
  if (editor) editor.hidden = true;
  editingId = null;
  baseline = null;
  setError("");
}

function readForm() {
  const trigger = currentTrigger();
  const audienceSel = opt("ne-audience") as HTMLSelectElement | null;
  const audience = (audienceSel?.value ?? "all") as Audience;
  const titleInput = opt("ne-title") as HTMLInputElement | null;
  const bodyInput = opt("ne-body") as HTMLTextAreaElement | null;
  const linkInput = opt("ne-link") as HTMLInputElement | null;
  const levelSel = opt("ne-level") as HTMLSelectElement | null;
  const expiresInput = opt("ne-expires") as HTMLInputElement | null;
  const pinnedInput = opt("ne-pinned") as HTMLInputElement | null;

  return {
    trigger,
    audience: trigger === "on_subscribe" ? "all" : audience,
    title: titleInput?.value.trim() || null,
    body: (bodyInput?.value ?? "").replace(/\r\n/g, "\n").trim(),
    imageKey,
    linkUrl: linkInput?.value.trim() || null,
    level: levelSel?.value === "important" ? "important" : "info",
    pinned: pinnedInput?.checked ?? false,
    expiresAt: fromLocalInput(expiresInput?.value ?? ""),
    targets: trigger === "manual" && audience === "custom" ? [...targets.keys()] : [],
  };
}

async function save(): Promise<void> {
  const payload = readForm();
  if (!payload.body) {
    setError("正文不能为空");
    return;
  }
  if (payload.trigger === "manual" && payload.audience === "custom" && payload.targets.length === 0) {
    setError("「指定用户」至少要选一个人，否则谁也看不见");
    return;
  }
  if (payload.targets.length > MAX_TARGETS) {
    setError(`指定用户最多 ${MAX_TARGETS} 人`);
    return;
  }
  if (editingId && baseline && baseline.status === "published") {
    const changedAudience = baseline.audience !== payload.audience;
    const changedExpires = baseline.expiresAt !== payload.expiresAt;
    if (changedAudience || changedExpires) {
      const ok = window.confirm(
        "改受众或过期时间会直接改变用户的未读状态（可能有人突然多出一条未读，或有人看不到）。确认保存？",
      );
      if (!ok) return;
    }
  }

  const button = opt("ne-save") as HTMLButtonElement | null;
  if (button) button.disabled = true;
  setError("");
  const publishInput = opt("ne-publish") as HTMLInputElement | null;

  try {
    if (editingId) await apiPut(`/notices/${editingId}`, payload);
    else await apiPost("/notices", { ...payload, publish: publishInput?.checked ?? true });
    closeEditor();
    await loadList();
  } catch (error) {
    setError(`保存失败：${msg(error)}`);
  } finally {
    if (button) button.disabled = false;
  }
}

/* -------------------------------- 预览 -------------------------------- */

/** 与喇叭面板同一套排版：改文案时不用来回切标签页猜效果 */
function renderPreview(): void {
  const box = opt("notice-preview");
  if (!box) return;
  box.replaceChildren();

  const titleInput = opt("ne-title") as HTMLInputElement | null;
  const bodyInput = opt("ne-body") as HTMLTextAreaElement | null;
  const title = titleInput?.value.trim() ?? "";
  const body = (bodyInput?.value ?? "").trim();

  const row = document.createElement("div");
  row.className = "flex items-start gap-3 bg-surface-2/50 px-3 py-2.5";

  const dot = document.createElement("span");
  dot.className = "mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-primary";
  row.append(dot);

  const main = document.createElement("div");
  main.className = "min-w-0 flex-1";

  const head = document.createElement("div");
  head.className = "flex items-baseline gap-2";
  if (title) {
    const t = document.createElement("p");
    t.className = "min-w-0 flex-1 truncate text-sm font-medium text-ink";
    t.textContent = title;
    head.append(t);
  }
  const time = document.createElement("span");
  time.className = `shrink-0 text-[11px] text-ink-muted ${title ? "" : "ml-auto"}`;
  time.textContent = "刚刚";
  head.append(time);
  main.append(head);

  const p = document.createElement("p");
  p.className = "mt-1 whitespace-pre-line text-[13px] leading-relaxed text-ink-secondary line-clamp-3";
  p.textContent = body || "（正文为空）";
  main.append(p);

  row.append(main);

  if (imageUrl) {
    const thumb = document.createElement("span");
    thumb.className =
      "mt-0.5 block h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-border bg-surface-2";
    const img = document.createElement("img");
    img.src = imageUrl;
    img.alt = "";
    img.className = "h-full w-full object-cover";
    thumb.append(img);
    row.append(thumb);
  }

  box.append(row);

  if (imageUrl) {
    // 详情层里的白底大图：真正用来扫的是这个尺寸
    const wrap = document.createElement("div");
    wrap.className = "border-t border-border bg-white p-3";
    const big = document.createElement("img");
    big.src = imageUrl;
    big.alt = "";
    big.className = "mx-auto block max-h-40 w-auto";
    wrap.append(big);
    box.append(wrap);
  }
}

/* -------------------------------- 交互绑定 -------------------------------- */

async function searchUsers(query: string): Promise<void> {
  const q = query.trim();
  if (!q) {
    renderTargetResults([]);
    return;
  }
  try {
    const data = await apiGet<{ items: UserHit[] }>(
      `/users?q=${encodeURIComponent(q)}&type=all&pageSize=8&page=1`,
    );
    renderTargetResults(data.items ?? []);
  } catch {
    renderTargetResults([]);
  }
}

async function quickImageUpload(file: File): Promise<void> {
  if (file.size > 512 * 1024) {
    setError("图片超过 512KB，先压缩再传（二维码几十 KB 就够）");
    return;
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
  try {
    const res = await apiPost<{ key: string; url: string }>("/notices/image", { data: dataUrl });
    setImage(res.key, res.url);
    setError("");
  } catch (error) {
    setError(`上传失败：${msg(error)}`);
  }
}

const onTargetSearch = debounce(() => {
  const input = opt("ne-targets-search") as HTMLInputElement | null;
  void searchUsers(input?.value ?? "");
}, 300);

function bind(): void {
  opt("notices-new")?.addEventListener("click", () => openEditor(null));
  opt("notices-reload")?.addEventListener("click", () => void loadList());
  opt("notice-editor-close")?.addEventListener("click", () => closeEditor());
  opt("ne-save")?.addEventListener("click", () => void save());
  opt("ne-trigger")?.addEventListener("change", () => {
    syncAudienceVisibility();
    renderPreview();
  });
  opt("ne-audience")?.addEventListener("change", () => {
    syncAudienceVisibility();
    renderPreview();
  });
  opt("ne-targets-search")?.addEventListener("input", onTargetSearch);
  opt("ne-image")?.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) void quickImageUpload(file);
  });
  opt("ne-image-clear")?.addEventListener("click", () => {
    setImage(null, null);
    const input = opt("ne-image") as HTMLInputElement | null;
    if (input) input.value = "";
  });
  for (const id of ["ne-title", "ne-body", "ne-link", "ne-level", "ne-expires", "ne-pinned"]) {
    opt(id)?.addEventListener("input", renderPreview);
    opt(id)?.addEventListener("change", renderPreview);
  }

  // 名单：加人 / 移除人
  opt("ne-targets-results")?.addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLElement>("[data-target-id]");
    if (!btn) return;
    const id = btn.dataset.targetId;
    if (!id) return;
    if (targets.size >= MAX_TARGETS) {
      setError(`指定用户最多 ${MAX_TARGETS} 人`);
      return;
    }
    targets.set(id, btn.dataset.targetLabel ?? id);
    setError("");
    renderChips();
    const input = opt("ne-targets-search") as HTMLInputElement | null;
    if (input) input.value = "";
    renderTargetResults([]);
  });
  opt("ne-targets-chips")?.addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLElement>("[data-untarget]");
    const id = btn?.dataset.untarget;
    if (!id) return;
    targets.delete(id);
    renderChips();
  });

  // 列表行操作：一个委托处理编辑 / 发布 / 下架 / 删除 / 补给
  opt("notices-list")?.addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
    if (!btn) return;
    const id = btn.dataset.id;
    const act = btn.dataset.act;
    if (!id || !act) return;
    const item = items.find((n) => n.id === id);
    if (!item) return;
    void runAction(act, item);
  });
}

async function runAction(act: string, item: AdminNotice): Promise<void> {
  try {
    if (act === "edit") {
      openEditor(item);
      return;
    }
    if (act === "publish") {
      await apiPost(`/notices/${item.id}/publish`, {});
    } else if (act === "archive") {
      if (!window.confirm("下架后用户就看不到了（已读记录保留）。确认下架？")) return;
      await apiPost(`/notices/${item.id}/archive`, {});
    } else if (act === "delete") {
      if (!window.confirm("删除不可恢复。确认删除这条通知？")) return;
      await apiDelete(`/notices/${item.id}`);
      if (editingId === item.id) closeEditor();
    } else if (act === "backfill") {
      if (!window.confirm("把这条订阅通知补给当前所有 Pro 用户（已投递过的不重复）。继续？")) return;
      const res = await apiPost<{ added: number }>(`/notices/${item.id}/backfill`, {});
      window.alert(`已补给 ${res.added ?? 0} 位 Pro 用户`);
    }
    await loadList();
  } catch (error) {
    window.alert(`操作失败：${msg(error)}`);
  }
}

export function mountAdminNotices(): void {
  if (!bound) {
    bound = true;
    bind();
  }
  void loadList();
}
