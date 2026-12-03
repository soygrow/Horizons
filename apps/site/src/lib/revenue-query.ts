/**
 * 收入榜的查询解析：URL 参数 → 筛选条件 → 一页的行。
 *
 * 为什么从「全量渲染 + 客户端 display 切换」改成服务端分页：
 * 榜单按全站收录后有 500+ 行，每行渲染两份（桌面 grid + 移动卡片），
 * 单次 SSR 要输出 4.6MB HTML、近 2000 个行节点。Cloudflare Worker
 * 直接撞资源上限（Error 1102），浏览器解析也会卡。
 *
 * 分页后每页只渲染 50 行（约 150KB），筛选和翻页都变成一次 GET，
 * 顺带让每个筛选组合都有可索引的 URL。
 *
 * 筛选口径必须与原来的客户端脚本一致，否则老链接会查出不一样的结果。
 */
import type { RevenueItem } from "./revenue-db";

/** 每页行数：50 行约 150KB HTML，桌面一屏约 12 行，翻页不至于太碎 */
export const PAGE_SIZE = 50;

export type Board = "scale" | "growth";

export interface RevenueQuery {
  board: Board;
  q: string;
  cat: string;
  tier: string;
  models: string;
  pay: string;
  visits: number;
  page: number;
}

function str(params: URLSearchParams, key: string): string {
  return (params.get(key) ?? "").trim();
}

export function readQuery(params: URLSearchParams): RevenueQuery {
  return {
    board: params.get("board") === "growth" ? "growth" : "scale",
    // 原样保留，回填输入框时不会被改成小写；匹配时再统一转小写
    q: str(params, "q"),
    cat: str(params, "cat"),
    tier: str(params, "tier"),
    models: str(params, "models"),
    pay: str(params, "pay"),
    visits: Number(str(params, "visits")) || 0,
    page: Math.max(1, Number(str(params, "page")) || 1),
  };
}

/** 分类在库里是逗号拼接的多值，筛选按单个分类精确匹配 */
function categoriesOf(item: RevenueItem): string[] {
  return (item.category ?? "Other")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
}

export function matchRow(item: RevenueItem, q: RevenueQuery): boolean {
  const c = item.card;

  if (q.q && !`${c.name} ${item.domain}`.toLowerCase().includes(q.q.toLowerCase())) return false;
  if (q.cat && !categoriesOf(item).includes(q.cat)) return false;
  if (q.tier && item.tier !== q.tier) return false;

  // 「无付费入口」是没有收费方式的那些站，用 none 表达，避免和「没选」混淆
  const models = c.models ?? [];
  if (q.models === "none") {
    if (models.length > 0) return false;
  } else if (q.models && !models.includes(q.models)) {
    return false;
  }

  // 收款方式：服务商（Stripe / Paddle…）或结账形态（自助 / 销售成单）二选一命中即可
  if (q.pay) {
    const pay = c.payment ?? [];
    if (!pay.includes(q.pay) && c.checkout !== q.pay) return false;
  }

  if (q.visits > 0 && (c.visits ?? 0) < q.visits) return false;

  return true;
}

export interface PageResult {
  items: RevenueItem[];
  total: number;
  page: number;
  pageCount: number;
}

/** 先筛后切：总数用于分页与「共 N 个站」的提示，切出的这一页才进 DOM */
export function paginate(rows: RevenueItem[], q: RevenueQuery): PageResult {
  const filtered = q.q || q.cat || q.tier || q.models || q.pay || q.visits
    ? rows.filter((r) => matchRow(r, q))
    : rows;
  const total = filtered.length;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(q.page, pageCount);
  const start = (page - 1) * PAGE_SIZE;
  return { items: filtered.slice(start, start + PAGE_SIZE), total, page, pageCount };
}

/** 在现有参数上改几个值，其余（batch、预览参数）原样保留 */
export function withParams(
  base: string,
  current: URLSearchParams,
  patch: Record<string, string | number | null>,
): string {
  const next = new URLSearchParams(current.toString());
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === "") next.delete(k);
    else next.set(k, String(v));
  }
  const qs = next.toString();
  return qs ? `${base}?${qs}` : base;
}

/** 分页器窗口：页码多时收成 1 … 4 5 6 … N */
export function pageWindow(page: number, pageCount: number): (number | "…")[] {
  const out: (number | "…")[] = [];
  for (let p = 1; p <= pageCount; p++) {
    if (p === 1 || p === pageCount || Math.abs(p - page) <= 1) out.push(p);
    else if (out[out.length - 1] !== "…") out.push("…");
  }
  return out;
}