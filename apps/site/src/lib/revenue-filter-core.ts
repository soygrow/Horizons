/**
 * 收入榜「静态行」的筛选口径 —— 纯数据，不碰 DOM、不依赖行模板。
 *
 * 与 `revenue-query.ts` 的区别：
 *   - `revenue-query.ts` 处理后台预览的 D1 数据（RevenueItem + card），服务端渲染；
 *   - 本文件处理线上静态页的数据（RevenueRow，字段已摊平、带 data-* 口径）。
 *
 * 为什么单独存在：同一份匹配规则要被两处调用
 *   - 浏览器（scripts/revenue-filter.ts）：URL 解析 + 检索态回退时的本地判断；
 *   - Worker（/revenue/search）：过滤 R2 里的精简数据。
 * 两边共用一份，服务端和客户端不可能给出不同结果。
 *
 * 不要从本文件 import 行渲染函数：那会把 row-html（四张榜全部模板）
 * 一起打进客户端 bundle，而前端只需要这份匹配逻辑。
 */
import type { RevenueFilters, RevenueRow } from "./types";

export type FilterBoard = "scale" | "growth";

/** R2 里存的行：与 RevenueRow 一致，只是没有构建期预渲染的 h */
export type RevenueRowData = Omit<RevenueRow, "h">;

/** R2 对象 data/revenue/current.json 的形状 */
export interface RevenueSlim {
  batchId: string;
  publishedAt: number | null;
  filters: RevenueFilters;
  scale: RevenueRowData[];
  growth: RevenueRowData[];
}

/**
 * 前端状态：visits 保持字符串（下拉的 value 就是字符串），
 * 服务端也从 URLSearchParams 直接读，不做无谓的数值转换。
 */
export interface FilterState {
  board: FilterBoard;
  q: string;
  cat: string;
  tier: string;
  models: string;
  pay: string;
  visits: string;
  page: number;
}

/** 与旧链接的参数名保持一致，分享出去的地址不会失效 */
export const FILTER_KEYS = ["q", "cat", "tier", "models", "pay", "visits", "board"] as const;

export function readFilterState(p: URLSearchParams): FilterState {
  return {
    board: p.get("board") === "growth" ? "growth" : "scale",
    q: (p.get("q") || "").trim(),
    cat: p.get("cat") || "",
    tier: p.get("tier") || "",
    models: p.get("models") || "",
    pay: p.get("pay") || "",
    visits: p.get("visits") || "",
    page: Math.max(1, Number(p.get("page") || 1) || 1),
  };
}

export function hasFilter(s: FilterState): boolean {
  return Boolean(s.q || s.cat || s.tier || s.models || s.pay || s.visits);
}

function matchVisits(v: number | null, sel: string): boolean {
  if (!sel) return true;
  if (v === null) return false;
  const min = Number(sel);
  return Number.isFinite(min) ? v >= min : true;
}

/**
 * 单行是否命中筛选条件。
 *
 * 语义必须与行上 `data-*` 那套（脚本里的 rowMatches）逐条一致：
 * 首屏静态行、服务端返回的行、客户端恢复的快照，显示的是同一批结果。
 */
export function matchRevenueRow(r: RevenueRowData, s: FilterState): boolean {
  if (s.q) {
    const hay = `${r.name} ${r.domain} ${r.desc}`.toLowerCase();
    if (!hay.includes(s.q.toLowerCase())) return false;
  }

  /* category 是多值，命中其一即算 */
  if (s.cat && !r.cats.includes(s.cat)) return false;

  if (s.tier && r.tier !== s.tier) return false;

  if (s.models) {
    if (s.models === "none") {
      if (r.modelKeys.length > 0) return false;
    } else if (!r.modelKeys.includes(s.models)) {
      return false;
    }
  }

  if (s.pay) {
    if (s.pay === "self-serve" || s.pay === "contact") {
      const want = s.pay === "self-serve" ? "self-serve" : "sales-led";
      if (r.checkout !== want) return false;
    } else if (!r.pay.includes(s.pay)) {
      return false;
    }
  }

  return matchVisits(r.visits, s.visits);
}
