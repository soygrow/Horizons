/**
 * 后台「GitHub 榜」页签：采集 → 审核 → 看位次变化 → 发布。
 *
 * 与工具榜、趋势榜同一套路，但这里有两个和别处不同的点：
 *
 * 1. **容量是硬约束**。榜单固定 2000 条，插入高分段项目就会把末尾的挤出去，
 *    所以「进榜」和「出榜」必须成对讲清楚，不能只说「新增 68 条」。
 * 2. **显著变动的口径是分数，不是名次**。2000 条的榜单纯插入 68 条，
 *    后面上千条都会顺延一名，按名次算就是上千条噪音；只有「自己分数变了 ≥0.5」
 *    或「涉及前 50」才值得提醒。口径来自 @horizons/shared 的 diffRepoRanks，
 *    与发布脚本完全一致。
 *
 * 采集结果只写 content/github-staging.json，点「发布」之前线上榜单一个字都不会变。
 */

import {
  $,
  apiGet,
  apiPost,
  debounce,
  esc,
  fillDaySelect,
  fmtNum,
  fmtStamp,
  fmtTime,
  pickedDataAt,
  versionNote,
  type DataDay,
  type VersionOption,
} from "./admin-shared";
import { openJobHistory } from "./admin-jobs-history";

/* --------------------------------- 类型 --------------------------------- */

interface Job {
  id: string;
  /** fetch 采集 / refresh 更新选中 / publish 发布 */
  kind: "fetch" | "refresh" | "publish";
  status: string;
  params: string;
  run_url: string | null;
  created_at: number;
}

/** 线上榜单的一行：名次 + 数值 + 上次采集时间 + 候选池状态 */
interface ListedRepo {
  fullName: string;
  owner: string;
  rank: number;
  score: number;
  stars: number;
  forks: number;
  language: string | null;
  description: string | null;
  /** 卡片里的中文简介；存量行没有，为 null */
  descriptionZh: string | null;
  grade: string | null;
  pushedAt: string | null;
  lastCrawledAt: string | null;
  /** 候选池里的队列状态：enriching / candidate / rejected … */
  staging: string | null;
}

interface ListedResp {
  version: string;
  /** 当前生效版本：版本下拉默认停在这 */
  current?: string | null;
  /** 库里还留着的版本（倒序）+ 每版条数 */
  versions?: VersionOption[];
  /** 这一版内部按行级采集日分组：各天条数之和 = total */
  days?: DataDay[];
  total: number;
  refreshPending: number;
  items: ListedRepo[];
  detail?: string;
}

/** 探活响应：只回异常项，没出现在里面就是 200 正常 */
interface ProbeResp {
  checked: number;
  /** 404：仓库已删除 / 转私有 / 改名未跟随 */
  dead: { fullName: string; code: number }[];
  /** 能访问但 full_name 变了：仓库改过名 */
  renamed: { from: string; to: string }[];
  remaining: number;
  rateLimited: boolean;
}

/** 单个仓库的探活标记；没记录 = 还没探过 */
interface ProbeMark {
  dead?: boolean;
  renamedTo?: string;
}

interface CandidateView {
  fullName: string;
  owner: string;
  description?: string;
  /** 中文简介（发布时翻译）；没有就退回英文原文 */
  descriptionZh?: string;
  language?: string;
  topics: string[];
  stars: number;
  forks: number;
  score: number;
  grade: string;
  /** 加工空间 0-10 */
  dv: number | null;
  inBoard: boolean;
  currentRank: number | null;
  estimatedRank: number | null;
  delta: number | null;
  scoreDelta: number;
  rejected: boolean;
  check: { ok: boolean; reason: string };
}

interface RankChange {
  fullName: string;
  from: number | null;
  to: number | null;
  delta: number;
  scoreDelta: number;
  significant: boolean;
}

interface LastRun {
  at: string;
  candidates: number;
  qualified: number;
  fresh: number;
  entered: number;
  exited: number;
  shortfall: number;
  elapsedMs: number;
}

interface LastPublish {
  at: string;
  total: number;
  source: string;
  report: { entered: number; exited: number; ups: number; downs: number; significant: number };
}

interface StagingInfo {
  updatedAt: string;
  ruleVersion: string;
  scoreModel: string;
  target: number;
  boardRows: number;
  boardUpdatedAt: string | null;
  candidates: number;
  pending: number;
  rejected: number;
  updates: number;
  lastRun: LastRun | null;
  lastPublish: LastPublish | null;
  /** 发布后预计能凑到多少条 */
  projected: number;
  /** 距离 target 还差多少 */
  shortfall: number;
  boardBefore: number;
  boardAfter: number;
  entered: number;
  exited: number;
  up: number;
  down: number;
  significant: number;
  shifted: number;
}

/** 正式榜统计快照，候选池为空时也能显示真实在榜条数 */
interface BoardStat {
  total: number;
  updatedAt: string | null;
  source: string;
}

interface Overview {
  configured: boolean;
  missing: string[];
  staging: StagingInfo | null;
  jobs: Job[];
  /** 正式榜快照；候选池被清空或不存在时仍然有值 */
  board?: BoardStat | null;
  empty?: boolean;
  error?: string;
}

interface StagingResp {
  empty?: boolean;
  updatedAt?: string;
  target?: number;
  lastRun?: LastRun | null;
  lastPublish?: LastPublish | null;
  candidates: CandidateView[];
  report: {
    boardBefore: number;
    boardAfter: number;
    entered: number;
    exited: number;
    up: number;
    down: number;
    significant: number;
    shifted: number;
  } | null;
}

interface Preview {
  updatedAt: string;
  target: number;
  incoming: number;
  inBoardRefresh: number;
  projected: number;
  shortfall: number;
  boardBefore: number;
  boardAfter: number;
  entered: number;
  exited: number;
  up: number;
  down: number;
  significant: number;
  shifted: number;
  top: RankChange[];
  named: RankChange[];
  lastPublish: LastPublish | null;
}

interface PreviewResp {
  empty?: boolean;
  preview: Preview | null;
}

/* --------------------------------- 状态 --------------------------------- */

const PAGE_SIZE = 30;
/** 线上榜单每页 20 条：一屏看全，勾一页就更新一页 */
const LISTED_PAGE_SIZE = 20;
/** 与 API 的 MAX_REFRESH_REPOS 保持一致 */
const MAX_REFRESH_REPOS = 100;

const state = {
  filter: "all",
  q: "",
  page: 1,
  staging: null as StagingResp | null,
  preview: null as Preview | null,
  polling: 0 as number | undefined,
  mounted: false,
  /** 子页签：fetch 数据抓取 / listed 线上榜单 */
  view: "fetch" as "fetch" | "listed",
  listed: null as ListedResp | null,
  listedFilter: "all",
  listedQ: "",
  /** 看哪一版快照（空 = 当前生效版本） */
  listedVersion: "",
  /** 按数据日筛（空 = 全部）：值形如 2026-10-30 */
  listedDay: "",
  listedPage: 1,
  listedSelected: new Set<string>(),
  /** 探活结果：fullName → 异常标记，没记录 = 没探过或正常 */
  probe: new Map<string, ProbeMark>(),
  probing: false,
  /** 探活进度文案，渲染到工具条 */
  probeNote: "",
  /** 失效清单里被勾选的仓库，决定「下榜选中」删哪些 */
  probePicked: new Set<string>(),
  /** 改名清单里被勾选的旧地址（value 是 from），决定「跟随改名」迁哪些 */
  probeRenamePicked: new Set<string>(),
  /** 本次会话是否已经探过：全绿时 probe 是空的，不能靠它判断按钮文案 */
  probedOnce: false,
};

/* -------------------------------- 小工具 -------------------------------- */

function statusBadge(status: string): { label: string; cls: string } {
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

const JOB_KINDS: Record<string, string> = {
  fetch: "采集",
  refresh: "更新",
  publish: "发布",
};

/** 距今天数；解析失败返回 null */
function ageDays(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((Date.now() - t) / 86_400_000));
}

/** 星标按万/千缩写，2000 行的表格里没必要写全 */
function fmtStars(n: number): string {
  if (n >= 10000) return `${(n / 1000).toFixed(0)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function changeBadge(c: RankChange): string {
  if (c.from === null) {
    return `<span class="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-semibold text-accent">新进榜</span>`;
  }
  if (c.to === null) {
    return `<span class="rounded-full bg-danger-soft px-2 py-0.5 text-[11px] font-semibold text-danger">出榜</span>`;
  }
  if (c.delta > 0) {
    return `<span class="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-semibold text-accent">上升</span>`;
  }
  return `<span class="rounded-full bg-danger-soft px-2 py-0.5 text-[11px] font-semibold text-danger">下降</span>`;
}

/** 名次变化：只在「不是纯顺延」时给出，避免每行都显示 -1 */
function rankCell(row: CandidateView): string {
  const now = row.currentRank ? `#${row.currentRank}` : "—";
  const next = row.rejected ? "（已拒绝）" : row.estimatedRank ? `#${row.estimatedRank}` : "挤不进";
  const delta =
    row.delta !== null && row.delta !== 0 && !row.rejected
      ? `<span class="ml-1 text-[11px] ${row.delta > 0 ? "text-accent" : "text-danger"}">${row.delta > 0 ? "+" : ""}${row.delta}</span>`
      : "";
  return `<span class="tabular-nums text-ink-secondary">${now} → ${next}</span>${delta}`;
}

