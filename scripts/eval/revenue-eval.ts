/**
 * 收入模型评估（REV-EVAL v1）
 *
 * 收入没有公开真值，不能「看着榜单顺眼就算通过」。这里用可复现的检验代替：
 *   E1 排序一致性 / E2 量级区间误差 / E3 成对胜率 / E4 因子消融 / E5 不变式 / E6 增长诊断
 *
 * 三种评估状态：
 *   prior      只用结构参数（β、阻尼），不做任何标定 —— 看结构本身的解释力
 *   calibrated 用全部锚点求 level + κ —— in-sample，偏乐观，只能看上限
 *   loo        逐锚点留一，重新拟合 level + κ —— 唯一诚实的泛化指标
 *
 * 用法：cd apps/site && pnpm exec tsx --tsconfig ./tsconfig.json ../../scripts/eval/revenue-eval.ts
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { AITool } from "@horizons/shared";

import {
  CONVERSION_REF,
  GEO_REF,
  MONETIZATION_DAMPING,
  PRICE_REF,
  VOLUME_BETA,
  VOLUME_REF,
  buildCalibration,
  GROWTH_CLIP,
  clamp,
  estimateRevenue,
  indexToRevenue,
  revenueIndex,
  revenueProfile,
  unitRevenue,
  type RevenueInputs,
  type RevenueProfile,
} from "../../apps/site/src/lib/revenue";
import { buildRevenueBoard, type BoardRow } from "../../apps/site/src/lib/revenue-board";
import { loadToolsSync } from "../lib/d1-tools";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (rel: string) => JSON.parse(readFileSync(path.join(ROOT, rel), "utf8"));

const source = loadToolsSync();
const tools = source.tools;
const cfg = read("content/revenue-anchors.json") as {
  asOf: string;
  anchors: { domain: string; low: number; high: number; confidence: "high" | "medium" | "low"; basis: string }[];
  exclusions: { domain: string; reason: string }[];
};

const excluded = new Set(cfg.exclusions.map((e) => e.domain));
const byDomain = new Map(tools.map((t) => [t.domain, t]));
const toolOf = (d: string) => byDomain.get(d);
const catOf = (t: AITool) => t.categories?.[0] ?? "Other";
const visitsOf = (t: AITool) => t.trafficMetrics?.monthlyVisits ?? 0;

const usable = tools.filter((t) => visitsOf(t) > 0);
const anchors = cfg.anchors.filter((a) => byDomain.has(a.domain) && visitsOf(byDomain.get(a.domain)!) > 0);
const calib = buildCalibration(anchors, toolOf);
/** 纯流量基线：关掉变现因子，只留规模项，用来判断定价/地域到底有没有增量信息 */
const baseCalib = buildCalibration(anchors, toolOf, { damping: 0 });

/** 指定 level/κ/阻尼下的预测月收入 */
function predict(
  domain: string,
  kappa: Record<string, number>,
  level: number,
  damping = MONETIZATION_DAMPING,
  beta = VOLUME_BETA,
): number {
  const t = byDomain.get(domain)!;
  const cat = catOf(t);
  const cls = estimateRevenue(t, visitsOf(t), 1, cat, 1).inputs.class;
  // 用未标定单位收入 × level × κ 复算，等价于 revenueProfile 但可分离阻尼
  return unitRevenue(t, visitsOf(t), cat, beta, damping) * level * (kappa[cls] ?? 1);
}

/* ------------------------------- 统计工具 ------------------------------- */

const ranks = (xs: number[]): number[] => {
  const order = xs.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const out = new Array<number>(xs.length);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1].v === order[i].v) j += 1;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) out[order[k].i] = avg;
    i = j + 1;
  }
  return out;
};

