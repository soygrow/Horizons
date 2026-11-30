/**
 * 权益判定：Paddle 订阅状态 → 「这个人现在能不能用付费功能」。
 *
 * 单点决策，webhook 落库、/api/billing/me、下单前的 409 拦截、以及未来任何权限中间件
 * 全部调这里，避免四份 if 慢慢漂移成四种答案。
 *
 * 状态口径：
 *   active / trialing           → 给权益，到期时间取 current_period_end
 *   past_due                    → 给到本期末：Paddle 还在重试扣款，立刻停服会让「卡过期没换」的用户
 *                                 在重试成功前就掉线；期末仍未成功 Paddle 会自己转 canceled/paused
 *   paused                      → 不给：暂停意味着客户主动/欠费停付，恢复时 Paddle 发 resumed 再给回
 *   canceled                    → 不给
 *
 * 关于 scheduled_change（期末取消/期末暂停）：**不撤销权益**。
 * 这类变更还没生效，Paddle 的 status 仍是 active，这里按 active 处理即可；
 * 只有 status 真的变成 canceled 才收回。任何「看到 cancel 就立刻封号」的写法都是错的。
 */

export type PaddleStatus =
  | "active"
  | "trialing"
  | "past_due"
  | "paused"
  | "canceled";

export interface SubscriptionAccessInput {
  status: string;
  /** 本期结束时刻（epoch ms）；paused/canceled 时为 null */
  currentPeriodEnd?: number | null;
  /** 未生效的计划变更（cancel / pause / resume），仅用于展示与排查，不参与判定 */
  scheduledChangeAction?: string | null;
}

/** 该订阅此刻是否授予付费能力 */
export function subscriptionGrantsAccess(
  sub: SubscriptionAccessInput,
  now: number = Date.now(),
): boolean {
  switch (sub.status) {
    case "active":
    case "trialing":
      return true;
    case "past_due":
      return typeof sub.currentPeriodEnd === "number" && sub.currentPeriodEnd > now;
    case "paused":
    case "canceled":
    default:
      return false;
  }
}

/**
 * 授予权益时的到期时刻。
 * 返回 null 表示「这个状态不该写权益」——调用方据此决定是否推进 pro_until，
 * 而不是自己猜一个 now + 30 天。
 */
export function subscriptionGrantUntil(
  sub: SubscriptionAccessInput,
): number | null {
  switch (sub.status) {
    case "active":
    case "trialing":
    case "past_due":
      return sub.currentPeriodEnd ?? null;
    case "paused":
    case "canceled":
    default:
      return null;
  }
}

/** pro_until 物化缓存是否还有效（前端与权限中间件唯一读取的口径） */
export function hasPaidAccess(proUntil: number | null | undefined, now: number = Date.now()): boolean {
  return typeof proUntil === "number" && proUntil > now;
}