/**
 * AI 模型榜：筛选与排序规则（唯一实现）。
 *
 * 浏览器（scripts/model-filter.ts）与 Worker（/models/search）共用。
 *
 * 与工具榜/GitHub 榜的差异：搜索串是构建期预拼好的 `hay`（含中文别名、
 * provider 等），不在这里重拼 —— 重拼一定漏字段，而且两边会慢慢跑偏。
 */
import { dayOf } from "./day";
import { FRESH_ALL, matchFresh, normalizeFresh } from "./fresh";
import type { ModelRow } from "./types";

export const MODEL_FILTER_KEYS = [
  "q",
  "mod",
  "type",
  "prov",
  "price",
  "free",
  "fresh",
  "sort",
] as const;

export const MODEL_PAGE_SIZE = 20;

/** 默认排序：综合分 */
export const MODEL_DEFAULT_SORT = "score";

export const MODEL_DEFAULT_FRESH = FRESH_ALL;

export interface ModelQuery {
  /** 已 trim + 转小写，直接与 hay 比较 */
  q: string;
  mod: string;
  type: string;
  prov: string;
  price: string;
  free: string;
  /** all | today | 3d | 7d，打的是上榜日（boardedAt），不是采集日 */
  fresh: string;
  sort: string;
  page: number;
  /** 判定「上新」窗口用的今天（北京时间 YYYY-MM-DD），每次请求现算 */
  today: string;
}

export function readModelQuery(p: URLSearchParams, now: Date = new Date()): ModelQuery {
  const raw = Number(p.get("page") || 1);
  return {
    q: (p.get("q") || "").trim().toLowerCase(),
    mod: p.get("mod") || "All",
    type: p.get("type") || "all",
    prov: p.get("prov") || "All",
    price: p.get("price") || "all",
    free: p.get("free") || "all",
    fresh: normalizeFresh(p.get("fresh")),
    sort: p.get("sort") || MODEL_DEFAULT_SORT,
    page: Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1,
    today: dayOf(now.toISOString()),
  };
}

export function hasModelFilter(s: ModelQuery): boolean {
  return Boolean(
    s.q ||
      s.mod !== "All" ||
      s.type !== "all" ||
      s.prov !== "All" ||
      s.price !== "all" ||
      s.free !== "all" ||
      s.fresh !== MODEL_DEFAULT_FRESH ||
      s.sort !== MODEL_DEFAULT_SORT,
  );
}

/**
 * 价格档位用的均价：单边缺失时用另一边补（只标了输出价的模型也算得出均价）。
 *
 * 两边都缺返回 Infinity —— 这一点很重要：价格筛选里靠 `!Number.isFinite`
 * 把「没标价」的模型排除掉，按 0 处理会让它们混进「低价」档。
 */
export const avgPrice = (a: number | null, b: number | null): number => {
  if (a === null && b === null) return Number.POSITIVE_INFINITY;
  const i = a ?? b ?? 0;
  const o = b ?? a ?? 0;
  return (i + o) / 2;
};

export function matchModelRow(r: Omit<ModelRow, "h">, s: ModelQuery): boolean {
  if (s.mod !== "All" && r.modality !== s.mod) return false;
  if (s.type === "open" && !r.open) return false;
  if (s.type === "closed" && r.open) return false;
  if (s.prov !== "All" && r.provider !== s.prov) return false;
  if (s.free === "free" && !r.hasFree) return false;
  if (!matchFresh(r.boardedAt, s.today, s.fresh)) return false;

  if (s.price !== "all") {
    const v = avgPrice(r.priceIn, r.priceOut);
    if (!Number.isFinite(v)) return false;
    if (s.price === "low" && v > 0.5) return false;
    if (s.price === "mid" && (v <= 0.5 || v > 3)) return false;
    if (s.price === "high" && (v <= 3 || v > 10)) return false;
    if (s.price === "premium" && v <= 10) return false;
  }

  if (s.q && !r.hay.includes(s.q)) return false;
  return true;
}

/**
 * 排序。score 分支用 name 兜底（同分时顺序稳定，翻页不会重复/漏行），
 * 其余分支沿用原有单键比较。
 */
export function sortModelRows<T extends Omit<ModelRow, "h">>(rows: T[], sort: string): T[] {
  const copy = rows.slice();
  copy.sort((a, b) => {
    if (sort === "capability") return b.capability - a.capability || b.score - a.score;
    if (sort === "price") return avgPrice(a.priceIn, a.priceOut) - avgPrice(b.priceIn, b.priceOut);
    if (sort === "context") return (b.context ?? -1) - (a.context ?? -1);
    if (sort === "newest") return (b.releasedAt ?? "").localeCompare(a.releasedAt ?? "");
    if (sort === "value") return b.value - a.value;
    return b.score - a.score || a.name.localeCompare(b.name);
  });
  return copy;
}