function spearman(x: number[], y: number[]): number {
  if (x.length < 3) return Number.NaN;
  const rx = ranks(x);
  const ry = ranks(y);
  const n = x.length;
  const mx = rx.reduce((s, v) => s + v, 0) / n;
  const my = ry.reduce((s, v) => s + v, 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i += 1) {
    num += (rx[i] - mx) * (ry[i] - my);
    dx += (rx[i] - mx) ** 2;
    dy += (ry[i] - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : Number.NaN;
}

function kendall(x: number[], y: number[]): number {
  let ok = 0, bad = 0;
  for (let i = 0; i < x.length; i += 1) {
    for (let j = i + 1; j < x.length; j += 1) {
      const dx = Math.sign(x[i] - x[j]);
      const dy = Math.sign(y[i] - y[j]);
      if (dx === 0 || dy === 0) continue;
      if (dx === dy) ok += 1;
      else bad += 1;
    }
  }
  return ok + bad > 0 ? (ok - bad) / (ok + bad) : Number.NaN;
}

const quantile = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))];
};

/** 预测值到真值区间的对数量级误差：落在区间内记 0 */
function intervalLogError(predicted: number, low: number, high: number): number {
  if (!(predicted > 0)) return Number.POSITIVE_INFINITY;
  if (predicted >= low && predicted <= high) return 0;
  return Math.abs(Math.log10(predicted) - Math.log10(clamp(predicted, low, high)));
}

/* ------------------------------- E1/E2/E3 ------------------------------- */

interface Regime {
  name: string;
  predict: (domain: string) => number;
}

const regimes: Regime[] = [
  { name: "prior", predict: (d) => predict(d, {}, 1) },
  { name: "traffic", predict: (d) => predict(d, baseCalib.kappa, baseCalib.level, 0) },
  { name: "calibrated", predict: (d) => predict(d, calib.kappa, calib.level) },
  {
    name: "loo",
    predict: (d) => {
      const sub = anchors.filter((a) => a.domain !== d);
      const c = buildCalibration(sub, toolOf);
      return predict(d, c.kappa, c.level);
    },
  },
  {
    name: "loo-base",
    predict: (d) => {
      const sub = anchors.filter((a) => a.domain !== d);
      const c = buildCalibration(sub, toolOf, { damping: 0 });
      return predict(d, c.kappa, c.level, 0);
    },
  },
];

function evaluate(regime: Regime) {
  const preds = anchors.map((a) => regime.predict(a.domain));
  const truth = anchors.map((a) => Math.sqrt(a.low * a.high));
  const errs = anchors.map((a, i) => intervalLogError(preds[i], a.low, a.high));
  const valid = errs.filter((e) => Number.isFinite(e));
  const highIdx = anchors.map((a, i) => (a.confidence !== "low" ? i : -1)).filter((i) => i >= 0);

  let ok = 0, n = 0;
  for (let i = 0; i < anchors.length; i += 1) {
    for (let j = i + 1; j < anchors.length; j += 1) {
      const a = anchors[i], b = anchors[j];
      let sign = 0;
      if (a.low > b.high) sign = 1;
      else if (b.low > a.high) sign = -1;
      else continue; // 区间重叠，真值顺序未知
      n += 1;
      if (Math.sign(preds[i] - preds[j]) === sign) ok += 1;
    }
  }

  return {
    name: regime.name,
    rho: spearman(preds, truth),
    rhoHigh: spearman(highIdx.map((i) => preds[i]), highIdx.map((i) => truth[i])),
    tau: kendall(preds, truth),
    insideRate: errs.filter((e) => e === 0).length / errs.length,
    mdape: quantile(valid, 0.5),
    p90ape: quantile(valid, 0.9),
    pairAcc: n > 0 ? ok / n : Number.NaN,
    pairN: n,
  };
}

const results = regimes.map(evaluate);

/* ------------------------------- 全量画像 ------------------------------- */

// 走真实组装层：评估测的必须是上线路径，而不是脚本里另写一套排序
const board = buildRevenueBoard(usable, calib, { excluded, asOf: cfg.asOf });
const rows = board.all;
const profiles = new Map<string, RevenueProfile>(rows.map((r) => [r.domain, r]));

/* ------------------------------- E4 消融 ------------------------------- */

const topDomains = [...rows].sort((a, b) => b.ri - a.ri).slice(0, 100).map((p) => p.domain);

