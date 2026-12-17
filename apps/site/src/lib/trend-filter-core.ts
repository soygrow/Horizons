/**
 * 趋势榜：筛选与排序规则（唯一实现）。
 *
 * 浏览器（scripts/trend-filter.ts）与 Worker（/trends/search）共用。
 *
 * 口径逐字对齐原浏览器实现，注意四处容易写错的地方：
 *  - `cat` 打的是单值 `category`，不是多值数组；
 *  - `conf` 是档位字符串（high/medium/low）精确匹配，不是数值阈值；
 *  - `status` 默认是 `all`，首屏静态页就是全部阶段；
 *  - `fresh` 打的是**上榜日**（boardedAt），不是采集发现日（firstSeenAt）。
 */
import { dayDiff, dayOf } from "./day";
import type { TrendRow } from "./types";

export const TREND_FILTER_KEYS = ["q", "cat", "status", "conf", "fresh", "sort"] as const;

export const TREND_PAGE_SIZE = 20;

export const TREND_DEFAULT_SORT = "overall";
export const TREND_DEFAULT_STATUS = "all";
export const TREND_DEFAULT_CAT = "All";
export const TREND_DEFAULT_CONF = "all";
export const TREND_DEFAULT_FRESH = "all";

/**
 * 「上新」档位 → 最多几天前上榜（含今天）。
 *
 * `today` 是 0 而不是 1：差值按日历日算，今天上榜 = 差 0 天。
 * 「3 天内」= 今天与前两天，共 3 个日历日，所以是 2。
 */
export const TREND_FRESH_WINDOWS: Record<string, number> = {
  today: 0,
  "3d": 2,
  "7d": 6,
};

export interface TrendQuery {
  /** 已 trim + 转小写，直接与 hay 比较 */
  q: string;
  cat: string;
  status: string;
  conf: string;
  /** all | today | 3d | 7d */
  fresh: string;
  sort: string;
  page: number;
  /**
   * 判定窗口用的「今天」（北京时间 YYYY-MM-DD）。
   *
   * 不能把「距今天数」预计算进行数据里：slim.json 是构建期产物，
   * 写完隔三天，「7 天内」就会变成「10 天内」。所以每次请求现算。
   */
  today: string;
}

export function readTrendQuery(p: URLSearchParams, now: Date = new Date()): TrendQuery {
  const raw = Number(p.get("page") || 1);
  const fresh = p.get("fresh") || TREND_DEFAULT_FRESH;
  return {
    q: (p.get("q") || "").trim().toLowerCase(),
    cat: p.get("cat") || TREND_DEFAULT_CAT,
    status: p.get("status") || TREND_DEFAULT_STATUS,
    conf: p.get("conf") || TREND_DEFAULT_CONF,
    /* 未知档位一律当「全部」：分享链接里带个手改的 fresh=30d 不该让页面空掉 */
    fresh: fresh in TREND_FRESH_WINDOWS ? fresh : TREND_DEFAULT_FRESH,
    sort: p.get("sort") || TREND_DEFAULT_SORT,
    page: Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1,
    today: dayOf(now.toISOString()),
  };
}

/** 有筛选或非默认排序 → 静态首屏给不出，必须问服务端 */
export function hasTrendFilter(s: TrendQuery): boolean {
  return Boolean(
    s.q ||
      s.cat !== TREND_DEFAULT_CAT ||
      s.status !== TREND_DEFAULT_STATUS ||
      s.conf !== TREND_DEFAULT_CONF ||
      s.fresh !== TREND_DEFAULT_FRESH ||
      s.sort !== TREND_DEFAULT_SORT,
  );
}

/**
 * 某个词是否落在「上新」窗口内。
 *
 * 空 boardedAt（发布流水建立之前就在榜的老词）一律不算新词 —— 这是筛选
 * 与「今日速览」卡片数字能对上的前提：卡片也只数流水里的 entered。
 * 差值算出负数时（浏览器时钟比发布机快）当今天处理，不让刚发的词凭空消失。
 */
export function matchFresh(boardedAt: string, today: string, fresh: string): boolean {
  if (fresh === TREND_DEFAULT_FRESH) return true;
  const max = TREND_FRESH_WINDOWS[fresh];
  if (max === undefined) return true;
  const d = dayDiff(boardedAt, today);
  if (d === null) return false;
  return Math.max(0, d) <= max;
}

export function matchTrendRow(r: Omit<TrendRow, "h">, s: TrendQuery): boolean {
  if (s.cat !== TREND_DEFAULT_CAT && r.category !== s.cat) return false;
  if (s.status !== "all" && r.status !== s.status) return false;
  if (s.conf !== "all" && r.confidence !== s.conf) return false;
  if (!matchFresh(r.boardedAt, s.today, s.fresh)) return false;
  if (s.q && !r.hay.includes(s.q)) return false;
  return true;
}

/** 与静态首屏一致的默认排序：综合得分 → 趋势强度 → slug（保证结果可复现） */
const byOverall = (a: Omit<TrendRow, "h">, b: Omit<TrendRow, "h">): number =>
  b.sortOverall - a.sortOverall ||
  b.sortTrend - a.sortTrend ||
  a.slug.localeCompare(b.slug);

/** 「最新上榜」的排序键：优先上榜日，没有流水的词回落首次发现日 */
export const freshKeyOf = (r: Omit<TrendRow, "h">): string => r.boardedAt || r.firstSeenAt;

export function sortTrendRows<T extends Omit<TrendRow, "h">>(rows: T[], sort: string): T[] {
  const copy = rows.slice();
  copy.sort((a, b) => {
    if (sort === "opp") return b.sortOpp - a.sortOpp;
    if (sort === "growth") return b.sortGrowth - a.sortGrowth;
    // 「最新发现」按钮用户读作「最新上榜」：按 boardedAt 排，老词才回落到发现日
    if (sort === "newest") return freshKeyOf(b).localeCompare(freshKeyOf(a));
    if (sort === "trend") return b.sortTrend - a.sortTrend;
    return byOverall(a, b);
  });
  return copy;
}
