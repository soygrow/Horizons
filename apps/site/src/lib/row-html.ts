/**
 * 列表行 HTML 模板（唯一真源）
 *
 * 构建期由 scripts/build/artifacts.ts 预渲染每行 HTML，写入 index.json 的 `h` 字段：
 *  - 首屏 Astro 直接 set:html 输出，零 JS、不闪屏；
 *  - 客户端筛选/搜索只做「过滤 + 拼接 h」，不存在第二套模板，杜绝新旧不一致；
 *  - 类名位于 apps/site 内，Tailwind 可正常扫描。
 */
import { dayDiff, dayOf } from "./day";
import { categoryLabel } from "./labels";
import {
  formatCount,
  formatDate,
  formatDateShort,
  formatMom,
  momDetailHint,
  isLaunchPlausible,
} from "./format";
import { gradeTone, priceText, priceTone } from "./model-score";
import { formatRate } from "./repo";
import { vendorIconUrl } from "./vendor-logos";
import { GRID_GROWTH, GRID_SCALE } from "./revenue-labels";
import {
  CELL_DATE,
  CELL_NUM,
  CELL_STRONG,
  CELL_TEXT_2,
  CHART_CELL,
  CHIP,
  CHIP_TRAY,
  RANK,
  RANK_TOP,
  TABLE_ROW,
  TABLE_ROW_DESKTOP,
  TABLE_ROW_MOBILE,
  TABLE_ROW_TIGHT,
  TONE_DOWN,
  TONE_FLAT,
  TONE_UP,
} from "./table-styles";
import type { ModelRow, RepoRow, RevenueRow, ToolRow, TrendRow } from "./types";

/** 排名占位符：筛选后序号会变，由渲染方调用 fillRank 填入 */
export const RANK_TOKEN = "%R%";

/* 不补零：补零只是为了窄列里对齐，而列宽固定 + 等宽数字已经解决了对齐，
   补零反而让「01」看起来像编号而不是名次（其余四个榜也都不补）。 */
export const fillRank = (html: string, n: number) =>
  html.replace(RANK_TOKEN, String(n));

const esc = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/*
 * 列宽模板（各榜列数不同，但第一列统一 2.5rem，数值列统一收窄到能放下最长值）。
 * 表头从 ToolListHead / RepoListHead / TrendListHead / ModelListHead 里 import，不许各写一份。
 */
/** 名次 · 名称 · 描述 · 趋势 · 分类 · 访问量 · 环比 · 自然搜索 · 全球排名 · 上线 */
export const TOOL_GRID =
  "grid-cols-[2.5rem_10rem_minmax(0,1fr)_5rem_9.5rem_4rem_4.5rem_4.25rem_4.5rem_4.5rem]";

/**
 * 名次 · 项目 · 得分 · 星标趋势 · 星标 · 周均增速 · 语言 · 标签 · 最后提交 · 许可
 *
 * 「最后提交」从 4.25rem 放到 5.25rem：这一列现在显示完整日期 YYYY-MM-DD
 * （10 个等宽字符约 66px），4.25rem 的 68px 没有余量，换个字体就会挤。
 * 许可列同步从 5.25rem 收到 4.75rem（最长 "Apache-2.0" 只要约 65px）。
 */
export const REPO_GRID =
  "grid-cols-[2.5rem_minmax(0,2.2fr)_4.75rem_5.75rem_3.75rem_4.25rem_5.25rem_9rem_5.25rem_4.75rem]";

/** 首页 GitHub 榜单行：必须与 pages/index.astro 传入 BoardSection 的列头一致 */
export const REPO_HOME_GRID =
  "grid-cols-[1.75rem_minmax(0,1fr)_4.25rem] lg:grid-cols-[2.25rem_minmax(0,1fr)_6rem_9rem_7rem_4.5rem_4rem_5.5rem]";

/**
 * 首页工具榜：窄屏 2 列（名次/工具），lg 起 9 列，列序与工具榜列表页一致。
 * 表头从 lg 才显示，所以这里只描述 lg 的列宽。
 *
 * 热度、采集日期两列已下线：热度多数站是 0（没算过，不是没热度）；采集日期
 * 在首页没有决策价值（读者看榜不是看数据新旧）。省下的宽度全部给描述列，
 * 描述从 2 行放到 3 行、字号收到 13px，一眼能读完一整句简介。
 */
export const TOOL_HOME_GRID =
  "lg:grid-cols-[2.5rem_9.5rem_minmax(0,2.2fr)_4.25rem_7.5rem_4.25rem_4rem_4.25rem_4.25rem]";

/**
 * 首页趋势词榜：名次 · 关键词与理由 · 类别 · 增长（近 7 天）· 综合得分
 *
 * 「可能的机会」列与列表页同步下线（方向标签同质化，详见 TREND_GRID 注释），
 * 空出的 9rem 全给描述列 —— 首页这块是窄栏，理由占的那一格本来就是最挤的。
 */
export const TREND_HOME_GRID =
  "lg:grid-cols-[2rem_minmax(0,1fr)_8.5rem_8.5rem_5rem]";

/**
 * 首页收入榜：名次 · 图标 · 工具 · 描述 · 收入信号 · 月访问 · 近 3 个月收入信号 · 收款
 * 窄屏 4 列（名次/图标/工具/信号），lg 起 8 列（表头里图标那一格留空）。
 *
 * 工具名给固定 9.5rem（和工具榜同宽）：用 fr 时这一列会跟着容器一起撑开，
 * 而名字普遍只有 6~10 个字符，右边就空出一大片，看着像两列之间没对齐。
 * 省下来的宽度给描述列（2.2fr），它才是真正需要空间的。
 */
