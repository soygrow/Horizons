/**
 * 榜单检索栏（搜索框 / chips / 条件下拉）的唯一样式真源。
 *
 * 五个榜单的检索栏被 Astro 组件与 scripts/*-filter.ts 同时使用：脚本要在点击后
 * 重绘 chips 的激活态，类名各写一份的话点一下就会把样式打回旧版。
 * 所以字符串只在这里定义，组件与脚本都 import —— 同 lib/table-styles.ts 的思路。
 *
 * 版式约定：搜索行（max-w-xl）→ chips 组（最多两行）→ 条件下拉行 + 重置筛选。
 */

/** 整块检索区：搜索行 → chips 组 → 下拉行，纵向间距统一 1rem；上边距由所在栅格/页面给 */
export const FILTER_BAR = "space-y-4";

/** 搜索行：搜索框 + 行尾的「重置筛选」 */
export const SEARCH_ROW = "flex flex-wrap items-center gap-3";

/** 搜索框宽度：五榜统一 max-w-xl（576px），与下面的下拉行视觉等重 */
export const SEARCH_BOX = "min-w-0 max-w-xl flex-1";

/** chips 组：窄屏压成单行横滚，桌面换行 */
export const CHIP_ROW =
  "no-scrollbar -mx-4 flex items-center gap-1.5 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0";

/** 组标题：窄屏吸附在左侧，桌面与 chips 同行 */
export const CHIP_GROUP_LABEL =
  "sticky left-0 shrink-0 bg-canvas pr-1 text-xs font-medium text-ink-muted sm:mr-1 sm:bg-transparent";

/** chip 三段式：基类 / 选中 / 未选中。脚本重绘必须用 chipClass，不要自己拼 */
export const CHIP_BASE = "shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] leading-5 transition";
export const CHIP_ON = "bg-primary text-white";
export const CHIP_OFF = "border border-border bg-surface text-ink-secondary hover:text-ink";
export const chipClass = (active: boolean): string =>
  `${CHIP_BASE} ${active ? CHIP_ON : CHIP_OFF}`;

/** 条件下拉行 */
export const SELECTS_ROW = "flex flex-wrap items-center gap-x-6 gap-y-3";
export const FIELD = "flex flex-col gap-1 text-xs text-ink-muted md:flex-row md:items-center md:gap-2";
export const FIELD_LABEL = "shrink-0 whitespace-nowrap font-medium";
export const SELECT =
  "min-w-[5.5rem] rounded-lg border border-border bg-surface px-2.5 py-1 text-[13px] leading-5 text-ink-secondary transition hover:text-ink focus:border-primary focus:outline-none";

/** 已生效的下拉：脚本按这对类名切换，与 SELECT 里的 border-border / text-ink-secondary 成对 */
export const SELECT_ON_BORDER = "border-primary/60";
export const SELECT_ON_TEXT = "text-ink";

/** 「重置筛选」：默认 hidden，有筛选条件时由页面脚本显示 */
export const RESET_BTN = "ml-auto text-xs text-ink-muted transition hover:text-ink";

/** 排序 chip 行：与筛选 chip 同形，靠位置（右侧）区分语义 */
export const SORT_ROW = "flex flex-wrap items-center gap-1";
