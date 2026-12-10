/**
 * AI 工具榜收录判定 —— 全仓库唯一实现。
 *
 * 这段逻辑此前散在 5 个文件里各自维护：
 *   apps/site/src/lib/data.ts
 *   apps/api/src/routes/admin-tools.ts
 *   scripts/admin/tool-stats.ts
 *   scripts/fetch/enrich.ts
 *   scripts/fetch/backfill-traffic.ts
 *
 * 其中 admin-tools.ts 那份漏了 isBlockedDomain 检查，导致后台显示「已收录」、
 * 站点却因为黑名单不上榜 —— 同一份数据两个口径。收拢到这里之后不会再漂。
 *
 * 判定顺序不可调整：黑名单 → 规模门槛 → 分层。
 */

import { isBlockedDomain } from "./blocklist";

/** 主榜门槛：月访问 ≥ 1 万直接进 */
export const MIN_VISITS_CORE = 10_000;
/** 观察区门槛：月访问 ≥ 1000，且环比为负才降级 */
export const MIN_VISITS_WATCH = 1_000;
/** 无月访问数据时，靠 Product Hunt 热度进观察区 */
export const WATCH_PH_UPVOTES = 300;
/**
 * 无月访问数据时，靠 Hacker News 热度进观察区的门槛。
 *
 * 口径换算：Show HN 的票数量级远小于 PH（实测 14 天窗口内 AI 相关条目
 * 169/200 集中在 3–9 分，20 分以上已是少数），20 分大致对应
 * 「被一部分人看见」，与 PH 300 票的语义可比。
 */
export const WATCH_HN_POINTS = 20;

/**
 * `watch` 已废弃：观察区取消后 tierOf 只会返回 `core`。
 * 类型里保留它是为了让旧产物（content/dist 里带 watch 的历史行）仍能解析，
 * 新增逻辑不要再判断 watch。
 */
export type ToolTier = "core" | "watch";

/**
 * 最小输入结构。AITool 与后台从 D1 / 快照里解析出的宽松对象都满足它，
 * 因此不需要为每种来源准备不同签名。
 */
export interface TierInput {
  domain: string;
  /** 上游可能给 null（未采到），与 undefined 同义，别让调用方为此转一遍 */
  phUpvotes?: number | null;
  /** Hacker News 的 Show HN 票数，与 phUpvotes 并列作为热度兜底 */
  hnPoints?: number | null;
  trafficMetrics?: { monthlyVisits?: number | null; monthlyVisitsGrowth?: number | null };
  metrics?: { monthlyVisits?: number | null; momGrowth?: number | null };
}

/** 月访问量：vortex（trafficMetrics）优先，回退 DFS（metrics）；null 归一成 undefined */
export function visitsOf(t: TierInput): number | undefined {
  return t.trafficMetrics?.monthlyVisits ?? t.metrics?.monthlyVisits ?? undefined;
}

/** 环比增长 %：vortex 优先，回退 DFS；null 归一成 undefined */
export function momOf(t: TierInput): number | undefined {
  return t.trafficMetrics?.monthlyVisitsGrowth ?? t.metrics?.momGrowth ?? undefined;
}

/**
 * 分层判定，null 表示不收录。
 *
 * 收录即主榜：只要榜上能看到，就必须有名次。
 * 2026-12-10 取消观察区——此前的「月访问 1000–1 万且环比为负 → watch」
 * 会让列表里出现有描述、无排名的行，前端很难看，也没有运营价值：
 * 这类站综合分本来就低，按分数自然排在尾部即可，不需要单独降级。
 *
 * - 黑名单：A1/A2，永远不收录
 * - 无月访问：靠 PH / HN 热度够格才收录（进主榜）
 * - ≥ 1000：进主榜；< 1000 且无热度：不收录
 *
 * 120 天新星窗口暂不校验（launchedAt 缺失率 23%，补齐后再启用）。
 */
export function tierOf(t: TierInput): ToolTier | null {
  if (isBlockedDomain(t.domain)) return null;

  const v = visitsOf(t);
  if (v === undefined) {
    if ((t.phUpvotes ?? 0) >= WATCH_PH_UPVOTES) return "core";
    if ((t.hnPoints ?? 0) >= WATCH_HN_POINTS) return "core";
    return null;
  }
  return v >= MIN_VISITS_WATCH ? "core" : null;
}

/** 是否进入榜单展示 */
export function isListed(t: TierInput): boolean {
  return tierOf(t) !== null;
}