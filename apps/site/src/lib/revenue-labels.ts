/** 收入榜文案映射：集中一处，列表和详情不会各写一套 */
import { formatCount } from "./format";

/**
 * 两个榜的列宽模板。表头和行必须用同一份，否则列会错位——
 * 这种错位在 md 以下看不出来，只有桌面端才暴露，最容易漏测。
 *
 * 描述列用 fr 吸收剩余宽度：收得多时描述就宽一点，收得少时其他列不被挤压。
 * 列顺序与 RevenueBoard 的表头、RevenueRow 的行内容严格一一对应。
 */
export const GRID_SCALE =
  "md:grid md:grid-cols-[2.25rem_9.5rem_minmax(9rem,1fr)_6.5rem_4.5rem_7rem_5.5rem_4.5rem_5rem_5.5rem]";
/** 增长榜比规模榜多「增长信号」「增速」两列，少「近 3 个月信号」「档位」「付费方式」三列 */
export const GRID_GROWTH =
  "md:grid md:grid-cols-[2.25rem_9.5rem_minmax(9rem,1fr)_6.5rem_4.5rem_4.5rem_4rem_4.5rem_5.5rem_6rem]";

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
  // 全站统一用短横：未知不等于没有（收银台大多在登录后），
  // 写「未识别」会让一整列看起来像坏了
  unknown: "—",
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

/**
 * 增长信号：本月信号 − 上月信号，和收入信号同量纲。
 * 13_900 → `+13.9K`，−400 → `−400`，0 → `0`，缺数据 → `—`。
 *
 * 用真正的减号（U+2212）而不是连字符：两位数字并排时连字符太细，
 * 扫一眼分不清是负号还是分隔符。
 */
export function growthSignalLabel(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (v === 0) return "0";
  return `${v > 0 ? "+" : "−"}${formatCount(Math.abs(v))}`;
}

/**
 * 环比增速：0.152 → `+15.2%`，−0.034 → `−3.4%`。
 * 不再写成 `×`：那是倍数口径，读者会把 +232% 读成 2.3 倍。
 */
export function momLabel(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  const pct = rate * 100;
  if (Math.abs(pct) < 0.05) return "持平";
  return `${pct > 0 ? "+" : "−"}${Math.abs(pct).toFixed(1)}%`;
}

/**
 * 走势图坐标：把信号序列归一化到 0–100。
 *
 * Sparkline 的 y 轴按 p/100 计算，即它期待「百分数」；收入信号是 0–1000 的绝对值，
 * 直接传进去会全部落到画布上方之外，只剩底部面积填充——看起来就是一个绿色块。
 * 这里按序列自身的 min–max 拉伸，形态优先于绝对值（这一列只表达趋势形状）。
 *
 * 少于 2 个点时返回 null，让 Sparkline 画「待积累」的虚线。
 */
export function sparkPoints(history: { signal: number }[] | null | undefined): number[] | null {
  const vals = (history ?? []).map((h) => h.signal).filter((v) => Number.isFinite(v));
  if (vals.length < 2) return null;
  const min = Math.min(...vals);
  const span = Math.max(...vals) - min;
  // 全程持平时画中线，别为了除零造出一条贴顶的线
  if (span < 1e-6) return vals.map(() => 50);
  // 压到 12–100：顶部留出末点圆点的空间，底部不贴边
  return vals.map((v) => 12 + ((v - min) / span) * 88);
}

/**
 * 近 3 个月信号的变化：首末两点的倍数差，输出「+15% / −8%」。
 *
 * 曲线本身只表达形状（见 sparkPoints），三行三点拉满后每条线都长得差不多，
 * 所以旁边补一个数，让「涨了多少」可读。点数不足两个时返回 null。
 */
export function historyChange(history: { signal: number }[] | null | undefined): string | null {
  const vals = (history ?? []).map((h) => h.signal).filter((v) => Number.isFinite(v));
  if (vals.length < 2) return null;
  const first = vals[0];
  const last = vals[vals.length - 1];
  if (!(first > 0)) return null;
  const pct = (last / first - 1) * 100;
  if (Math.abs(pct) < 0.5) return "持平";
  return `${pct > 0 ? "+" : "−"}${Math.abs(pct).toFixed(0)}%`;
}

/** 信号差值的文案：详情页对比同类中位用 */
export function signalDelta(signal: number, base: number): string {
  if (!(base > 0) || !(signal > 0)) return "暂无可比数据";
  const ratio = signal / base;
  if (ratio > 1.05) return `高于中位 ${Math.round((ratio - 1) * 100)}%`;
  if (ratio < 0.95) return `低于中位 ${Math.round((1 - ratio) * 100)}%`;
  return "与中位持平";
}

/**
 * 信号在条上的位置（0–100）。信号跨 4 个数量级，线性比例会让除了头部
 * 之外的所有站都贴在 0 附近，所以用 log。ceiling 是满格对应的信号值。
 */
export function signalPercent(signal: number, ceiling = 1e8): number {
  if (!(signal > 0)) return 0;
  const pct = (Math.log10(1 + signal) / Math.log10(1 + ceiling)) * 100;
  return Math.max(signal > 0 ? 3 : 0, Math.min(100, pct));
}