export const REVENUE_HOME_GRID =
  "lg:grid-cols-[2rem_2.5rem_9.5rem_minmax(0,2.2fr)_4.5rem_4.5rem_7.5rem_7rem]";

/**
 * 首页模型榜：名次 · 厂商 logo · 模型 · 描述 · 模态 · 上下文 · 输入 · 输出 · 性价比 · 得分
 * 窄屏 4 列（名次/logo/模型/得分），lg 起 10 列（表头里 logo 那一格留空）。
 *
 * 模型名同样给固定 10rem，理由和收入榜一致：用 fr 时这一列会跟着容器一起变宽，
 * 而模型名普遍只有 12~16 个字符，右边空出来的距离看着就像模型和描述之间断了层。
 *
 * 右侧六个数值列按「最长的那个值」定宽，不留 4.5rem 这种整档的富余：
 * 上下文最长 1.1M（约 30px）、输出价最长 $10.00（约 44px）、性价比两位数字、
 * 得分 93.2 加徽章。窄了会挤，宽了就是列与列之间一片空白 —— 描述才是要空间的那个。
 */
export const MODEL_HOME_GRID =
  "lg:grid-cols-[2rem_2.5rem_10rem_minmax(0,2.6fr)_3.5rem_3.25rem_3.25rem_3.25rem_3rem_3.5rem]";

/**
 * 名次 · 关键词 · 类别 · 状态 · 增长 · 可信度 · 为什么 · 得分 · 更新
 *
 * 「可能的机会」列已删除：方向标签是按机会类型聚合出来的，同一批词翻下来
 * 反复就是那两三个词（信息差 / 工具站 / 内容站），900px 的表宽换来的信息量
 * 接近于零。方向仍留在详情页，那里有完整的机会、证据与切入建议。
 *
 * 腾出的 8.5rem 全部给了「为什么值得关注」：它是这张表里唯一长度不定、
 * 又真正影响判断的列。关键词列从 1.9fr 收到 1.8fr，让出的一点宽度也给了它
 * （截断时 hover 有 title 兜底），两列从 1.9 : 1.7 变成 1.8 : 3.4，
 * 1220px 容器下描述从约 180px 涨到约 350px，两行足够放下完整一句结论。
 */
export const TREND_GRID =
  "grid-cols-[2.5rem_minmax(0,1.8fr)_6rem_6.25rem_6.5rem_4.25rem_minmax(0,3.4fr)_4.75rem_4.25rem]";

/**
 * 名次 · 模型 · 简介 · 模态/类型 · 发布日期 · 上下文 · 最大输出 · 输入 · 输出 · 缓存 · 性价比 · 得分
 *
 * 四条定宽规则，和首页模型榜同一套逻辑：
 * 1. 模型列固定 13.5rem —— 副行只剩厂商名（授权和日期已去掉），字号又是 12px，
 *    所以 216px 就够放最长的模型名加图标，不用 fr 跟着容器一起变宽。
 * 2. 简介列吃剩余宽度（1fr），简介是唯一真正需要横向空间的列。
 * 3. 数值列按「该列最长的值」定宽（上下文 1.1M、输出价 $10.00、得分 93.2 加徽章），
 *    按整档给宽度只会把余量摊成列与列之间的空白。
 * 4. 模态/类型改成上下两行，宽度从 6.5rem 收到 5rem —— 两行比并排窄了 24px。
 * 5. 发布日期给 5rem：YYYY-MM-DD 是 10 位等宽字符（约 65px），80px 正好放下。
 *
 * 列间距另走 TABLE_ROW_TIGHT（8px），十一处间距再省 48px，一并给简介。
 */
export const MODEL_GRID =
  "grid-cols-[2.5rem_13.5rem_minmax(0,1fr)_5rem_5rem_3.25rem_3.25rem_3.25rem_3.25rem_3.25rem_3.25rem_3.5rem]";

const ICON_PALETTE = [
  "bg-indigo-500/20 text-indigo-300",
  "bg-violet-500/20 text-violet-300",
  "bg-sky-500/20 text-sky-300",
  "bg-emerald-500/20 text-emerald-300",
  "bg-rose-500/20 text-rose-300",
  "bg-amber-500/20 text-amber-300",
];

function hash(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h;
}

/** 工具图标：DuckDuckGo favicon，失败降级为首字母方块（与 ToolIcon.tsx 一致） */
export function iconHtml(
  domain: string,
  name: string,
  size: "md" | "lg" = "md",
): string {
  const cls = size === "lg" ? "h-14 w-14 text-xl" : "h-9 w-9 text-[13px]";
  const px = size === "lg" ? 56 : 36;
  const initial = esc((name || domain).charAt(0).toUpperCase());
  const color = ICON_PALETTE[hash(domain) % ICON_PALETTE.length];
  return (
    `<span class="relative inline-flex ${cls} shrink-0">` +
    /*
     * 首字母方块是垫在最底下的，不是「图片失败后才出现」的备选。
     *
     * 原来的写法把兜底交给 onerror，问题有三个：lazy 图片还没加载时是空白格、
     * DuckDuckGo 在大陆不可达时连接要挂几十秒才触发 error、浏览器缓存了失败
     * 状态时 onerror 可能直接不执行 —— 读者看到的就是「有的站没有 logo」。
     *
     * 现在首字母永远在，图片只负责盖在上面（加载成功才淡入），
     * 因此任何网络状况下都不会出现没有任何内容的方框。
     */
    `<span class="${cls} flex items-center justify-center rounded-lg font-semibold ${color}">${initial}</span>` +
    `<img src="/api/icon/${esc(domain)}" alt="${esc(name)} icon" ` +
    `width="${px}" height="${px}" loading="lazy" decoding="async" ` +
    `class="absolute inset-0 ${cls} rounded-lg border border-border bg-surface object-contain p-1 opacity-0 transition-opacity duration-200" ` +
    `onload="this.style.opacity='1'" onerror="this.remove()">` +
    `</span>`
  );
}

