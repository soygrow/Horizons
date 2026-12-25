/**
 * GitHub 榜「今日速览」的统计口径。与趋势词那份（trends-today.ts）同构：
 * 只吃发布流水，不碰 59MB 的榜单文件。
 *
 * 为什么不复用 `firstSeenAt`：那是采集发现日，批量导入时上千个仓库会挤在
 * 同一天，反推不出真实上榜日。口径只有一个 —— `content/github-staging.json`
 * 里的 boardLog，发布脚本每跑一次追加一条 `{at, entered, exited}`。
 *
 * 与趋势词的差别：
 *   - 「新进」的主题是 owner/repo，带星标数；
 *   - 多一块「榜单画像」（S/A 级、可商用、低难度），GithubList 顶部那排
 *     pill 本来就摊在标题下，卡片把它收进一个视觉单元；
 *   - 底部横向那行给「周均星标最多」而不是「涨最快」：g7/g30 采集侧恒为
 *     null（没有真实每日采样点），拿不到「近 7 天涨最快」。
 *
 * 会员与非会员看到的内容完全一致：这里不产生任何需要鉴权的字段，
 * 页面也不给链接 —— GitHub 详情页本身是站内公开页，但「谁新进榜」
 * 属于榜单结构信息，不做点击分流，避免两个版本出现行为差异。
 */
import type { RepoRow } from "./types";

const DAY_MS = 86_400_000;
/** 东八区偏移：站点的「今天」按北京时间切日，否则凌晨发布会被算到前一天 */
const TZ_OFFSET = 8 * 3_600_000;

/** 与 RepoBoardLogEntry 对齐，但不依赖 @horizons/shared（构建脚本才需要那个包） */
export interface RepoLogEntry {
  at: string;
  entered?: { fullName?: string; name?: string }[];
  exited?: { fullName?: string; name?: string }[];
}

export interface GithubTodayDaily {
  /** YYYY-MM-DD */
  date: string;
  count: number;
}

export interface GithubToday {
  /** 统计基准日（北京时间） */
  date: string;
  /** 今日新进榜；没有任何流水时为 null，页面显示「统计中」而不是假的 0 */
  today: number | null;
  /** 近 7 天新进合计 */
  week: number | null;
  /** 近 7 天每日新进（旧 → 新），没有发布的日子补 0 */
  daily: GithubTodayDaily[];
  /** 最近一次真的加了仓库的那天，以及当天新进数 */
  lastAt: string | null;
  lastCount: number;
  /** 流水是否已开始积累；false 时整块显示占位 */
  hasLog: boolean;
  /** 最近新进的仓库（倒序、去重，最多 4 个） */
  recent: { fullName: string; stars: number }[];
  /**
   * 榜单画像：S/A 级、可商用、低难度、平均综合得分。
   *
   * 列表顶部那排 pill 已删（「共 1500 个可开发项目 / S/A 级 196 个 …」），
   * 四个数现在只在这张卡里出现，会员与非会员同口径。
   */
  profile: {
    total: number;
    sa: number;
    permissive: number;
    easy: number;
    /** 平均综合得分，保留一位小数（0.0 也是合法值，不做 null） */
    avgScore: number;
  };
  /** 周均星标增长最多的仓库（生涯均值，不是「近 7 天」） */
  fastest: { fullName: string; perWeek: number } | null;
}

function dayOf(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return new Date(t + TZ_OFFSET).toISOString().slice(0, 10);
}

function addDays(day: string, delta: number): string {
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t)) return day;
  return new Date(t + delta * DAY_MS).toISOString().slice(0, 10);
}

/**
 * @param log   发布流水（staging.boardLog），可为空
 * @param now   构建时刻 ISO（GENERATED_AT），决定「今天」是哪天
 * @param rows  榜单行（只用 grade / permissive / diff / stars / w / d）
 * @param days  统计窗口天数
 */
export function computeGithubToday(
  log: readonly RepoLogEntry[] | undefined,
  now: string,
  rows: readonly RepoRow[],
  days = 7,
): GithubToday {
  const today = dayOf(now) || new Date(now).toISOString().slice(0, 10);
  const entries = (log ?? []).filter((e) => e && typeof e.at === "string");

  /* 一天可能发布多次（定时 + 手动），先按日历日聚合成「当天新进几个」 */
  const dayTotals = new Map<string, number>();
  const enteredKeys: string[] = [];
  const seen = new Set<string>();

  for (const entry of [...entries].sort((a, b) => b.at.localeCompare(a.at))) {
    const entered = Array.isArray(entry.entered) ? entry.entered : [];
    if (entered.length === 0) continue;

    const day = dayOf(entry.at) || entry.at.slice(0, 10);
    dayTotals.set(day, (dayTotals.get(day) ?? 0) + entered.length);

    for (const item of entered) {
      const key = item?.fullName ?? item?.name;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (enteredKeys.length < 4) enteredKeys.push(key);
    }
  }

  const window: GithubTodayDaily[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = addDays(today, -i);
    window.push({ date, count: dayTotals.get(date) ?? 0 });
  }

  /*
   * 只要榜上已有条目，就算流水为空（历史丢失 / 刚上线）也按 0 展示，
   * 不再显示「—/统计中」——当天确实没有新进时，0 就是真实结果。
   */
  const hasLog = dayTotals.size > 0 || rows.length > 0;

  const lastAt = [...dayTotals.keys()].sort((a, b) => b.localeCompare(a))[0] ?? null;
  const lastCount = lastAt ? (dayTotals.get(lastAt) ?? 0) : 0;

  /* 最近新进的仓库带上当前星标：流水里只有全名，星标从榜上现取 */
  const starsOf = new Map(rows.map((r) => [r.fullName.toLowerCase(), r.stars]));
  const recent = enteredKeys.map((fullName) => ({
    fullName,
    stars: starsOf.get(fullName.toLowerCase()) ?? 0,
  }));

  /*
   * 榜单画像与左侧 pill 同口径，不另算一套 —— 两处数字对不上比不显示更糟。
   * 平均分按全量行算，空榜时给 0（卡片显示 0.0，而不是 NaN）。
   */
  const avgScore =
    rows.length > 0 ? Math.round((rows.reduce((sum, r) => sum + r.score, 0) / rows.length) * 10) / 10 : 0;

  const profile = {
    total: rows.length,
    sa: rows.filter((r) => r.grade === "S" || r.grade === "A").length,
    permissive: rows.filter((r) => r.permissive).length,
    easy: rows.filter((r) => r.diff === "低").length,
    avgScore,
  };

  /*
   * 「周均星标最多」用 w（生涯均值），为空退回 d × 7：
   * 上线不足 7 天的仓库没有 w，但它可能就是这批里涨得最猛的。
   */
  let fastest: GithubToday["fastest"] = null;
  for (const r of rows) {
    const perWeek = r.w ?? (r.d !== null && r.d !== undefined ? r.d * 7 : null);
    if (perWeek === null || !Number.isFinite(perWeek) || perWeek <= 0) continue;
    if (!fastest || perWeek > fastest.perWeek) fastest = { fullName: r.fullName, perWeek };
  }

  return {
    date: today,
    today: hasLog ? (dayTotals.get(today) ?? 0) : null,
    week: hasLog ? window.reduce((sum, d) => sum + d.count, 0) : null,
    daily: window,
    lastAt,
    lastCount,
    hasLog,
    recent,
    profile,
    fastest,
  };
}

/** 星标数缩写：1234 → 1.2k，与列表里的写法一致 */
export function shortStars(n: number): string {
  if (n >= 1000) {
    const k = n / 1000;
    return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(n);
}
