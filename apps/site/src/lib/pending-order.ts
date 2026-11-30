/**
 * 「有一笔没付完的订单」的本地记录。
 *
 * 存 localStorage 而不是 sessionStorage：关标签页是最常见的支付中断方式，
 * 用 sessionStorage 等于兜底只覆盖「同一个标签里来回切页」这一种情况，几乎白做。
 *
 * 代价是会留下陈旧记录，所以带时间戳，超过 TTL 就当没有；
 * 真的续不上时服务端会返回失效（409），前端再清掉，能自愈。
 */

const KEY = "hzn_pending_txn";
const TTL_MS = 2 * 60 * 60 * 1000;

export interface PendingOrder {
  transactionId: string;
  /** 写入时刻，用来判断这笔是不是陈到不该再打扰用户 */
  at: number;
  /** 展示用的方案名（「月付」「年付一次性」等），仅为了让提示能说清是哪一笔 */
  plan?: string;
}

function parse(raw: string | null): PendingOrder | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PendingOrder>;
    if (typeof value.transactionId !== "string" || !value.transactionId) return null;
    return {
      transactionId: value.transactionId,
      at: typeof value.at === "number" ? value.at : 0,
      plan: typeof value.plan === "string" ? value.plan : undefined,
    };
  } catch {
    return null;
  }
}

export function readPending(): PendingOrder | null {
  // 旧版本把纯字符串写在 sessionStorage 里，读到就迁过来，别让老用户丢兜底
  const legacy = sessionStorage.getItem(KEY);
  if (legacy && !localStorage.getItem(KEY)) {
    localStorage.setItem(KEY, JSON.stringify({ transactionId: legacy, at: Date.now() }));
    sessionStorage.removeItem(KEY);
  }

  const value = parse(localStorage.getItem(KEY));
  if (!value) return null;

  if (!value.at || Date.now() - value.at > TTL_MS) {
    localStorage.removeItem(KEY);
    return null;
  }

  return value;
}

export function writePending(transactionId: string, plan?: string): void {
  localStorage.setItem(KEY, JSON.stringify({ transactionId, at: Date.now(), plan }));
}

export function clearPending(): void {
  localStorage.removeItem(KEY);
  sessionStorage.removeItem(KEY);
}

/**
 * 「点了购买但还没登录」的意图。
 *
 * 未登录时点击会跳 Google 登录，回来时页面已经重新加载、点击事件早就没了，
 * 如果不把 plan 记下来，用户会看到登录成功但结算页没打开——一次明确的意图被打断。
 * 所以跳登录前先存意图，回跳后由 initPricingCheckout 消费掉并自动继续下单。
 */
const INTENT_KEY = "hzn_checkout_intent";
const INTENT_TTL_MS = 30 * 60 * 1000;

export interface CheckoutIntent {
  plan: "month" | "year";
  autoRenew: boolean;
  at: number;
}

export function writeIntent(plan: CheckoutIntent["plan"], autoRenew: boolean): void {
  localStorage.setItem(INTENT_KEY, JSON.stringify({ plan, autoRenew, at: Date.now() }));
}

/** 取出并清除：意图只该被消费一次，避免刷新页面反复触发下单 */
export function takeIntent(): CheckoutIntent | null {
  const raw = localStorage.getItem(INTENT_KEY);
  localStorage.removeItem(INTENT_KEY);
  if (!raw) return null;

  try {
    const value = JSON.parse(raw) as Partial<CheckoutIntent>;
    if (value.plan !== "month" && value.plan !== "year") return null;
    if (!value.at || Date.now() - value.at > INTENT_TTL_MS) return null;
    return { plan: value.plan, autoRenew: value.autoRenew !== false, at: value.at };
  } catch {
    return null;
  }
}