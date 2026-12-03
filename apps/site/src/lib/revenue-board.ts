/**
 * 收入榜组装层（revenue-v1）
 *
 * `revenue.ts` 只负责「单个工具 → 指数」；这一层负责「一批工具 → 榜单」：
 * 去重、资格判定、排序、名次与百分位、分布统计。
 *
 * 构建产物与评估脚本都调用这里，保证「评估测的就是上线的」。
 * 约束：纯函数、无模块级状态、输入顺序无关（排序必须全序，否则产物不可 diff）。
 */
import type { AITool } from "@horizons/shared";
import {
  type Calibration,
  type RevenueProfile,
  type RevenueTier,
  REVENUE_MODEL_VERSION,
  TIER_META,
  estimateRevenue,
  parsePrice,
  revenueClassOf,
  revenueProfile,
} from "./revenue";

export interface BoardRow extends RevenueProfile {
  /** 收入榜名次，1 = 最高；未进规模榜为 0 */
  rank: number;
  /** 增长榜名次，1 = 最高；未进增长榜为 0 */
  growthRank: number;
  /** 收入百分位 0–1，同分取平均名次；未进规模榜为 0 */
  percentile: number;
  name: string;
  category: string;
}

export interface BoardStats {
  /** 有流量、可估算的工具数 */
  estimated: number;
  scale: number;
  growth: number;
  tiers: Record<RevenueTier, number>;
  /** RI 分位，用来监控分布是否被压扁 */
  ri: { p10: number; p50: number; p90: number; min: number; max: number; distinct: number };
}

export interface RevenueBoard {
  version: string;
  asOf: string;
  /** 规模榜（按 RI 降序，已带名次） */
  scale: BoardRow[];
  /** 增长榜（按 GI 降序，名次沿用收入榜） */
  growth: BoardRow[];
  /** 全部可估算工具（未过滤资格），供评估与检索使用 */
  all: BoardRow[];
  stats: BoardStats;
}

export interface BoardOptions {
  asOf?: string;
  /** 人工维护的非 AI 原生名单 */
  excluded?: Set<string>;
}

const visitsOf = (t: AITool) =>
  t.trafficMetrics?.monthlyVisits ?? (t.metrics as { monthlyVisits?: number } | undefined)?.monthlyVisits ?? 0;

const quantile = (sorted: number[], p: number) =>
  sorted.length === 0 ? 0 : sorted[Math.floor(p * (sorted.length - 1))];

/** 全序：RI 降序 → 流量降序 → 域名升序。保证产物可 diff。 */
function compareRevenue(a: BoardRow, b: BoardRow): number {
  if (b.ri !== a.ri) return b.ri - a.ri;
  const va = a.inputs.visits;
  const vb = b.inputs.visits;
  if (vb !== va) return vb - va;
  return a.domain.localeCompare(b.domain);
}

/**
 * 增长排序：环比增速降序 → 增长信号（增量）降序 → 收入降序。
 *
 * 榜名是「增长」，所以主键用百分比而不是绝对增量：否则增长榜就是规模榜的
 * 前几名重排一遍（月增 20 万的大站永远压住月增 3000 但翻了 3 倍的小站）。
 * 增速是真实比值，不存在旧的截断/饱和问题，不需要再拿第二个分数拆并列。
 */
function compareGrowth(a: BoardRow, b: BoardRow): number {
  const ma = a.mom ?? Number.NEGATIVE_INFINITY;
  const mb = b.mom ?? Number.NEGATIVE_INFINITY;
  if (mb !== ma) return mb - ma;
  const ga = a.growthSignal ?? Number.NEGATIVE_INFINITY;
  const gb = b.growthSignal ?? Number.NEGATIVE_INFINITY;
  if (gb !== ga) return gb - ga;
  return compareRevenue(a, b);
}

/**
 * 同名域名只保留流量最大的那条。
 * 上游数据目前是干净的（420 条无重复），但合并多个采集源时重复一定会出现，
 * 这里做一次防御性收敛，避免同一工具占两行、名次错位。
 */
function dedupe(tools: AITool[]): AITool[] {
  const best = new Map<string, AITool>();
  for (const t of tools) {
    if (!t.domain) continue;
    const prev = best.get(t.domain);
    if (!prev || visitsOf(t) > visitsOf(prev)) best.set(t.domain, t);
  }
  return [...best.values()];
}