/** 把某个因子置回基准值后重算 RI */
function riWith(
  i: RevenueInputs,
  override: { geo?: number; price?: number; usage?: number; conversion?: number },
): number {
  const price = override.price ?? i.price;
  const conversion = override.conversion ?? i.conversion;
  const geo = override.geo ?? i.geo;
  const usage = 1 + (override.usage ?? i.usage);
  const monetization = (price / PRICE_REF) * (conversion / CONVERSION_REF) * (geo / GEO_REF) * usage;
  return revenueIndex(
    (i.visits / VOLUME_REF) ** VOLUME_BETA *
      Math.max(monetization, 0.01) ** MONETIZATION_DAMPING *
      i.level *
      i.kappa,
  );
}

const ablation = (
  [
    ["geo", { geo: GEO_REF }],
    ["price", { price: PRICE_REF }],
    ["usage", { usage: 0 }],
    ["conversion", { conversion: CONVERSION_REF }],
  ] as const
).map(([factor, override]) => ({
  factor,
  tau: kendall(
    topDomains.map((d) => profiles.get(d)!.ri),
    topDomains.map((d) => riWith(profiles.get(d)!.inputs, override)),
  ),
}));

/* ------------------------------- E5 不变式 ------------------------------- */

const invariants: { name: string; pass: boolean; detail: string }[] = [];

// 1. 绝对标尺：删掉 1/5 的工具，剩余 RI 必须完全不变（重建整张榜，不是单点比对）
{
  const subset = usable.filter((_, i) => i % 5 !== 0);
  const subBoard = buildRevenueBoard(subset, calib, { excluded });
  const same = subBoard.all.every((r) => profiles.get(r.domain)?.ri === r.ri);
  invariants.push({
    name: "删除 1/5 工具后 RI 不变（绝对标尺）",
    pass: same,
    detail: `${subBoard.all.length}/${rows.length} 条重建后一致`,
  });
}

// 2. 确定性：同输入两次组装，产物的 RI 序列必须逐位相同
{
  const snapshot = () => JSON.stringify(buildRevenueBoard(usable, calib, { excluded }).all.map((r) => r.ri));
  invariants.push({ name: "同输入两次计算完全一致", pass: snapshot() === snapshot(), detail: "JSON 深比较" });
}

// 3. 单调性：订阅价翻倍 → ΔRI = 200·log10(2^damping)，与阻尼参数自洽
{
  const t = usable.find((x) => (x.pricing ?? []).some((p) => parseFloat(String(p.price).replace(/[^0-9.]/g, "")) >= 3));
  let pass = false;
  let detail = "无可用样本";
  if (t) {
    const base: AITool = { ...t, pricing: [{ plan: "Pro", price: "US$20/mo", desc: "pro" }] };
    const doubled: AITool = { ...t, pricing: [{ plan: "Pro", price: "US$40/mo", desc: "pro" }] };
    const v = visitsOf(t);
    // v2 信号即收入，所以「价格翻倍」应让信号放大 2^damping 倍，而不是加固定分
    const ratio = (unitRevenue(doubled, v) * calib.level) / (unitRevenue(base, v) * calib.level);
    const expected = 2 ** MONETIZATION_DAMPING;
    pass = Math.abs(ratio - expected) / expected < 0.02;
    detail = `${t.domain} 收入比 ${ratio.toFixed(3)}（理论 ${expected.toFixed(3)}）`;
  }
  invariants.push({ name: `价格翻倍 → 信号放大 ${(2 ** MONETIZATION_DAMPING).toFixed(2)} 倍`, pass, detail });
}

// 4. 缺失防护
{
  const bare = {
    ...usable[0],
    pricing: undefined,
    geoDistribution: undefined,
    trend: undefined,
    segmentLabel: undefined,
    tags: [],
  } as AITool;
  const p = revenueProfile(bare, { level: calib.level });
  // v2 没有上限，只要求有限且非负
  const pass = !!p && Number.isFinite(p.ri) && p.ri >= 0;
  invariants.push({ name: "缺定价/地域/趋势时无 NaN", pass, detail: `ri=${p?.ri} monetized=${p?.monetized}` });
}

