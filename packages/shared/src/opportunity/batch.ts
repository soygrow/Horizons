/**
 * 批次号：`YYYY-MM-DD`（新）与 `YYYY-Www`（历史）共存。
 *
 * 2026-12 起机会榜从「每周一批」改为「每天一批」。ISO 周编号无法区分同一周的
 * 两批，所以新批次统一用日期。历史数据不迁移也能读，但**排序不能直接比字符串**：
 * `'W'`（87）大于所有数字，`2026-W51` 会永远排在 `2026-12-16` 之后，首页会把
 * 上周的榜当成最新一期。`batchKey` 把周格式换算成该周周一日期，两种格式才落在
 * 同一条时间轴上。
 */

export const DATE_BATCH_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const WEEK_BATCH_RE = /^(\d{4})-W(\d{2})$/;
/** 新批次用日期，历史批次用 ISO 周 —— 两种都要接受 */
export const BATCH_RE = /^(?:\d{4}-\d{2}-\d{2}|\d{4}-W\d{2})$/;

export function isBatchId(batch: string): boolean {
  return BATCH_RE.test(batch);
}

/** ISO 周 → 该周周一（UTC） */
export function isoWeekMonday(year: number, week: number): Date {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const offset = (jan4.getUTCDay() || 7) - 1;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - offset + (week - 1) * 7);
  return monday;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/**
 * 排序键：两种格式都归一成 `YYYY-MM-DD`。
 *
 * 只用于比较大小，不要拿去展示 —— 历史周批次的展示仍然按周写。
 * 无法识别的批次原样返回，保证排序不会因为一条脏数据抛错。
 */
export function batchKey(batch: string): string {
  const m = WEEK_BATCH_RE.exec(batch);
  if (!m) return batch;
  return ymd(isoWeekMonday(Number(m[1]), Number(m[2])));
}

/** 批次时间轴上的天序号，用于素材轮转的滑动窗口 */
export function batchDayIndex(batch: string): number {
  const key = batchKey(batch);
  const t = Date.parse(`${key}T00:00:00Z`);
  return Number.isFinite(t) ? Math.floor(t / 86_400_000) : 0;
}

/** 北京时间的今天（`YYYY-MM-DD`）—— CI 在 UTC 23:30 跑，用 UTC 会写成前一天 */
export function todayBatch(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** 批次 → 展示用标签与区间。日期批次只代表那一天，区间留空 */
export function describeBatch(batch: string): { label: string; range: string } {
  const date = DATE_BATCH_RE.exec(batch);
  if (date) {
    const [, y, m, d] = date;
    /* label 已是完整日期，range 留空，否则页面会出现「2026 年 12 月 14 日 · 2026-12-14」 */
    return { label: `${y} 年 ${Number(m)} 月 ${Number(d)} 日`, range: "" };
  }
  const week = WEEK_BATCH_RE.exec(batch);
  if (!week) return { label: batch, range: "" };
  const year = Number(week[1]);
  const w = Number(week[2]);
  const start = isoWeekMonday(year, w);
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  return { label: `${year} 年第 ${w} 周`, range: `${ymd(start)} – ${ymd(end)}` };
}
