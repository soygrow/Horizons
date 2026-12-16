/**
 * AI 模型榜的服务端检索：过滤 → 排序 → 切片 → 渲染。
 *
 * 只有 Worker（`/models/search`）和构建期脚本会 import 本文件。
 * 模型榜没有静态分页页，第 2 页起一律走这里。
 */
import {
  matchModelRow,
  sortModelRows,
  MODEL_PAGE_SIZE,
  type ModelQuery,
} from "./model-filter-core";
import { modelRowHtml } from "./row-html";
import type { ModelRow } from "./types";

export interface ModelSlim {
  builtAt: string;
  rows: Omit<ModelRow, "h">[];
}

export interface ModelSearchResult {
  page: number;
  pages: number;
  total: number;
  rows: string;
}

export function searchModels(
  data: ModelSlim,
  s: ModelQuery,
  pageSize = MODEL_PAGE_SIZE,
): ModelSearchResult {
  const filtered = data.rows.filter((r) => matchModelRow(r, s));
  const sorted = sortModelRows(filtered, s.sort);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const page = Math.min(Math.max(1, s.page), pages);
  const slice = sorted.slice((page - 1) * pageSize, page * pageSize);

  return {
    page,
    pages,
    total: sorted.length,
    /* 名次在构建期已内联进模板，这里不重排编号 */
    rows: slice.map((r) => modelRowHtml(r)).join(""),
  };
}

export * from "./model-filter-core";