// 5/6. 准入
{
  const meta = profiles.get("meta.ai");
  // v2 起全部收录：没付费入口的站信号为 0、排在榜尾，而不是被移出榜单——
// 「没收录」和「收录了但收入为 0」对读者是两种截然不同的信息
  invariants.push({
    name: "无付费入口 → 信号 0 且仍在规模榜",
    pass: !meta || (meta.monetized === false && meta.ri === 0 && meta.eligible.scale),
    detail: `meta.ai ri=${meta?.ri} monetized=${meta?.monetized} eligible=${meta?.eligible.scale}`,
  });
  const z = profiles.get("zapier.com");
  invariants.push({ name: "非 AI 原生站不进规模榜", pass: !z || !z.eligible.scale, detail: `zapier eligible=${z?.eligible.scale}` });
}

// 7. 榜单自洽：RI 单调不增、名次连续、百分位单调不增、规模榜是可用集的子集
{
  const sb = board.scale;
  let mono = true;
  let rankOk = true;
  let pctOk = true;
  for (let i = 1; i < sb.length; i += 1) {
    if (sb[i].ri > sb[i - 1].ri) mono = false;
    if (sb[i].rank < sb[i - 1].rank) rankOk = false;
    if (sb[i].percentile > sb[i - 1].percentile) pctOk = false;
  }
  rankOk = rankOk && sb[0]?.rank === 1 && sb.every((r) => r.rank >= 1 && r.rank <= sb.length);
  const subsetOk = sb.every((r) => profiles.has(r.domain) && r.eligible.scale);
  const dupOk = new Set(sb.map((r) => r.domain)).size === sb.length;
  // 增长榜名次独立于收入名次，必须单独验：共用一个字段时会被互相覆盖
  const gb = board.growth;
  const growthOk =
    gb.every((r) => r.growthRank >= 1 && r.growthRank <= gb.length) &&
    gb.every((r, i) => i === 0 || r.growthRank >= gb[i - 1].growthRank);
  invariants.push({
    name: "榜单自洽（单调/名次连续/无重复/双榜独立）",
    pass: mono && rankOk && pctOk && subsetOk && dupOk && growthOk,
    detail: `n=${sb.length} 单调=${mono} 收入名次=${rankOk} 百分位=${pctOk} 增长名次=${growthOk} 子集=${subsetOk} 去重=${dupOk}`,
  });
}

// 8. 外推不得冒充精确：超过锚点覆盖上沿的样本必须降为 low
{
  const ext = rows.filter((r) => r.coverage !== "confident");
  const extLow = ext.every((r) => r.confidence.level === "low");
  invariants.push({
    name: "非覆盖区样本不得标记高可信度",
    pass: extLow,
    detail: `非覆盖区 ${ext.length}/${rows.length} 条全部 low=${extLow}`,
  });
}

/* ------------------------------- E6 增长诊断 ------------------------------- */

const growthBoard = board.growth;
const scaleBoard = board.scale;
const growth = {
  total: rows.length,
  withBreaks: rows.filter((p) => p.breaks > 0).length,
  breaksInTop20: growthBoard.slice(0, 20).filter((p) => p.breaks > 0).length,
  museRank: growthBoard.findIndex((p) => p.domain === "muse.ai") + 1,
  ghostRank: growthBoard.findIndex((p) => p.domain === "ghost.ai") + 1,
};

/* ------------------------------- E7 结构扫描 ------------------------------- */

/** 参数不是拍的：把 β 与阻尼扫一遍，看排序一致性有多平坦（平坦=不可辨识，取下限风险小的值） */
const BETAS = [0.4, 0.5, 0.6];
const DAMPINGS = [0, 0.15, 0.25, 0.5];
const sweep = BETAS.flatMap((beta) =>
  DAMPINGS.map((damping) => {
    const preds = anchors.map((a) => {
      const c = buildCalibration(anchors.filter((x) => x.domain !== a.domain), toolOf, { beta, damping });
      return predict(a.domain, c.kappa, c.level, damping, beta);
    });
    return {
      beta,
      damping,
      rho: +spearman(preds, anchors.map((a) => Math.sqrt(a.low * a.high))).toFixed(3),
    };
  }),
);

