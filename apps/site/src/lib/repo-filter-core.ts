/**
 * GitHub 榜：筛选与排序规则（唯一实现）。
 *
 * 浏览器（scripts/repo-filter.ts）与 Worker（/github/search）共用。
 * 只放纯数据逻辑，不 import 模板，客户端打包不会被行模板污染。
 */
import type { RepoRow } from "./types";

export const REPO_FILTER_KEYS = ["q", "cat", "lang", "diff", "license", "sort"] as const;

/** 与 lib/dataset.ts 的 PAGE_SIZE 一致 */
export const REPO_PAGE_SIZE = 20;

/** 默认排序：综合得分（构建期已把名次固化在 rank 里） */
export const REPO_DEFAULT_SORT = "score";

export interface RepoQuery {
  /** 已 trim + 转小写 */
  q: string;
  cat: string;
  lang: string;
  diff: string;
  license: string;
  sort: string;
  page: number;
}

export function readRepoQuery(p: URLSearchParams): RepoQuery {
  const raw = Number(p.get("page") || 1);
  return {
    q: (p.get("q") || "").trim().toLowerCase(),
    cat: p.get("cat") || "All",
    lang: p.get("lang") || "All",
    diff: p.get("diff") || "All",
    license: p.get("license") || "All",
    sort: p.get("sort") || REPO_DEFAULT_SORT,
    page: Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1,
  };
}

/** 有筛选或非默认排序 → 静态首屏给不出，必须问服务端 */
export function hasRepoFilter(s: RepoQuery): boolean {
  return Boolean(
    s.q ||
      s.cat !== "All" ||
      s.lang !== "All" ||
      s.diff !== "All" ||
      s.license !== "All" ||
      s.sort !== REPO_DEFAULT_SORT,
  );
}

const numDesc = (a: number | null, b: number | null) => (b ?? -1) - (a ?? -1);

/** 「周均增速」排序值：周均优先，算不出周均时用日均兜底，保证老项目与新项目可比 */
const rateOf = (r: Omit<RepoRow, "h">) => (r.w !== null ? r.w : r.d);

/** 关键词只打 fullName / desc / intro —— 与历史口径一致 */
export function matchRepoRow(r: Omit<RepoRow, "h">, s: RepoQuery): boolean {
  if (s.cat !== "All" && !r.cats.includes(s.cat)) return false;
  if (s.lang !== "All" && r.lang !== s.lang) return false;
  if (s.diff !== "All" && r.diff !== s.diff) return false;
  if (s.license === "yes" && !r.permissive) return false;
  if (s.license === "no" && r.permissive) return false;
  if (s.q) {
    const hay = `${r.fullName} ${r.desc ?? ""} ${r.intro}`.toLowerCase();
    if (!hay.includes(s.q)) return false;
  }
  return true;
}

/**
 * 排序。每个分支都以 rank 兜底，保证同值时顺序稳定 ——
 * 否则同一份数据两次请求可能给出不同的第 2 页。
 */
export function sortRepoRows<T extends Omit<RepoRow, "h">>(rows: T[], sort: string): T[] {
  const copy = rows.slice();
  copy.sort((a, b) => {
    if (sort === "stars") return b.stars - a.stars || a.rank - b.rank;
    /* 7d 分支保留给真实采样接入后的 UI 加回（当前列表未暴露该选项，g7 恒 null） */
    if (sort === "7d") return numDesc(a.g7, b.g7) || a.rank - b.rank;
    if (sort === "30d") return numDesc(rateOf(a), rateOf(b)) || a.rank - b.rank;
    return b.score - a.score || b.stars - a.stars || a.rank - b.rank;
  });
  return copy;
}