/* -------------------------------- 渲染 ---------------------------------- */

function renderOverview(data: Overview): void {
  $("gh-setup").classList.toggle("hidden", data.configured);

  if (!data.configured) {
    $("gh-setup-missing").textContent = `缺少：${data.missing.join("、")}`;
    for (const id of ["gh-kpi-board", "gh-kpi-candidates", "gh-kpi-pending", "gh-kpi-changes"]) {
      $(id).textContent = "—";
    }
    $("gh-fetch-btn").setAttribute("disabled", "true");
    $("gh-publish-btn").setAttribute("disabled", "true");
    return;
  }

  $("gh-fetch-btn").removeAttribute("disabled");
  const s = data.staging;

  if (!s) {
    // 候选池为空不代表榜单为空：正式榜还在线上跑，用统计快照显示真实条数
    $("gh-kpi-board").textContent = data.board ? fmtNum(data.board.total) : "—";
    $("gh-kpi-board-sub").textContent = data.board
      ? `正式榜 ${fmtNum(data.board.total)} 条${data.board.updatedAt ? ` · ${fmtTime(data.board.updatedAt)}` : ""}`
      : data.error
        ? `快照读取失败：${data.error}`
        : "还没有采集过";
    $("gh-kpi-candidates").textContent = "—";
    $("gh-kpi-candidates-sub").textContent = "点「采集」生成候选池";
    $("gh-kpi-pending").textContent = "—";
    $("gh-kpi-pending-sub").textContent = "—";
    $("gh-kpi-changes").textContent = "—";
    $("gh-kpi-changes-sub").textContent = "—";
    return;
  }

  // 在榜条数以 D1 发布写入的 board 为准（与首页同一份数据），候选池快照只作兜底
  const boardTotal = data.board?.total || s.boardRows;
  $("gh-kpi-board").textContent = fmtNum(boardTotal);
  $("gh-kpi-board-sub").textContent = data.board?.updatedAt
    ? `正式榜 ${fmtNum(boardTotal)} 条 · ${fmtTime(data.board.updatedAt)}`
    : s.boardUpdatedAt
      ? `快照 ${fmtTime(s.boardUpdatedAt)} · 目标 ${fmtNum(s.target)} 条`
      : `目标 ${fmtNum(s.target)} 条 · 候选池里没有榜单快照`;

  $("gh-kpi-candidates").textContent = fmtNum(s.candidates);
  $("gh-kpi-candidates-sub").textContent = s.lastRun
    ? `上次采集 ${fmtTime(s.lastRun.at)}：合格 ${fmtNum(s.lastRun.qualified)} · 新候选 ${fmtNum(s.lastRun.fresh)}`
    : "还没有采集记录";

  $("gh-kpi-pending").textContent = fmtNum(s.pending);
  $("gh-kpi-pending-sub").textContent = `在榜数值更新 ${fmtNum(s.updates)} 条 · 已拒绝 ${fmtNum(s.rejected)} 条`;

  $("gh-kpi-changes").textContent = fmtNum(s.significant);
  $("gh-kpi-changes-sub").textContent =
    s.shortfall > 0
      ? `进 ${fmtNum(s.entered)} · 出 ${fmtNum(s.exited)} · 仍缺 ${fmtNum(s.shortfall)} 条`
      : `进 ${fmtNum(s.entered)} · 出 ${fmtNum(s.exited)} · 发布后 ${fmtNum(s.projected)} 条`;
}

/** 一行运行记录：卡片与「查看更多」弹框共用，避免两边文案走偏 */
function jobRowHtml(job: Job): string {
  const badge = statusBadge(job.status);
  const params = (() => {
    try {
      const p = JSON.parse(job.params) as Record<string, unknown>;
      if (job.kind === "fetch")
        return `目标 ${p.target ?? "?"} 条${p.refreshCache ? " · 强制重搜" : ""}${p.autoPublish ? " · 采完自动发布" : ""}`;
      if (job.kind === "refresh") return `定向重采 ${p.count ?? "?"} 个仓库`;
      return `合并 ${p.incoming ?? "?"} 个候选 · 更新 ${p.updates ?? 0} 条${p.patch ? " · 增量" : ""}`;
    } catch {
      return JOB_KINDS[job.kind] ?? job.kind;
    }
  })();
  const link = job.run_url
    ? `<a href="${esc(job.run_url)}" target="_blank" rel="noopener" class="text-primary hover:underline">日志</a>`
    : "—";
  return `<div class="flex flex-wrap items-center gap-3 border-b border-border px-4 py-2.5 text-xs last:border-b-0">
      <span class="w-14 shrink-0 text-ink-muted">${esc(JOB_KINDS[job.kind] ?? job.kind)}</span>
      <span class="min-w-0 flex-1 truncate text-ink-secondary">${esc(params)}</span>
      <span class="shrink-0 rounded-full px-2 py-0.5 font-semibold ${badge.cls}">${badge.label}</span>
      <span class="w-24 shrink-0 text-right text-ink-muted">${fmtTime(job.created_at)}</span>
      <span class="w-10 shrink-0 text-right">${link}</span>
    </div>`;
}

function renderJobs(jobs: Job[]): void {
  const box = $("gh-jobs");
  if (!jobs.length) {
    box.innerHTML = `<p class="px-4 py-4 text-xs text-ink-muted">还没有任务。点上面的「仅采集」或「一键更新」会在这里显示进度。</p>`;
    return;
  }

  // 非终态即活跃：库里有 GitHub 的中间态（pending）时，只认 queued/running 会停止轮询
  schedulePolling(
    jobs.some((j) => j.status !== "success" && j.status !== "failure" && j.status !== "cancelled"),
  );

  box.innerHTML = jobs.map((job) => jobRowHtml(job)).join("");
}

function visibleCandidates(data: StagingResp): CandidateView[] {
  const q = state.q.toLowerCase();
  return data.candidates.filter((c) => {
    if (
      q &&
      !c.fullName.toLowerCase().includes(q) &&
      !(c.description ?? "").toLowerCase().includes(q) &&
      !(c.descriptionZh ?? "").toLowerCase().includes(q)
    ) {
      return false;
    }
    if (state.filter === "new") return !c.inBoard && !c.rejected;
    if (state.filter === "board") return c.inBoard && !c.rejected;
    if (state.filter === "rejected") return c.rejected;
    return true;
  });
}