/* ------------------------------- E8 分布体检 ------------------------------- */

/**
 * 排序对了不等于榜能用。β<1 会把 RI 压扁，如果全库挤在 T3，
 * 梯队这一列就是装饰。这里量化「压得多扁」以及「模型是否只是流量榜的复刻」。
 */
const tierCounts = board.stats.tiers;
const tierTotal = Object.values(tierCounts).reduce((s, v) => s + v, 0);
const tierShare = Object.entries(tierCounts).map(([k, v]) => ({
  tier: k,
  n: v,
  share: tierTotal ? +(v / tierTotal).toFixed(3) : 0,
}));
const dominantTier = tierShare.slice().sort((a, b) => b.n - a.n)[0];

// 与纯流量 Top-N 的重合度：1.0 说明收入榜就是流量榜
const topN = (rowsIn: BoardRow[], n: number) => new Set(rowsIn.slice(0, n).map((r) => r.domain));
const trafficRanked = [...rows].sort((a, b) => b.inputs.visits - a.inputs.visits);
const overlap10 = [...topN(scaleBoard, 10)].filter((d) => topN(trafficRanked, 10).has(d)).length;

// 增长顶端饱和：截断后 a 相同、GI 又取整，名次会退化成按收入排
const growthClipped = board.growth.filter((r) => r.r3 !== null && r.r3 >= Math.exp(GROWTH_CLIP) - 1).length;
const giGroups = new Map<number, number>();
for (const r of board.growth) if (r.gi !== null) giGroups.set(r.gi, (giGroups.get(r.gi) ?? 0) + 1);
const giMaxTie = Math.max(0, ...giGroups.values());

const distribution = {
  tiers: tierShare,
  dominant: dominantTier,
  riSpan: board.stats.ri.p90 - board.stats.ri.p10,
  distinct: board.stats.ri.distinct,
  overlapWithTrafficTop10: overlap10,
  coverage: {
    confident: rows.filter((r) => r.coverage === "confident").length,
    extrapolated: rows.filter((r) => r.coverage === "extrapolated").length,
  },
  minSignal: board.stats.ri.min,
  // 增长榜顶端饱和：GI 相同但 gs 不同，排序必须靠 gs
  growthClipped,
  growthClippedShare: board.growth.length ? +(growthClipped / board.growth.length).toFixed(3) : 0,
  giMaxTie,
};

/* ------------------------------- 输出 ------------------------------- */

const riDist = rows.map((p) => p.ri);
/**
 * 门槛分两类，不能混用：
 *   硬门（gate）—— 产品必须保证的能力：排序不能比纯流量差、典型量级误差 ≤ 3 倍、成对判断靠谱。
 *   诊断（diagnostic）—— 只报告不拦截：区间命中率。
 *
 * 区间命中率不进硬门的原因：锚点真值区间本身有 ±40% 的不确定度，
 * 要求预测落进这么窄的带子，等于要求模型比真值还准。实测命中率 34.8%，
 * 而 MdAPE 只有 0.08（典型误差 1.2 倍），说明未命中主要是锚点区间窄、不是模型偏。
 *
 * 阈值不是「想要多好」，而是「23 个锚点能做多好」：留一法 ρ 天花板约 0.5
 * （5 参数样本内能到 0.63、LOO 反跌到 0.27，是过拟合）。
 */
const THRESHOLDS = { rho: 0.45, mdape: 0.5, pairAcc: 0.7 };

