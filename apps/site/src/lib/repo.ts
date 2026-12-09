/**
 * GitHub 详情页的纯计算：与 data.ts 的
 * computeStarGrowth / isPermissiveLicense / toTrendPoints 口径一致。
 * 详情数据直接取自 content/dist/github/detail/*.json，避免引入体积较大的源站 lib。
 */

interface HistoryPoint {
  date: string;
  stars: number;
  source?: "api" | "snapshot" | "estimated";
  synthetic?: boolean;
}

/** 真实点：api（stargazers 回溯）/ snapshot（当日存量）；估算点不进曲线与增速 */
function isReal(p: HistoryPoint): boolean {
  return p.source === "api" || p.source === "snapshot" || (p.source === undefined && p.synthetic !== true);
}

function realHistory(history: HistoryPoint[] | undefined): HistoryPoint[] {
  return [...(history ?? [])].filter(isReal).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 近 N 天 Star 增量 %。
 * 剔除 synthetic=true 的回填估算点：那些点按当前星标反推，
 * 会让所有项目都呈现「匀速上涨」，是编造出来的增速。
 */
export function starGrowth(history: HistoryPoint[] | undefined, days: number): number | null {
  const h = realHistory(history);
  if (h.length < 2) return null;
  const last = h[h.length - 1];

  /*
   * 从后往前找第一个「距末点 ≥ days 天」的点。
   *
   * 早先是从前往后 find：第一个满足条件的必然落在窗口最左端，于是 7 天和
   * 30 天取到同一个点、显示同一个涨幅（页面上两个数字永远雷同）。
   * 找不到就返回 null —— 历史不足 N 天时宁可不显示，也不拿窗口外的点冒充。
   */
  let target: HistoryPoint | null = null;
  for (let i = h.length - 1; i >= 0; i -= 1) {
    if ((Date.parse(last.date) - Date.parse(h[i].date)) / 86_400_000 >= days - 1) {
      target = h[i];
      break;
    }
  }
  if (!target || target.stars <= 0) return null;

  const span = (Date.parse(last.date) - Date.parse(target.date)) / 86_400_000;
  /*
   * 数据有洞时最近的可用点可能只覆盖半个窗口、也可能远早于窗口。
   * 两头都卡住：span 只有 12 天却标成「30 天」，或 22 天前才有一个点却标成
   * 「7 天」，都是同一类失真 —— 宁可返回 null 让页面退回周均口径。
   */
  if (span < days * 0.6 || span > days * 2) return null;
  return Math.round(((last.stars - target.stars) / target.stars) * 1000) / 10;
}

/** 项目已上线多少天；createdAt 缺失或非法时返回 null */
function ageInDays(createdAt?: string): number | null {
  const born = createdAt ? Date.parse(createdAt) : Number.NaN;
  if (!Number.isFinite(born)) return null;
  return (Date.now() - born) / 86_400_000;
}

/**
 * 全周期日均新增星标（星/天）。
 *
 * 采集侧目前不写每日真实采样点，`starGrowth` 对全部条目都返回 null，
 * 页面上就只剩一排「—」。这里用「累计星标 ÷ 上线天数」给一个确定可得的
 * 增速类指标兜底：它衡量的是生涯平均涨速，比空白有用，但会被项目年龄摊薄，
 * 所以只在缺少真实采样时使用，并在页面上标注口径。
 *
 * 门槛 1 天：不足 7 天的项目算不出周均，但日均仍可给（周均的降级出口）。
 */
export function starsPerDay(repo: { stars?: number; createdAt?: string }): number | null {
  const days = ageInDays(repo.createdAt);
  const stars = repo.stars ?? 0;
  if (days === null || days < 1 || stars <= 0) return null;
  return Math.round((stars / days) * 100) / 100;
}

/**
 * 全周期周均新增星标（星/周）。
 *
 * 和 `starsPerDay` 同源，只是换成周粒度：老项目日均常常是 +0.3 这种看不出
 * 量级的数字，乘 7 后（+2.1 星/周）更容易判断热度。上线不足 7 天的项目
 * 算不出周均，调用方回落到 `starsPerDay`。
 */
export function starsPerWeek(repo: { stars?: number; createdAt?: string }): number | null {
  const days = ageInDays(repo.createdAt);
  const stars = repo.stars ?? 0;
  if (days === null || days < 7 || stars <= 0) return null;
  return Math.round((stars / days) * 7 * 10) / 10;
}

/** 增速数值的展示精度：100 以内留一位小数，以上取整，避免 +128.0 这类噪声 */
export function formatRate(v: number): string {
  return String(Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
}

/**
 * 星标趋势折线点（total = stars，星标视图不画 organic）。
 *
 * 只取真实点，然后按周聚合成 ~13 个点（90 天窗口）——420px 的画布上放 90 个日点，
 * 横轴标签会挤成一团，折线也会糊。每周取最后一天的真实存量作为该周的点。
 */
export function starTrendPoints(
  history: HistoryPoint[] | undefined,
  windowDays = 90,
): { date: string; total: number; organic: number }[] {
  const real = realHistory(history);
  if (!real.length) return [];
  const cutoff = Date.now() - windowDays * 86_400_000;
  const inWindow = real.filter((p) => Date.parse(p.date + "T00:00:00Z") >= cutoff);
  const source = inWindow.length >= 2 ? inWindow : real.slice(-Math.min(real.length, 14));

  const weeks = new Map<string, { date: string; total: number; organic: number }>();
  for (const p of source) {
    const ms = Date.parse(p.date + "T00:00:00Z");
    const day = new Date(ms).getUTCDay();
    const monday = new Date(ms - ((day + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
    weeks.set(monday, { date: monday, total: p.stars, organic: 0 });
  }
  return [...weeks.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 详情页展示用：真实采样的点数、首尾日期与实际跨度。
 *
 * 注意区分「点数」和「天数」：回填点是逐日聚合的，日常 snapshot 可能是隔几天一个，
 * 两者并不相等。早先把点数当天数写进标题（近 N 天），90 天里只有 3 个采样点时会
 * 显示成「近 3 天」，是错的 —— 标题应该用 spanDays（首尾日期之差）。
 */
export function starHistoryInfo(history: HistoryPoint[] | undefined) {
  const real = realHistory(history);
  const estimated = [...(history ?? [])].filter((p) => !isReal(p)).length;
  const first = real.length ? real[0].date : null;
  const last = real.length ? real[real.length - 1].date : null;
  const spanDays =
    first && last
      ? Math.max(
          0,
          Math.round((Date.parse(last + "T00:00:00Z") - Date.parse(first + "T00:00:00Z")) / 86_400_000),
        )
      : 0;
  return { points: real.length, first, last, spanDays, estimated };
}

/** GitHub 返回的是各语言字节数，换算成占比后再展示（最多 6 项） */
export function languageShares(languages: Record<string, number> | undefined): [string, number][] {
  const entries = Object.entries(languages ?? {}).filter(([, v]) => v > 0);
  const total = entries.reduce((a, [, v]) => a + v, 0);
  return entries
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, bytes]) => [name, total > 0 ? Math.round((bytes / total) * 100) : 0]);
}