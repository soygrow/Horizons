/**
 * GitHub 榜的服务端检索：过滤 → 排序 → 切片 → 渲染。
 *
 * 只有 Worker（`/github/search`）和构建期脚本会 import 本文件，
 * 浏览器不要引（会把 row-html 打进 bundle）。
 */
import {
  matchRepoRow,
  sortRepoRows,
  REPO_PAGE_SIZE,
  type RepoQuery,
} from "./repo-filter-core";
import { fillRank, repoRowHtml } from "./row-html";
import type { RepoRow } from "./types";

/** R2 里存的结构：行数据去掉预渲染 HTML */
export interface RepoSlim {
  builtAt: string;
  rows: Omit<RepoRow, "h">[];
}

export interface RepoSearchResult {
  page: number;
  pages: number;
  total: number;
  rows: string;
}

export function searchRepos(
  data: RepoSlim,
  s: RepoQuery,
  pageSize = REPO_PAGE_SIZE,
): RepoSearchResult {
  const filtered = data.rows.filter((r) => matchRepoRow(r, s));
  const sorted = sortRepoRows(filtered, s.sort);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const page = Math.min(Math.max(1, s.page), pages);
  const slice = sorted.slice((page - 1) * pageSize, page * pageSize);

  return {
    page,
    pages,
    total: sorted.length,
    /* 名次是全库名次，排序/筛选都不改 —— 与首屏静态行一致 */
    rows: slice.map((r) => fillRank(repoRowHtml(r), r.rank)).join(""),
  };
}

export * from "./repo-filter-core";
