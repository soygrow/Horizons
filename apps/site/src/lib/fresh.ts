/**
 * 「上新」窗口：趋势榜与 AI 模型榜共用的唯一实现。
 *
 * 数据里存的是 `boardedAt` —— 最近一次上榜的日历日（北京时间 YYYY-MM-DD），
 * 由发布流水反推，不是采集发现日。窗口按日历日差值判定，每次请求现算：
 * 不能把「距今天数」预计算进产物，slim.json 是构建期文件，写完隔三天，
 * 「7 天内」就成了「10 天内」。
 */
import { dayDiff } from "./day";
import type { FilterOption } from "./types";

export const FRESH_ALL = "all";

/** 档位 → 最多几天前上榜（含今天）。`today` 是 0 而不是 1：今天上榜 = 差 0 天。 */
export const FRESH_WINDOWS: Record<string, number> = {
  today: 0,
  "3d": 2,
  "7d": 6,
};

/** 档位顺序：页面的筛选组按这个顺序渲染，不依赖对象键序 */
export const FRESH_VALUES: string[] = ["today", "3d", "7d"];

/** 未知 / 缺省档位一律归到「全部」：分享链接里手改的 fresh=30d 不该把页面筛空 */
export function normalizeFresh(value: string | null | undefined): string {
  const v = value || FRESH_ALL;
  return v === FRESH_ALL || v in FRESH_WINDOWS ? v : FRESH_ALL;
}

/**
 * 某个条目是否落在「上新」窗口内。
 *
 * 空 boardedAt（发布流水建立之前就在榜的老条目）一律不算新 —— 这是筛选数字与
 * 「今日速览」卡片能对上的前提：卡片也只数流水里的 entered。差值算出负数时
 * （浏览器时钟比发布机快）当今天处理，不让刚上的条目凭空消失。
 */
export function matchFresh(boardedAt: string, today: string, fresh: string): boolean {
  if (fresh === FRESH_ALL) return true;
  const max = FRESH_WINDOWS[fresh];
  if (max === undefined) return true;
  const d = dayDiff(boardedAt, today);
  if (d === null) return false;
  return Math.max(0, d) <= max;
}

/** 各档条数，写进 filters.json 的 freshness 供页面直接渲染 */
export function freshCounts(
  rows: readonly { boardedAt: string }[],
  today: string,
): FilterOption[] {
  return FRESH_VALUES.map((value) => ({
    value,
    count: rows.filter((r) => matchFresh(r.boardedAt, today, value)).length,
  }));
}
