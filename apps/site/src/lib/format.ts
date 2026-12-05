/**
 * 展示格式化。
 *
 * 日期一律输出 YYYY-MM-DD，全站只走这里。
 * 不要在页面里直接调 `toLocaleDateString` / `Intl.DateTimeFormat`：输出会随
 * 浏览器 locale 变成 "Nov 4, 2026" 或 "2026/11/04"，同一份数据在不同页面
 * 出现不同写法，且难以整体纠正。新增日期展示时只调 `formatDate`。
 */

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 任意日期字符串 / ISO 时间戳 → YYYY-MM-DD，无法解析时返回 null */
function toYMD(value?: string | null): string | null {
  if (!value) return null;
  // 已是日期字符串（含日期前缀）时直接取，避免 new Date("2026-11-04") 按 UTC
  // 解析后在西半球时区被减成前一天
  const plain = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (plain) return `${plain[1]}-${plain[2]}-${plain[3]}`;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 统一日期展示：2026-11-04 */
export function formatDate(value?: string | null): string {
  return toYMD(value) ?? "—";
}

/**
 * 上线时间展示。
 *
 * 按流量月 / 注册月推出来的值只有月份粒度（"2026-09"），渲染成 2026-09-01
 * 或 09-30 都是在编造具体某天。这类值统一输出「2026 年 9 月」，把精度如实
 * 摆在页面上 —— 读者能看出这是「那个月」，不是某一天。
 */
export function formatLaunchDate(
  value?: string | null,
  precision: "day" | "month" = "day",
): string {
  if (!value) return "—";
  if (precision === "month") {
    const m = /^(\d{4})-(\d{2})/.exec(value);
    if (m) return `${m[1]} 年 ${Number(m[2])} 月`;
  }
  return formatDate(value);
}

/** 兼容旧调用，行为与 formatDate 完全一致 */
export function formatDateZh(value?: string | null): string {
  return formatDate(value);
}

/** 兼容旧调用，行为与 formatDate 完全一致 */
export function formatDateShort(value?: string | null): string {
  return formatDate(value);
}

export function toISODate(value?: string | null): string | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}

/**
 * 上线时间的可信下限。
 *
 * 首快照取自 Wayback 最早上档时间：老域名（claude.com 1999、microsoft.com 1996）
 * 首快照记录的是域名前史（停放页/其他项目），不是 AI 产品上线，直接展示会误导。
 * 早于该日期的首快照一律降级为「—」，宁缺勿错。
 */
export const LAUNCH_PLAUSIBLE_FROM = "2017-01-01";

/** 首快照是否可当作产品上线时间（早于 2017 视为域名前史） */
export function isLaunchPlausible(value?: string | null): boolean {
  if (!value) return false;
  return (toYMD(value) ?? value) >= LAUNCH_PLAUSIBLE_FROM;
}

/**
 * 环比展示阈值：千分之一个数量级。
 *
 * 历史上超过 200% 会切成「↑N 倍」，结果同一列里 +241%、200%+、↑3 倍 三种写法并存，
 * 榜单按数值排序、读者按字面比较，两者对不上；248% 与 250% 还会一个写「200%+」、
 * 一个写「↑3 倍」，同一数量级两种单位。
 * 现在整列只用百分比，超过 999% 用千位缩写（+13.3K%）压住宽度 —— 单位统一了，
 * 横着扫一列才有可比性；精确值与等价规模放在 title 里（见 momDetailHint）。
 */
export const MOM_K_FROM = 1000;

/** 环比 % → 展示文本：+45% / -12.3% / +1.2K% / +13.3K% */
export function formatMom(value?: number | null): string {
  if (value === null || value === undefined) return "—";
  if (Math.abs(value) >= MOM_K_FROM) {
    const k = (value / MOM_K_FROM).toFixed(1).replace(/\.0$/, "");
    return `${value > 0 ? "+" : ""}${k}K%`;
  }
  return `${value > 0 ? "+" : ""}${value}%`;
}

/**
 * 超长值被缩写成 K% 时，用 title 交代精确值。
 *
 * 顺带把「涨了多少倍」换算出来 —— 百分比是涨跌幅，倍数要 +1 才是规模，
 * 「+13,314%」对应的是「上月的 134 倍」，写清楚免得读成 133 倍。
 */
export function momDetailHint(value?: number | null): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (Math.abs(value) < MOM_K_FROM) return undefined;
  const exact = value.toLocaleString("en-US", { maximumFractionDigits: 1 });
  if (value <= 0) return `实际环比 ${exact}%`;
  const scale = (1 + value / 100).toLocaleString("en-US", {
    maximumFractionDigits: 1,
  });
  return `实际环比 +${exact}%，约为上月的 ${scale} 倍`;
}

/** 数字缩写：5503 → 5.5K，1000000 → 1M（整数不带 .0） */
export function formatCount(value?: number | null): string {
  if (value === null || value === undefined) return "";
  const trim = (n: number) => n.toFixed(1).replace(/\.0$/, "");
  if (value >= 1_000_000) return `${trim(value / 1_000_000)}M`;
  if (value >= 1_000) return `${trim(value / 1_000)}K`;
  return String(value);
}

/**
 * 完整数字（千分位）：19222 → 19,222。
 *
 * 指标卡不缩写：19.2K 看不出量级细节，而流量类数字（月访问、渠道访问量）
 * 本来就是读者要核对的原始值，K 只是把信息抹掉了一层。
 */
export function formatNum(value?: number | null): string {
  if (value === null || value === undefined || !Number.isFinite(value))
    return "";
  return Math.round(value).toLocaleString("en-US");
}