/** 厂商 logo 方块：单色 SVG 用 CSS mask 取色，随主题/悬停变色；未收录时退回首字母 */
export function vendorLogoChip(
  provider: string,
  size: "sm" | "md" | "lg" = "md",
): string {
  const src = vendorIconUrl(provider);
  const box =
    size === "lg"
      ? "h-12 w-12 rounded-xl"
      : size === "sm"
        ? "h-7 w-7"
        : "h-8 w-8 rounded-lg";
  const icon =
    size === "lg" ? "h-7 w-7" : size === "sm" ? "h-4 w-4" : "h-[18px] w-[18px]";
  if (!src) {
    const color = ICON_PALETTE[hash(provider) % ICON_PALETTE.length];
    const fs =
      size === "lg" ? "text-lg" : size === "sm" ? "text-[11px]" : "text-[13px]";
    return `<span class="flex ${box} shrink-0 items-center justify-center border border-border font-semibold ${fs} ${color}">${esc(provider.charAt(0))}</span>`;
  }
  const style =
    `-webkit-mask-image:url(${src});-webkit-mask-size:contain;-webkit-mask-position:center;-webkit-mask-repeat:no-repeat;` +
    `mask-image:url(${src});mask-size:contain;mask-position:center;mask-repeat:no-repeat`;
  return (
    `<span class="flex ${box} shrink-0 items-center justify-center border border-border bg-surface-2 text-ink-secondary transition group-hover:border-primary/30 group-hover:text-primary">` +
    `<span class="${icon} bg-current" style="${style}"></span>` +
    `</span>`
  );
}

/** sparkline：points 为 0-100 整数，算法与 Sparkline.astro 一致 */
export function sparklineSvg(
  points: number[] | null,
  width = 72,
  height = 26,
): string {
  const mid = height / 2;
  if (!points || points.length < 2) {
    /* 无采样点时画一条淡基线，而不是虚线：
       一列全是虚线看起来像「组件坏了」，淡基线读作「还没有曲线」。
       opacity 太低（0.18）在白底上几乎看不见，整列会读成渲染失败，因此提到 0.35。 */
    return (
      `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" class="text-ink-muted" aria-label="趋势待积累">` +
      `<line x1="0" y1="${mid}" x2="${width}" y2="${mid}" stroke="currentColor" stroke-width="1" opacity="0.35" />` +
      `</svg>`
    );
  }

  const step = width / (points.length - 1);
  // points 是 0-100 整数，绘制前归一化到 0-1（与 Sparkline.astro 的 p / 100 一致）
  const coords = points.map((p, i) => ({
    x: i * step,
    y: height - (p / 100) * (height - 4) - 2,
  }));
  let d = `M${coords[0].x.toFixed(1)},${coords[0].y.toFixed(1)}`;
  for (let i = 1; i < coords.length - 1; i++) {
    const xc = (coords[i].x + coords[i + 1].x) / 2;
    const yc = (coords[i].y + coords[i + 1].y) / 2;
    d += ` Q${coords[i].x.toFixed(1)},${coords[i].y.toFixed(1)} ${xc.toFixed(1)},${yc.toFixed(1)}`;
  }
  const last = coords[coords.length - 1];
  d += ` L${last.x.toFixed(1)},${last.y.toFixed(1)}`;

  return (
    `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" class="text-accent" aria-label="流量趋势">` +
    `<path d="${d} L${width},${height} L0,${height} Z" fill="currentColor" opacity="0.12" />` +
    `<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" />` +
    `<circle cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="2" fill="currentColor" />` +
    `</svg>`
  );
}

/**
 * 标签列：最多 3 个，换行成最多两行，其余收进「+N」，完整清单挂在 title 上。
 *
 * 标签宽度跟着文字走（不再等宽网格），整组在列内居中，与居中的表头对齐；
 * 托盘高度锁死两行，所以「只有 1 个标签」和「有 3 个标签」的行一样高。
 */
export function chipCell(labels: string[], max = 3): string {
  const list = labels.filter((l) => !!l);
  if (list.length === 0) return `<span class="text-[11px] text-ink-muted">—</span>`;
  const shown = list.slice(0, Math.max(1, max));
  const rest = list.length - shown.length;
  const chip = (inner: string, extra = "") => `<span class="${CHIP}${extra}">${inner}</span>`;

  return (
    `<div class="${CHIP_TRAY}" title="${esc(list.join(" · "))}">` +
    shown
      .map((l) => chip(`<span class="truncate">${esc(l)}</span>`))
      .join("") +
    (rest > 0 ? chip(`+${rest}`, " tabular-nums text-ink-muted") : "") +
    `</div>`
  );
}

/* ------------------------------ AI 工具榜行 ------------------------------ */

