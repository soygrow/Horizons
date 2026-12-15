/**
 * 后台「工具榜 → 线上榜单」页签。
 *
 * 与「数据抓取」严格分家：这里只认 kind=refresh 的条目，
 * 那边的候选池、待发布新条目一条都不会出现在这张表里。
 *
 * 数据来源是 D1 当前版本快照（/tools/listed），不是 content/aitools.json ——
 * 后者 7.7MB，浏览器和 Worker 都不该去读它。
 *
 * 更新链路（全部复用新条目那套采集代码，没有第二套逻辑）：
 *   勾选 → POST /tools/refresh → Actions 里 refresh-prepare 回填工作区
 *   → enrich-staging → enrich-site → collectSite()
 *   → 结果落「更新待审核」，对比新旧数值后点「发布更新」才会覆盖线上
 */
import { $, apiDelete, apiGet, apiPost, debounce, esc, fmtTime } from "./admin-shared";
import { showToast } from "../lib/toast";

/* --------------------------------- 类型 --------------------------------- */

type ListState = "stale" | "updated" | "nodata" | "publishing" | "failed";

interface ListedItem {
  domain: string;
  name: string;
  url: string | null;
  /** 一句话简介，表格里截断到两行 */
  description: string | null;
  rank: number;
  tier: string | null;
  monthlyVisits: number | null;
  /** 上月访问量，API 用环比倒推（流量源只给本月值 + 环比） */
  prevVisits: number | null;
  /** 月环比增长 % */
  growth: number | null;
  snapshotMonth: string | null;
  /** 流量月版本号：2026-10 → 202610；从没抓到流量为 null */
  snapshotVersion: number | null;
  analyzedAt: string | null;
  collectedAt: string | null;
  heatScore: number;
  state: ListState;
}

interface ListedResp {
  version: string;
  target: string;
  /** 当前该抓到的版本号，如 202610 */
  targetVersion: number;
  /** 榜单里出现过的版本及条数，按版本倒序 */
  versions: { version: number; count: number }[];
  total: number;
  all?: number;
  stale?: number;
  updated?: number;
  nodata?: number;
  page: number;
  pageSize: number;
  items: ListedItem[];
  message?: string;
}

interface PendingRow {
  domain: string;
  name: string;
  stage: string;
  monthlyVisits: number | null;
  snapshotMonth?: string | null;
}

interface PendingResp {
  items: PendingRow[];
  refreshPending?: number;
  newPending?: number;
}

/**
 * 与 API 的 MAX_REFRESH_DOMAINS 保持一致（24）。
 *
 * Actions 单 job 60 分钟，enrich-staging 并发 4 跑站内管线，单批 24 条约 27 分钟；
 * 超过 24 条必须拆批（多批由 workflow 的 concurrency 串行排队）。
 *
 * 拆批是前端的责任：API 遇到超过上限会直接 400（以前是静默 slice 掉尾巴，
 * 勾 50 条只有 30 条真跑），所以这里的循环必须真的把每一批都发出去。
 */
const BATCH = 24;

/** 单条耗时（并发跑之后的折算值）：实测单站 3~4 分钟 ÷ 并发 3 ≈ 70 秒 */
const SECONDS_PER_ITEM = 70;

const state = {
  mounted: false,
  loaded: false,
  page: 1,
  pageSize: 50,
  totalPages: 1,
  /** 按流量月版本号筛选：all | 202610 | none */
  versionFilter: "all",
  q: "",
  version: "",
  items: [] as ListedItem[],
  /** 线上旧值，用于「更新待审核」里的新旧对比 */
  oldByDomain: new Map<string, ListedItem>(),
  picked: new Set<string>(),
  pending: [] as PendingRow[],
};

/* -------------------------------- 格式化 -------------------------------- */

