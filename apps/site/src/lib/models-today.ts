/**
 * 「今日速览」的统计口径：只吃发布流水，不碰 366 行的榜单文件。
 *
 * 流水由 `scripts/collect/index.mjs` 在每次发布前追加到 `content/models.json`
 * 的 `boardLog`，发布时随 meta 落到 `board_stats.meta`，hydrate 再从 D1 还原回来 ——
 * 所以这里看到的永远是「已经真正上榜」的记录，而不是采集发现日。
 *
 * 构建期（scripts/build/artifacts.ts）和页面都用本模块。拆出来的原因同
 * trends-today.ts：import 到 lib/models.ts 会把整份榜单 JSON 拖进构建脚本的模块图。
 */
import { addDays, dayOf } from "./day";

export interface ModelTodayDaily {
  /** YYYY-MM-DD */
  date: string;
  count: number;
}

/**
 * 「今日速览」的数据。口径与趋势榜一致：全部由发布流水算出，
 * 没有流水（首次上线）时数字为 null，页面显示「统计中」而不是假的 0。
 */
export interface ModelToday {
  /** 统计基准日（北京时间 YYYY-MM-DD） */
  date: string;
  /** 最近一次数据采集日，用于页脚标注 */
  updatedAt: string;
  /** 流水是否已开始积累 */
  hasLog: boolean;
  addedToday: number | null;
  added7d: number | null;
  /** 最近新增的模型（最多 3 个），用于展开看是哪几个 */
  added: { slug: string; name: string; provider: string }[];
  exitedToday: number | null;
  priceChangedToday: number | null;
  /** 今日降价 / 涨价条数（只看输入价） */
  priceDown: number;
  priceUp: number;
  /** 近 7 天每日新增（旧 → 新），没有发布的日子补 0 */
  series: ModelTodayDaily[];
  /** 最近一次真的加了模型的那天 */
  lastEnteredAt: string | null;
  lastEnteredCount: number;
}

/** 一条发布流水。字段与 collect 写入的结构逐字对应。 */
export interface ModelBoardLogEntry {
  /** ISO 时间戳 */
  at: string;
  /** 本次新上榜的模型（只存展示用的最小字段，别把整行塞进流水） */
  entered?: {
    slug: string;
    name: string;
    provider: string;
  }[];
  /** 本次下榜的 slug */
  exited?: string[];
  /** 本次挂牌价发生变化的模型（USD / 1M tokens 的输入价） */
  priceChanged?: { slug: string; from: number | null; to: number | null }[];
}

function emptyToday(today: string, updatedAt: string): ModelToday {
  return {
    date: today,
    updatedAt,
    hasLog: false,
    addedToday: null,
    added7d: null,
    added: [],
    exitedToday: null,
    priceChangedToday: null,
    priceDown: 0,
    priceUp: 0,
    series: [],
    lastEnteredAt: null,
    lastEnteredCount: 0,
  };
}

/**
 * @param log       发布流水（content/models.json 的 boardLog），可为空
 * @param now       构建时刻 ISO（GENERATED_AT），决定「今天」是哪天
 * @param updatedAt 最近一次数据采集日（filters.updatedAt）
 * @param days      近 N 天窗口
 */
export function computeModelToday(
  log: readonly ModelBoardLogEntry[] | undefined,
  now: string,
  updatedAt: string,
  days = 7,
): ModelToday {
  const today = dayOf(now) || new Date(now).toISOString().slice(0, 10);
  const entries = (log ?? []).filter((e) => e && typeof e.at === "string");

  /* 一天可能发布多次（定时 + 手动），先按日历日把新增聚合成「当天上了几个」 */
  const dayTotals = new Map<string, number>();
  const added: ModelBoardLogEntry["entered"] = [];
  const seen = new Set<string>();
  let exitedToday: number | null = null;
  let priceChangedToday: number | null = null;
  let priceDown = 0;
  let priceUp = 0;

  for (const entry of [...entries].sort((a, b) => b.at.localeCompare(a.at))) {
    const day = dayOf(entry.at) || entry.at.slice(0, 10);
    const entered = Array.isArray(entry.entered) ? entry.entered : [];

    if (entered.length > 0) {
      dayTotals.set(day, (dayTotals.get(day) ?? 0) + entered.length);
      for (const item of entered) {
        if (!item?.slug || seen.has(item.slug)) continue;
        seen.add(item.slug);
        added.push(item);
      }
    }

    /* 下架与调价只在「今天」这一格出现，不参与近 7 天窗口 */
    if (day === today) {
      exitedToday = (exitedToday ?? 0) + (Array.isArray(entry.exited) ? entry.exited.length : 0);
      const changed = Array.isArray(entry.priceChanged) ? entry.priceChanged : [];
      priceChangedToday = (priceChangedToday ?? 0) + changed.length;
      for (const c of changed) {
        if (c.from === null || c.to === null || c.from === c.to) continue;
        if (c.to < c.from) priceDown += 1;
        else priceUp += 1;
      }
    }
  }

  /* 流水一条都没有（首次上线）时整块显示占位，不显示假的 0 */
  if (entries.length === 0) return emptyToday(today, updatedAt);

  const series: ModelTodayDaily[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = addDays(today, -i);
    series.push({ date, count: dayTotals.get(date) ?? 0 });
  }

  const lastEnteredAt = [...dayTotals.keys()].sort((a, b) => b.localeCompare(a))[0] ?? null;

  return {
    date: today,
    updatedAt,
    hasLog: true,
    addedToday: dayTotals.get(today) ?? 0,
    added7d: series.reduce((sum, d) => sum + d.count, 0),
    added: added.slice(0, 3),
    exitedToday: exitedToday ?? 0,
    priceChangedToday: priceChangedToday ?? 0,
    priceDown,
    priceUp,
    series,
    lastEnteredAt,
    lastEnteredCount: lastEnteredAt ? (dayTotals.get(lastEnteredAt) ?? 0) : 0,
  };
}