export function toolRowHtml(t: Omit<ToolRow, "h">): string {
  const momCls = t.mom === null ? TONE_FLAT : t.mom >= 0 ? TONE_UP : TONE_DOWN;
  const momText = formatMom(t.mom);
  const momHint =
    t.mom === null ? "上月无数据，无法计算环比" : momDetailHint(t.mom);
  const momTitle = momHint ? ` title="${esc(momHint)}"` : "";
  // 这一格是 SimilarWeb 全球排名（越小越强）；只给数字，靠列标题与 title 说明口径
  const rankTitle =
    t.grank === null
      ? ` title="未采集到全球排名"`
      : ` title="SimilarWeb 全球排名"`;
  const rankText = t.grank === null ? "—" : formatCount(t.grank);
  /*
   * 上线时间口径：产品可访问的时间，不是域名注册，也不是首次被存档/被发现。
   * 早于 2017 的值视为域名前史（停放页、旧项目），不当作上线时间展示。
   *
   * 按月推出来的值（"2026-09"）在列表里就显示 2026-09：补成 09-01 会让读者
   * 以为那天上线，而证据只能支撑到「那个月」。
   */
  const launchKnown = isLaunchPlausible(t.launchedAt);
  const launchTitle = !t.launchedAt
    ? ` title="未采集到上线时间"`
    : !launchKnown
      ? ` title="该域名在更早年份已有存档（多为停放页或其他项目），无法确定产品上线时间"`
      : t.launchPrecision === "month"
        ? ` title="按最早有流量/注册的月份推定，只精确到月，不是官方公布的上线日期"`
        : t.launchedEstimated
          ? ` title="上线时间由现有数据推定，不是官方公布日期"`
          : "";
  const launchText = !launchKnown
    ? "—"
    : t.launchPrecision === "month"
      ? (t.launchedAt ?? "").slice(0, 7)
      : formatDateShort(t.launchedAt);

  /* 观察区已取消：榜上条目一律显示真实名次，不再有「待验证」占位 */
  const rankCell = `<span class="${RANK}">${RANK_TOKEN}</span>`;

  return (
    `<a href="/tools/${esc(t.domain)}" target="_blank" rel="noopener noreferrer" ` +
    `class="${TABLE_ROW} ${TOOL_GRID}">` +
    rankCell +
    `<div class="flex min-w-0 items-center justify-start gap-2.5">` +
    iconHtml(t.domain, t.name) +
    `<div class="min-w-0">` +
    `<div class="flex items-center gap-1.5"><h3 class="truncate text-sm font-semibold text-ink group-hover:text-primary">${esc(t.name)}</h3></div>` +
    `<p class="mt-0.5 truncate text-xs text-ink-muted">${esc(t.domain)}</p>` +
    `</div></div>` +
    `<p class="${CELL_TEXT_2}" title="${esc(t.desc)}">${esc(t.desc)}</p>` +
    `<div class="${CHART_CELL}">${sparklineSvg(t.spark, 72, 24)}</div>` +
    chipCell(t.cats.map((c) => categoryLabel(c))) +
    `<span class="${CELL_NUM}">${t.visits !== null ? formatCount(t.visits) : "—"}</span>` +
    `<span${momTitle} class="${CELL_NUM} ${momCls}">${momText}</span>` +
    `<span class="${CELL_NUM}">${t.organic !== null ? formatCount(t.organic) : "—"}</span>` +
    `<span${rankTitle} class="${CELL_NUM}">${rankText}</span>` +
    `<span${launchTitle} class="${CELL_DATE}">${launchText}${
      launchKnown && t.launchedEstimated
        ? `<span class="ml-0.5 text-ink-muted">*</span>`
        : ""
    }</span>` +
    `</a>`
  );
}

/* ------------------------------ GitHub 榜行 ------------------------------ */

/* 等级色走 token（success / primary / warning），不用固定的 emerald-500：
   原始色号在深色主题下不跟随，会出现「比背景还暗」的徽标。 */
const GRADE_TONE: Record<string, string> = {
  S: "border-success/40 bg-success/10 text-success",
  A: "border-primary/40 bg-primary/10 text-primary",
  B: "border-warning/40 bg-warning/10 text-warning",
  C: "border-border bg-surface-2 text-ink-muted",
};