function fmtVisits(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(0)}K`;
  return n.toLocaleString("zh-CN");
}

function fmtMonth(m: string | null | undefined): string {
  return m ? m : "—";
}

/**
 * 版本号：流量月去掉横线，2026-10 → 202610。
 *
 * 用数字而不是 '2026-10' 是为了能比较和筛选：202609 < 202610 直接成立，
 * 跨年也不会错（202612 < 202701）。字符串只适合判相等，算差距得先拆年月。
 */
function fmtVersion(v: number | null | undefined): string {
  return typeof v === "number" && v > 0 ? String(v) : "—";
}

/** 2026-10 → 202610；给只有月份字符串的地方（如待审核行）换算版本号 */
function monthToVersion(m: string | null | undefined): number | null {
  if (!m) return null;
  const n = Number(m.replace("-", ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 热度分：0 表示这条从没算过热度，显示破折号而不是 0.0，免得像是真值 */
function fmtHeat(n: number | null | undefined): string {
  return typeof n === "number" && n > 0 ? n.toFixed(1) : "—";
}

/**
 * 月环比：更新数据后判断「这次抓得对不对」的主要依据。
 *
 * 月翻倍或腰斩在真实流量里不常见，更常见的是抓错了站（同名子域、跳转页）。
 * 所以 ±100% 以上的值标黄而不是按涨跌染色 —— 先当疑似异常看，别直接当利好。
 */
function fmtMom(g: number | null | undefined): string {
  if (typeof g !== "number" || !Number.isFinite(g)) {
    return `<span class="text-ink-muted">—</span>`;
  }
  const text = `${g > 0 ? "+" : ""}${g.toFixed(1)}%`;
  if (Math.abs(g) >= 100) {
    return (
      `<span class="font-semibold tabular-nums text-accent" ` +
      `title="环比 ${text}，波动超过 ±100%，确认一下是不是抓错了站">${text}</span>`
    );
  }
  const cls = g > 0 ? "text-primary" : g < 0 ? "text-danger" : "text-ink-muted";
  return `<span class="tabular-nums ${cls}">${text}</span>`;
}

/**
 * 状态徽章：绿=已更新（版本已是最新）、黄=更新中（正在跑）、红=失败。
 * 未更新和无流量走中性灰 —— 它们不是结果，用绿色会让人误以为已经完事了。
 */
function stateBadge(s: ListState): string {
  if (s === "publishing") {
    return `<span class="rounded-full bg-warning-soft px-2 py-0.5 text-[11px] font-semibold text-warning" title="正在发布/更新，跑完会自动变成已更新">更新中</span>`;
  }
  if (s === "failed") {
    return `<span class="rounded-full bg-danger-soft px-2 py-0.5 text-[11px] font-semibold text-danger" title="上一次发布失败，条目已退回可重发">失败</span>`;
  }
  if (s === "updated") {
    return `<span class="rounded-full bg-success-soft px-2 py-0.5 text-[11px] font-semibold text-success">已更新</span>`;
  }
  if (s === "nodata") {
    return `<span class="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-semibold text-ink-muted" title="这个站从没抓到过流量，反复跑只会白花钱">无流量</span>`;
  }
  return `<span class="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-semibold text-ink-secondary">未更新</span>`;
}

/**
 * 通知工具榜层面的「运行记录」刷新。
 *
 * 任务列表的加载与轮询都在 admin-tools.ts（只有看见 running 任务才会开 12 秒轮询）；
 * 这边提交完不发信号的话，顶部那 4 行要等下一次手动刷新/切页签才会出现新任务。
 */
function notifyJobs(): void {
  window.dispatchEvent(new CustomEvent("horizons:jobs-changed"));
}

/** 待审核条目的阶段标签：可发布 / 发布失败可重发 */
function pendingBadge(stage: string): string {
  return stage === "publish_failed"
    ? `<span class="rounded-full bg-danger-soft px-2 py-0.5 text-[11px] font-semibold text-danger">发布失败</span>`
    : `<span class="rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-semibold text-primary">待发布</span>`;
}

/* -------------------------------- 渲染 -------------------------------- */

function renderMeta(resp: ListedResp): void {
  const meta = $("tools-listed-meta");
  if (resp.message) {
    meta.textContent = resp.message;
    return;
  }
  // 版本分布直接摊开：每月跑一轮就多一行，比只报「未更新 197 条」有用得多
  const dist = resp.versions.map((v) => `${v.version} ${v.count}`).join(" / ");
  meta.textContent =
    `当前版本 ${resp.version.slice(0, 10)}｜目标 ${resp.targetVersion}｜` +
    `共 ${resp.all ?? resp.total} 条（${dist}${resp.nodata ? ` / 无数据 ${resp.nodata}` : ""}）`;
}

/**
 * 版本下拉：选项来自接口返回的版本清单。
 *
 * 跑过哪几个月就列哪几个，不写死、不用改代码 —— 这是换成版本号筛选的主要好处。
 * 条数直接写在选项里，不点开也知道哪个月还有多少没补。
 */
function fillVersionOptions(resp: ListedResp): void {
  const sel = $("tools-listed-status") as HTMLSelectElement;
  const opts = ['<option value="all">全部版本</option>'];
  for (const v of resp.versions) {
    opts.push(`<option value="${v.version}">${v.version} · ${v.count} 条</option>`);
  }
  if (resp.nodata) opts.push(`<option value="none">无数据 · ${resp.nodata} 条</option>`);
  sel.innerHTML = opts.join("");
  /*
   * 选中的版本可能这次响应里已经不存在了（那个月的条目全被重采掉），
   * 此时 select.value 会是空串，得把筛选条件一起回落，否则列表空着却看不出原因。
   */
  sel.value = state.versionFilter;
  if (sel.value !== state.versionFilter) {
    state.versionFilter = "all";
    sel.value = "all";
  }
}

function renderRows(): void {
  const body = $("tools-listed-body");
  if (state.items.length === 0) {
    body.innerHTML = `<tr><td colspan="11" class="px-3 py-8 text-center text-ink-muted">没有符合条件的条目</td></tr>`;
  } else {
    body.innerHTML = state.items
      .map((r) => {
        const checked = state.picked.has(r.domain) ? "checked" : "";
        const ver = fmtVersion(r.snapshotVersion);
        const prevText = r.prevVisits != null ? `上月 ${fmtVisits(r.prevVisits)}` : "无上月";
        return `<tr data-listed-open="${esc(r.domain)}" class="cursor-pointer align-top transition hover:bg-surface-2/60">
          <td class="px-3 py-2.5 pt-3">
            <input type="checkbox" data-listed-pick="${esc(r.domain)}" ${checked} class="accent-primary" />
          </td>
          <td class="px-3 py-2.5 pt-3 tabular-nums text-ink-muted">#${r.rank}</td>
          <td class="px-3 py-2.5 pt-3">
            <a href="/tools/${esc(r.domain)}" target="_blank" rel="noopener"
               class="block max-w-[170px] truncate font-medium text-primary hover:underline"
               title="在新窗口打开线上详情页">${esc(r.name)}</a>
            <div class="max-w-[170px] truncate text-[11px] text-ink-muted">${esc(r.domain)}</div>
          </td>
          <td class="px-3 py-2.5 pt-3">
            ${
              r.description
                ? `<p class="line-clamp-2 max-w-[300px] text-[11px] leading-[1.45] text-ink-secondary"
                      title="${esc(r.description)}">${esc(r.description)}</p>`
                : `<span class="text-ink-muted">—</span>`
            }
          </td>
          <td class="whitespace-nowrap px-3 py-2.5 pt-3 text-right tabular-nums ${r.snapshotVersion == null ? "text-ink-muted" : "text-ink-secondary"}"
              title="版本 ${ver} = ${esc(fmtMonth(r.snapshotMonth))} 的流量数据">${ver}</td>
          <td class="whitespace-nowrap px-3 py-2.5 pt-3 text-right">
            <div class="font-medium tabular-nums">${fmtVisits(r.monthlyVisits)}</div>
            <div class="text-[11px] tabular-nums text-ink-muted">${prevText}</div>
          </td>
          <td class="px-3 py-2.5 pt-3 text-right">${fmtMom(r.growth)}</td>
          <td class="px-3 py-2.5 pt-3 text-right tabular-nums text-ink-muted">${fmtHeat(r.heatScore)}</td>
          <td class="whitespace-nowrap px-3 py-2.5 pt-3 text-ink-muted">${r.analyzedAt ? fmtTime(r.analyzedAt) : "—"}</td>
          <td class="px-3 py-2.5 pt-3">${stateBadge(r.state)}</td>
          <td class="whitespace-nowrap px-3 py-2.5 pt-3">
            <div class="flex items-center gap-1">
              <button type="button" data-raw-open="${esc(r.domain)}"
                      class="rounded-md border border-border px-2 py-1 text-[11px] text-ink-muted transition hover:border-border-strong hover:bg-surface-2 hover:text-ink"
                      title="看这个域名最近一次采集的接口原文">原文</button>
              <button type="button" data-delist="${esc(r.domain)}"
                      class="rounded-md border border-border px-2 py-1 text-[11px] text-ink-secondary transition hover:border-border-strong hover:bg-surface-2 hover:text-ink"
                      title="从线上榜单下掉：不拦采集，但下次发布不会再带上它，站点重建后线上消失">下榜</button>
              <button type="button" data-blacklist="${esc(r.domain)}"
                      class="rounded-md border border-danger/40 px-2 py-1 text-[11px] text-danger transition hover:bg-danger-soft"
                      title="不是 AI 工具站：采集直接跳过、永不上榜">拉黑</button>
            </div>
          </td>
        </tr>`;
      })
      .join("");
  }

  $("tools-listed-page").textContent = `${state.page} / ${state.totalPages}`;
  ($("tools-listed-prev") as HTMLButtonElement).disabled = state.page <= 1;
  ($("tools-listed-next") as HTMLButtonElement).disabled = state.page >= state.totalPages;
  syncPicked();
}

function syncPicked(): void {
  const n = state.picked.size;
  const picked = $("tools-listed-picked");
  picked.textContent =
    n === 0
      ? "已选 0 条"
      : `已选 ${n} 条（${Math.ceil(n / BATCH)} 批，约 ${Math.ceil((n * SECONDS_PER_ITEM) / 60)} 分钟）`;
  ($("tools-listed-refresh-btn") as HTMLButtonElement).disabled = n === 0;
  ($("tools-listed-delist") as HTMLButtonElement).disabled = n === 0;
  ($("tools-listed-blacklist") as HTMLButtonElement).disabled = n === 0;
}

function renderPending(): void {
  const list = $("tools-refresh-list");
  const meta = $("tools-refresh-meta");
  const btn = $("tools-refresh-publish") as HTMLButtonElement;
  const badge = $("tools-refresh-badge");

  if (state.pending.length === 0) {
    list.innerHTML = "";
    meta.textContent = "还没有重采结果。在下方列表勾选条目后点「更新数据」。";
    btn.disabled = true;
    badge.classList.add("hidden");
    return;
  }

  const failed = state.pending.filter((r) => r.stage === "publish_failed").length;
  /*
   * 预览页是构建期产物（/preview 由 D1 工作区导出后静态生成），重采完不会立刻变，
   * 要等富化 workflow 末尾那次 Deploy Site 跑完（约 20 分钟）。不写清楚，
   * 审核员看到「预览还是 9 月、接口返回已是 10 月」只会以为是采集没生效。
   * 下面那行「旧 → 新」读的是库里的卡片，一定是本次采集的最新值。
   */
  meta.textContent =
    `${state.pending.length} 条已重采完成${failed ? `（${failed} 条发布失败可重发）` : ""}，` +
    `下方「旧 → 新」读的是库里最新值；预览页要等构建完成才是新数据，可点右上「刷新预览页」按需构建`;
  badge.textContent = String(state.pending.length);
  badge.classList.remove("hidden");
  btn.disabled = false;

  list.innerHTML = state.pending
    .map((r) => {
      const old = state.oldByDomain.get(r.domain.toLowerCase());
      const beforeVisits = fmtVisits(old?.monthlyVisits);
      const afterVisits = fmtVisits(r.monthlyVisits);
      const beforeMonth = fmtVersion(monthToVersion(old?.snapshotMonth));
      const afterMonth = fmtVersion(monthToVersion(r.snapshotMonth));
      // 用颜色标出「确实变了」，没变的条目一眼看出来是先不急着发的
      const changed = beforeVisits !== afterVisits || beforeMonth !== afterMonth;
      return `<div data-refresh-open="${esc(r.domain)}" class="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs hover:bg-surface-2/60">
        <div class="min-w-0">
          <a href="/preview/${esc(r.domain)}" target="_blank" rel="noopener"
             class="font-medium text-primary hover:underline"
             title="在新窗口预览待发布详情页（与线上同一套布局，需管理员登录；页面是构建产物，重采后要点「刷新预览页」构建一次才是新数据）">${esc(r.name)}</a>
          <span class="ml-2 text-[11px] text-ink-muted">${esc(r.domain)}</span>
          ${pendingBadge(r.stage)}
        </div>
        <div class="flex items-center gap-2 tabular-nums ${
          changed ? "text-ink" : "text-ink-muted"
        }">
          <span>${beforeVisits} → <strong>${afterVisits}</strong></span>
          <span class="text-ink-muted">${beforeMonth} → ${afterMonth}</span>
          <button type="button" data-raw-open="${esc(r.domain)}"
                  class="rounded-md border border-border px-1.5 py-0.5 text-[10px] text-ink-secondary transition hover:border-border-strong hover:text-ink"
                  title="看这个域名最近一次采集的接口原文：判断是接口没给这个月，还是我们没取到">接口返回</button>
        </div>
      </div>`;
    })
    .join("");
}

/* -------------------------------- 加载 -------------------------------- */

/*
 * 有「更新中」的条目就定时重拉：一轮跑批十几分钟，不轮询的话黄色会一直挂着，
 * 得手动刷新才知道跑完没有。没有 publishing 就自动停。
 */
let listedPollTimer: number | undefined;

function scheduleListedPoll(): void {
  window.clearTimeout(listedPollTimer);
  if (!state.items.some((r) => r.state === "publishing")) return;
  listedPollTimer = window.setTimeout(() => void loadListed(), 30_000);
}

async function loadListed(): Promise<void> {
  try {
    const resp = await apiGet<ListedResp>(
      `/tools/listed?page=${state.page}&pageSize=${state.pageSize}` +
        `&version=${encodeURIComponent(state.versionFilter)}&q=${encodeURIComponent(state.q)}`,
    );
    state.version = resp.version;
    state.items = resp.items;
    state.totalPages = Math.max(1, Math.ceil(resp.total / resp.pageSize));
    // 旧值只缓存一次就够：同一条目的线上值在这次会话里不会变（除非发布）
    for (const it of resp.items) state.oldByDomain.set(it.domain.toLowerCase(), it);
    fillVersionOptions(resp);
    renderMeta(resp);
    renderRows();
    scheduleListedPoll();
  } catch (e) {
    $("tools-listed-meta").textContent = `读取失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

