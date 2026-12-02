/** 收入榜文案映射：集中一处，列表和详情不会各写一套 */

/**
 * 两个榜的列宽模板。表头和行必须用同一份，否则列会错位——
 * 这种错位在 md 以下看不出来，只有桌面端才暴露，最容易漏测。
 */
export const GRID_SCALE =
  "md:grid md:grid-cols-[2rem_10.5rem_5rem_7.5rem_2.5rem_4.75rem_4rem_6.5rem_6rem_3.5rem]";
/** 增长榜没有「走势」列，比规模榜少一列 */
export const GRID_GROWTH =
  "md:grid md:grid-cols-[2rem_10.5rem_5rem_7.5rem_7.5rem_4.75rem_4rem_6.5rem_4rem]";

const MODEL_LABELS: Record<string, string> = {
  subscription: "订阅",
  usage: "按量",
  enterprise: "企业版",
};

/** 收费方式 → 中文标签。顺序固定，保证同行看起来一致 */
export function modelLabels(models: string[]): string[] {
  const order = ["subscription", "usage", "enterprise"];
  return order.filter((m) => models.includes(m)).map((m) => MODEL_LABELS[m]);
}

const CHECKOUT_LABELS: Record<string, string> = {
  "self-serve": "自助结账",
  "sales-led": "销售成单",
  // 留空会让整列看起来像没渲染，宁可写清楚「没查出来」
  unknown: "未识别",
};

export function checkoutLabel(checkout: string | null | undefined): string {
  return CHECKOUT_LABELS[checkout ?? "unknown"] ?? "";
}

/** 收款方式一栏的最终文案：服务商优先，其次结账形态，最后留空 */
export function paywayLabel(card: { payment?: string[]; checkout?: string }): string {
  if (card.payment && card.payment.length > 0) return card.payment.join(" · ");
  return checkoutLabel(card.checkout);
}

/** 百分位 0.997 →「超过 99.7%」 */
export function percentileLabel(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return "";
  // 前万分位之后不要小数点后三位，否则「超过 99.997%」比名次还长
  const pct = Math.min(99.9, p * 100);
  return `超过 ${pct.toFixed(1)}%`;
}

const CURRENCY_CODES: Record<string, string> = {
  $: "USD",
  "¥": "CNY",
  "￥": "CNY",
  "€": "EUR",
  "£": "GBP",
};

/**
 * 官网价格原文里的货币符号换成代码：`$29/月` → `USD 29/月`。
 *
 * 价格是产品事实，数值和周期照原样保留；换成代码只是因为站内统一不出现符号，
 * 混在信号、名次、访问量中间容易被读成「这个站的收入」。
 */
export function priceLabel(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  return s.replace(/([$¥￥€£])\s*([\d.,]+)?/g, (_m, sym: string, num?: string) =>
    num ? `${CURRENCY_CODES[sym]} ${num}` : CURRENCY_CODES[sym] ?? "",
  );
}

/** 增速：2.32 → 2.3×；没有增速时给空 */
export function growthLabel(r3: number | null | undefined): string {
  if (r3 === null || r3 === undefined || !Number.isFinite(r3)) return "";
  return `${r3.toFixed(1)}×`;
}

/** 信号差值的文案：详情页对比同类中位用 */
export function signalDelta(signal: number, base: number): string {
  const d = signal - base;
  if (d === 0) return "与中位持平";
  return d > 0 ? `高于中位 ${d}` : `低于中位 ${Math.abs(d)}`;
}