export function repoRowHtml(r: Omit<RepoRow, "h">): string {
  const diffCls =
    r.diff === "低"
      ? "border-success/30 bg-success/10 text-success"
      : r.diff === "高"
        ? "border-warning/30 bg-warning/10 text-warning"
        : "border-border bg-surface-2 text-ink-secondary";

  // 列口径：周均新增星标；上线不足一周的项目回落到日均，并带上单位免得读成百分比
  const rate =
    r.w !== null
      ? { v: r.w, unit: "周" }
      : r.d !== null
        ? { v: r.d, unit: "天" }
        : null;
  const g30Cls = rate === null ? TONE_FLAT : rate.v >= 0 ? TONE_UP : TONE_DOWN;
  const g30Text =
    rate === null
      ? "—"
      : `${rate.v > 0 ? "+" : ""}${formatRate(rate.v)}/${rate.unit}`;

  /*
   * 「最后提交」显示具体日期，不显示「N 天前」。
   *
   * 两个原因：相对天数在构建期算死，静态页不重建就一直停在那个数字上；
   * 而且「3 天前」读起来像在说数据很新，实际只表示仓库自己最后一次 push
   * 距今多久，与我们的采集时间无关 —— 采集停了半个月，这一列反而会
   * 一路涨成「17 天前」，读者分不清是仓库不活跃还是我们没更新。
   * 具体日期两个坑都不踩，也和详情页「最近提交」的写法一致。
   */
  const pushedText = formatDate(r.updatedAt);

  const licenseCls = r.license
    ? r.permissive
      ? "text-success"
      : "text-warning"
    : "text-ink-muted";

  const scoreBar = Math.min(100, Math.max(4, r.score));

  /* 只在两端打标：已是成品（≤3）提醒照抄没意义，可塑性强（≥8）提示能做出别的东西。
     中间段不打标，避免列表被标签淹没。 */
  const dvTag =
    r.dv === null
      ? ""
      : r.dv <= 3
        ? `<span class="shrink-0 rounded-full border border-danger/30 bg-danger/10 px-1.5 py-0.5 text-[10px] text-danger" title="它自己已经是完成度很高的成品，照抄只能做出一模一样的东西">已是成品</span>`
        : r.dv >= 8
          ? `<span class="shrink-0 rounded-full border border-success/30 bg-success/10 px-1.5 py-0.5 text-[10px] text-success" title="它是原材料，可以嵌进完全不同的产品里">可塑性强</span>`
          : "";

  return (
    `<a href="/github/${esc(r.owner)}/${esc(r.repo)}" target="_blank" rel="noopener noreferrer" ` +
    `class="${TABLE_ROW} ${REPO_GRID}">` +
    `<span class="${RANK}">${RANK_TOKEN}</span>` +
    `<div class="flex min-w-0 items-center gap-2.5">` +
    (r.avatar
      ? `<img src="${esc(r.avatar)}" alt="" loading="lazy" decoding="async" class="h-7 w-7 shrink-0 rounded-md border border-border bg-surface-2 object-cover" />`
      : `<span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface-2 text-[10px] font-semibold text-ink-muted">${esc((r.owner || "?").charAt(0).toUpperCase())}</span>`) +
    `<div class="min-w-0">` +
    `<div class="flex items-center gap-2">` +
    `<h3 class="truncate text-sm font-semibold text-ink group-hover:text-primary">${esc(r.fullName)}</h3>` +
    dvTag +
    `<span class="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] ${diffCls}">${esc(r.diff)}</span>` +
    `</div>` +
    `<p class="mt-0.5 line-clamp-2 text-xs leading-snug text-ink-secondary" title="${esc(r.intro)}">${esc(r.intro)}</p>` +
    `</div></div>` +
    `<div class="text-right">` +
    `<div class="flex items-baseline justify-end gap-1">` +
    `<span class="text-sm font-bold tabular-nums text-ink">${r.score.toFixed(1)}</span>` +
    `<span class="rounded border px-1 text-[10px] font-semibold ${GRADE_TONE[r.grade] ?? GRADE_TONE.C}">${esc(r.grade)}</span>` +
    `</div>` +
    `<div class="ml-auto mt-1 h-1 w-14 overflow-hidden rounded-full bg-surface-2">` +
    `<div class="h-full rounded-full bg-primary" style="width:${scoreBar}%"></div>` +
    `</div></div>` +
    // 曲线比列窄一圈（72 在 92 里居中）：紧贴列边会让它和左侧的综合得分挤在一起
    `<div class="${CHART_CELL}">${sparklineSvg(r.spark, 72, 26)}</div>` +
    `<span class="${CELL_NUM}">${formatCount(r.stars)}</span>` +
    `<span class="${CELL_NUM} ${g30Cls}"${rate ? ` title="平均每${rate.unit}新增 ${formatRate(rate.v)} 颗星标（全周期均值）"` : ""}>${g30Text}</span>` +
    `<span class="truncate text-[13px] text-ink-secondary">${r.lang ? esc(r.lang) : "—"}</span>` +
    chipCell(r.cats.map((c) => categoryLabel(c))) +
    `<span class="${CELL_DATE}" title="项目最后一次提交（GitHub push）的日期，不是榜单的更新日期">${pushedText}</span>` +
    `<span class="truncate text-[13px] ${licenseCls}">${r.license ? esc(r.license) : "—"}</span>` +
    `</a>`
  );
}

/* ------------------------------ AI 趋势词行 ------------------------------ */

/**
 * @param t     趋势行
 * @param today 判定 NEW 角标的「今天」（北京时间 YYYY-MM-DD）。
 *              构建期传构建时刻、Worker 每次请求传当天 —— 不传则按当前时间现算，
 *              静态首屏因此会停在构建那天，等下一次构建刷新（每日自动发布会重建）。
 */
export function trendRowHtml(
  t: Omit<TrendRow, "h">,
  today: string = dayOf(new Date().toISOString()),
): string {
  /* 近 3 天上榜打 NEW：与「上新 → 3 天内」筛选同一套窗口，翻榜时也能一眼看到 */
  const boardedDays = dayDiff(t.boardedAt, today);
  const isNew = boardedDays !== null && boardedDays >= 0 && boardedDays <= 2;

  return (
    `<a href="/trends/${esc(t.slug)}" ` +
    `class="${TABLE_ROW} ${TREND_GRID}">` +
    `<span class="${RANK}">${t.rank > 0 ? t.rank : "—"}</span>` +
    `<div class="min-w-0">` +
    `<div class="flex items-center gap-1.5">` +
    `<h3 class="min-w-0 truncate text-sm font-semibold text-ink group-hover:text-primary" title="${esc(t.normalizedName)}">${esc(t.normalizedName)}</h3>` +
    (isNew
      ? `<span class="shrink-0 rounded border border-primary/30 bg-primary/10 px-1 py-px text-[10px] font-medium leading-4 text-primary" title="近 3 天上榜">NEW</span>`
      : "") +
    `</div>` +
    `<p class="mt-0.5 truncate text-xs text-ink-muted"><span class="font-mono">${esc(t.keyword)}</span>` +
    (t.seenDays !== null
      ? `<span class="ml-2">首次发现 ${t.seenDays} 天</span>`
      : "") +
    `</p></div>` +
    `<span class="truncate text-[13px] text-ink-secondary" title="${esc(t.catLabel)}">${esc(t.catLabel)}</span>` +
    `<div class="min-w-0">` +
    `<span title="${esc(t.statusHint)}" class="inline-flex w-fit items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${t.statusCls}">` +
    `<span class="h-1.5 w-1.5 rounded-full ${t.statusDot}"></span>${esc(t.statusLabel)}</span>` +
    `</div>` +
    `<div class="flex flex-col items-center gap-0.5 text-center">` +
    sparklineSvg(t.spark, 80, 20) +
    `<span class="text-[11px] tabular-nums ${t.growthCls}">${esc(t.growthText)}` +
    `<span class="ml-1 text-ink-muted">基线 ${esc(t.baselineText)}</span></span>` +
    `</div>` +
    `<span title="${esc(t.confHint)}" class="inline-flex w-fit items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${t.confCls}">${esc(t.confLabel)}</span>` +
    // min-h 锁两行：描述原先是靠机会列那个 2.75rem 高的标签托盘撑住行高，
    // 现在托盘走了，一行描述与两行描述的行就会一高一矮，纵向读起来像错位。
    `<p class="${CELL_TEXT_2} min-h-[2.25rem]" title="${esc(t.why)}">${esc(t.why)}</p>` +
    `<div class="flex flex-col items-end gap-0.5 text-[11px] tabular-nums">` +
    (t.scored
      ? `<span class="text-sm font-semibold text-ink">${t.overall.toFixed(1)}</span>` +
        `<span class="text-ink-muted">T ${t.tv} · O ${t.op}</span>`
      : `<span class="text-ink-muted" title="采样点不足 14 个，暂不评分">数据不足</span>`) +
    `</div>` +
    `<span class="${CELL_DATE} text-[11px]">${esc(t.updatedShort)}</span>` +
    `</a>`
  );
}