/**
 * 同分取平均名次：1,2,2,2,5 而不是 1,2,2,2,3。
 * 两个榜各自持有独立名次字段——同一工具同时进两个榜，共用一个字段会互相覆盖。
 */
function assignRanks(rows: BoardRow[], field: "rank" | "growthRank", tiesOn: (r: BoardRow) => number): void {
  const n = rows.length;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && tiesOn(rows[j + 1]) === tiesOn(rows[i])) j += 1;
    const midRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) {
      rows[k][field] = i + 1;
      if (field === "rank") {
        rows[k].percentile = n <= 1 ? 1 : Math.round((1 - midRank / n) * 1000) / 1000;
      }
    }
    i = j + 1;
  }
}

export function buildRevenueBoard(
  tools: AITool[],
  calibration: Calibration,
  options: BoardOptions = {},
): RevenueBoard {
  const excluded = options.excluded ?? new Set<string>();
  const rows: BoardRow[] = [];

  for (const tool of dedupe(tools)) {
    const cat = tool.categories?.[0] ?? "Other";
    // κ 依赖变现模式，必须先于 revenueProfile 算出分组
    const cls = revenueClassOf(tool, parsePrice(tool, cat));
    const profile = revenueProfile(tool, {
      level: calibration.level,
      kappa: calibration.kappa[cls] ?? 1,
      excluded: excluded.has(tool.domain),
      // 覆盖区间只用于判定外推，不改变信号曲线
      range: { visitsMin: calibration.range.visitsMin, visitsMax: calibration.range.visitsMax },
    });
    if (!profile) continue;

    // 非覆盖线内的量级不该显示为 high：外推是推断，未达下限是编数
    if (profile.coverage !== "confident" && profile.confidence.level !== "low") {
      profile.confidence = { ...profile.confidence, level: "low" };
    }

    // 分类保存前三个（逗号拼接）：κ 仍只按主分类查表，
    // 多余的分类纯粹是给列表当标签用的——只留一个的话「最多显示 3 个」永远是空话
    const cats = (tool.categories ?? []).filter(Boolean).slice(0, 3);
    rows.push({
      ...profile,
      rank: 0,
      growthRank: 0,
      percentile: 0,
      name: tool.name,
      category: cats.length > 0 ? cats.join(",") : cat,
    });
  }

  const estimateCount = rows.length;
  const scale = rows.filter((r) => r.eligible.scale).sort(compareRevenue);
  assignRanks(scale, "rank", (r) => r.ri);

  const growth = rows.filter((r) => r.eligible.growth).sort(compareGrowth);
  // 增速相同 = 展示上真实并列（很少发生），共用名次
  assignRanks(growth, "growthRank", (r) => r.mom ?? Number.NEGATIVE_INFINITY);

  rows.sort(compareRevenue);

  const ris = scale.map((r) => r.ri).sort((a, b) => a - b);
  const tiers = Object.fromEntries(Object.keys(TIER_META).map((k) => [k, 0])) as Record<RevenueTier, number>;
  for (const r of scale) tiers[r.tier] += 1;

  return {
    version: REVENUE_MODEL_VERSION,
    asOf: options.asOf ?? "",
    scale,
    growth,
    all: rows,
    stats: {
      estimated: estimateCount,
      scale: scale.length,
      growth: growth.length,
      tiers,
      ri: {
        p10: quantile(ris, 0.1),
        p50: quantile(ris, 0.5),
        p90: quantile(ris, 0.9),
        min: ris[0] ?? 0,
        max: ris[ris.length - 1] ?? 0,
        distinct: new Set(ris).size,
      },
    },
  };
}

/** 单工具查询：详情页用，避免整表序列化 */
export function findBoardRow(board: RevenueBoard, domain: string): BoardRow | undefined {
  return board.scale.find((r) => r.domain === domain) ?? board.growth.find((r) => r.domain === domain);
}

/** 供评估使用的工具级分类，避免脚本重复实现 */
export function revenueClassOfTool(tool: AITool): string {
  return revenueClassOf(tool, parsePrice(tool, tool.categories?.[0] ?? "Other"));
}

/** 供评估使用的「未标定单位收入」，保证评估与构建同一口径 */
export function unitRevenueOf(tool: AITool, beta?: number, damping?: number): number {
  const cat = tool.categories?.[0] ?? "Other";
  return estimateRevenue(tool, visitsOf(tool), 1, cat, 1, beta, damping).revenue;
}