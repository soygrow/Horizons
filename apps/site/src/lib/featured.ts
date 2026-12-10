/**
 * 首页精选（构建期读快照，不读 D1）。
 *
 * 唯一的配置入口是 `content/featured.json`，由 scripts/admin/hydrate-featured.ts
 * 从 `app_config.site.featured` 还原。这里不做任何二次编辑，也不允许页面各自解释配置。
 */
import raw from "../../../../content/featured.json";
import {
  FEATURED_BOARDS,
  isFeaturedBoard,
  normalizeFeaturedConfig,
  type FeaturedBoard,
  type FeaturedConfig,
} from "@horizons/shared";

export const featuredConfig: FeaturedConfig = normalizeFeaturedConfig(raw);

/**
 * 某榜没有配置精选时的回落条数。
 *
 * 之所以要回落：首次上线 / 后台把某榜清空时，首页不能整块消失。
 * 回落取「按名次前 N」，恰好也是榜单本身的说服力来源。
 */
export const FALLBACK_HOME_ROWS = 10;

export interface FeaturedResolution<T> {
  rows: T[];
  /** 配置里有、当前榜单没有的 key。构建日志必须打出来，后台另有红标 */
  missing: string[];
  /** true = 该榜没有配置精选，用的是按名次前 N 的回落 */
  fallback: boolean;
}

/**
 * 把配置里的 key 顺序映射成行。
 *
 * 顺序语义：数组顺序 = 首页顺序，**不是**名次顺序。精选可以刻意把第 87 名排在第 1 位。
 * 名次只影响行内显示的数字，不参与排序。
 */
export function resolveFeatured<T extends { rank: number }>(
  board: FeaturedBoard,
  rows: T[],
  keyOf: (row: T) => string,
): FeaturedResolution<T> {
  const rule = featuredConfig.boards[board];
  if (!rule.on) return { rows: [], missing: [], fallback: false };

  if (rule.items.length === 0) {
    const top = [...rows].sort((a, b) => a.rank - b.rank).slice(0, FALLBACK_HOME_ROWS);
    return { rows: top, missing: [], fallback: true };
  }

  const byKey = new Map(rows.map((row) => [keyOf(row), row]));
  const out: T[] = [];
  const missing: string[] = [];
  for (const key of rule.items) {
    const row = byKey.get(key);
    if (row) out.push(row);
    else missing.push(key);
  }
  return { rows: out, missing, fallback: false };
}

/** 首页板块是否启用（后台可以单榜关闭，但保留已选条目） */
export function featuredBoardOn(board: string): boolean {
  return isFeaturedBoard(board) ? featuredConfig.boards[board].on : false;
}

/**
 * 配置与当前数据的一致性摘要，构建时打日志用。
 * 只在真有缺失时输出，避免正常构建刷屏。
 */
export function reportFeaturedMisses(
  resolutions: Partial<Record<FeaturedBoard, FeaturedResolution<unknown>>>,
): void {
  for (const board of FEATURED_BOARDS) {
    const res = resolutions[board];
    if (!res || res.missing.length === 0) continue;
    console.warn(
      `[featured] ${board} 有 ${res.missing.length} 条精选已不在当前榜单，首页将跳过：` +
        `${res.missing.slice(0, 10).join(", ")}${res.missing.length > 10 ? " …" : ""}`,
    );
  }
}