/* ------------------------------ AI 模型榜行 ------------------------------ */

/**
 * @param today 判定 NEW 角标的「今天」（北京时间 YYYY-MM-DD）。
 *              构建期传构建时刻、Worker 每次请求传当天；不传则按当前时间现算，
 *              静态首屏因此会停在构建那天，等下一次构建刷新（每日发布会重建）。
 */
export function modelRowHtml(
  m: Omit<ModelRow, "h">,
  today: string = dayOf(new Date().toISOString()),
): string {
  /* 近 3 天上榜打 NEW：与「上新 → 3 天内」筛选同一套窗口，翻榜时也能一眼看到 */
  const boardedDays = dayDiff(m.boardedAt, today);
  const isNew = boardedDays !== null && boardedDays >= 0 && boardedDays <= 2;
  const openCls = m.open
    ? "border-success/30 bg-success/10 text-success"
    : "border-border bg-surface-2 text-ink-muted";
  const openText = m.open ? "开源" : "闭源";
  const scoreBar = Math.min(100, Math.max(4, m.score));
  const valueBar = Math.min(100, Math.max(4, m.value));
  /*
   * 发布日期：只展示源标注的发布日期，缺失就显示 —。
   * 不拿「首次上榜日」或「采集日」兜底 —— 那是发布流水的口径，
   * 混进来会让读者以为模型是那天发布的。
   */
  const releasedText = formatDateShort(m.releasedAt);
  const releasedTitle = m.releasedAt ? "厂商公布的模型发布日期" : "采集源未标注发布日期";
  return (
    `<a href="/models/${esc(m.slug)}" ` +
    `class="${TABLE_ROW_TIGHT} ${MODEL_GRID}">` +
    `<span class="${m.rank <= 3 ? RANK_TOP : RANK}">${m.rank}</span>` +
    `<div class="flex min-w-0 items-center gap-2.5">` +
    vendorLogoChip(m.provider) +
    `<div class="min-w-0">` +
    `<div class="flex items-center gap-1.5">` +
    `<h3 class="min-w-0 truncate text-sm font-semibold text-ink group-hover:text-primary"${m.desc ? ` title="${esc(m.desc)}"` : ""}>${esc(m.name)}</h3>` +
    (isNew
      ? `<span class="shrink-0 rounded border border-primary/30 bg-primary/10 px-1 py-px text-[10px] font-medium leading-4 text-primary" title="近 3 天上榜">NEW</span>`
      : "") +
    (m.hasFree
      ? `<span title="${esc(m.freeTier ?? "提供免费变体")}" class="shrink-0 rounded border border-success/30 bg-success/10 px-1 py-px text-[10px] leading-4 text-success">免费层</span>`
      : "") +
    `</div>` +
    `<p class="mt-0.5 truncate text-xs text-ink-muted">${esc(m.provider)}</p>` +
    `</div></div>` +
    `<p class="line-clamp-2 min-w-0 text-[12.5px] leading-[1.15rem] text-ink-secondary transition group-hover:text-ink"${m.desc ? ` title="${esc(m.desc)}"` : ""}>${m.desc ? esc(m.desc) : '<span class="text-ink-muted">—</span>'}</p>` +
    `<div class="flex min-w-0 flex-col items-start gap-1">` +
    `<span class="w-full truncate text-[13px] text-ink-secondary">${esc(m.modalityLabel)}</span>` +
    `<span class="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${openCls}">${openText}</span>` +
    `</div>` +
    `<span class="${CELL_DATE}" title="${esc(releasedTitle)}">${releasedText}</span>` +
    `<span class="${CELL_NUM}">${esc(m.contextText)}</span>` +
    `<span class="${CELL_NUM}">${esc(m.maxOutputText)}</span>` +
    `<span class="${CELL_NUM} ${priceTone(m.priceIn)}">${esc(m.priceInText)}</span>` +
    `<span class="${CELL_NUM} ${priceTone(m.priceOut)}">${esc(m.priceOutText)}</span>` +
    `<span class="${CELL_NUM}">${esc(m.priceCached === null ? "—" : m.priceCachedText)}</span>` +
    `<div class="flex flex-col items-end gap-1">` +
    `<span class="text-[13px] font-semibold tabular-nums text-success">${m.value > 0 ? m.value : "—"}</span>` +
    `<div class="h-1 w-12 overflow-hidden rounded-full bg-surface-2">` +
    `<div class="h-full rounded-full bg-success/70" style="width:${m.value > 0 ? valueBar : 0}%"></div>` +
    `</div></div>` +
    `<div class="flex flex-col items-end gap-0.5">` +
    `<div class="flex items-baseline gap-1">` +
    `<span class="text-sm font-bold tabular-nums text-ink">${m.score.toFixed(1)}</span>` +
    `<span class="rounded border px-1 text-[10px] font-semibold ${gradeTone[m.grade]}">${esc(m.grade)}</span>` +
    `</div>` +
    `<div class="h-1 w-14 overflow-hidden rounded-full bg-surface-2">` +
    `<div class="h-full rounded-full bg-primary" style="width:${scoreBar}%"></div>` +
    `</div></div>` +
    `</a>`
  );
}

