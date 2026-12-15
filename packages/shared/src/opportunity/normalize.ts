import { OPP_PARAMS } from "./params";

/**
 * 标准化与基准期冻结（7.1）。
 *
 * 规则：
 *   1. 分布严重偏态的指标先做 log 压缩，再算分位；
 *   2. 分位 → 标准分 z → 50 + 15z，截断 [0,100]；
 *   3. 基准期冻结：分数只与基准当期同口径同批数据可比；
 *   4. 超出基准期范围的值按 `out_of_baseline` 封顶/封底，不无限外推。
 */

export interface OppBaselineMetric {
  /** 是否先做 log 压缩（流量、收入、star 这类长尾分布） */
  log?: boolean;
  /** 基准期取值集合（冻结快照，不随后续数据更新） */
  values: readonly number[];
}

export interface OppBaseline {
  /** 冻结的基准期，如 "2026-Q4"，必须写进卡片 */
  period: string;
  metrics: Record<string, OppBaselineMetric>;
}

export const logCompress = (x: number): number => Math.log1p(Math.max(0, x));

export const clip = (x: number, lo = 0, hi = 100): number => Math.min(hi, Math.max(lo, x));

/** 中位秩分位：(rank - 0.5) / n，抗并列与极端值 */
export function percentileRank(value: number, sorted: readonly number[]): number {
  const n = sorted.length;
  if (n === 0) return 0.5;
  if (n === 1) return value >= sorted[0]! ? 0.75 : 0.25;
  let below = 0;
  let equal = 0;
  for (const v of sorted) {
    if (v < value) below += 1;
    else if (v === value) equal += 1;
  }
  return clip((below + equal / 2) / n, 0.0001, 0.9999);
}

/** 标准正态分位点（Acklam 近似，误差 < 1.15e-9） */
export function normalQuantile(p: number): number {
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - pl) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return (((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

export interface OppStandardized {
  score: number;
  percentile: number;
  out_of_baseline: "none" | "above" | "below";
}

/**
 * 单个指标 → 0–100 分。
 * 超出基准期最大/最小值的样本夹到基准边界，并标记 out_of_baseline。
 */
export function standardize(metricKey: string, value: number, baseline: OppBaseline): OppStandardized {
  const metric = baseline.metrics[metricKey];
  if (!metric || metric.values.length === 0) {
    return { score: OPP_PARAMS.NORM.center, percentile: 0.5, out_of_baseline: "none" };
  }
  const sorted = [...metric.values].sort((x, y) => x - y);
  const transform = metric.log ? logCompress : (x: number) => x;
  const min = sorted[0]!;
  const max = sorted[sorted.length - 1]!;
  let target = value;
  let out: OppStandardized["out_of_baseline"] = "none";
  if (value > max) {
    target = max;
    out = "above";
  } else if (value < min) {
    target = min;
    out = "below";
  }
  const p = percentileRank(transform(target), sorted.map(transform));
  const score = clip(OPP_PARAMS.NORM.center + OPP_PARAMS.NORM.scale * normalQuantile(p));
  return { score: Math.round(score * 10) / 10, percentile: p, out_of_baseline: out };
}

/** 批量标准化一组指标，任一指标越界即整条标记（7.1 第 4 条） */
export function standardizeAll(
  raw: Record<string, number>,
  baseline: OppBaseline,
): { scores: Record<string, number>; out_of_baseline: Array<"above" | "below">; period: string } {
  const scores: Record<string, number> = {};
  const out: Array<"above" | "below"> = [];
  for (const [key, value] of Object.entries(raw)) {
    const r = standardize(key, value, baseline);
    scores[key] = r.score;
    if (r.out_of_baseline !== "none") out.push(r.out_of_baseline);
  }
  return { scores, out_of_baseline: out, period: baseline.period };
}

/**
 * 并列打破：分位映射必然产生并列，按备用键排序（7.1）。
 * 返回按 primary 降序、secondary 依次降序的索引数组。
 */
export function tieBreak(rows: Array<Record<string, number>>, keys: readonly string[]): number[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      for (const key of keys) {
        const av = a.row[key] ?? 0;
        const bv = b.row[key] ?? 0;
        if (av !== bv) return bv - av;
      }
      return a.index - b.index;
    })
    .map((x) => x.index);
}
