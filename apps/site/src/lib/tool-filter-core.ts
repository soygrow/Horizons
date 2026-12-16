/**
 * AI 工具榜：筛选与排序规则（唯一实现）。
 *
 * 浏览器（scripts/tool-filter.ts 判断「要不要走后端」）与 Worker
 * （/tools/search 真正过滤）共用这一份。任何一边改了口径，另一边自动跟上，
 * 不会出现「页面显示 37 条、接口说 41 条」这种对不上的情况。
 *
 * 这里只放纯数据逻辑：不 import 任何模板、不碰 DOM，客户端打包时不会把
 * 行模板带进来。
 */
import type { ToolRow } from "./types";

/** URL 参数名。顺序仅供参考，实际按 key 取值 */
export const TOOL_FILTER_KEYS = ["q", "cat", "visits", "growth", "org", "reg", "sort"] as const;

/** 每页条数：与 lib/dataset.ts 的 PAGE_SIZE 一致 */
export const TOOL_PAGE_SIZE = 20;

/** 默认排序：综合得分名次（构建期已固化在 rank 里） */
export const TOOL_DEFAULT_SORT = "heat";

export interface ToolQuery {
  /** 已 trim + 转小写 */
  q: string;
  cat: string;
  visits: string;
  growth: string;
  org: string;
  reg: string;
  sort: string;
  /** 从 1 开始；越界由 searchTools 夹回 */
  page: number;
}

export function readToolQuery(p: URLSearchParams): ToolQuery {
  const raw = Number(p.get("page") || 1);
  return {
    q: (p.get("q") || "").trim().toLowerCase(),
    cat: p.get("cat") || "All",
    visits: p.get("visits") || "all",
    growth: p.get("growth") || "all",
    org: p.get("org") || "all",
    reg: p.get("reg") || "all",
    sort: p.get("sort") || TOOL_DEFAULT_SORT,
    page: Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1,
  };
}

/**
 * 是否存在「静态首屏给不出的状态」。
 *
 * 静态首屏 = 默认排序的第 1 页。所以只要有筛选、或排序不是默认值，
 * 就必须问服务端要数据；页码变化由调用方另行判断（静态分页页能自己应对）。
 */
export function hasToolFilter(s: ToolQuery): boolean {
  return Boolean(
    s.q ||
      s.cat !== "All" ||
      s.visits !== "all" ||
      s.growth !== "all" ||
      s.org !== "all" ||
      s.reg !== "all" ||
      s.sort !== TOOL_DEFAULT_SORT,
  );
}

function matchVisits(v: number | null, sel: string): boolean {
  if (sel === "all") return true;
  if (v === null) return false;
  if (sel === "lt1k") return v < 1000;
  if (sel === "1k10k") return v >= 1000 && v < 10_000;
  if (sel === "10k100k") return v >= 10_000 && v < 100_000;
  if (sel === "100k1m") return v >= 100_000 && v < 1_000_000;
  if (sel === "gt1m") return v >= 1_000_000;
  return true;
}

function matchGrowth(g: number | null, sel: string): boolean {
  if (sel === "all") return true;
  if (g === null) return false;
  if (sel === "neg") return g < 0;
  if (sel === "0_50") return g >= 0 && g < 50;
  if (sel === "50_200") return g >= 50 && g < 200;
  if (sel === "gt200") return g >= 200;
  return true;
}

function matchOrg(s: number | null, sel: string): boolean {
  if (sel === "all") return true;
  if (s === null) return false;
  if (sel === "lt10") return s < 10;
  if (sel === "10_30") return s >= 10 && s < 30;
  if (sel === "30_60") return s >= 30 && s < 60;
  if (sel === "gt60") return s >= 60;
  return true;
}

/**
 * 上线时间档位。
 *
 * 注意这里用「当前时间」算年龄：构建期与运行期会差几小时，跨越 90/180/365 天
 * 边界的个别行可能进出一档。这是既有的口径（浏览器里本来就这么算），
 * 不改成构建期固化，否则「3 个月以内」会随部署时间失真。
 */
function matchReg(launched: string | null, sel: string): boolean {
  if (sel === "all") return true;
  if (!launched) return false;
  const age = (Date.now() - new Date(launched).getTime()) / 86_400_000;
  if (sel === "3m") return age < 90;
  if (sel === "6m") return age >= 90 && age < 180;
  if (sel === "1y") return age >= 180 && age < 365;
  if (sel === "gt1y") return age >= 365;
  return true;
}

/** 关键词只打 name / domain / desc —— 与浏览器端历史口径一致，不要偷偷加字段 */
export function matchToolRow(r: Omit<ToolRow, "h">, s: ToolQuery): boolean {
  if (s.cat !== "All" && !r.cats.includes(s.cat)) return false;
  if (!matchVisits(r.visits, s.visits)) return false;
  if (!matchGrowth(r.mom, s.growth)) return false;
  if (!matchOrg(r.org, s.org)) return false;
  if (!matchReg(r.launchedAt, s.reg)) return false;
  if (s.q) {
    const hay = `${r.name} ${r.domain} ${r.desc}`.toLowerCase();
    if (!hay.includes(s.q)) return false;
  }
  return true;
}

/**
 * 排序。默认按 rank（构建期固化的综合得分名次），同分也稳定；
 * recent 按采集时间倒序。
 */
export function sortToolRows<T extends Omit<ToolRow, "h">>(rows: T[], sort: string): T[] {
  const copy = rows.slice();
  if (sort === "recent") copy.sort((a, b) => b.collectedAt.localeCompare(a.collectedAt));
  else copy.sort((a, b) => a.rank - b.rank);
  return copy;
}