/* ------------------------------ 收款渠道徽标 ------------------------------ */

/**
 * 收款渠道徽标的唯一实现。
 *
 * 列表行、详情页、后台预览都调这一个函数，不存在第二份判定，
 * 不会出现「列表显示 Stripe、详情显示未识别」。
 *
 * key 为小写去空格的服务商名；cls 必须是完整字面量，Tailwind 才扫得到。
 */
const PAY_BRANDS: Record<string, { label: string; mark: string; cls: string }> = {
  stripe: { label: "Stripe", mark: "S", cls: "bg-[#635BFF] text-white" },
  paddle: { label: "Paddle", mark: "P", cls: "bg-[#FDDD35] text-[#0B0B0B]" },
  lemonsqueezy: { label: "Lemon Squeezy", mark: "L", cls: "bg-[#FFC233] text-[#0B0B0B]" },
  creem: { label: "Creem", mark: "V", cls: "bg-white text-[#0B0B0B] ring-1 ring-black/10" },
  polar: { label: "Polar", mark: "P", cls: "bg-[#0062FF] text-white" },
  gumroad: { label: "Gumroad", mark: "G", cls: "bg-[#FF90E8] text-[#0B0B0B]" },
  paypal: { label: "PayPal", mark: "P", cls: "bg-[#003087] text-white" },
  square: { label: "Square", mark: "S", cls: "bg-[#0B0B0B] text-white" },
  chargebee: { label: "Chargebee", mark: "C", cls: "bg-[#FF7846] text-white" },
  braintree: { label: "Braintree", mark: "B", cls: "bg-[#0B0B0B] text-white" },
  recurly: { label: "Recurly", mark: "R", cls: "bg-[#0E7C66] text-white" },
  fastspring: { label: "FastSpring", mark: "F", cls: "bg-[#0A2540] text-white" },
  appsumo: { label: "AppSumo", mark: "A", cls: "bg-[#1F1F1F] text-white" },
};

const PAY_CHECKOUT_FALLBACK: Record<string, { label: string; tone: string }> = {
  "self-serve": { label: "自助结账", tone: "bg-primary/10 text-primary" },
  "sales-led": { label: "销售成单", tone: "bg-accent/10 text-accent" },
  unknown: { label: "未识别", tone: "bg-surface-2 text-ink-muted" },
};

const CHECKOUT_ICON: Record<string, string> = {
  "sales-led":
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="h-2.5 w-2.5" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9 9 0 0 1-3.8-.9L3 21l1.9-4.6A8.4 8.4 0 1 1 21 11.5Z" /></svg>',
  "self-serve":
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="h-2.5 w-2.5" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="3" /><path d="M2 10h20" /></svg>',
  unknown:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="h-2.5 w-2.5" aria-hidden="true"><path d="M5 12h14" /></svg>',
};

export function payBadgeHtml(
  payment: string[] | null | undefined,
  checkout: string | null | undefined,
  max = 1,
): string {
  const providers = (payment ?? [])
    .filter((p): p is string => typeof p === "string" && p.trim() !== "")
    .slice(0, Math.max(1, max));
  const first = providers[0];
  const brand = first ? PAY_BRANDS[first.toLowerCase().replace(/\s+/g, "")] : undefined;
  const fallback = PAY_CHECKOUT_FALLBACK[checkout ?? "unknown"] ?? PAY_CHECKOUT_FALLBACK.unknown;

  // 什么都没看到时显示短横：绝大多数站的收银台登录后才出现，写「未识别」会落到 80% 的行上
  if (!brand && !first && (checkout ?? "unknown") === "unknown") {
    return '<span class="text-xs text-ink-muted/70" title="未在公开页面检测到收款入口">—</span>';
  }

  const label = brand?.label ?? first ?? fallback.label;
  const markCls = brand?.cls ?? fallback.tone;
  const isSemantic = !brand && !first;
  const mark = isSemantic
    ? (CHECKOUT_ICON[checkout ?? "unknown"] ?? CHECKOUT_ICON.unknown)
    : esc(first ? first.charAt(0).toUpperCase() : "");
  const title = providers.length > 0 ? esc(providers.join(" · ")) : esc(fallback.label);

  return (
    `<span class="inline-flex max-w-full items-center gap-1.5 whitespace-nowrap rounded-full bg-surface-2 py-0.5 pl-1 pr-2.5 text-[11px] text-ink-secondary" title="${title}">` +
    `<span class="flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] text-[10px] font-bold leading-none ${markCls}">${mark}</span>` +
    `<span class="min-w-0 truncate">${esc(label)}</span>` +
    `</span>`
  );
}

/* ------------------------------ 收入榜行 ------------------------------ */

/**
 * 收入榜一行（桌面 + 移动两段），行 HTML 的唯一真源。
 *
 * 首屏由 `set:html` 直出，客户端筛选只拼接这份字符串，不接受第二套模板；
 * board 决定后半段的列，因此同一行的 scale / growth 两个版本分别预渲染。
 *
 * 排名不参与筛选后的重排：收入榜名次就是信号名次，筛选只决定「显示哪些」，
 * 不会让第 300 名变成第 1 名。
 */
