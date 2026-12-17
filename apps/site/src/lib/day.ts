/**
 * 站点的「今天」口径：一律按北京时间切日（东八区）。
 *
 * 为什么不能直接用 UTC：每日自动上新在北京时间 05:30 跑，对应 UTC 前一天 21:30。
 * 按 UTC 算，12-17 早上发布的 20 个词会被记在 12-16 名下，「今日新增」整整齐齐错一天。
 *
 * 单独成文件的原因：构建期（artifacts）、Worker 检索（trend-filter-core）、
 * 今日速览（trends-today）三处都要用同一套切日规则，谁都不许自己再写一遍。
 * 这里只放纯函数、不 import 任何榜单数据，浏览器包也不会被拖大。
 */
const DAY_MS = 86_400_000;
const TZ_OFFSET = 8 * 3_600_000;

/** ISO 时间 → 北京时间的日历日（YYYY-MM-DD）；解析失败返回空串 */
export function dayOf(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return new Date(t + TZ_OFFSET).toISOString().slice(0, 10);
}

/** 日历日加减天数（YYYY-MM-DD 进、YYYY-MM-DD 出） */
export function addDays(day: string, delta: number): string {
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t)) return day;
  return new Date(t + delta * DAY_MS).toISOString().slice(0, 10);
}

/** 两个日历日相差几天（后者减前者）；任一为空/非法时返回 null */
export function dayDiff(from: string, to: string): number | null {
  if (!from || !to) return null;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / DAY_MS);
}
