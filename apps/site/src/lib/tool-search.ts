/**
 * AI 工具榜的服务端检索：过滤 → 排序 → 切片 → 渲染。
 *
 * 只有 Worker（`/tools/search`）和构建期脚本会 import 本文件。浏览器不要引它，
 * 否则 `row-html`（四张榜的全部模板）会被打进客户端 bundle。
 * 匹配/排序规则在 `tool-filter-core.ts`，与浏览器脚本共用一份。
 */
import {
  matchToolRow,
  sortToolRows,
  TOOL_PAGE_SIZE,
  type ToolQuery,
} from "./tool-filter-core";
import { fillRank, toolRowHtml } from "./row-html";
import type { ToolRow } from "./types";


/** R2 里存的就是这个结构：行数据去掉预渲染 HTML（那是构建期产物） */
export interface ToolSlim {
  builtAt: string;
  rows: Omit<ToolRow, "h">[];
}

export interface ToolSearchResult {
  page: number;
  pages: number;
  total: number;
  /** 当前页的行 HTML，与首屏静态行出自同一个 toolRowHtml */
  rows: string;
}

export function searchTools(
  data: ToolSlim,
  s: ToolQuery,
  pageSize = TOOL_PAGE_SIZE,
): ToolSearchResult {
  const filtered = data.rows.filter((r) => matchToolRow(r, s));
  const sorted = sortToolRows(filtered, s.sort);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const page = Math.min(Math.max(1, Number(s.page) || 1), pages);
  const slice = sorted.slice((page - 1) * pageSize, page * pageSize);

  return {
    page,
    pages,
    total: sorted.length,
    /* 名次始终是全库名次（rank），排序/筛选都不改名次 —— 与静态首屏一致 */
    rows: slice.map((r) => fillRank(toolRowHtml(r), r.rank)).join(""),
  };
}

export * from "./tool-filter-core";