async function loadPending(): Promise<void> {
  try {
    // 只取 refresh 来源：数据抓取那边的待发新条目与这里完全隔离
    const resp = await apiGet<PendingResp>(`/tools/staging?source=refresh&page=1&pageSize=50`);
    state.pending = resp.items.filter(
      (r) => r.stage === "enriched" || r.stage === "publish_failed",
    );
    renderPending();
  } catch {
    // 待审核区块读不到不该影响主列表，静默即可
  }
}

/* ----------------------------- 预览页重建 ----------------------------- */

interface BuildRun {
  id: number;
  status: string;
  conclusion: string | null;
  html_url: string;
  created_at?: string;
}

const BUILD_RUNNING = new Set(["queued", "requested", "waiting", "pending", "in_progress"]);

/**
 * 构建轮询只留一条链：切页签、点刷新都会重新调 loadBuildState，
 * 不先清掉旧定时器的话，构建期间会叠出好几条 30 秒轮询。
 */
let buildPollTimer: number | undefined;
function scheduleBuildPoll(): void {
  window.clearTimeout(buildPollTimer);
  buildPollTimer = window.setTimeout(() => void loadBuildState(), 30_000);
}

/**
 * 「刷新预览页」按钮的状态。
 *
 * 预览页是构建期产物，重采只改 D1；enrich-tools 的 refresh 批次不再自动构建，
 * 所以「现在能不能看新数据」只能在这里告诉管理员。状态取最近一次 deploy-site run。
 */
async function loadBuildState(): Promise<void> {
  window.clearTimeout(buildPollTimer);
  const box = $("tools-refresh-build-state");
  const btn = $<HTMLButtonElement>("tools-refresh-build");
  if (!box || !btn) return;

  try {
    const { run } = await apiGet<{ run: BuildRun | null }>("/tools/refresh-preview");
    if (!run) {
      box.textContent = "预览页：从未重建";
      btn.disabled = false;
      return;
    }
    if (BUILD_RUNNING.has(run.status)) {
      box.innerHTML = `<a href="${esc(run.html_url)}" target="_blank" rel="noopener" class="text-primary hover:underline">构建中，约 20 分钟</a>`;
      btn.disabled = true;
      // 构建要 20 分钟，别让「构建中」永远挂着：30 秒后自己再看一眼
      scheduleBuildPoll();
      return;
    }
    btn.disabled = false;
    if (run.conclusion === "success") {
      box.textContent = `预览页：${fmtTime(run.created_at)} 构建完成`;
    } else {
      const word = run.conclusion === "cancelled" ? "被取消" : "失败";
      box.innerHTML = `<a href="${esc(run.html_url)}" target="_blank" rel="noopener" class="text-danger hover:underline">上次构建${word}</a>`;
    }
  } catch {
    // 读不到构建状态不影响审核，按钮照常可点
    box.textContent = "";
    btn.disabled = false;
  }
}

