/**
 * 趋势榜的服务端检索：过滤 → 排序 → 切片 → 渲染。
 *
 * 只有 Worker（`/trends/search`）和构建期脚本会 import 本文件。
 * 趋势榜没有静态分页页，第 2 页起一律走这里。
 */
import {
  matchTrendRow,
  sortTrendRows,
  TREND_PAGE_SIZE,
  type TrendQuery,
} from "./trend-filter-core";
import { trendRowHtml } from "./row-html";
import type { TrendRow } from "./types";

export interface TrendSlim {
  builtAt: string;
  rows: Omit<TrendRow, "h">[];
}

export interface TrendSearchResult {
  page: number;
  pages: number;
  total: number;
  rows: string;
}

export function searchTrends(
  data: TrendSlim,
  s: TrendQuery,
  pageSize = TREND_PAGE_SIZE,
): TrendSearchResult {
  const filtered = data.rows.filter((r) => matchTrendRow(r, s));
  const sorted = sortTrendRows(filtered, s.sort);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const page = Math.min(Math.max(1, s.page), pages);
  const slice = sorted.slice((page - 1) * pageSize, page * pageSize);

  return {
    page,
    pages,
    total: sorted.length,
    // NEW 角标按请求当天判定：slim.json 只存上榜日，不预存「几天前」
    rows: slice.map((r) => trendRowHtml(r, s.today)).join(""),
  };
}

export * from "./trend-filter-core";