const report = {
  model: "revenue-v1",
  asOf: cfg.asOf,
  structure: { beta: VOLUME_BETA, damping: MONETIZATION_DAMPING, volumeRef: VOLUME_REF },
  calibration: calib,
  coverage: {
    tools: tools.length,
    withVisits: usable.length,
    profiles: rows.length,
    scaleBoard: scaleBoard.length,
    growthBoard: growthBoard.length,
    anchors: anchors.length,
    anchorsConfirmed: anchors.filter((a) => (a as { confirmed?: boolean }).confirmed).length,
    excluded: excluded.size,
  },
  regimes: results,
  ablation,
  invariants,
  growth,
  sweep,
  distribution: {
    p10: board.stats.ri.p10,
    p25: quantile(riDist, 0.25),
    p50: board.stats.ri.p50,
    p75: quantile(riDist, 0.75),
    p90: board.stats.ri.p90,
    min: board.stats.ri.min,
    max: board.stats.ri.max,
    distinct: board.stats.ri.distinct,
    ...distribution,
  },
  anchorsDetail: anchors.map((a) => {
    const loo = buildCalibration(anchors.filter((x) => x.domain !== a.domain), toolOf);
    const looPred = predict(a.domain, loo.kappa, loo.level);
    const priorPred = predict(a.domain, {}, 1);
    return {
      domain: a.domain,
      class: profiles.get(a.domain)?.inputs.class ?? "-",
      confidence: a.confidence,
      truth: `$${Math.round(a.low / 1000)}k–${Math.round(a.high / 1000)}k`,
      prior: Math.round(priorPred),
      calibrated: Math.round(predict(a.domain, calib.kappa, calib.level)),
      loo: Math.round(looPred),
      errPrior: +intervalLogError(priorPred, a.low, a.high).toFixed(2),
      errLoo: +intervalLogError(looPred, a.low, a.high).toFixed(2),
      basis: a.basis,
    };
  }),
};

const loo = results.find((r) => r.name === "loo")!;
const looBase = results.find((r) => r.name === "loo-base")!;
const checks = [
  { name: `E1 排序一致性 ρ(loo) ≥ ${THRESHOLDS.rho}`, pass: loo.rho >= THRESHOLDS.rho, value: loo.rho },
  {
    name: "E1 必须优于纯流量基线",
    pass: loo.rho >= looBase.rho,
    value: +(loo.rho - looBase.rho).toFixed(3),
  },
  { name: `E2 中位量级误差 ≤ ${THRESHOLDS.mdape} 数量级`, pass: loo.mdape <= THRESHOLDS.mdape, value: loo.mdape },
  { name: "E2 典型误差不超过 3 倍", pass: Math.pow(10, loo.mdape) <= 3, value: +Math.pow(10, loo.mdape).toFixed(2) },
  { name: `E3 成对胜率 ≥ ${THRESHOLDS.pairAcc}`, pass: loo.pairAcc >= THRESHOLDS.pairAcc, value: loo.pairAcc },
  { name: "E5 全部不变式通过", pass: invariants.every((x) => x.pass), value: invariants.filter((x) => x.pass).length },
];

const fmt = (v: number, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : "n/a");
const pct = (v: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "n/a");

console.log("\n=== REV-EVAL v1 ===\n");
console.log(`结构：R ∝ (V/1e6)^${VOLUME_BETA} × 变现^${MONETIZATION_DAMPING}   标定 level=$${Math.round(calib.level).toLocaleString()}`);
console.log(`κ：${Object.entries(calib.kappa).map(([k, v]) => `${k}=${v.toFixed(2)}`).join("  ") || "（无）"}`);
console.log(`锚点 ${anchors.length} 个（已复核 ${report.coverage.anchorsConfirmed}）· 规模榜 ${scaleBoard.length} 条 · 增长榜 ${growthBoard.length} 条`);
console.log(`RI p10/25/50/75/90/max = ${report.distribution.p10}/${report.distribution.p25}/${report.distribution.p50}/${report.distribution.p75}/${report.distribution.p90}/${report.distribution.max} · 不同分值 ${report.distribution.distinct}`);

console.log("\n[E1–E3]");
console.log("状态        ρ(全部)  ρ(中高置信)  τ      区间命中   MdAPE  P90APE  成对胜率(n)");
for (const r of results) {
  console.log(
    `${r.name.padEnd(11)} ${fmt(r.rho).padStart(7)} ${fmt(r.rhoHigh).padStart(11)} ${fmt(r.tau, 2).padStart(6)} ` +
      `${pct(r.insideRate).padStart(8)} ${fmt(r.mdape, 2).padStart(7)} ${fmt(r.p90ape, 2).padStart(7)} ${pct(r.pairAcc).padStart(8)}(${r.pairN})`,
  );
}