async function buildPreview(): Promise<void> {
  if (
    !window.confirm(
      "将重新构建整站以刷新预览页，约 20 分钟。\n" +
        "构建期间线上页面完全不受影响（内容是上一版，和现在一样），只是预览页要等构建完才有新数据。\n\n确认开始？",
    )
  ) {
    return;
  }

  const btn = $<HTMLButtonElement>("tools-refresh-build");
  const box = $("tools-refresh-build-state");
  btn.disabled = true;
  box.textContent = "正在提交…";
  try {
    const { run } = await apiPost<{ run: BuildRun | null }>("/tools/refresh-preview", {});
    box.innerHTML = run
      ? `<a href="${esc(run.html_url)}" target="_blank" rel="noopener" class="text-primary hover:underline">构建中，约 20 分钟</a>`
      : "已提交，稍后自动刷新状态";
    scheduleBuildPoll();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    box.textContent = "";
    window.alert(msg.includes("正在构建") ? msg : `提交失败：${msg}`);
    void loadBuildState();
  }
}

async function refreshAll(): Promise<void> {
  // 待审核要先拿到线上旧值才能做对比，顺序不能反
  await loadListed();
  await loadPending();
  // 构建状态与列表无关，别让它拖慢主列表
  void loadBuildState();
}

/* ----------------------------- 接口原始返回 ----------------------------- */

interface RawRecord {
  source: string;
  period: string | null;
  ok: boolean;
  via: string | null;
  costUsd: number;
  error: string | null;
  fetchedAt: string | null;
  bytes: number;
  /** 原文超出体积上限，只回了月份摘要 */
  payloadOmitted: boolean;
  months: { month: string; visits: number }[];
  payload: unknown;
}