export function revenueRowHtml(
  r: Omit<RevenueRow, "h">,
  board: "scale" | "growth",
  basePath = "/revenue",
  query = "",
): string {
  const href = `${basePath}/${esc(r.domain)}${query}`;
  const grid = board === "scale" ? GRID_SCALE : GRID_GROWTH;

  const changeCls = r.change?.startsWith("+") ? TONE_UP : TONE_FLAT;
  const growthCls =
    (r.growthSignal ?? 0) > 0 ? TONE_UP : (r.growthSignal ?? 0) < 0 ? TONE_DOWN : TONE_FLAT;
  const momCls = (r.mom ?? 0) > 0 ? TONE_UP : (r.mom ?? 0) < 0 ? TONE_DOWN : TONE_FLAT;

  /* 付费入口同样只留 1 个 + 「+N」：一列竖排两个标签会把行撑高。 */
  const modelChips =
    r.models.length > 0
      ? `<div class="flex min-w-0 items-center gap-1" title="${esc(r.models.join(" · "))}">` +
        `<span class="whitespace-nowrap rounded-md bg-surface-2 px-1.5 py-0.5 text-[11px] leading-4 text-ink-secondary">${esc(r.models[0])}</span>` +
        (r.models.length > 1
          ? `<span class="shrink-0 text-[11px] tabular-nums text-ink-muted">+${r.models.length - 1}</span>`
          : "") +
        `</div>`
      : '<span class="whitespace-nowrap text-[11px] text-ink-muted">无付费入口</span>';

  const tail =
    board === "scale"
      ? `<div class="flex flex-col items-start gap-1">${sparklineSvg(r.spark, 56, 18)}` +
        (r.change ? `<span class="text-[11px] tabular-nums ${changeCls}">${esc(r.change)}</span>` : "") +
        `</div>` +
        `<div class="flex flex-col items-start gap-0.5">` +
        `<span class="whitespace-nowrap text-[13px] font-medium text-ink-secondary">${esc(r.tier)} 档</span>` +
        `<span class="whitespace-nowrap text-[11px] tabular-nums text-ink-muted">${esc(r.percentileText ?? "—")}</span>` +
        `</div>` +
        `<span class="${CELL_NUM}">${r.visits !== null ? formatCount(r.visits) : "—"}</span>` +
        modelChips +
        `<div class="flex min-w-0 justify-start">${payBadgeHtml(r.pay, r.checkout)}</div>`
      : `<span class="${CELL_NUM} font-semibold ${growthCls}">${esc(r.growthText)}</span>` +
        `<span class="${CELL_NUM} font-semibold ${momCls}">${esc(r.momText)}</span>` +
        `<span class="${CELL_NUM}">${r.visits !== null ? formatCount(r.visits) : "—"}</span>` +
        `<span class="${CELL_NUM}">${r.scaleRank ?? "—"}</span>` +
        `<div class="flex min-w-0 justify-start">${payBadgeHtml(r.pay, r.checkout)}</div>`;

  /*
   * 判定用的原始值挂在行上：静态页只有一页数据，筛选在 DOM 里做，
   * 不再为了一次切榜/筛选去下载几 MB 的全量 JSON。
   * 桌面、移动两段各挂一份，条件相同，隐藏时一起消失。
   */
  const filterAttrs =
    ` data-q="${esc(`${r.name} ${r.domain} ${r.desc}`.toLowerCase())}"` +
    ` data-cat="${esc(r.cats.join("|"))}"` +
    ` data-tier="${esc(r.tier)}"` +
    ` data-model="${esc(r.modelKeys.join("|"))}"` +
    ` data-pay="${esc(r.pay.join("|"))}"` +
    ` data-checkout="${esc(r.checkout)}"` +
    ` data-visits="${r.visits ?? ""}"`;

  const desktop =
    `<a href="${href}" class="revenue-row ${TABLE_ROW_DESKTOP} ${grid}"${filterAttrs}>` +
    `<span class="${RANK}">${r.rank}</span>` +
    `<div class="flex min-w-0 items-center gap-2.5">${iconHtml(r.domain, r.name)}` +
    `<div class="min-w-0">` +
    `<h3 class="truncate text-sm font-semibold leading-snug text-ink group-hover:text-primary">${esc(r.name)}</h3>` +
    `<p class="mt-0.5 truncate text-xs text-ink-muted">${esc(r.domain)}</p>` +
    `</div></div>` +
    `<p class="${CELL_TEXT_2}" title="${esc(r.desc || "")}">${esc(r.desc || "—")}</p>` +
    chipCell(r.cats.map((c) => categoryLabel(c)), 3) +
    `<span class="${CELL_STRONG}">${formatCount(r.signal)}</span>` +
    tail +
    `</a>`;

  const mobile =
    `<a href="${href}" class="revenue-row ${TABLE_ROW_MOBILE}"${filterAttrs}>` +
    `<span class="w-6 shrink-0 text-left text-xs font-semibold tabular-nums text-ink-muted">${r.rank}</span>` +
    iconHtml(r.domain, r.name) +
    `<div class="min-w-0 flex-1">` +
    `<h3 class="truncate text-sm font-semibold text-ink">${esc(r.name)}</h3>` +
    `<p class="truncate text-xs text-ink-muted">${esc(r.domain)}</p>` +
    `</div>` +
    `<div class="shrink-0 text-right">` +
    `<div class="text-sm font-semibold tabular-nums text-ink">${board === "scale" ? formatCount(r.signal) : esc(r.growthText)}</div>` +
    `<div class="text-[11px] tabular-nums ${board === "scale" ? changeCls : momCls}">${board === "scale" ? esc(r.change ?? "") : esc(r.momText)}</div>` +
    `</div></a>`;

  return desktop + mobile;
}
