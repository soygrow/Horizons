/**
 * 榜单表格的唯一样式真源。
 *
 * 五个榜单（工具 / GitHub / 趋势词 / 模型 / 收入）的行是构建期预渲染的 HTML 字符串，
 * 表头是 Astro 组件，两边的类名没法靠组件复用统一 —— 之前就因此长出了三套表头
 * （有灰底加粗的、无底的、12px 的）和两种圆角。
 *
 * 所以这里只放「字符串常量」，行模板（lib/row-html.ts）、表头组件、页面容器都引用同一份。
 *
 * 列宽模板仍然各自定义（列数不同），但结构必须一一对应：
 *   名次左对齐 · 文本左对齐 · 数值右对齐 · 图表列左对齐 · 标签列左对齐。
 * 数值右对齐是这张表「看起来专业」的关键：位数不同时左对齐/居中都读不出量级。
 */

/** 行与表头共用的壳，不含 display —— 收入榜要在桌面/移动两段各自组合 */
const ROW_BASE =
  "items-center gap-x-3 gap-y-1 border-b border-border px-4 py-3 transition hover:bg-surface-2/60 sm:px-5";

/** 桌面表格行：所有榜单的默认行 */
export const TABLE_ROW = `group grid ${ROW_BASE} last:border-b-0`;

/** 收入榜桌面行：移动端换成卡片行，所以显隐交给 md 断点 */
export const TABLE_ROW_DESKTOP = `group hidden md:grid ${ROW_BASE} last:border-b-0`;

/** 收入榜移动卡片行：与桌面行同一件外衣（同padding、同分隔线、同 hover） */
export const TABLE_ROW_MOBILE = `group flex ${ROW_BASE} last:border-b-0 md:hidden`;

/** 行与表头共用的壳，不含 display（表头同理） */
const HEAD_BASE =
  "items-center gap-3 border-b border-border bg-surface-2/60 px-4 py-2.5 text-[11px] font-medium tracking-wide text-ink-muted sm:px-5";

/** 桌面表头：浅灰底 + 11px 灰字，五个榜单同一件外衣 */
export const TABLE_HEAD = `grid ${HEAD_BASE}`;

/** 收入榜表头：移动端整块隐藏（改为卡片行），所以只从 md 起显示 */
export const TABLE_HEAD_DESKTOP = `hidden md:grid ${HEAD_BASE}`;

/** 表头列对齐：与行里同名常量必须成对使用 */
export const HEAD_LEFT = "text-left";
export const HEAD_RIGHT = "text-right";
export const HEAD_CENTER = "text-center";

/** 单元格：文本 */
export const CELL_TEXT = "min-w-0 truncate text-[13px] text-ink-secondary";
/** 单元格：数值（右对齐 + 等宽数字，位数才能纵向对齐） */
export const CELL_NUM = "text-right text-[13px] tabular-nums text-ink-secondary";
/** 单元格：主指标（收入信号 / 综合得分这类一眼要读的） */
export const CELL_STRONG = "text-right text-[13px] font-semibold tabular-nums text-ink";
/** 单元格：日期 */
export const CELL_DATE = "whitespace-nowrap text-right text-[13px] tabular-nums text-ink-secondary";

/** 名次：左对齐、等宽数字；前三名加深，其余淡出 */
export const RANK = "text-left text-[13px] font-semibold tabular-nums text-ink-muted";
export const RANK_TOP = "text-left text-[13px] font-semibold tabular-nums text-ink";

/** 涨跌色：全站只有这两个，不要再各写 text-emerald-500 / text-rose-400 */
export const TONE_UP = "text-accent";
export const TONE_DOWN = "text-danger";
export const TONE_FLAT = "text-ink-muted";

/** 标签：单行、不换行、最多 1 个 + 「+N」，否则一列标签会把整行撑高一倍 */
export const CHIP =
  "inline-flex h-5 min-w-0 items-center whitespace-nowrap rounded-md border border-border bg-surface-2 px-1.5 text-[11px] leading-none text-ink-secondary";

/** 图表列：靠列首对齐，比居中更容易和上一行形成竖线 */
export const CHART_CELL = "flex items-center justify-start";

/** 表格上方的计数文案（「共 N 项 · 第 P/T 页」） */
export const TABLE_META = "text-[13px] text-ink-muted";

/** 空状态：五个榜单同一套写法（需要脚本切换的，由调用方自己再叠 hidden） */
export const TABLE_EMPTY = "px-6 py-16 text-center";
export const TABLE_EMPTY_TITLE = "text-sm font-medium text-ink";
export const TABLE_EMPTY_HINT = "mx-auto mt-2 max-w-sm text-xs leading-relaxed text-ink-muted";