function renderStaging(data: StagingResp): void {
  state.staging = data;

  const meta = $("gh-staging-meta");
  if (data.empty) {
    meta.textContent = "候选池为空。采集一次后，新项目会先进到这里等你审核。";
  } else {
    const last = data.lastRun
      ? `｜上次采集合格 ${fmtNum(data.lastRun.qualified)} 个，耗时 ${Math.round(data.lastRun.elapsedMs / 1000)}s`
      : "";
    meta.textContent = `候选 ${data.candidates.length} 个 · 待发布 ${data.candidates.filter((c) => !c.rejected).length} · 已拒绝 ${data.candidates.filter((c) => c.rejected).length}${last}`;
  }

  const rows = data.empty ? [] : visibleCandidates(data);
  const body = $("gh-staging-body");
  const pager = $("gh-staging-pager");

  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="8" class="px-4 py-10 text-center text-xs text-ink-muted">没有符合条件的候选项目</td></tr>`;
    pager.innerHTML = "";
    return;
  }

  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (state.page > pages) state.page = pages;
  const slice = rows.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);

  body.innerHTML = slice
    .map((row) => {
      const status = row.rejected
        ? `<span class="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-ink-muted">已拒绝</span>`
        : row.inBoard
          ? `<span class="rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-semibold text-primary">在榜刷新</span>`
          : `<span class="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-semibold text-accent">新候选</span>`;
      const scoreDelta =
        Math.abs(row.scoreDelta) >= 0.1
          ? `<span class="ml-1 text-[11px] ${row.scoreDelta > 0 ? "text-accent" : "text-danger"}">${row.scoreDelta > 0 ? "+" : ""}${row.scoreDelta.toFixed(1)}</span>`
          : "";
      return `<tr class="transition hover:bg-surface-2/50">
          <td class="max-w-[300px] px-4 py-2.5">
            <a href="https://github.com/${esc(row.fullName)}" target="_blank" rel="noopener" class="block max-w-full truncate text-left font-medium text-ink hover:text-primary">${esc(row.fullName)}</a>
            <div class="mt-0.5 truncate text-[11px] text-ink-muted" title="${esc(row.description || "")}">${esc(row.descriptionZh || row.description || "（无简介）")}</div>
          </td>
          <td class="px-4 py-2.5 text-right text-xs tabular-nums text-ink-secondary">${fmtStars(row.stars)}</td>
          <td class="px-4 py-2.5 text-right text-xs font-medium tabular-nums text-ink">${row.score.toFixed(1)}${scoreDelta}</td>
          <td class="px-4 py-2.5 text-right text-xs tabular-nums text-ink-secondary">${esc(row.grade)}</td>
          <td class="px-4 py-2.5 text-right text-xs tabular-nums ${row.dv === null ? "text-ink-muted" : "text-ink-secondary"}">${row.dv === null ? "—" : row.dv.toFixed(1)}</td>
          <td class="whitespace-nowrap px-4 py-2.5 text-xs">${rankCell(row)}</td>
          <td class="px-4 py-2.5">${status}</td>
          <td class="whitespace-nowrap px-4 py-2.5 text-right">
            <button type="button" data-gh-reject="${esc(row.fullName)}" data-gh-rejected="${row.rejected}" class="text-xs text-ink-muted transition hover:text-danger">${row.rejected ? "恢复" : "拒绝"}</button>
          </td>
        </tr>`;
    })
    .join("");

  const prev = state.page <= 1;
  const next = state.page >= pages;
  pager.innerHTML = `<span>共 ${rows.length} 个 · 第 ${state.page} / ${pages} 页</span>
      <span class="flex gap-3">
        <button type="button" data-gh-page="${state.page - 1}" class="${prev ? "cursor-not-allowed opacity-40" : "text-primary hover:underline"}" ${prev ? "disabled" : ""}>上一页</button>
        <button type="button" data-gh-page="${state.page + 1}" class="${next ? "cursor-not-allowed opacity-40" : "text-primary hover:underline"}" ${next ? "disabled" : ""}>下一页</button>
      </span>`;
}

/**
 * 线上榜单页签里的「待发布」：同一份预览数据，换个入口。
 *
 * 用户的重心在线上榜单那侧（勾几条 → 更新 → 发布），所以那边要能直接看到
 * 「这次会动多少」，不用切回数据抓取页签；完整的变动清单仍放在抓取页。
 */
function renderListedPublish(p: Preview | null): void {
  const summary = $("gh-listed-publish-summary");
  const btn = $("gh-listed-publish-btn") as HTMLButtonElement;
  const box = $("gh-listed-publish-changes");
  if (!p) {
    summary.textContent = "候选池为空，先采集一轮或勾选仓库更新。";
    btn.disabled = true;
    box.innerHTML = "";
    return;
  }
  const idle = p.incoming === 0;
  summary.textContent = idle
    ? "没有待发布的仓库"
    : `合并 ${p.incoming} 个（在榜刷新 ${p.inBoardRefresh}）· 进榜 ${p.entered} · 出榜 ${p.exited} · 上升 ${p.up} · 下降 ${p.down}`;
  btn.disabled = idle;
  if (idle) {
    box.innerHTML = "";
    return;
  }
  const brief = [...p.named]
    .sort((a, b) => Math.min(a.from ?? 1e9, a.to ?? 1e9) - Math.min(b.from ?? 1e9, b.to ?? 1e9))
    .slice(0, 12)
    .map(
      (c) => `<div class="flex items-center gap-2 border-b border-border px-1 py-1 text-xs last:border-b-0">
          ${changeBadge(c)}
          <span class="min-w-0 flex-1 truncate text-ink">${esc(c.fullName)}</span>
          <span class="shrink-0 tabular-nums text-ink-muted">${c.from ? `#${c.from}` : "—"} → ${c.to ? `#${c.to}` : "—"}</span>
        </div>`,
    )
    .join("");
  box.innerHTML = brief
    ? `<div class="max-h-52 overflow-y-auto rounded-lg border border-border px-2">${brief}</div>`
    : "";
}

/** 发布预览：谁进榜、谁被挤出去、前 50 谁动了 —— 本页的核心 */
function renderPreview(data: PreviewResp): void {
  const p = data.preview;
  renderListedPublish(p);
  const btn = $("gh-publish-btn") as HTMLButtonElement;
  const summary = $("gh-publish-summary");
  const box = $("gh-publish-changes");

  if (!p) {
    summary.textContent = "候选池为空，先采集一轮。";
    box.innerHTML = `<p class="text-xs text-ink-muted">—</p>`;
    btn.disabled = true;
    return;
  }

  const untouched = p.incoming === 0;
  summary.textContent = untouched
    ? "没有待发布的候选项目"
    : `合并 ${p.incoming} 个候选（其中 ${p.inBoardRefresh} 条纯数值更新）；榜单 ${p.boardBefore} → ${p.boardAfter} 条（目标 ${p.target}）`;
  btn.disabled = untouched;

  const shortfall =
    p.shortfall > 0
      ? `<p class="mb-3 rounded-lg bg-surface-2 px-3 py-2 text-[11px] leading-relaxed text-ink-secondary">
          发布后仍只有 ${p.projected} 条，距离目标 ${p.target} 条还差 <strong class="text-ink">${p.shortfall}</strong> 条。
          想让榜单更满，就在采集时把「搜索页数」调大一些再跑一轮（候选池会累积）。
        </p>`
      : "";

  const last = p.lastPublish;
  const lastBlock = !last
    ? ""
    : `<details class="mt-4 rounded-lg border border-border px-3 py-2">
        <summary class="cursor-pointer text-xs text-ink-secondary">上次发布 ${fmtTime(last.at)}：进 ${last.report.entered} · 出 ${last.report.exited} · 显著 ${last.report.significant} · 榜单 ${fmtNum(last.total)} 条</summary>
        <p class="mt-2 text-[11px] text-ink-muted">候选池发布后会被清空，完整清单见那次发布的 GitHub 日志。</p>
      </details>`;

  if (untouched) {
    box.innerHTML = `<p class="text-xs text-ink-muted">候选池已经清空，线上榜单没有待合并的内容。</p>${lastBlock}`;
    return;
  }

  const counts = `<div class="mb-3 flex flex-wrap gap-2 text-[11px]">
      <span class="rounded-full bg-accent-soft px-2 py-0.5 font-semibold text-accent">进榜 ${p.entered}</span>
      <span class="rounded-full bg-danger-soft px-2 py-0.5 font-semibold text-danger">出榜 ${p.exited}</span>
      <span class="rounded-full bg-accent-soft px-2 py-0.5 font-semibold text-accent">上升 ${p.up}</span>
      <span class="rounded-full bg-danger-soft px-2 py-0.5 font-semibold text-danger">下降 ${p.down}</span>
      <span class="rounded-full bg-surface-2 px-2 py-0.5 text-ink-muted">仅顺延 ${p.shifted}</span>
    </div>`;

  // 排在前面的项目最要紧：按「原/新名次里更靠前的那个」升序
  const named = [...p.named].sort(
    (a, b) => Math.min(a.from ?? 1e9, a.to ?? 1e9) - Math.min(b.from ?? 1e9, b.to ?? 1e9),
  );

  if (!named.length) {
    box.innerHTML = `${shortfall}${counts}<p class="text-xs text-ink-muted">本次没有显著变化：新项目都排在末尾，也没有项目被挤出容量。</p>${lastBlock}`;
    return;
  }

  const list = named
    .slice(0, 60)
    .map(
      (c) => `<div class="flex flex-wrap items-center gap-2 border-b border-border px-1 py-1.5 text-xs last:border-b-0">
          ${changeBadge(c)}
          <span class="min-w-0 flex-1 truncate text-ink">${esc(c.fullName)}</span>
          <span class="shrink-0 tabular-nums text-ink-muted">${c.from ? `#${c.from}` : "—"} → ${c.to ? `#${c.to}` : "—"}</span>
          <span class="w-14 shrink-0 text-right tabular-nums ${c.scoreDelta > 0 ? "text-accent" : c.scoreDelta < 0 ? "text-danger" : "text-ink-muted"}">${c.scoreDelta > 0 ? "+" : ""}${c.scoreDelta.toFixed(1)} 分</span>
        </div>`,
    )
    .join("");

  const more =
    named.length > 60 ? `<p class="mt-2 text-[11px] text-ink-muted">还有 ${named.length - 60} 条显著变动，完整清单见发布日志。</p>` : "";

  box.innerHTML = `${shortfall}${counts}
      <div class="max-h-80 overflow-y-auto rounded-lg border border-border px-2">
        <div class="sticky top-0 flex items-center gap-2 bg-surface py-1.5 text-[11px] text-ink-muted">
          <span class="w-14 shrink-0">类型</span>
          <span class="min-w-0 flex-1">仓库</span>
          <span class="shrink-0">原名次 → 新名次</span>
          <span class="w-14 shrink-0 text-right">分数</span>
        </div>
        ${list}
      </div>
      <p class="mt-2 text-[11px] leading-relaxed text-ink-muted">
        只列「进榜 / 出榜 / 涉及前 50」或「自身综合分变化 ≥ 0.5」的 ${p.significant} 条；
        另有 ${p.shifted} 条名次变化由新项目插入顺延导致（通常只挪 1–2 名），不逐条列出。
      </p>
      ${more}
      ${lastBlock}`;
}

/* ------------------------------- 线上榜单 -------------------------------- */

/** 队列状态文案：这里只说「在队列里到哪一步」，新鲜度归更新时间列 */
function listedStage(stage: string | null): string {
  switch (stage) {
    case "enriching":
      return `<span class="rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-semibold text-primary">更新中</span>`;
    case "candidate":
      return `<span class="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-semibold text-accent">待发布</span>`;
    case "rejected":
      return `<span class="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-ink-muted">已拒绝</span>`;
    default:
      return `<span class="text-xs text-ink-muted">—</span>`;
  }
}

/** 正在跑的不允许重复提交，否则同一条会被塞进两条流水线 */
function listedPickable(row: ListedRepo): boolean {
  return row.staging !== "enriching";
}

function visibleListed(data: ListedResp): ListedRepo[] {
  const q = state.listedQ.toLowerCase();
  return data.items.filter((row) => {
    /* 数据日筛选：和「更新时间」列同一口径（lastCrawledAt 的前 10 位） */
    if (state.listedDay && (row.lastCrawledAt ?? "").slice(0, 10) !== state.listedDay) return false;
    if (
      q &&
      !row.fullName.toLowerCase().includes(q) &&
      !(row.description ?? "").toLowerCase().includes(q) &&
      !(row.descriptionZh ?? "").toLowerCase().includes(q)
    ) {
      return false;
    }
    /* 从未采集按「很久没更新」算，落在所有未更新档里 */
    const age = ageDays(row.lastCrawledAt) ?? 999;
    if (state.listedFilter === "d7") return age >= 7;
    if (state.listedFilter === "d10") return age >= 10;
    if (state.listedFilter === "d30") return age >= 30;
    if (state.listedFilter === "queued") return row.staging !== null;
    return true;
  });
}

function listedOn(rows: ListedRepo[]): boolean {
  return rows.length > 0 && rows.every((row) => state.listedSelected.has(row.fullName));
}

/** 当前页的行（筛选后的第 N 页） */
function listedPageRows(): ListedRepo[] {
  if (!state.listed) return [];
  const visible = visibleListed(state.listed);
  const pages = Math.max(1, Math.ceil(visible.length / LISTED_PAGE_SIZE));
  const page = Math.min(state.listedPage, pages);
  return visible.slice((page - 1) * LISTED_PAGE_SIZE, page * LISTED_PAGE_SIZE);
}

/** 单行勾选后只同步表头三个控件，不重渲染整表（否则滚动位置会跳） */
function syncListedHead(): void {
  if (!state.listed) return;
  const visible = visibleListed(state.listed);
  const pages = Math.max(1, Math.ceil(visible.length / LISTED_PAGE_SIZE));
  if (state.listedPage > pages) state.listedPage = pages;
  const slice = visible.slice(
    (state.listedPage - 1) * LISTED_PAGE_SIZE,
    state.listedPage * LISTED_PAGE_SIZE,
  );

  const box = $("gh-listed-select-all") as HTMLInputElement | null;
  if (box) {
    const pagePickable = slice.filter(listedPickable);
    const picked = pagePickable.filter((row) => state.listedSelected.has(row.fullName));
    box.checked = pagePickable.length > 0 && picked.length === pagePickable.length;
    box.indeterminate = picked.length > 0 && picked.length < pagePickable.length;
    box.disabled = pagePickable.length === 0;
  }

  const cur = $("gh-listed-pick-current") as HTMLButtonElement | null;
  if (cur) {
    const pagePickable = slice.filter(listedPickable);
    const on = listedOn(pagePickable);
    cur.textContent = on && pagePickable.length > 0 ? "取消本页" : "本页";
    cur.disabled = pagePickable.length === 0;
  }

  const all = $("gh-listed-pick-page") as HTMLButtonElement | null;
  if (all) {
    const pickable = visible.filter(listedPickable);
    const on = listedOn(pickable);
    all.textContent = on && pickable.length > 0 ? "取消全选" : "全选";
    all.title =
      pickable.length === 0
        ? "当前筛选结果里没有可勾选的仓库"
        : `全选当前筛选结果（跨页，共 ${pickable.length} 条）；再点一次取消`;
    all.disabled = pickable.length === 0;
  }

  const btn = $("gh-listed-refresh") as HTMLButtonElement | null;
  if (btn) {
    const n = state.listedSelected.size;
    btn.textContent = n > 0 ? `更新选中（${n}）` : "更新选中";
    btn.disabled = n === 0 || n > MAX_REFRESH_REPOS;
    btn.title =
      n > MAX_REFRESH_REPOS
        ? `一次最多 ${MAX_REFRESH_REPOS} 个，已选 ${n} 个`
        : "只重采选中的仓库，结果进候选池";
  }
}

function renderListed(data: ListedResp): void {
  state.listed = data;
  const meta = $("gh-listed-meta");
  const body = $("gh-listed-body");
  const pager = $("gh-listed-pager");

  /*
   * 下拉按「数据日」分，不按发布版本：同一个快照会被搬进下一版，
   * 按版本分组就会列出 1500 / 1500 / 1500，加起来比总数还多。
   * 按行分组各天条数之和恒等于 total，行内「更新时间」也正是这一天。
   */
  fillDaySelect("gh-listed-version", data.days, data.total, state.listedDay);

  const stale7 = data.items.filter((r) => (ageDays(r.lastCrawledAt) ?? 999) >= 7).length;
  const stale30 = data.items.filter((r) => (ageDays(r.lastCrawledAt) ?? 999) >= 30).length;
  const deadCount = data.items.filter((r) => state.probe.get(r.fullName)?.dead).length;
  /* 选了某天，标题的版本号就跟着那天走，和下面每行的时间对齐 */
  const dayLabel = state.listedDay ? state.listedDay.replace(/-/g, "") : null;
  const head = dayLabel
    ? `版本 ${dayLabel}（按数据日筛选）`
    : versionNote(data.version, pickedDataAt(data));
  meta.textContent = data.detail
    ? data.detail
    : `${head} · 共 ${fmtNum(data.total)} 条 · 7 天未更新 ${fmtNum(stale7)} · 30 天未更新 ${fmtNum(stale30)}${
        data.refreshPending ? ` · 候选池待发布 ${fmtNum(data.refreshPending)}` : ""
      }${deadCount ? ` · 已失效 ${fmtNum(deadCount)}` : ""}`;

  const rows = visibleListed(data);
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="9" class="px-4 py-10 text-center text-xs text-ink-muted">没有符合条件的仓库</td></tr>`;
    pager.innerHTML = "";
    syncListedHead();
    syncProbeButtons();
    renderProbePanel();
    return;
  }

  const pages = Math.max(1, Math.ceil(rows.length / LISTED_PAGE_SIZE));
  if (state.listedPage > pages) state.listedPage = pages;
  const slice = rows.slice(
    (state.listedPage - 1) * LISTED_PAGE_SIZE,
    state.listedPage * LISTED_PAGE_SIZE,
  );

  body.innerHTML = slice
    .map((row) => {
      /*
       * 「更新时间」显示这一行自己的采集时间 —— 上面按数据日筛过，选哪天
       * 就全是哪天，版本号和它对得上；「全部」视图下它最短，不会超过版本号。
       */
      const stamp = row.lastCrawledAt;
      const age = ageDays(stamp);
      const ageNote =
        age === null
          ? ""
          : age >= 30
            ? `<span class="text-danger">${age} 天前</span>`
            : age >= 10
              ? `<span class="text-accent">${age} 天前</span>`
              : age >= 7
                ? `<span class="text-ink-secondary">${age} 天前</span>`
                : `<span class="text-ink-muted">${age === 0 ? "今天" : `${age} 天前`}</span>`;
      const picked = state.listedSelected.has(row.fullName);
      const mark = state.probe.get(row.fullName);
      const dead = !!mark?.dead;
      /* 失效行整行泛红：1500 条里翻到它，一眼就能看出来 */
      const probeCell = dead
        ? `<span class="inline-flex items-center rounded-md bg-danger-soft px-1.5 py-0.5 text-[11px] font-medium text-danger" title="GitHub 返回 404：仓库已删除、转私有，或改名后旧地址失效">已 404</span>`
        : mark?.renamedTo
          ? `<span class="inline-flex items-center rounded-md bg-primary-soft px-1.5 py-0.5 text-[11px] font-medium text-primary" title="仓库已改名：在「探活结果」里跟随改名即可迁到新地址">已改名</span>`
          : listedStage(row.staging);
      return `<tr class="${dead ? "bg-danger-soft/40 transition hover:bg-danger-soft/60" : "transition hover:bg-surface-2/50"}">
          <td class="px-3 py-2.5">
            <input
              type="checkbox"
              class="h-3.5 w-3.5 accent-primary"
              data-gh-listed-pick="${esc(row.fullName)}"
              ${picked ? "checked" : ""}
              ${listedPickable(row) ? "" : "disabled"}
              title="${listedPickable(row) ? "勾选后点「更新选中」重采这个仓库" : "正在更新中"}"
            />
          </td>
          <td class="px-4 py-2.5 text-right text-xs tabular-nums text-ink-muted">#${row.rank}</td>
          <td class="max-w-[320px] px-4 py-2.5">
            <a href="https://github.com/${esc(row.fullName)}" target="_blank" rel="noopener" class="block max-w-full truncate font-medium text-ink hover:text-primary">${esc(row.fullName)}</a>
            <div class="mt-0.5 truncate text-[11px] text-ink-muted" title="${esc(row.description || "")}">${esc(row.descriptionZh || row.description || "（无简介）")}</div>
          </td>
          <td class="px-4 py-2.5 text-xs text-ink-secondary">${esc(row.language || "—")}</td>
          <td class="px-4 py-2.5 text-right text-xs tabular-nums text-ink-secondary">${fmtStars(row.stars)}</td>
          <td class="px-4 py-2.5 text-right text-xs font-medium tabular-nums text-ink">${row.score.toFixed(1)}</td>
          <td class="whitespace-nowrap px-4 py-2.5 text-xs tabular-nums text-ink-secondary">
            <span class="block" title="这一条最后采集的时间，就是上面选的数据日">${esc(fmtStamp(stamp))}</span>
            ${ageNote ? `<span class="text-[11px]">${ageNote}</span>` : ""}
          </td>
          <td class="px-4 py-2.5">${probeCell}</td>
          <td class="whitespace-nowrap px-4 py-2.5 text-right">
            <span class="inline-flex items-center gap-3">
              <button
                type="button"
                data-gh-only="${esc(row.fullName)}"
                class="text-xs text-ink-secondary transition hover:text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-40"
                ${listedPickable(row) ? "" : "disabled"}
                title="${listedPickable(row) ? "只重采这一个仓库，结果进候选池，不动其它行" : "正在更新中"}"
              >单独更新</button>
              <a href="https://github.com/${esc(row.fullName)}" target="_blank" rel="noopener" class="text-xs text-primary hover:underline">仓库</a>
            </span>
          </td>
        </tr>`;
    })
    .join("");

  const prev = state.listedPage <= 1;
  const next = state.listedPage >= pages;
  pager.innerHTML = `<span>共 ${rows.length} 个 · 第 ${state.listedPage} / ${pages} 页</span>
      <span class="flex gap-3">
        <button type="button" data-gh-listed-page="${state.listedPage - 1}" class="${prev ? "cursor-not-allowed opacity-40" : "text-primary hover:underline"}" ${prev ? "disabled" : ""}>上一页</button>
        <button type="button" data-gh-listed-page="${state.listedPage + 1}" class="${next ? "cursor-not-allowed opacity-40" : "text-primary hover:underline"}" ${next ? "disabled" : ""}>下一页</button>
      </span>`;

  syncListedHead();
  syncProbeButtons();
  renderProbePanel();
}