interface RawResp {
  domain: string;
  records: RawRecord[];
  history: { month: string; visits: number; source: string | null }[];
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/**
 * 月份序列摊成一行：审核时最常问的就是「接口到底给到哪个月」，
 * 数字看不出月份，原文一屏放不下，只有这个视图能秒答。
 */
function monthsStrip(months: RawRecord["months"]): string {
  if (months.length === 0) {
    return `<p class="text-[11px] text-ink-muted">原文里没有月度序列字段（这个源只给单点值）</p>`;
  }
  const latest = months[months.length - 1].month;
  const cells = months
    .map((m) => {
      const hot = m.month === latest;
      return `<div class="flex min-w-[78px] flex-col rounded-lg border px-2 py-1 ${
        hot ? "border-primary/40 bg-primary-soft" : "border-border"
      }">
        <span class="text-[10px] ${hot ? "text-primary" : "text-ink-muted"}">${esc(m.month)}</span>
        <span class="tabular-nums ${hot ? "font-semibold text-ink" : "text-ink-secondary"}">${fmtVisits(m.visits)}</span>
      </div>`;
    })
    .join("");
  return `<div class="flex flex-wrap items-center gap-1.5">${cells}</div>`;
}

function rawRecordBlock(r: RawRecord): string {
  const meta = [
    r.period ? `period ${r.period}` : "",
    r.fetchedAt ? fmtTime(r.fetchedAt) : "",
    r.costUsd > 0 ? `$${r.costUsd.toFixed(3)}` : "$0",
    fmtBytes(r.bytes),
    r.via ? `via ${r.via}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const badge = r.ok
    ? `<span class="rounded-full bg-primary-soft px-1.5 py-0.5 text-[10px] font-semibold text-primary">成功</span>`
    : `<span class="rounded-full bg-danger-soft px-1.5 py-0.5 text-[10px] font-semibold text-danger">失败</span>`;

  const json =
    r.payload === null
      ? `<p class="mt-2 text-[10px] text-ink-muted">${
          r.payloadOmitted
            ? "原文超过 96 KB，没发回前端；可以用 wrangler d1 直接查 collect_raw"
            : "原文为空或不是 JSON"
        }</p>`
      : `<details class="mt-2">
          <summary class="cursor-pointer text-[11px] text-ink-muted transition hover:text-ink">展开原始 JSON</summary>
          <pre class="mt-2 max-h-72 overflow-auto rounded-lg bg-surface-2 p-3 text-[11px] leading-relaxed whitespace-pre-wrap break-all">${esc(
            JSON.stringify(r.payload, null, 2),
          )}</pre>
        </details>`;

  return `<section class="rounded-xl border border-border">
    <header class="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
      <div class="flex items-center gap-1.5"><span class="font-medium">${esc(r.source)}</span>${badge}</div>
      <span class="text-[10px] text-ink-muted">${esc(meta)}</span>
    </header>
    <div class="px-3 py-2">
      ${r.error ? `<p class="mb-2 text-[11px] text-danger">${esc(r.error)}</p>` : ""}
      ${monthsStrip(r.months)}
      ${json}
    </div>
  </section>`;
}

function trafficHistoryBlock(rows: RawResp["history"]): string {
  if (rows.length === 0) {
    return `<p class="rounded-xl border border-dashed border-border px-3 py-2 text-[11px] text-ink-muted">
      traffic_history 里还没有这个域名 —— 趋势图只能靠单点值，月份切换后就会重新数
    </p>`;
  }
  const items = rows
    .map(
      (h) =>
        `<span class="rounded border border-border px-1.5 py-0.5 tabular-nums text-ink-secondary">${esc(h.month)} <strong class="text-ink">${fmtVisits(h.visits)}</strong></span>`,
    )
    .join("");
  return `<section class="rounded-xl border border-border px-3 py-2">
    <p class="text-[11px] text-ink-muted">库里累积的 traffic_history（趋势图读这个，不是接口原文）</p>
    <div class="mt-1.5 flex flex-wrap items-center gap-1.5">${items}</div>
  </section>`;
}

function closeRaw(): void {
  const box = $("raw-json");
  box.classList.add("hidden");
  box.classList.remove("flex");
}

/**
 * 卡片上看到的都是解析后的结果，字段不对劲时无法区分「接口没给」和「我们没取」。
 * 这个抽屉把 collect_raw 原文和解析出的月份摆在一起，判断依据一次给足。
 */
async function showRaw(domain: string): Promise<void> {
  const box = $("raw-json");
  const body = $("raw-json-body");
  $("raw-json-title").textContent = domain;
  $("raw-json-sub").textContent = "读取采集原文…";
  body.innerHTML = `<p class="py-8 text-center text-ink-muted">读取中…</p>`;
  box.classList.remove("hidden");
  box.classList.add("flex");

  try {
    const resp = await apiGet<RawResp>(`/tools/raw?domain=${encodeURIComponent(domain)}`);
    const records = resp.records ?? [];
    $("raw-json-sub").textContent = records.length
      ? `${records.length} 个采集源｜traffic_history ${resp.history.length} 个月`
      : "这个域名还没有采集记录（可能没跑过采集，或被清过）";
    body.innerHTML = [
      records.map(rawRecordBlock).join('<div class="h-2"></div>'),
      trafficHistoryBlock(resp.history),
    ].join("");
  } catch (e) {
    body.innerHTML = `<p class="py-8 text-center text-danger">读取失败：${esc(
      e instanceof Error ? e.message : String(e),
    )}</p>`;
  }
}

/* -------------------------------- 交互 -------------------------------- */

function bind(): void {
  document.querySelectorAll<HTMLElement>("[data-tools-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.dataset.toolsView;
      document
        .querySelectorAll<HTMLElement>("[data-tools-view]")
        .forEach((b) => b.dataset.active = String(b === btn));
      $("tools-view-fetch").hidden = view !== "fetch";
      $("tools-view-listed").hidden = view !== "listed";
      $("tools-view-rejected").hidden = view !== "rejected";
      $("tools-view-blacklist").hidden = view !== "blacklist";
      if (view === "listed") void refreshAll();
      if (view === "blacklist") void loadBlacklist();
      // 每次切进来都重拉：别的地方刚拒/刚放回的条目，缓存里那份已经不准了
      if (view === "rejected") void loadRejected();
    });
  });

  $("tools-listed-delist").addEventListener("click", () => {
    void delistDomains([...state.picked]);
  });

  $("tools-listed-blacklist").addEventListener("click", () => {
    void blacklistDomains([...state.picked]);
  });

  $("tools-blacklist-search").addEventListener(
    "input",
    debounce(() => {
      blacklistQuery = ($("tools-blacklist-search") as HTMLInputElement).value.trim().toLowerCase();
      renderBlacklist();
    }, 200),
  );

  $("tools-blacklist-body").addEventListener("click", (event) => {
    const key = (event.target as HTMLElement).closest<HTMLElement>("[data-blacklist-release]")
      ?.dataset.blacklistRelease;
    if (key) void releaseBlacklist(key);
  });

  /* ---- 拒绝列表 ---- */
  $("tools-rejected-search").addEventListener(
    "input",
    debounce(() => {
      rejectedState.q = ($("tools-rejected-search") as HTMLInputElement).value.trim();
      rejectedState.page = 1;
      rejectedState.picked.clear();
      void loadRejected();
    }, 200),
  );

  $("tools-rejected-select-all").addEventListener("change", (event) => {
    const all = (event.target as HTMLInputElement).checked;
    for (const r of rejectedState.items) {
      if (all) rejectedState.picked.add(r.domain);
      else rejectedState.picked.delete(r.domain);
    }
    renderRejected();
  });

  // 行内勾选是动态渲染的，统一走事件委托
  $("tools-rejected-body").addEventListener("change", (event) => {
    const box = (event.target as HTMLElement).closest<HTMLInputElement>("[data-rejected-select]");
    const domain = box?.dataset.rejectedSelect;
    if (!box || !domain) return;
    if (box.checked) rejectedState.picked.add(domain);
    else rejectedState.picked.delete(domain);
    syncRejectedControls();
  });

  $("tools-rejected-body").addEventListener("click", (event) => {
    const domain = (event.target as HTMLElement).closest<HTMLElement>("[data-rejected-restore]")
      ?.dataset.rejectedRestore;
    if (domain) void restoreRejected([domain]);
  });

  $("tools-rejected-pager").addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLElement>("[data-rejected-page]");
    const page = Number(btn?.dataset.rejectedPage);
    if (!btn || !Number.isFinite(page) || page < 1) return;
    rejectedState.page = page;
    void loadRejected();
  });

  $("tools-rejected-restore").addEventListener("click", () => {
    void restoreRejected([...rejectedState.picked]);
  });

  $("tools-listed-status").addEventListener("change", () => {
    state.versionFilter = ($("tools-listed-status") as HTMLSelectElement).value || "all";
    state.page = 1;
    void loadListed();
  });

  $("tools-listed-search").addEventListener(
    "input",
    debounce(() => {
      state.q = ($("tools-listed-search") as HTMLInputElement).value.trim();
      state.page = 1;
      void loadListed();
    }, 300),
  );

  $("tools-listed-body").addEventListener("change", (event) => {
    const box = (event.target as HTMLElement).closest<HTMLInputElement>("[data-listed-pick]");
    if (!box) return;
    const domain = box.dataset.listedPick;
    if (!domain) return;
    if (box.checked) state.picked.add(domain);
    else state.picked.delete(domain);
    syncPicked();
  });

  /*
   * 行可点：这条列表的用途是「核对线上到底长什么样」，
   * 勾选框和名字链接各管各的，其余区域整行都算，不用瞄准。
   */
  $("tools-listed-body").addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    // 「原文」按钮得先拦下来，否则会被整行点击吃掉，跳去详情页
    const rawDomain = target.closest<HTMLElement>("[data-raw-open]")?.dataset.rawOpen;
    if (rawDomain) {
      void showRaw(rawDomain);
      return;
    }
    // 下榜/拉黑同样是按钮，必须在「button 直接 return」之前处理
    const delistDomain = target.closest<HTMLElement>("[data-delist]")?.dataset.delist;
    if (delistDomain) {
      void delistDomains([delistDomain]);
      return;
    }
    const blacklistDomain = target.closest<HTMLElement>("[data-blacklist]")?.dataset.blacklist;
    if (blacklistDomain) {
      void blacklistDomains([blacklistDomain]);
      return;
    }
    if (target.closest("input, a, button")) return;
    const domain = target.closest<HTMLElement>("[data-listed-open]")?.dataset.listedOpen;
    if (domain) window.open(`/tools/${encodeURIComponent(domain)}`, "_blank", "noopener");
  });

  // 待审核整行同理：点一下预览「发布后会是什么样」，不用先点发布再后悔
  $("tools-refresh-list").addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const rawDomain = target.closest<HTMLElement>("[data-raw-open]")?.dataset.rawOpen;
    if (rawDomain) {
      void showRaw(rawDomain);
      return;
    }
    if (target.closest("a, button")) return;
    const domain = target.closest<HTMLElement>("[data-refresh-open]")?.dataset.refreshOpen;
    if (domain) window.open(`/preview/${encodeURIComponent(domain)}`, "_blank", "noopener");
  });

  $("tools-listed-selectpage").addEventListener("click", () => {
    // 再点一次是「取消本页」，避免误选后只能一个个取消
    const allPicked = state.items.every((r) => state.picked.has(r.domain));
    for (const r of state.items) {
      if (allPicked) state.picked.delete(r.domain);
      else state.picked.add(r.domain);
    }
    renderRows();
  });

  $("tools-listed-prev").addEventListener("click", () => {
    if (state.page <= 1) return;
    state.page -= 1;
    void loadListed();
  });

  $("tools-listed-next").addEventListener("click", () => {
    if (state.page >= state.totalPages) return;
    state.page += 1;
    void loadListed();
  });

  $("tools-listed-refresh-btn").addEventListener("click", () => {
    void submitRefresh();
  });

  $("tools-refresh-build").addEventListener("click", () => {
    void buildPreview();
  });

  $("tools-refresh-publish").addEventListener("click", () => {
    void publishRefresh();
  });

  $("raw-json-close").addEventListener("click", closeRaw);
  $("raw-json").addEventListener("click", (event) => {
    if (event.target === $("raw-json")) closeRaw();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("raw-json").classList.contains("hidden")) closeRaw();
  });
}

async function submitRefresh(): Promise<void> {
  const domains = [...state.picked];
  if (domains.length === 0) return;

  const collect = ($("tools-opt-collect") as HTMLInputElement).checked;
  const rewrite = ($("tools-opt-rewrite") as HTMLInputElement).checked;
  if (!collect && !rewrite) {
    window.alert("「重新采集」和「重跑文案」至少选一个，否则什么都不会发生");
    return;
  }

  const batches = Math.ceil(domains.length / BATCH);
  const minutes = Math.ceil((domains.length * SECONDS_PER_ITEM) / 60);
  const jobs = collect && rewrite ? "重新采集 + 重跑文案" : collect ? "只重新采集" : "只重跑文案";
  if (
    !window.confirm(
      `将更新 ${domains.length} 条（${jobs}）。\n` +
        `预计 ${minutes} 分钟${batches > 1 ? `，分 ${batches} 批串行排队` : ""}。\n\n` +
        `结果先进「更新待审核」，不会直接改线上。\n\n确认提交？`,
    )
  ) {
    return;
  }

  const btn = $("tools-listed-refresh-btn") as HTMLButtonElement;
  const meta = $("tools-refresh-meta");
  const chunks: string[][] = [];
  for (let i = 0; i < domains.length; i += BATCH) chunks.push(domains.slice(i, i + BATCH));

  btn.disabled = true;
  const submitted: string[] = [];
  const failures: string[] = [];
  try {
    for (let i = 0; i < chunks.length; i++) {
      const batch = chunks[i];
      // 每批提交要十几秒才返回，多批时不给进度就像卡死了
      if (chunks.length > 1) {
        meta.textContent = `正在提交第 ${i + 1}/${chunks.length} 批（${batch.length} 条）…`;
      }
      try {
        await apiPost("/tools/refresh", { domains: batch, collect, rewrite });
        submitted.push(...batch);
        notifyJobs();
      } catch (e) {
        // 一批失败就停：后面几批大概率同一原因（超限/令牌/配额），
        // 继续发只会堆出一串失败任务，还得逐条排查
        failures.push(`第 ${i + 1} 批（${batch.length} 条）：${e instanceof Error ? e.message : String(e)}`);
        break;
      }
    }
  } finally {
    btn.disabled = false;
  }

  // 只摘掉真正提交上去的勾选：失败那批留着，用户点一下就能重试
  for (const d of submitted) state.picked.delete(d);
  renderRows();

  const remain = domains.length - submitted.length;
  meta.textContent = failures.length
    ? `已提交 ${submitted.length}/${domains.length} 条，${remain} 条未提交。未提交的仍保持勾选，可直接重试。`
    : `已提交 ${submitted.length} 条${chunks.length > 1 ? `（分 ${chunks.length} 批串行）` : ""}，预计 ${minutes} 分钟。跑完会自动出现在这里，「数据抓取」那边不会出现这些条目。`;

  if (failures.length) {
    window.alert(`提交未全部成功：\n${failures.join("\n")}\n\n已完成 ${submitted.length} 条，剩余 ${remain} 条保持勾选。`);
  }

  if (submitted.length) {
    // Actions 起跑要十几秒，先给个反馈再定时拉
    window.setTimeout(() => void refreshAll(), 30_000);
  }
}

async function publishRefresh(): Promise<void> {
  const n = state.pending.length;
  if (n === 0) return;
  if (
    !window.confirm(
      `将发布 ${n} 条更新，覆盖线上同名条目（未重采的字段保持原值）。\n` +
        `发布后榜单会按最新流量重新排名，并触发站点重建。\n\n确认发布？`,
    )
  ) {
    return;
  }

  const btn = $("tools-refresh-publish") as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = "已提交";
  try {
    // 不传 domains：脚本会按 --kind refresh 自己挑，不会碰到新条目
    await apiPost("/tools/publish", { kind: "refresh", note: `线上更新 ${n} 条` });
    $("tools-refresh-meta").textContent = "发布任务已提交，跑完会从「更新待审核」消失。";
    notifyJobs();
    window.setTimeout(() => void refreshAll(), 30_000);
  } catch (e) {
    btn.disabled = false;
    window.alert(`发布失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    window.setTimeout(() => {
      btn.textContent = "发布更新";
    }, 8000);
  }
}

/* ---------------------------- 黑名单 / 下榜 ---------------------------- */

interface BlacklistRow {
  itemKey: string;
  name: string;
  url: string;
  description: string | null;
  monthlyVisits: number | null;
  snapshotMonth: string | null;
  note: string | null;
  createdAt: number;
}

let blacklistItems: BlacklistRow[] = [];
let blacklistQuery = "";

async function loadBlacklist(): Promise<void> {
  const body = $("tools-blacklist-body");
  const meta = $("tools-blacklist-meta");
  meta.textContent = "正在读取…";
  try {
    const resp = await apiGet<{ total: number; items: BlacklistRow[] }>("/tools/blacklist");
    blacklistItems = resp.items;
    meta.textContent = resp.total
      ? `${resp.total} 个域名被拉黑：采集时直接跳过，不买流量也不进队列；释放后才会重新进入采集链路`
      : "黑名单是空的。在「线上榜单」里勾选后点「加入黑名单」，或点行内的「拉黑」。";
    renderBlacklist();
  } catch (e) {
    meta.textContent = "读取失败";
    body.innerHTML = `<tr><td colspan="6" class="px-3 py-8 text-center text-danger">${esc(
      e instanceof Error ? e.message : String(e),
    )}</td></tr>`;
  }
}

function renderBlacklist(): void {
  const body = $("tools-blacklist-body");
  const rows = blacklistQuery
    ? blacklistItems.filter((r) => `${r.name} ${r.itemKey}`.toLowerCase().includes(blacklistQuery))
    : blacklistItems;

  if (rows.length === 0) {
    body.innerHTML = `<tr><td colspan="6" class="px-3 py-8 text-center text-ink-muted">${
      blacklistQuery ? "没有匹配的域名" : "黑名单为空"
    }</td></tr>`;
    return;
  }

  body.innerHTML = rows
    .map((r) => {
      const shown = r.url.replace(/^https?:\/\//, "").replace(/\/$/, "");
      return `<tr class="align-top">
        <td class="px-3 py-2.5">
          <div class="max-w-[210px] truncate font-medium">${esc(r.name)}</div>
          ${r.note ? `<div class="max-w-[210px] truncate text-[11px] text-ink-muted" title="${esc(r.note)}">${esc(r.note)}</div>` : ""}
        </td>
        <td class="px-3 py-2.5">
          <a href="${esc(r.url)}" target="_blank" rel="noopener"
             class="block max-w-[210px] truncate text-primary hover:underline"
             title="${esc(r.url)}">${esc(shown)}</a>
        </td>
        <td class="px-3 py-2.5">
          ${
            r.description
              ? `<p class="line-clamp-2 max-w-[320px] text-[11px] leading-[1.45] text-ink-secondary" title="${esc(r.description)}">${esc(r.description)}</p>`
              : `<span class="text-ink-muted">—</span>`
          }
        </td>
        <td class="whitespace-nowrap px-3 py-2.5 text-right tabular-nums">
          <div class="font-medium">${fmtVisits(r.monthlyVisits)}</div>
          <div class="text-[11px] text-ink-muted">${esc(fmtMonth(r.snapshotMonth))}</div>
        </td>
        <td class="whitespace-nowrap px-3 py-2.5 text-ink-muted">${esc(fmtTime(r.createdAt))}</td>
        <td class="whitespace-nowrap px-3 py-2.5">
          <button type="button" data-blacklist-release="${esc(r.itemKey)}"
                  class="rounded-md border border-border px-2 py-1 text-[11px] text-ink-secondary transition hover:border-border-strong hover:bg-surface-2 hover:text-ink"
                  title="解除黑名单：只放开采集判断，不会自动重新采集或上榜">释放</button>
        </td>
      </tr>`;
    })
    .join("");
}

async function releaseBlacklist(key: string): Promise<void> {
  if (
    !window.confirm(
      `把 ${key} 从黑名单释放？\n\n` +
        `释放只解除「采集跳过」的判断，不会自动重新采集，也不会自动回到线上榜单；\n` +
        `要等下次扫描、或你手动提交这个域名时才会重新进入链路。`,
    )
  ) {
    return;
  }
  try {
    await apiDelete<{ removed: number }>(`/tools/blacklist/${encodeURIComponent(key)}`);
    blacklistItems = blacklistItems.filter((r) => r.itemKey !== key);
    $("tools-blacklist-meta").textContent = `${blacklistItems.length} 个域名被拉黑：采集时直接跳过，不买流量也不进队列`;
    renderBlacklist();
  } catch (e) {
    window.alert(`释放失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * 拉黑 / 下榜之后的提示。
 *
 * 这两个动作只改数据库和队列；线上是构建期固化的静态页，榜单上真要少一行，
 * 得重建一次才生效。所以提示里必须说清「线上什么时候变」，否则点完就以为完事了。
 *
 * 用 toast 不用 alert：重建要等 20 分钟，这不是需要确认的事，挡住后续操作反而碍事。
 * 两处调用（待审队列行内拉黑、榜单页批量拉黑/下榜）共用这一份文案，免得口径走偏。
 */
export function showExclusionToast(
  kind: "blacklist" | "delist",
  r: { count: number; listed: number; republishing: boolean },
): void {
  const parts: string[] =
    kind === "blacklist" ? [`已拉黑 ${r.count} 个`] : [`已下榜 ${r.count} 个`];

  if (r.listed === 0) {
    // 拉黑的站本来就不在榜上：库改了但页面没变，不用白等一次构建
    parts.push("线上榜单里没有这些站，不需要重建");
  } else if (r.republishing) {
    parts.push("站点重建已触发，约 20 分钟后线上生效");
  } else {
    parts.push("重建没有触发，需要你手动重新构建，线上才会消失");
  }

  showToast(parts.join(" · "), r.listed > 0 && !r.republishing ? 10_000 : 6000);
}

async function blacklistDomains(domains: string[]): Promise<void> {
  if (domains.length === 0) return;
  if (
    !window.confirm(
      `将 ${domains.length} 个域名加入黑名单。\n\n` +
        `加入后：采集直接跳过（连流量都不买）、从待审核队列移除、不再出现在线上榜单。\n` +
        `确认不是 AI 工具站再操作，加入后可以在「黑名单」页签释放。\n\n确认？`,
    )
  ) {
    return;
  }

  const btn = $<HTMLButtonElement>("tools-listed-blacklist");
  btn.disabled = true;
  try {
    const resp = await apiPost<{
      added: number;
      cleared: number;
      listed: number;
      republishing: boolean;
      runUrl: string | null;
    }>("/tools/blacklist", { domains });
    showExclusionToast("blacklist", {
      count: resp.added,
      listed: resp.listed,
      republishing: resp.republishing,
    });
    state.picked.clear();
    await refreshAll();
  } catch (e) {
    window.alert(`加入黑名单失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    btn.disabled = state.picked.size === 0;
  }
}

async function delistDomains(domains: string[]): Promise<void> {
  if (domains.length === 0) return;
  if (
    !window.confirm(
      `将 ${domains.length} 个域名从线上榜单下掉。\n\n` +
        `下榜不进黑名单：采集仍可能重新采到它，但发布侧会排除，需要你手动重新发布才会回到线上。\n` +
        `站点重建约 20 分钟，跑完线上才算真正消失。\n\n确认？`,
    )
  ) {
    return;
  }

  const btn = $<HTMLButtonElement>("tools-listed-delist");
  btn.disabled = true;
  try {
    const resp = await apiPost<{
      removed: number;
      skipped: number;
      republishing: boolean;
      runUrl: string | null;
    }>("/tools/delist", { domains });
    showExclusionToast("delist", {
      count: resp.removed,
      listed: resp.removed,
      republishing: resp.republishing,
    });
    state.picked.clear();
    await refreshAll();
  } catch (e) {
    window.alert(`下榜失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    btn.disabled = state.picked.size === 0;
  }
}

/* ------------------------------ 拒绝列表 ------------------------------ */

/**
 * 拒绝列表的一行。
 *
 * 与「拒绝池重查」同一个来源（GET /tools/rejected），只取用得上的字段：
 * 这个页签回答的是「哪些被拒了、要不要放回去」，不看重查次数和快照月份。
 */
interface RejectedRow {
  domain: string;
  name: string;
  url: string | null;
  description: string | null;
  monthlyVisits: number | null;
  tier: string | null;
  reason: string | null;
  kind: string;
  updatedAt: number;
  /** 只有 item_key 的占位行：从来没被采集过 */
  untouched?: boolean;
}

const REJECTED_PAGE_SIZE = 50;

const rejectedState = {
  page: 1,
  q: "",
  total: 0,
  items: [] as RejectedRow[],
  picked: new Set<string>(),
  /** 请求序号：搜索框连续输入时丢掉过期响应，否则慢的那次会把新结果盖回去 */
  seq: 0,
};

async function loadRejected(): Promise<void> {
  const body = $("tools-rejected-body");
  const meta = $("tools-rejected-meta");
  const seq = ++rejectedState.seq;
  meta.textContent = "正在读取…";

  const params = new URLSearchParams({
    page: String(rejectedState.page),
    pageSize: String(REJECTED_PAGE_SIZE),
    // 刚被拒的排前面：会来这个页签，多半是「刚才拒错了想捞回来」
    sort: "newest",
  });
  if (rejectedState.q) params.set("q", rejectedState.q);

  try {
    const resp = await apiGet<{ total: number; items: RejectedRow[] }>(
      `/tools/rejected?${params.toString()}`,
    );
    // 晚到的旧响应：直接扔掉，别把新一页的数据覆盖掉
    if (seq !== rejectedState.seq) return;

    rejectedState.total = resp.total;
    rejectedState.items = resp.items;
    // 勾选只保留当前页还存在的：放回或别人处理掉的不能继续算在「放回 N 个」里
    const visible = new Set(resp.items.map((r) => r.domain));
    for (const d of [...rejectedState.picked]) if (!visible.has(d)) rejectedState.picked.delete(d);

    meta.textContent = resp.total
      ? `共 ${resp.total} 条被拒：放回只退回「待发布候选 · 已确认」，不重新采集`
      : rejectedState.q
        ? "没有匹配的条目"
        : "拒绝列表是空的：审核时点过「拒绝」的条目会出现在这里";
    renderRejected();
  } catch (e) {
    meta.textContent = "读取失败";
    body.innerHTML = `<tr><td colspan="7" class="px-3 py-8 text-center text-danger">${esc(
      e instanceof Error ? e.message : String(e),
    )}</td></tr>`;
  }
}

function renderRejected(): void {
  const body = $("tools-rejected-body");
  const rows = rejectedState.items;

  if (rows.length === 0) {
    body.innerHTML = `<tr><td colspan="7" class="px-3 py-8 text-center text-ink-muted">没有符合条件的条目</td></tr>`;
  } else {
    body.innerHTML = rows
      .map((r) => {
        const checked = rejectedState.picked.has(r.domain) ? " checked" : "";
        const shown = (r.url ?? `https://${r.domain}`).replace(/^https?:\/\//, "").replace(/\/$/, "");
        const untouched = r.untouched
          ? `<span class="ml-1 rounded bg-surface-2 px-1 py-0.5 text-[10px] text-ink-muted" title="库里只有域名，从没采到过卡片：放回后会按待富化处理">未采集</span>`
          : "";
        return `<tr class="align-top">
          <td class="px-3 py-2.5">
            <input type="checkbox" data-rejected-select="${esc(r.domain)}" class="h-3.5 w-3.5 rounded border-border"${checked} aria-label="选择 ${esc(r.name)}" />
          </td>
          <td class="px-3 py-2.5">
            <div class="max-w-[210px] truncate font-medium">${esc(r.name)}</div>
            ${
              r.description
                ? `<div class="mt-0.5 max-w-[210px] truncate text-[11px] text-ink-muted" title="${esc(r.description)}">${esc(r.description)}</div>`
                : ""
            }
          </td>
          <td class="px-3 py-2.5">
            <a href="${esc(r.url ?? `https://${r.domain}`)}" target="_blank" rel="noopener"
               class="block max-w-[190px] truncate text-primary hover:underline"
               title="${esc(r.url ?? r.domain)}">${esc(shown)}</a>
            ${untouched}
          </td>
          <td class="px-3 py-2.5">
            <div class="max-w-[260px] truncate text-[11px] text-ink-muted" title="${esc(r.reason ?? "")}">${esc(r.reason ?? "—")}</div>
          </td>
          <td class="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-ink-secondary">${fmtVisits(r.monthlyVisits)}</td>
          <td class="whitespace-nowrap px-3 py-2.5 text-ink-muted">${esc(fmtTime(r.updatedAt))}</td>
          <td class="whitespace-nowrap px-3 py-2.5">
            <button type="button" data-rejected-restore="${esc(r.domain)}"
                    class="rounded-md border border-border px-2 py-1 text-[11px] text-ink-secondary transition hover:border-border-strong hover:bg-surface-2 hover:text-ink"
                    title="不重新采集，直接退回「待发布候选 · 已确认」，之后可被富化">放回待富化</button>
          </td>
        </tr>`;
      })
      .join("");
  }

  const selectAll = $<HTMLInputElement>("tools-rejected-select-all");
  selectAll.checked = rows.length > 0 && rows.every((r) => rejectedState.picked.has(r.domain));
  selectAll.disabled = rows.length === 0;

  const pages = Math.max(1, Math.ceil(rejectedState.total / REJECTED_PAGE_SIZE));
  $("tools-rejected-pager").innerHTML = `<span>第 ${rejectedState.page} / ${pages} 页 · 共 ${rejectedState.total} 条</span>
      <span class="flex gap-3">
        <button type="button" data-rejected-page="${rejectedState.page - 1}" ${
          rejectedState.page <= 1
            ? 'class="cursor-not-allowed opacity-40" disabled'
            : 'class="text-primary hover:underline"'
        }>上一页</button>
        <button type="button" data-rejected-page="${rejectedState.page + 1}" ${
          rejectedState.page >= pages
            ? 'class="cursor-not-allowed opacity-40" disabled'
            : 'class="text-primary hover:underline"'
        }>下一页</button>
      </span>`;

  syncRejectedControls();
}

/** 批量按钮的文案就是勾选数：点之前就知道会动几条 */
function syncRejectedControls(): void {
  const btn = $<HTMLButtonElement>("tools-rejected-restore");
  const n = rejectedState.picked.size;
  btn.textContent = n ? `放回待富化 ${n} 个` : "放回待富化";
  btn.disabled = n === 0;
}

/**
 * 放回待富化：只改 board_items.status（rejected → approved）。
 *
 * 不派发任何任务、不花钱 —— 富化本身就是人工点「开始富化」才跑，
 * 所以这里也没有「已提交，等 20 分钟」那套话术。
 */
async function restoreRejected(domains: string[]): Promise<void> {
  if (domains.length === 0) return;
  const btn = $<HTMLButtonElement>("tools-rejected-restore");
  btn.disabled = true;
  btn.textContent = "放回中…";
  try {
    const resp = await apiPost<{ changed: number; skipped: number }>("/tools/rejected/restore", {
      domains,
    });
    for (const d of domains) rejectedState.picked.delete(d);
    window.alert(
      `已放回待富化 ${resp.changed} 个` +
        (resp.skipped > 0 ? `，${resp.skipped} 个已不在拒绝列表里（可能刚被处理过）` : "") +
        "。\n\n它们现在在「数据抓取 → 待发布候选」的「已确认」里，点「开始富化」才会真正跑。",
    );
    await loadRejected();
  } catch (e) {
    window.alert(`放回失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    syncRejectedControls();
  }
}

/* -------------------------------- 入口 -------------------------------- */

/** 首次切到「线上榜单」时挂载；重复调用只刷新数据 */
export function mountToolsListed(): void {
  if (state.mounted) {
    if (state.loaded) void refreshAll();
    return;
  }
  state.mounted = true;
  bind();
  // 面板默认是 hidden 的，点开时再拉数据，避免一进「工具榜」就打三个接口
}