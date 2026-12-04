/**
 * GitHub 详情页的纯计算：与 data.ts 的
 * computeStarGrowth / isPermissiveLicense / toTrendPoints 口径一致。
 * 详情数据直接取自 content/dist/github/detail/*.json，避免引入体积较大的源站 lib。
 */

interface HistoryPoint {
  date: string;
  stars: number;
  synthetic?: boolean;
}

/**
 * 近 N 天 Star 增量 %。
 * 剔除 synthetic=true 的回填估算点：那些点按当前星标反推，
 * 会让所有项目都呈现「匀速上涨」，是编造出来的增速。
 */
export function starGrowth(history: HistoryPoint[] | undefined, days: number): number | null {
  const h = [...(history ?? [])]
    .filter((p) => !p.synthetic)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (h.length < 2) return null;
  const last = h[h.length - 1];
  const target =
    h.find((p) => (Date.parse(last.date) - Date.parse(p.date)) / 86_400_000 >= days - 1) ?? h[0];
  const prev = target.stars;
  if (prev <= 0) return null;
  const span = (Date.parse(last.date) - Date.parse(target.date)) / 86_400_000;
  if (span < 7) return null;
  return Math.round(((last.stars - prev) / prev) * 1000) / 10;
}

/**
 * 全周期日均新增星标（星/天）。
 *
 * 采集侧目前不写每日真实采样点，`starGrowth` 对全部条目都返回 null，
 * 页面上就只剩一排「—」。这里用「累计星标 ÷ 上线天数」给一个确定可得的
 * 增速类指标兜底：它衡量的是生涯平均涨速，比空白有用，但会被项目年龄摊薄，
 * 所以只在缺少近 30 天真实采样时使用，并在页面上标注口径。
 */
export function starsPerDay(repo: { stars?: number; createdAt?: string }): number | null {
  const born = repo.createdAt ? Date.parse(repo.createdAt) : Number.NaN;
  const stars = repo.stars ?? 0;
  if (!Number.isFinite(born) || stars <= 0) return null;
  const days = (Date.now() - born) / 86_400_000;
  if (days < 7) return null;
  return Math.round((stars / days) * 100) / 100;
}

/** 星标趋势折线点（total = stars，星标视图不画 organic） */
export function starTrendPoints(history: HistoryPoint[] | undefined) {
  return (history ?? []).map((h) => ({ date: h.date, total: h.stars, organic: 0 }));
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