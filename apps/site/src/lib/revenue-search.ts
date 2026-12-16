/**
 * 收入榜的服务端检索：过滤 → 切片 → 渲染。
 *
 * 只有 Worker（/revenue/search）和构建期脚本会用到它 —— 浏览器不要 import
 * 本文件，那会把 `row-html`（四张榜的全部模板）一起打进客户端 bundle。
 * 匹配规则在 `revenue-filter-core.ts`，与浏览器脚本共用一份。
 *
 * 注意与 `revenue-query.ts` 区分：那个是后台预览（D1 数据）的查询，
 * 线上静态页与 R2 走这里。
 */
import {
  matchRevenueRow,
  type FilterBoard,
  type FilterState,
  type RevenueSlim,
} from "./revenue-filter-core";
import { revenueRowHtml } from "./row-html";

export interface RevenueSearchResult {
  board: FilterBoard;
  page: number;
  pages: number;
  total: number;
  /** 当前页的行 HTML，与构建期首屏出自同一个 revenueRowHtml */
  rows: string;
}

/**
 * 过滤 → 切片 → 渲染。
 *
 * 不重排：scale / growth 的顺序在构建期已经固化（名次是批次的一部分），
 * 筛选只决定「留下哪些」，名次保持原值 —— 与静态页和旧客户端行为一致。
 */
export function searchRevenue(
  data: RevenueSlim,
  s: FilterState,
  pageSize = 20,
): RevenueSearchResult {
  const source = s.board === "growth" ? data.growth : data.scale;
  const filtered = source.filter((r) => matchRevenueRow(r, s));
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(Math.max(1, s.page), pages);
  const slice = filtered.slice((page - 1) * pageSize, page * pageSize);

  return {
    board: s.board,
    page,
    pages,
    total: filtered.length,
    rows: slice.map((r) => revenueRowHtml(r, s.board)).join(""),
  };
}

export * from "./revenue-filter-core";
