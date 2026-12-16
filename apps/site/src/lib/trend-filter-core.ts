/**
 * 趋势榜：筛选与排序规则（唯一实现）。
 *
 * 浏览器（scripts/trend-filter.ts）与 Worker（/trends/search）共用。
 *
 * 口径逐字对齐原浏览器实现，注意三处容易写错的地方：
 *  - `cat` 打的是单值 `category`，不是多值数组；
 *  - `conf` 是档位字符串（high/medium/low）精确匹配，不是数值阈值；
 *  - `status` 默认是 `all`，首屏静态页就是全部阶段。
 */
import type { TrendRow } from "./types";

export const TREND_FILTER_KEYS = ["q", "cat", "status", "conf", "sort"] as const;

export const TREND_PAGE_SIZE = 20;

export const TREND_DEFAULT_SORT = "overall";
export const TREND_DEFAULT_STATUS = "all";
export const TREND_DEFAULT_CAT = "All";
export const TREND_DEFAULT_CONF = "all";

export interface TrendQuery {
  /** 已 trim + 转小写，直接与 hay 比较 */
  q: string;
  cat: string;
  status: string;
  conf: string;
  sort: string;
  page: number;
}

export function readTrendQuery(p: URLSearchParams): TrendQuery {
  const raw = Number(p.get("page") || 1);
  return {
    q: (p.get("q") || "").trim().toLowerCase(),
    cat: p.get("cat") || TREND_DEFAULT_CAT,
    status: p.get("status") || TREND_DEFAULT_STATUS,
    conf: p.get("conf") || TREND_DEFAULT_CONF,
    sort: p.get("sort") || TREND_DEFAULT_SORT,
    page: Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1,
  };
}

/** 有筛选或非默认排序 → 静态首屏给不出，必须问服务端 */
export function hasTrendFilter(s: TrendQuery): boolean {
  return Boolean(
    s.q ||
      s.cat !== TREND_DEFAULT_CAT ||
      s.status !== TREND_DEFAULT_STATUS ||
      s.conf !== TREND_DEFAULT_CONF ||
      s.sort !== TREND_DEFAULT_SORT,
  );
}

export function matchTrendRow(r: Omit<TrendRow, "h">, s: TrendQuery): boolean {
  if (s.cat !== TREND_DEFAULT_CAT && r.category !== s.cat) return false;
  if (s.status !== "all" && r.status !== s.status) return false;
  if (s.conf !== "all" && r.confidence !== s.conf) return false;
  if (s.q && !r.hay.includes(s.q)) return false;
  return true;
}

/** 与静态首屏一致的默认排序：综合得分 → 趋势强度 → slug（保证结果可复现） */
const byOverall = (a: Omit<TrendRow, "h">, b: Omit<TrendRow, "h">): number =>
  b.sortOverall - a.sortOverall ||
  b.sortTrend - a.sortTrend ||
  a.slug.localeCompare(b.slug);

export function sortTrendRows<T extends Omit<TrendRow, "h">>(rows: T[], sort: string): T[] {
  const copy = rows.slice();
  copy.sort((a, b) => {
    if (sort === "opp") return b.sortOpp - a.sortOpp;
    if (sort === "growth") return b.sortGrowth - a.sortGrowth;
    if (sort === "newest") return b.firstSeenAt.localeCompare(a.firstSeenAt);
    if (sort === "trend") return b.sortTrend - a.sortTrend;
    return byOverall(a, b);
  });
  return copy;
}
