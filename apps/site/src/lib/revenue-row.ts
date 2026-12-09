/**
 * 收入榜条目 → 列表行（含预渲染 HTML）。
 *
 * 这个函数是「线上静态页」与「后台预览页」的共用入口：
 *   - 构建期：artifacts.ts 对每行调用一次，把 `h` 写进 index.json；
 *   - 预览期：SSR 直接调用，行 HTML 与线上逐字节一致，预览看到的就是发布后的样子。
 *
 * 展示字段全部在这里一次算好（档位、百分位、迷你图、变化值），
 * 浏览器端只做字符串拼接，不再依赖任何标签函数。
 */
import { revenueRowHtml } from "./row-html";
import {
  growthSignalLabel,
  historyChange,
  modelLabels,
  momLabel,
  percentileLabel,
  sparkPoints,
} from "./revenue-labels";
import type { RevenueRow } from "./types";

export interface RevenueItemLike {
  domain: string;
  name: string;
  category: string;
  rank: number;
  signal: number;
  tier: string;
  card: Record<string, any>;
}

/** category 是逗号拼接的多值（"Coding,Automation"），展示与筛选都按数组处理 */
export function splitCats(v: unknown): string[] {
  return String(v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function toRevenueRow(
  item: RevenueItemLike,
  board: "scale" | "growth",
  scaleRank: number | null,
  basePath = "/revenue",
  query = "",
): RevenueRow {
  const c = item.card ?? {};
  const history: { signal: number }[] | null = Array.isArray(c.history)
    ? (c.history as { signal: number }[])
    : null;

  const row: Omit<RevenueRow, "h"> = {
    rank: item.rank,
    domain: item.domain,
    name: item.name,
    desc: typeof c.description === "string" ? c.description : "",
    cats: splitCats(item.category || c.category),
    signal: item.signal,
    tier: item.tier || String(c.tier ?? ""),
    percentileText: percentileLabel(c.percentile as number | undefined) || null,
    visits: typeof c.visits === "number" ? c.visits : null,
    models: modelLabels(Array.isArray(c.models) ? (c.models as string[]) : []),
    modelKeys: Array.isArray(c.models)
      ? (c.models as string[]).filter((m) => typeof m === "string")
      : [],
    pay: Array.isArray(c.payment)
      ? (c.payment as string[]).filter((p) => typeof p === "string")
      : [],
    checkout: String(c.checkout ?? "unknown"),
    growthSignal: typeof c.growthSignal === "number" ? c.growthSignal : null,
    growthText: growthSignalLabel(c.growthSignal as number | undefined),
    mom: typeof c.mom === "number" ? c.mom : null,
    momText: momLabel(c.mom as number | undefined),
    scaleRank,
    spark: sparkPoints(history),
    change: historyChange(history),
  };

  return { ...row, h: revenueRowHtml(row as RevenueRow, board, basePath, query) };
}