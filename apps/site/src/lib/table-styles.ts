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

/**
 * 列多、列窄的榜单（模型榜 11 列）用紧凑间距：gap-x-3 的 12px 在十处间距上
 * 共吃掉 120px，收到 8px 就是省出 40px —— 够简介列多显示一行字。
 *
 * 不能直接在行上叠 gap-x-2 去覆盖：两个 utility 同属性、同优先级，
 * 谁生效取决于 Tailwind 的输出顺序，不是类名写在后面的那个。
 * 所以宁可在这里多一份壳，也不要靠覆盖。
 */
const ROW_BASE_TIGHT =
  "items-center gap-x-2 gap-y-1 border-b border-border px-4 py-3 transition hover:bg-surface-2/60 sm:px-5";

/** 模型榜桌面行：与 TABLE_ROW 同外衣，列间距收一档 */
export const TABLE_ROW_TIGHT = `group grid ${ROW_BASE_TIGHT} last:border-b-0`;

/** 收入榜桌面行：移动端换成卡片行，所以显隐交给 md 断点 */
export const TABLE_ROW_DESKTOP = `group hidden md:grid ${ROW_BASE} last:border-b-0`;

/** 收入榜移动卡片行：与桌面行同一件外衣（同padding、同分隔线、同 hover） */
export const TABLE_ROW_MOBILE = `group flex ${ROW_BASE} last:border-b-0 md:hidden`;

/** 行与表头共用的壳，不含 display（表头同理） */
const HEAD_BASE =
  "items-center gap-3 border-b border-border bg-surface-2/60 px-4 py-2.5 text-[11px] font-medium tracking-wide text-ink-muted sm:px-5";

/** 桌面表头：浅灰底 + 11px 灰字，五个榜单同一件外衣 */
export const TABLE_HEAD = `grid ${HEAD_BASE}`;

/** 模型榜表头：列间距与 TABLE_ROW_TIGHT 配对，缺一不可 */
export const TABLE_HEAD_TIGHT = `grid items-center gap-2 border-b border-border bg-surface-2/60 px-4 py-2.5 text-[11px] font-medium tracking-wide text-ink-muted sm:px-5`;

/** 首页板块表头：小屏行是紧凑布局，表头从 lg 起才出现 */
export const TABLE_HEAD_LG = `hidden lg:grid ${HEAD_BASE}`;

/** 收入榜表头：移动端整块隐藏（改为卡片行），所以只从 md 起显示 */
export const TABLE_HEAD_DESKTOP = `hidden md:grid ${HEAD_BASE}`;

/** 表头列对齐：与行里同名常量必须成对使用 */
export const HEAD_LEFT = "text-left";
export const HEAD_RIGHT = "text-right";
export const HEAD_CENTER = "text-center";

/** 单元格：文本（单行） */
export const CELL_TEXT = "min-w-0 truncate text-[13px] text-ink-secondary";
/** 单元格：描述 —— 最多两行，两行封顶才能让同一列的行高一致 */
export const CELL_TEXT_2 =
  "min-w-0 text-[13px] leading-snug text-ink-secondary line-clamp-2";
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

/**
 * 标签：单行、超宽省略，宽度跟着文字走。
 *
 * 之前撑满栅格单元是为了让一列标签等宽成矩阵，但「效率」「AI 对话」这种两个字的标签
 * 被拉到 100px 以上，反而像空输入框；现在只保留高度一致（h-5），宽度随内容。
 */
export const CHIP =
  "inline-flex h-5 max-w-full items-center rounded-md border border-border bg-surface-2 px-1.5 text-[11px] leading-none text-ink-secondary";

/**
 * 标签托盘：随内容换行，整组在列内水平居中（表头「分类」也是居中的）。
 *
 * 高度只给下限 2.75rem，不写死、不 overflow-hidden：1–2 行时行高和以前一致
 * （20+4+20 = 44px），3 个分类折成 3 行时托盘长到 68px。原来锁死 h-[2.75rem]
 * 又加了溢出隐藏，第 3 个标签会被切掉下半截（「数据分析」只剩一条边）。
 *
 * 纵向用 content-center 而不是 content-start：1 行标签时贴顶会顶在单元格上沿，
 * 和左边垂直居中的描述文字不对齐。
 */
export const CHIP_TRAY = "flex min-h-[2.75rem] flex-wrap content-center justify-center gap-1";

/** 图表列：居中，两侧留白相等，和前后的数值列不会一边贴一边远 */
export const CHART_CELL = "flex items-center justify-center";

/** 表格上方的计数文案（「共 N 项 · 第 P/T 页」） */
export const TABLE_META = "text-[13px] text-ink-muted";

/** 空状态：五个榜单同一套写法（需要脚本切换的，由调用方自己再叠 hidden） */
export const TABLE_EMPTY = "px-6 py-16 text-center";
export const TABLE_EMPTY_TITLE = "text-sm font-medium text-ink";
export const TABLE_EMPTY_HINT = "mx-auto mt-2 max-w-sm text-xs leading-relaxed text-ink-muted";