/* --------------------------------- 加载 --------------------------------- */

async function loadListed(): Promise<void> {
  try {
    /* 不带 version 就是「当前生效版本」，由服务端解析；选了旧版才带上 */
    const qs = state.listedVersion ? `?version=${encodeURIComponent(state.listedVersion)}` : "";
    const data = await apiGet<ListedResp>(`/github/listed${qs}`);
    /* 榜单换代后清掉已不在榜上的选择，避免带着旧的 key 去提交 */
    const onBoard = new Set(data.items.map((i) => i.fullName));
    for (const key of [...state.listedSelected]) {
      if (!onBoard.has(key)) state.listedSelected.delete(key);
    }
    renderListed(data);
  } catch (e) {
    $("gh-listed-meta").textContent = `读取失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

/* --------------------------------- 探活 --------------------------------- */

/** 后端单次探活上限，必须与 admin-github.ts 的 PROBE_BATCH 一致 */
const PROBE_BATCH = 40;
/** 同时跑几批：3 批约 120 个在途，1502 条全榜十几秒 */
const PROBE_PARALLEL = 3;

function probeNote(text: string): void {
  state.probeNote = text;
  $("gh-listed-probe-note").textContent = text;
}

/** 当前榜单里探到 404 的行（按名次顺序） */
function deadRows(): ListedRepo[] {
  return (state.listed?.items ?? []).filter((r) => state.probe.get(r.fullName)?.dead);
}

/** 探到改名的行：旧地址仍在本期榜上，GitHub 说它现在叫别的名字 */
function renamedRows(): { row: ListedRepo; to: string }[] {
  const out: { row: ListedRepo; to: string }[] = [];
  for (const row of state.listed?.items ?? []) {
    const to = state.probe.get(row.fullName)?.renamedTo;
    if (to) out.push({ row, to });
  }
  return out;
}

/**
 * 探活结果面板：所有「异常 → 处置」都收在这里，表格本身只负责看数据。
 *
 * 两类异常各有唯一动作，不交叉、不共用一个按钮：
 *   失效 → 下榜（删掉这一行）
 *   改名 → 跟随改名（迁到新地址；新地址已在榜上则合并成一条）
 *
 * 这样「探活只报告、处置在面板、表格只读」三件事分开，按钮不会互相抢语义。
 */
function renderProbePanel(): void {
  const panel = $("gh-probe-panel");
  const dead = deadRows();
  const renamed = renamedRows();

  /* 勾选只保留清单里还在的：处置完刷新，被删掉/迁走的 key 不该继续算选中 */
  const deadAlive = new Set(dead.map((r) => r.fullName));
  for (const n of [...state.probePicked]) if (!deadAlive.has(n)) state.probePicked.delete(n);
  const renameAlive = new Set(renamed.map((x) => x.row.fullName));
  for (const n of [...state.probeRenamePicked]) if (!renameAlive.has(n)) state.probeRenamePicked.delete(n);

  if (!dead.length && !renamed.length) {
    panel.classList.add("hidden");
    return;
  }

  panel.classList.remove("hidden");
  const parts: string[] = [];
  if (dead.length) parts.push(`失效 ${dead.length}`);
  if (renamed.length) parts.push(`改名 ${renamed.length}`);
  $("gh-probe-summary").textContent = parts.join(" · ");

  const deadGroup = $("gh-probe-dead-group");
  deadGroup.classList.toggle("hidden", dead.length === 0);
  if (dead.length) {
    $("gh-probe-dead-count").textContent = `${dead.length} 个`;
    $("gh-probe-dead-body").innerHTML = dead
      .map((r) => {
        const picked = state.probePicked.has(r.fullName);
        return `<tr class="border-t border-border/60">
        <td class="w-9 px-3 py-2">
          <input type="checkbox" data-probe-pick="${esc(r.fullName)}" ${picked ? "checked" : ""} class="h-3.5 w-3.5 accent-primary" aria-label="选中 ${esc(r.fullName)}" />
        </td>
        <td class="px-2 py-2">
          <a href="https://github.com/${esc(r.fullName)}" target="_blank" rel="noopener noreferrer" class="font-medium text-primary hover:underline" title="在新标签打开 GitHub，确认是否真的 404">${esc(r.fullName)}</a>
        </td>
        <td class="px-2 py-2 text-ink-muted">${r.language ? esc(r.language) : "—"}</td>
        <td class="px-2 py-2 text-right tabular-nums">${fmtNum(r.stars)}</td>
        <td class="px-2 py-2 text-right">
          <button type="button" data-gh-delist="${esc(r.fullName)}" class="text-[11px] font-medium text-danger hover:underline">下榜</button>
        </td>
      </tr>`;
      })
      .join("");
  }

  const listed = state.listed?.items ?? [];
  const renameGroup = $("gh-probe-rename-group");
  renameGroup.classList.toggle("hidden", renamed.length === 0);
  if (renamed.length) {
    $("gh-probe-rename-count").textContent = `${renamed.length} 个`;
    $("gh-probe-rename-body").innerHTML = renamed
      .map(({ row, to }) => {
        const picked = state.probeRenamePicked.has(row.fullName);
        /* 新地址已经是榜上的独立条目：跟随改名会删掉旧条目，等于合并 */
        const dup = listed.find((x) => x.fullName.toLowerCase() === to.toLowerCase());
        return `<tr class="border-t border-border/60">
        <td class="w-9 px-3 py-2">
          <input type="checkbox" data-probe-rename-pick="${esc(row.fullName)}" ${picked ? "checked" : ""} class="h-3.5 w-3.5 accent-primary" aria-label="选中 ${esc(row.fullName)}" />
        </td>
        <td class="px-2 py-2">
          <a href="https://github.com/${esc(row.fullName)}" target="_blank" rel="noopener noreferrer" class="text-ink-muted line-through hover:text-ink" title="旧地址：GitHub 会 301 到新地址">${esc(row.fullName)}</a>
        </td>
        <td class="px-1 py-2 text-ink-muted">→</td>
        <td class="px-2 py-2">
          <a href="https://github.com/${esc(to)}" target="_blank" rel="noopener noreferrer" class="font-medium text-primary hover:underline" title="新地址：点开确认是同一个仓库">${esc(to)}</a>
        </td>
        <td class="px-2 py-2 text-right tabular-nums">${fmtNum(row.stars)}</td>
        <td class="whitespace-nowrap px-2 py-2 text-right">
          ${dup ? `<span class="text-[11px] text-ink-muted" title="新地址已经是榜上的独立条目，跟随改名会删掉旧条目，两条并一条">已在榜 #${dup.rank}</span>` : ""}
          <button type="button" data-probe-rename-one="${esc(row.fullName)}" class="ml-2 text-[11px] font-medium text-primary hover:underline">${dup ? "合并" : "跟随"}</button>
        </td>
      </tr>`;
      })
      .join("");
  }

  syncProbePickState();
}

/** 只更新两个批量按钮与全选态；勾选时不重绘清单，免得复选框丢焦点 */
function syncProbePickState(): void {
  const dead = deadRows();
  const dp = state.probePicked.size;
  const dbtn = $("gh-probe-dead-delist") as HTMLButtonElement;
  dbtn.disabled = dp === 0;
  dbtn.textContent = dp ? `下榜选中 ${dp} 个` : "下榜选中";
  const dall = $("gh-probe-dead-pickall") as HTMLInputElement;
  dall.checked = dp > 0 && dp === dead.length;
  dall.indeterminate = dp > 0 && dp < dead.length;

  const renamed = renamedRows();
  const rp = state.probeRenamePicked.size;
  const rbtn = $("gh-probe-rename-apply") as HTMLButtonElement;
  rbtn.disabled = rp === 0;
  rbtn.textContent = rp ? `跟随改名 ${rp} 个` : "跟随改名";
  const rall = $("gh-probe-rename-pickall") as HTMLInputElement;
  rall.checked = rp > 0 && rp === renamed.length;
  rall.indeterminate = rp > 0 && rp < renamed.length;
}

/** 工具栏：探活按钮状态 + 「查看结果」只在有异常时出现 */
function syncProbeButtons(): void {
  const probeBtn = $("gh-listed-probe") as HTMLButtonElement;
  probeBtn.disabled = state.probing;
  probeBtn.textContent = state.probing ? "探活中…" : state.probedOnce ? "重新探活" : "一键探活";

  const dead = deadRows().length;
  const renamed = renamedRows().length;
  const open = $("gh-probe-open") as HTMLButtonElement;
  if (dead || renamed) {
    const parts: string[] = [];
    if (dead) parts.push(`404 ${dead}`);
    if (renamed) parts.push(`改名 ${renamed}`);
    open.classList.remove("hidden");
    open.textContent = `查看结果 · ${parts.join(" / ")}`;
  } else {
    open.classList.add("hidden");
  }
}

/**
 * 一键探活：把当前版本全部仓库分批送后端确认是否 404。
 *
 * 探的是整版而不是当前筛选结果 —— 筛到某一天只探那一半，很容易误以为「都好了」。
 * 每批 40 条由 Workers 子请求上限决定；3 条并发轨道把往返延迟摊掉，
 * 单批失败不中断（个别非法 key 不该拖停整轮）。
 */
async function probeAll(): Promise<void> {
  if (state.probing) return;
  const items = state.listed?.items?.map((i) => i.fullName) ?? [];
  if (!items.length) {
    probeNote("榜单还没加载完");
    return;
  }

  state.probing = true;
  state.probedOnce = true;
  state.probe.clear();
  state.probePicked.clear();
  state.probeRenamePicked.clear();
  if (state.listed) renderListed(state.listed);
  renderProbePanel();
  syncProbeButtons();

  const batches: string[][] = [];
  for (let i = 0; i < items.length; i += PROBE_BATCH) batches.push(items.slice(i, i + PROBE_BATCH));

  let done = 0;
  let dead = 0;
  let renamed = 0;
  let stopped = false;
  let failures = 0;

  const runOne = async (batch: string[]): Promise<void> => {
    if (stopped) return;
    try {
      const res = await apiPost<ProbeResp>("/github/probe", { items: batch });
      for (const d of res.dead) state.probe.set(d.fullName, { dead: true });
      for (const r of res.renamed) state.probe.set(r.from, { renamedTo: r.to });
      dead += res.dead.length;
      renamed += res.renamed.length;
      if (res.rateLimited) {
        stopped = true;
        probeNote(`GitHub 配额耗尽，已探 ${done} / ${items.length}，失效 ${dead}`);
      }
    } catch (e) {
      /*
       * 单批失败不中断（个别非法 key 很常见），但连续三次说明是后端未配 token
       * 或接口挂了 —— 此时再往下探只会显示「全绿」，比直接停下更误导。
       */
      failures += 1;
      if (failures >= 3) {
        stopped = true;
        probeNote(`探活中断：${e instanceof Error ? e.message : String(e)}`);
      }
      console.warn("probe batch failed", e);
    } finally {
      done += batch.length;
      if (!stopped) probeNote(`探活中 ${done} / ${items.length} · 已失效 ${dead}`);
      if (state.listed) renderListed(state.listed);
    }
  };

  /* 固定几条轨道，谁先空谁接下一批 */
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (!stopped && cursor < batches.length) {
      const batch = batches[cursor++];
      await runOne(batch);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_PARALLEL, batches.length) }, worker));

  state.probing = false;
  probeNote(
    stopped
      ? `已停止：探完 ${done} / ${items.length}，失效 ${dead}`
      : `完成：${items.length} 个 · 404 ${dead} 个${renamed ? ` · 改名 ${renamed} 个` : ""}`,
  );
  if (state.listed) renderListed(state.listed);
  renderProbePanel();
  syncProbeButtons();
}

/**
 * 下榜：把这一行从当前版本删掉。
 *
 * 只有失效清单会调它 —— 清单已经列出名字、仓库名也能点开 GitHub 核对，
 * 弹窗确认那一步就省了；表格行内不再有下榜按钮，避免两个入口两种行为。
 */
async function delist(names: string[]): Promise<void> {
  if (!names.length) return;
  try {
    const res = await apiPost<{ ok: boolean; removed: number; rebuild: boolean }>("/github/delist", {
      items: names,
      reason: "404",
    });
    for (const n of names) state.probe.delete(n);
    probeNote(
      res.rebuild
        ? `已下榜 ${res.removed} 个 · 站点开始重建，约 20 分钟后生效`
        : `已下榜 ${res.removed} 个 · 未派发重建，需要手动发布一次`,
    );
    /* 重新拉榜单：删掉的行要从列表里消失 */
    await loadListed();
    syncProbeButtons();
  } catch (e) {
    probeNote(`下榜失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * 跟随改名：把旧地址迁到 GitHub 上的新地址。
 *
 * 后端会再确认一次实际名字 —— 探活到点「跟随」之间仓库可能又改了一次，
 * 所以 adjusted / skipped 要如实回报，不能假装全成功。
 */
async function renameRepos(pairs: { from: string; to: string }[]): Promise<void> {
  if (!pairs.length) return;
  try {
    const res = await apiPost<{
      ok: boolean;
      renamed: number;
      merged: number;
      notListed: number;
      skipped: { from: string; reason: string }[];
      adjusted: { from: string; to: string }[];
      rebuild: boolean;
    }>("/github/rename", { items: pairs });

    const bits = [`迁移 ${res.renamed} 个`];
    if (res.merged) bits.push(`合并 ${res.merged} 个`);
    if (res.skipped.length) bits.push(`跳过 ${res.skipped.length} 个`);
    if (res.adjusted.length) bits.push(`${res.adjusted.length} 个已按 GitHub 当前名处理`);
    probeNote(
      `跟随改名：${bits.join(" · ")}${res.rebuild ? " · 站点开始重建" : ""}`,
    );

    for (const p of pairs) {
      state.probe.delete(p.from);
      state.probeRenamePicked.delete(p.from);
    }
    await loadListed();
    syncProbeButtons();
  } catch (e) {
    probeNote(`改名失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

async function loadOverview(): Promise<void> {
  try {
    renderOverview(await apiGet<Overview>("/github/overview"));
  } catch (e) {
    $("gh-setup").classList.remove("hidden");
    $("gh-setup-missing").textContent = `读取失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

async function loadJobs(): Promise<void> {
  try {
    /* 只留最近 5 次：一天跑几轮就是十几条，全列出来翻不到有用信息 */
    const data = await apiGet<{ jobs: Job[] }>("/github/jobs?limit=5");
    renderJobs(data.jobs ?? []);
  } catch {
    /* 任务列表失败不阻塞其它区域 */
  }
}

async function loadStaging(): Promise<void> {
  try {
    renderStaging(await apiGet<StagingResp>("/github/staging"));
  } catch (e) {
    $("gh-staging-meta").textContent = `读取失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

async function loadPreview(): Promise<void> {
  try {
    const data = await apiGet<PreviewResp>("/github/publish/preview");
    state.preview = data.preview;
    renderPreview(data);
  } catch {
    $("gh-publish-summary").textContent = "发布预览读取失败";
    $("gh-publish-btn").setAttribute("disabled", "true");
  }
}

/**
 * 状态区：概览 / 任务 / 候选池 / 发布预览 —— 都是几十行的轻查询。
 *
 * 轮询只跑这四样。线上榜单（1500 行）不进轮询：任务跑十分钟就是五十次，
 * 一次 1500 行、还要回表，光看着进度就把库读空了。
 */
function reloadStatus(): void {
  void loadOverview();
  void loadJobs();
  void loadStaging();
  void loadPreview();
}

/** 整页刷新：状态 + 线上榜单。切页签、发布完成、手动刷新时才用 */
function reloadAll(): void {
  reloadStatus();
  void loadListed();
}

/** 有任务在跑就每 12 秒刷一次状态，跑完自动停并补刷一次榜单 */
function schedulePolling(shouldRun: boolean): void {
  if (shouldRun && !state.polling) {
    state.polling = window.setInterval(reloadStatus, 12_000);
  } else if (!shouldRun && state.polling) {
    window.clearInterval(state.polling);
    state.polling = undefined;
    /* 任务结束：榜单里那些「更新中」要擦掉，这一次必须拉整版 */
    void loadListed();
  }
}

/* -------------------------------- 事件绑定 -------------------------------- */

/** 发布确认框：把最要紧的几条变化念出来，避免「点完才发现榜单被挤乱」 */
function confirmPublish(): boolean {
  const p = state.preview;
  if (!p) return false;

  const named = [...p.named].sort(
    (a, b) => Math.min(a.from ?? 1e9, a.to ?? 1e9) - Math.min(b.from ?? 1e9, b.to ?? 1e9),
  );
  const head = named
    .slice(0, 5)
    .map((c) => `· ${c.fullName}：${c.from ? `#${c.from}` : "新进"} → ${c.to ? `#${c.to}` : "出榜"}`)
    .join("\n");

  const lines = [
    `确认合并 ${p.incoming} 个候选？`,
    `榜单 ${p.boardBefore} → ${p.boardAfter} 条（目标 ${p.target}）。`,
    `进榜 ${p.entered} 条，出榜 ${p.exited} 条。`,
    p.significant
      ? `\n显著变化 ${p.significant} 条：\n${head}${named.length > 5 ? `\n· 其余 ${named.length - 5} 条见页面清单` : ""}`
      : "\n本次没有显著变化。",
    `另有 ${p.shifted} 条名次仅因插入顺延。`,
    p.shortfall > 0 ? `\n注意：发布后仍缺 ${p.shortfall} 条才到目标。` : "",
    "\n发布会自动触发一次站点构建。",
  ];
  return window.confirm(lines.join("\n"));
}

function bind(): void {
  /* 卡片只留最近 5 次，翻历史走弹框：每页 15 条，和卡片共用 jobRowHtml */
  $("gh-jobs-more").addEventListener("click", () => {
    openJobHistory<Job>({
      title: "GitHub 榜运行记录",
      load: async (page, pageSize) => {
        const r = await apiGet<{ jobs: Job[]; total?: number }>(
          `/github/jobs?page=${page}&pageSize=${pageSize}`,
        );
        return { items: r.jobs ?? [], total: r.total ?? 0 };
      },
      row: (job) => jobRowHtml(job),
      empty: "还没有任务。采集、更新、发布都会在这里留下记录。",
    });
  });

  const target = $("gh-fetch-target") as HTMLInputElement;
  const refresh = $("gh-fetch-refresh") as HTMLInputElement;
  const hint = $("gh-fetch-hint");

  const updateHint = (): void => {
    const n = Number(target.value) || 2000;
    hint.textContent = `目标 ${n} 条 · 149 个搜索词 × 5 页，采集约 45–60 分钟；一键更新再加发布约 20–40 分钟`;
  };
  target.addEventListener("input", updateHint);
  refresh.addEventListener("change", updateHint);
  updateHint();

  /**
   * 提交采集。两个按钮共用同一套参数，只差 autoPublish。
   *
   * autoPublish=true 是「一键更新」：workflow 采集成功后自己派发发布，
   * 中间不再给人看候选池的机会，所以点之前先确认一次。
   */
  const submitFetch = async (
    btn: HTMLButtonElement,
    label: string,
    autoPublish: boolean,
  ): Promise<void> => {
    const n = Math.min(Math.max(Math.round(Number(target.value) || 2000), 500), 3000);
    if (n !== Number(target.value)) target.value = String(n);
    if (autoPublish) {
      const ok = window.confirm(
        [
          "一键更新会在采集完成后自动发布进正式榜，中途不再给你审核候选池的机会。",
          "",
          `全量约 1–2 小时：采集 45–60 分钟，发布 20–40 分钟（含补中文情报与站点重建）。`,
          "开始后不能从后台叫停，只能去 Actions 取消。",
          "",
          "确定继续？",
        ].join("\n"),
      );
      if (!ok) return;
    }
    btn.disabled = true;
    btn.textContent = "提交中…";
    try {
      await apiPost("/github/fetch", { target: n, refreshCache: refresh.checked, autoPublish });
      btn.textContent = "已提交";
      void loadJobs();
      window.setTimeout(() => {
        btn.disabled = false;
        btn.textContent = label;
      }, 4000);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = label;
      window.alert(`提交失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  $("gh-fetch-btn").addEventListener("click", () => {
    void submitFetch($("gh-fetch-btn") as HTMLButtonElement, "仅采集", false);
  });
  $("gh-fetch-publish-btn").addEventListener("click", () => {
    void submitFetch($("gh-fetch-publish-btn") as HTMLButtonElement, "一键更新", true);
  });

  $("gh-staging-refresh").addEventListener("click", reloadAll);

  ($("gh-staging-filter") as HTMLSelectElement).addEventListener("change", (event) => {
    state.filter = (event.target as HTMLSelectElement).value;
    state.page = 1;
    if (state.staging) renderStaging(state.staging);
  });

  $("gh-staging-search").addEventListener(
    "input",
    debounce(() => {
      state.q = ($("gh-staging-search") as HTMLInputElement).value.trim();
      state.page = 1;
      if (state.staging) renderStaging(state.staging);
    }),
  );

  // 表格内容是动态渲染的，统一用事件委托
  $("gh-staging-body").addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLElement>("[data-gh-reject]");
    const fullName = btn?.dataset.ghReject;
    if (!fullName) return;
    const reject = btn?.dataset.ghRejected !== "true";
    void apiPost("/github/staging/reject", { fullName, rejected: reject })
      .then(reloadAll)
      .catch((e) => window.alert(`操作失败：${e instanceof Error ? e.message : String(e)}`));
  });

  $("gh-staging-pager").addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLElement>("[data-gh-page]");
    const page = Number(btn?.dataset.ghPage);
    if (!page || page === state.page) return;
    state.page = page;
    if (state.staging) renderStaging(state.staging);
  });

  $("gh-publish-btn").addEventListener("click", async () => {
    if (!confirmPublish()) return;
    const btn = $("gh-publish-btn") as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = "提交中…";
    try {
      await apiPost("/github/publish", {});
      btn.textContent = "已提交";
      void loadJobs();
      window.setTimeout(() => {
        btn.textContent = "更新榜单";
        void loadPreview();
      }, 4000);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "更新榜单";
      window.alert(`发布失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });

  /* ------------------------------ 子页签切换 ------------------------------ */

  for (const btn of document.querySelectorAll<HTMLElement>("[data-gh-view]")) {
    btn.addEventListener("click", () => {
      const view = btn.dataset.ghView === "listed" ? "listed" : "fetch";
      state.view = view;
      for (const b of document.querySelectorAll<HTMLElement>("[data-gh-view]")) {
        b.dataset.active = String(b === btn);
      }
      /*
       * 用 .hidden 属性而不是 classList.toggle("hidden")：
       * 这两个容器在 HTML 里带的是 `hidden` 属性，Tailwind v4 的 preflight
       * 对 `[hidden]` 是 `display: none !important` —— 只摘 class 摘不掉属性，
       * 结果切到「线上榜单」时两块都不可见，页面那块直接空白。
       */
      $("gh-view-fetch").hidden = view !== "fetch";
      $("gh-view-listed").hidden = view !== "listed";
      if (view === "listed") {
        syncListedHead();
        void loadListed();
      }
    });
  }

  /* ------------------------------ 线上榜单 -------------------------------- */

  $("gh-listed-filter").addEventListener("change", (event) => {
    state.listedFilter = (event.target as HTMLSelectElement).value;
    state.listedPage = 1;
    if (state.listed) renderListed(state.listed);
  });

  /* 选「数据日」= 在前端筛出这一天采的仓库，数据已经全在手里，不用再请求 */
  $("gh-listed-version")?.addEventListener("change", (event) => {
    state.listedDay = (event.target as HTMLSelectElement).value;
    /* 换筛选 = 换一批仓库，已勾选的不一定还看得见，清掉免得「更新选中」误伤 */
    state.listedSelected.clear();
    state.listedPage = 1;
    if (state.listed) renderListed(state.listed);
  });

  const search = $("gh-listed-search") as HTMLInputElement;
  let searchTimer = 0;
  search.addEventListener("input", () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      state.listedQ = search.value.trim();
      state.listedPage = 1;
      if (state.listed) renderListed(state.listed);
    }, 180);
  });

  $("gh-listed-pager").addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLElement>("[data-gh-listed-page]");
    const page = Number(btn?.dataset.ghListedPage);
    if (!page || page === state.listedPage) return;
    state.listedPage = page;
    if (state.listed) renderListed(state.listed);
  });

  $("gh-listed-body").addEventListener("change", (event) => {
    const box = (event.target as HTMLElement).closest<HTMLInputElement>("[data-gh-listed-pick]");
    if (!box) return;
    const key = box.dataset.ghListedPick ?? "";
    if (!key) return;
    if (box.checked) state.listedSelected.add(key);
    else state.listedSelected.delete(key);
    /* 只同步表头，不重渲染：重渲染会把滚动位置弹回顶部 */
    syncListedHead();
  });

  /* 单独更新：只提交这一行，走和「更新选中」同一条 /refresh，结果进候选池 */
  $("gh-listed-body").addEventListener("click", async (event) => {
    /* 下榜按钮在同一容器里，先拦它 —— closest 只取一个，别被 data-gh-only 抢走 */
    const delistBtn = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-gh-delist]");
    if (delistBtn?.dataset.ghDelist) {
      void delist([delistBtn.dataset.ghDelist]);
      return;
    }
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-gh-only]");
    const fullName = btn?.dataset.ghOnly;
    if (!btn || !fullName || btn.disabled) return;
    const label = btn.textContent ?? "单独更新";
    btn.disabled = true;
    btn.textContent = "提交中…";
    try {
      await apiPost("/github/refresh", { repos: [fullName] });
      btn.textContent = "已提交";
      void loadJobs();
      /* 重拉列表：这一行会变成「更新中」，按钮随之禁用 */
      void loadListed();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = label;
      window.alert(`提交失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });

  $("gh-listed-select-all").addEventListener("change", (event) => {
    const on = (event.target as HTMLInputElement).checked;
    for (const row of listedPageRows().filter(listedPickable)) {
      if (on) state.listedSelected.add(row.fullName);
      else state.listedSelected.delete(row.fullName);
    }
    if (state.listed) renderListed(state.listed);
  });

  $("gh-listed-pick-current").addEventListener("click", () => {
    const rows = listedPageRows().filter(listedPickable);
    const allOn = listedOn(rows);
    for (const row of rows) {
      if (allOn) state.listedSelected.delete(row.fullName);
      else state.listedSelected.add(row.fullName);
    }
    if (state.listed) renderListed(state.listed);
  });

  $("gh-listed-pick-page").addEventListener("click", () => {
    if (!state.listed) return;
    const rows = visibleListed(state.listed).filter(listedPickable);
    const allOn = listedOn(rows);
    for (const row of rows) {
      if (allOn) state.listedSelected.delete(row.fullName);
      else state.listedSelected.add(row.fullName);
    }
    renderListed(state.listed);
  });

  $("gh-listed-probe").addEventListener("click", () => {
    void probeAll();
  });

  /* 工具条「查看结果」只负责把面板亮出来，删不删由面板里勾选决定 */
  $("gh-probe-open").addEventListener("click", () => {
    renderProbePanel();
    $("gh-probe-panel").scrollIntoView({ behavior: "smooth", block: "center" });
  });

  $("gh-probe-collapse").addEventListener("click", () => {
    $("gh-probe-panel").classList.add("hidden");
  });

  /* ---- 失效组：勾选 + 下榜 ---- */
  /* 勾选只动集合、不重绘清单，避免点一下复选框就丢焦点 */
  $("gh-probe-dead-body").addEventListener("change", (event) => {
    const box = (event.target as HTMLElement).closest<HTMLInputElement>("[data-probe-pick]");
    if (!box?.dataset.probePick) return;
    if (box.checked) state.probePicked.add(box.dataset.probePick);
    else state.probePicked.delete(box.dataset.probePick);
    syncProbePickState();
  });

  $("gh-probe-dead-body").addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-gh-delist]");
    if (btn?.dataset.ghDelist) void delist([btn.dataset.ghDelist]);
  });

  $("gh-probe-dead-pickall").addEventListener("change", (event) => {
    const on = (event.target as HTMLInputElement).checked;
    state.probePicked.clear();
    if (on) for (const r of deadRows()) state.probePicked.add(r.fullName);
    renderProbePanel();
  });

  $("gh-probe-dead-delist").addEventListener("click", () => {
    const names = [...state.probePicked];
    if (names.length) void delist(names);
  });

  /* ---- 改名组：勾选 + 跟随改名 ---- */
  $("gh-probe-rename-body").addEventListener("change", (event) => {
    const box = (event.target as HTMLElement).closest<HTMLInputElement>("[data-probe-rename-pick]");
    if (!box?.dataset.probeRenamePick) return;
    if (box.checked) state.probeRenamePicked.add(box.dataset.probeRenamePick);
    else state.probeRenamePicked.delete(box.dataset.probeRenamePick);
    syncProbePickState();
  });

  $("gh-probe-rename-body").addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-probe-rename-one]");
    const from = btn?.dataset.probeRenameOne;
    if (!from) return;
    const to = state.probe.get(from)?.renamedTo;
    if (to) void renameRepos([{ from, to }]);
  });

  $("gh-probe-rename-pickall").addEventListener("change", (event) => {
    const on = (event.target as HTMLInputElement).checked;
    state.probeRenamePicked.clear();
    if (on) for (const x of renamedRows()) state.probeRenamePicked.add(x.row.fullName);
    renderProbePanel();
  });

  $("gh-probe-rename-apply").addEventListener("click", () => {
    const pairs = [...state.probeRenamePicked]
      .map((from) => ({ from, to: state.probe.get(from)?.renamedTo ?? "" }))
      .filter((p) => p.to);
    if (pairs.length) void renameRepos(pairs);
  });

  $("gh-listed-refresh").addEventListener("click", async () => {
    const repos = [...state.listedSelected];
    if (!repos.length) return;
    if (repos.length > MAX_REFRESH_REPOS) {
      window.alert(`一次最多更新 ${MAX_REFRESH_REPOS} 个，当前选中 ${repos.length} 个`);
      return;
    }
    const btn = $("gh-listed-refresh") as HTMLButtonElement;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = "提交中…";
    try {
      await apiPost("/github/refresh", { repos });
      state.listedSelected.clear();
      btn.textContent = `已提交 ${repos.length} 个`;
      void loadJobs();
      void loadListed();
      window.setTimeout(() => {
        if (btn.isConnected) btn.textContent = "更新选中";
        syncListedHead();
      }, 3000);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = label ?? "更新选中";
      window.alert(`提交失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });

  $("gh-listed-publish-btn").addEventListener("click", async () => {
    if (!confirmPublish()) return;
    const btn = $("gh-listed-publish-btn") as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = "提交中…";
    try {
      await apiPost("/github/publish", {});
      btn.textContent = "已提交";
      void loadJobs();
      window.setTimeout(() => {
        btn.textContent = "发布";
        void loadPreview();
        void loadListed();
      }, 4000);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "发布";
      window.alert(`发布失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });
}

/* --------------------------------- 入口 --------------------------------- */

/** 首次切到页签时挂载；重复调用只刷新数据 */
export function mountAdminGithub(): void {
  if (state.mounted) {
    reloadAll();
    return;
  }

  state.mounted = true;
  bind();
  reloadAll();
}