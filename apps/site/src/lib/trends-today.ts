/**
 * 「今日速览」的统计口径：只吃发布流水，不碰 5MB 的榜单文件。
 *
 * 为什么不复用 `firstSeenAt`：那是采集发现日，批量导入时几百个词会挤在
 * 同一天（现存数据全在 10-29～10-31），而新词要等审核、富化、整榜发布之后
 * 才真正上榜。两者差好几天，用它算「今日新增」永远是 0。
 *
 * 口径只有一个：`content/trends-staging.json` 里的 boardLog —— 发布脚本
 * 每跑一次追加一条 `{at, entered, exited}`，这里的全部数字都由它按日期分组。
 *
 * 拆成独立模块的原因：构建期（scripts/build/artifacts.ts）和页面都要用，
 * 而 imports 一旦落到 `lib/trends.ts` 就会把整份榜单 JSON 带进构建脚本的模块图。
 */
import type { TrendBoardLogEntry } from "@horizons/shared";

const DAY_MS = 86_400_000;
/** 东八区偏移：站点的「今天」按北京时间切日，否则凌晨发布会被算到前一天 */
const TZ_OFFSET = 8 * 3_600_000;

export interface TrendTodayDaily {
  /** YYYY-MM-DD */
  date: string;
  count: number;
}

export interface TrendToday {
  /** 统计基准日（北京时间） */
  date: string;
  /** 今日新增；没有任何流水时为 null，页面显示「统计中」而不是假的 0 */
  today: number | null;
  /** 近 7 天新增合计 */
  week: number | null;
  /** 近 7 天每日新增（旧 → 新），没有发布的日子补 0 */
  daily: TrendTodayDaily[];
  /** 最近一次真的加了词的那天，以及当天新增数 */
  lastAt: string | null;
  lastCount: number;
  /** 最近新增的词（按发布时间倒序、去重，最多 6 个），用于展开看是哪几个 */
  recent: { slug: string; keyword: string }[];
  /** 流水是否已开始积累；false 时整块只显示占位，不显示 0 */
  hasLog: boolean;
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
 * @param log  发布流水（staging.boardLog），可为空
 * @param now  构建时刻 ISO（GENERATED_AT），决定「今天」是哪天
 * @param days 统计窗口天数
 */
export function computeTrendToday(
  log: readonly TrendBoardLogEntry[] | undefined,
  now: string,
  days = 7,
): TrendToday {
  const today = dayOf(now) || new Date(now).toISOString().slice(0, 10);
  const entries = (log ?? []).filter((e) => e && typeof e.at === "string");

  /* 一天可能发布多次（定时 + 手动），先把流水按日历日聚合成「当天新增几个」 */
  const dayTotals = new Map<string, number>();
  const recent: { slug: string; keyword: string }[] = [];
  const seen = new Set<string>();

  for (const entry of [...entries].sort((a, b) => b.at.localeCompare(a.at))) {
    const entered = Array.isArray(entry.entered) ? entry.entered : [];
    if (entered.length === 0) continue;

    const day = dayOf(entry.at) || entry.at.slice(0, 10);
    dayTotals.set(day, (dayTotals.get(day) ?? 0) + entered.length);

    for (const item of entered) {
      if (!item?.slug || seen.has(item.slug)) continue;
      seen.add(item.slug);
      if (recent.length < 6) recent.push({ slug: item.slug, keyword: item.keyword });
    }
  }

  const window: TrendTodayDaily[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = addDays(today, -i);
    window.push({ date, count: dayTotals.get(date) ?? 0 });
  }

  /*
   * 「有没有历史」看的是有没有真的进过词，而不是有没有流水条目：
   * 自动刷新发布会写一条 entered 为空的记录，那时整站还是 0，
   * 显示「—/统计中」比「0 / 上周 0」更像话。
   */
  const hasLog = dayTotals.size > 0;

  /* 「上次新增」取最近的有量那天，可能早于 7 天窗口，所以从日聚合里倒序找 */
  const lastAt = [...dayTotals.keys()].sort((a, b) => b.localeCompare(a))[0] ?? null;
  const lastCount = lastAt ? (dayTotals.get(lastAt) ?? 0) : 0;

  return {
    date: today,
    today: hasLog ? (dayTotals.get(today) ?? 0) : null,
    week: hasLog ? window.reduce((sum, d) => sum + d.count, 0) : null,
    daily: window,
    lastAt,
    lastCount,
    recent,
    hasLog,
  };
}

/** 柱状图高度百分比：0 也留一条底线，避免「今天没新增」看起来像缺数据 */
export function barHeight(count: number, max: number): number {
  if (count <= 0) return 8;
  return Math.round(18 + (count / Math.max(1, max)) * 82);
}
