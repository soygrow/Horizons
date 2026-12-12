/**
 * AI 工具详情页的「收入信号」卡片。
 *
 * 页面是静态预渲染的，构建时读不到 D1 里的收入数据，所以这里在浏览器侧
 * 补一次 `/api/revenue/signal`，把当前批次的收入信号 + 近 3 个月曲线画进卡片。
 *
 * 设计取舍：
 *   - 曲线 y 轴从 0 起，与收入榜详情页的走势图同口径；归一化虽然更好看，
 *     但会让 1.2M 和 12M 的两条线长得一模一样；
 *   - 数值只在悬停时给：卡片上同时出现「大字信号 + 3 个月份数字 + 分档 + 环比」
 *     会挤成一团，而静态读者真正要看的是量级和趋势方向。
 */

interface SignalPoint {
  asOf: string;
  signal: number;
}

interface SignalPayload {
  domain: string;
  found: boolean;
  reason?: string;
  signal?: number;
  tier?: string;
  tierRange?: string | null;
  rank?: number;
  percentile?: number | null;
  growthSignal?: number | null;
  mom?: number | null;
  history?: SignalPoint[];
  asOf?: string | null;
}

/** 12_300_000 → `12.3M`，与站内 formatCount 同一套口径 */
function count(n: number): string {
  const trim = (v: number) => v.toFixed(1).replace(/\.0$/, "");
  if (Math.abs(n) >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (Math.abs(n) >= 1_000) return `${trim(n / 1_000)}K`;
  return String(Math.round(n));
}

/** 0.017 → `+1.7%`；用真正的减号，和收入榜一致 */
function momLabel(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  const pct = rate * 100;
  if (Math.abs(pct) < 0.05) return "持平";
  return `${pct > 0 ? "+" : "−"}${Math.abs(pct).toFixed(1)}%`;
}

/** `2026-10` → `2026/10` */
function monthLabel(asOf: string): string {
  return asOf.replace("-", "/");
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/**
 * 折线 + 面积 + 每点热区。
 *
 * 横轴用 viewBox 的 0–100 当百分比（`preserveAspectRatio="none"` 横向拉满容器），
 * 纵轴按 108 的设计高度写坐标，实际高度由 CSS `clamp()` 决定。这样容器从 360px 到
 * 1200px 宽，线宽与圆点尺寸都不变——此前的 300×96 viewBox 是等比缩放的，
 * 卡片越宽，「10px」的月份就被拉得越大，满宽时能到 20px 以上，整块看着就散了。
 *
 * 月份和圆点因此不放进 SVG（横向拉伸会变形成椭圆/长条），改成 HTML 覆盖层按百分比定位。
 */
export function chart(points: SignalPoint[]): string {
  /*
   * 380×96 的右栏图，宽高比 ≈ 4:1 —— 这是常规迷你趋势图的比例，
   * 之前铺满 790px 时是 12:1，三个点散在一公里宽的空地里，看着就扁。
   *
   * 宽度写进 viewBox、高度交给 h-auto 等比缩放，所以窄屏缩小后圆点仍是正圆
   * （preserveAspectRatio="none" 那套才会把圆点压成椭圆）。
   * 数值与月份直接排进图里：三个点间距 170px，各标一个数完全不挤，
   * 也不必再靠悬停或另起一行去读具体数值。
   */
  const W = 380;
  const H = 116;
  const PAD = { top: 26, right: 22, bottom: 24, left: 22 };
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;

  const values = points.map((p) => p.signal);
  const max = Math.max(...values, 0);
  const min = Math.min(...values, max);

  /*
   * y 轴按区间缩放，不从 0 起。
   *
   * 只有 3 个点时若从 0 起，Suno 这种 11.9M → 12.1M → 12.3M 会画成一条贴顶的
   * 直线（变化 3%，肉眼为零），图就白画了；绝对量级已经由左边大字给出，
   * 这里的职责只有「往上走还是往下走」。每个点都标了数字，不会误读。
   */
  const span = max - min;
  const pad = span > 0 ? span * 0.3 : Math.max(max * 0.08, 1);
  const top = max + pad;
  const bottom = Math.max(0, min - pad);

  const n = points.length;
  const xAt = (i: number) => PAD.left + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW);
  const yAt = (v: number) => PAD.top + (1 - (v - bottom) / (top - bottom)) * innerH;

  const line = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(p.signal).toFixed(1)}`)
    .join(" ");
  const baseY = (H - PAD.bottom).toFixed(1);
  const area = `${line} L${xAt(n - 1).toFixed(1)},${baseY} L${xAt(0).toFixed(1)},${baseY} Z`;

  const marks = points
    .map((p, i) => {
      const last = i === n - 1;
      const x = xAt(i).toFixed(1);
      const y = yAt(p.signal);
      return `<circle cx="${x}" cy="${y.toFixed(1)}" r="${last ? 3.6 : 2.6}"
          fill="${last ? "currentColor" : "var(--color-surface, #fff)"}" stroke="currentColor" stroke-width="2">
          <title>${esc(monthLabel(p.asOf))} · ${count(p.signal)}</title>
        </circle>
        <text x="${x}" y="${(y - 11).toFixed(1)}" text-anchor="middle"
              class="fill-ink-secondary" font-size="11" font-weight="600">${esc(count(p.signal))}</text>
        <text x="${x}" y="${H - 7}" text-anchor="middle"
              class="fill-ink-muted" font-size="10">${esc(p.asOf.slice(5))}</text>`;
    })
    .join("");

  return `<svg viewBox="0 0 ${W} ${H}" class="block h-auto w-full text-primary"
       role="img" aria-label="近 ${n} 个月收入信号走势：${points.map((p) => count(p.signal)).join(" → ")}">
    <path d="${area}" fill="currentColor" opacity="0.1" />
    <path d="${line}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"
          stroke-linecap="round" />
    ${marks}
  </svg>`;
}

function render(host: HTMLElement, data: SignalPayload): void {
  const history = (data.history ?? []).filter((h) => Number.isFinite(h.signal));

  if (!data.found || !Number.isFinite(data.signal)) {
    /*
     * 公开详情页（精选免费看全文）也会请求这个接口，未登录拿到的是
     * found:false + reason:"members_only" —— 那不是「没上榜」，只是没权限，
     * 照原话渲染会把一条在榜的站说成不在榜。会员版拿到的路径不受影响。
     */
    const locked = data.reason === "members_only";
    host.innerHTML = `
      <p class="mt-1 text-sm leading-relaxed text-ink-muted">
        ${
          locked
            ? "收入信号为会员内容，升级后可看该站的信号量级与月度曲线。"
            : "还没进收入信号榜，暂时没有可比对的信号曲线。"
        }
      </p>`;
    /* 没上榜就没有详情页：留着「收入信号详情 →」会点进 404（链接已在标题行，不在本卡内） */
    if (!locked) document.querySelector("[data-revenue-detail-link]")?.remove();
    return;
  }

  /*
   * 信号为 0 的站是真的在榜（规模榜按访问量也能排进去），但没测到任何收款入口。
   * 这种情况不能画成「0 + 一条贴底的线」—— 那看着像「确认没有收入」，
   * 而我们知道的只是「没抓到」，两者对读者的判断完全相反。
   */
  if ((data.signal as number) <= 0) {
    host.innerHTML = `
      <p class="mt-1 text-sm leading-relaxed text-ink-muted">
        已进收入信号榜${data.tier ? `（${esc(data.tier)} 档）` : ""}，但公开页面还没测到可验证的收入信号。
      </p>`;
    return;
  }

  const signal = data.signal as number;
  const tierText = data.tier ? `${data.tier} 档` : "";
  const mom = momLabel(data.mom);
  const momTone =
    (data.mom ?? 0) > 0 ? "text-accent" : (data.mom ?? 0) < 0 ? "text-danger" : "text-ink-muted";

  /*
   * 信号只是「相对量级」的指数，不是金额：任何位置都不出现货币符号或「美元」字样，
   * 与收入榜列表/详情保持同一口径（那边也只有裸数字 + 档位）。
   */
  /*
   * 左文字、右折线两栏：数字块按内容宽度贴左，图固定 22rem（≈352px, 89px 高）。
   * 图里有月份和每月数值，这里不再重复列一遍。
   * 窄屏退化成上下两段，图在下、宽度铺满内容区。
   */
  host.innerHTML = `
    <div class="flex flex-wrap items-center gap-x-8 gap-y-3 md:flex-nowrap">
      <div class="min-w-0 md:flex-none">
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span class="text-lg font-semibold leading-none tracking-tight tabular-nums text-ink">${count(signal)}</span>
          ${tierText ? `<span class="rounded-md border border-border bg-surface px-1.5 py-0.5 text-[11px] leading-none text-ink-secondary">${esc(tierText)}</span>` : ""}
          <span class="text-[11px] font-medium tabular-nums ${momTone}" title="环比增速：本月信号 ÷ 上月信号">环比 ${mom}</span>
        </div>
        <p class="mt-1.5 text-[11px] leading-none text-ink-muted">
          近 ${history.length} 个月收入信号走势${history.length >= 2 ? "（折线按区间缩放）" : ""}
        </p>
      </div>
      ${
        history.length >= 2
          ? `<div class="w-full max-w-[22rem] md:w-[22rem] md:max-w-none md:shrink-0">${chart(history)}</div>`
          : ""
      }
    </div>`;
}

/** 入口：详情页上只有一个这样的卡片，没有就静默返回 */
export function initRevenueSignal(): void {
  const host = document.querySelector<HTMLElement>("[data-revenue-signal]");
  if (!host) return;
  const domain = host.dataset.revenueSignal ?? "";
  if (!domain) return;

  fetch(`/api/revenue/signal?domain=${encodeURIComponent(domain)}`, {
    headers: { accept: "application/json" },
    credentials: "same-origin",
  })
    .then((res) => (res.ok ? (res.json() as Promise<SignalPayload>) : Promise.reject(res.status)))
    .then((data) => render(host, data))
    .catch(() => {
      /*
       * 接口挂了不影响页面主体：卡片给一句可读的说明，下面的「收入信号详情」
       * 链接仍然能点（那份数据由收入榜自己的 Worker 侧渲染）。
       */
      host.innerHTML = `<p class="mt-1 text-sm text-ink-muted">收入信号暂时读取失败，可点下方链接到收入榜查看。</p>`;
    });
}