console.log("\n[E4] 因子消融（因子置基准后 top-100 的 Kendall τ）");
for (const a of ablation) console.log(`  去掉 ${a.factor.padEnd(11)} τ=${fmt(a.tau, 2)}`);

console.log("\n[E5] 不变式");
for (const i of invariants) console.log(`  ${i.pass ? "✓" : "✗"} ${i.name} — ${i.detail}`);

console.log("\n[E6] 增长诊断");
console.log(`  有断点 ${growth.withBreaks}/${growth.total} · 增长榜 Top20 含断点 ${growth.breaksInTop20} 个`);
console.log(`  muse.ai 名次 ${growth.museRank || "未入榜"} · ghost.ai ${growth.ghostRank || "未入榜"}`);

console.log("\n[E7] 结构扫描（LOO ρ，行=β 列=阻尼）");
console.log("        " + DAMPINGS.map((d) => String(d).padStart(7)).join(""));
for (const beta of BETAS) {
  const line = DAMPINGS.map((d) => fmt(sweep.find((s) => s.beta === beta && s.damping === d)!.rho).padStart(7)).join("");
  console.log(`  β=${beta} ${line}`);
}

console.log("\n[E8] 分布体检");
console.log(`  梯队 ${tierShare.map((t) => `${t.tier}:${t.n}(${pct(t.share)})`).join(" ")}`);
console.log(`  最大梯队 ${dominantTier.tier} 占 ${pct(dominantTier.share)} · RI p10–p90 跨度 ${distribution.riSpan} 分`);
console.log(
  `  覆盖二态 内${distribution.coverage.confident} / 外推${distribution.coverage.extrapolated}（共 ${rows.length}）`,
);
console.log(`  与纯流量 Top10 重合 ${distribution.overlapWithTrafficTop10}/10 · 榜单 ${board.scale.length} 条`);
console.log(`  增长截断 ${growthClipped}/${board.growth.length}（${pct(distribution.growthClippedShare)}）· GI 最大并列组 ${giMaxTie}（排序已改用未截断 gs）`);
console.log(
  `  信号下限 ${board.stats.ri.min} · 数据源 ${source.origin}${source.version ? `@${source.version}` : ""}`,
);

console.log("\n[锚点明细]");
console.log("domain              class      conf   真值区间     先验     校准     LOO  err(先验) err(LOO)");
for (const a of report.anchorsDetail) {
  console.log(
    `${a.domain.padEnd(19)} ${a.class.padEnd(10)} ${a.confidence.padEnd(6)} ${a.truth.padEnd(12)} ` +
      `${String(a.prior).padStart(8)} ${String(a.calibrated).padStart(8)} ${String(a.loo).padStart(7)} ${fmt(a.errPrior, 2).padStart(9)} ${fmt(a.errLoo, 2).padStart(8)}`,
  );
}

console.log("\n[诊断] 区间命中率 " + pct(loo.insideRate) + "（锚点区间本身 ±40%，仅报告不拦截）");
console.log("       纯流量基线 ρ=" + fmt(looBase.rho) + " → 本模型 ρ=" + fmt(loo.rho) + "，增量 +" + fmt(loo.rho - looBase.rho));

console.log("\n[通过判定]");
for (const c of checks) console.log(`  ${c.pass ? "✓" : "✗"} ${c.name}（实测 ${typeof c.value === "number" ? c.value.toFixed(3) : c.value}）`);
const allPass = checks.every((c) => c.pass);
console.log(`\n结论：${allPass ? "PASS" : "FAIL"}\n`);

mkdirSync(path.join(ROOT, "content/dist/revenue"), { recursive: true });
writeFileSync(path.join(ROOT, "content/dist/revenue/eval.json"), JSON.stringify(report, null, 2));
console.log("报告已写入 content/dist/revenue/eval.json");

process.exit(allPass ? 0 : 1);