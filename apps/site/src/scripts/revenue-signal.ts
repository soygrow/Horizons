/**
 * AI 工具详情页的「收款信号」卡片。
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
  const H = 108;
  const PAD = { top: 12, right: 3, bottom: 12, left: 3 };
  const innerH = H - PAD.top - PAD.bottom;

  const values = points.map((p) => p.signal);
  const max = Math.max(...values, 0);
  const min = Math.min(...values, max);

  /*
   * y 轴按区间缩放，不从 0 起。
   *
   * 只有 3 个点时若从 0 起，Suno 这种 11.9M → 12.1M → 12.3M 会画成一条贴顶的
   * 直线（变化 3%，肉眼为零），图就白画了；绝对量级已经由上方大字给出，
   * 这里的职责只有「往上走还是往下走」。为避免误读，曲线下方固定标注「纵轴按区间缩放」。
   */
  const span = max - min;
  const pad = span > 0 ? span * 0.25 : Math.max(max * 0.08, 1);
  const top = max + pad;
  const bottom = Math.max(0, min - pad);

  const n = points.length;
  const xAt = (i: number) =>
    PAD.left + (n === 1 ? 0.5 : i / (n - 1)) * (100 - PAD.left - PAD.right);
  const yAt = (v: number) => PAD.top + (1 - (v - bottom) / (top - bottom)) * innerH;

  const line = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(2)},${yAt(p.signal).toFixed(1)}`)
    .join(" ");
  const baseY = (PAD.top + innerH).toFixed(1);
  const area = `${line} L${xAt(n - 1).toFixed(2)},${baseY} L${xAt(0).toFixed(2)},${baseY} Z`;

  // 热区按「半个段宽」往两边扩，鼠标不用精确命中 7px 的圆点
  const reach = n > 1 ? (100 - PAD.left - PAD.right) / (n - 1) / 2 : 50;
  const dots = points
    .map((p, i) => {
      const cx = xAt(i);
      // 圆点是 HTML 覆盖层，纵坐标用百分比：图高随断点变化（见下面的 clamp），
      // 写死像素就会和曲线错位
      const cy = (yAt(p.signal) / H) * 100;
      const left = Math.max(0, cx - reach);
      const right = Math.min(100, cx + reach);
      return `<span class="absolute inset-y-0" style="left:${left.toFixed(2)}%;width:${Math.max(
        0.5,
        right - left,
      ).toFixed(2)}%" data-rs-hit="${i}"></span>
        <span class="pointer-events-none absolute h-[7px] w-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary ring-2 ring-surface-2 transition-[width,height] duration-100"
              style="left:${cx.toFixed(2)}%;top:${cy.toFixed(2)}%" data-rs-dot="${i}"></span>`;
    })
    .join("");

  /*
   * 折线/面积/圆点全部 pointer-events="none"，只有透明热区收事件：
   * 否则鼠标落在 area 填充上时 target 是 path，closest('[data-rs-hit]') 直接落空，
   * 悬停看着有反应却永远不出 tooltip。
   */
  return `<div class="relative w-full" style="height:clamp(60px, 6vw, 80px)" data-rs-chart>
    <svg viewBox="0 0 100 ${H}" preserveAspectRatio="none" class="block h-full w-full text-primary"
         role="img" aria-label="近 ${n} 个月收款信号曲线">
      <path d="${area}" fill="currentColor" opacity="0.12" pointer-events="none" />
      <path d="${line}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"
            stroke-linecap="round" vector-effect="non-scaling-stroke" pointer-events="none" />
    </svg>
    ${dots}
    <div data-rs-tip
         class="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-md border border-border bg-surface px-2 py-1 text-[11px] leading-tight whitespace-nowrap opacity-0 shadow-sm transition-opacity duration-100"></div>
  </div>
  <div class="mt-1 flex items-center justify-between px-0.5 text-[10px] tabular-nums text-ink-muted">
    ${points.map((p) => `<span>${esc(monthLabel(p.asOf))}</span>`).join("")}
  </div>`;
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
            ? "收款信号为会员内容，升级后可看该站的信号量级与月度曲线。"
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
        已进收入信号榜${data.tier ? `（${esc(data.tier)} 档）` : ""}，但公开页面还没测到可验证的收款信号。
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
  host.innerHTML = `
    <div class="grid gap-2.5 sm:grid-cols-[minmax(0,auto)_minmax(0,1fr)] sm:items-center sm:gap-6">
      <div class="min-w-0">
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span class="text-xs text-ink-muted">收款信号</span>
          <span class="text-lg font-semibold leading-none tracking-tight tabular-nums text-ink">${count(signal)}</span>
          ${tierText ? `<span class="rounded-md border border-border bg-surface px-1.5 py-0.5 text-[11px] leading-none text-ink-secondary">${esc(tierText)}</span>` : ""}
        </div>
        <div class="mt-1.5 flex items-center gap-2 text-[11px] tabular-nums ${momTone}" title="环比增速：本月信号 ÷ 上月信号">
          <span class="font-medium">环比 ${mom}</span>
          <span class="text-ink-muted">近 ${history.length} 个月</span>
        </div>
      </div>
      <div class="min-w-0">
        ${
          history.length >= 2
            ? chart(history)
            : `<p class="text-[11px] text-ink-muted">信号点数不足两个月，暂不画曲线。</p>`
        }
        ${
          history.length >= 2
            ? `<p class="mt-1 text-[10px] text-ink-muted">纵轴按区间缩放 · 悬停看各月信号</p>`
            : ""
        }
      </div>
    </div>`;
}

function bindHover(host: HTMLElement, points: SignalPoint[]): void {
  const wrap = host.querySelector<HTMLElement>("[data-rs-chart]");
  const tip = host.querySelector<HTMLElement>("[data-rs-tip]");
  if (!wrap || !tip || points.length === 0) return;

  const dots = [...wrap.querySelectorAll<HTMLElement>("[data-rs-dot]")];
  const size = (d: HTMLElement, big: boolean) => {
    d.style.width = d.style.height = big ? "10px" : "7px";
  };
  const show = (i: number) => {
    const p = points[i];
    if (!p) return;
    const dot = dots[i];
    if (!dot) return;

    const box = wrap.getBoundingClientRect();
    const rect = dot.getBoundingClientRect();
    tip.style.left = `${rect.left + rect.width / 2 - box.left}px`;
    tip.style.top = `${rect.top - box.top - 6}px`;
    tip.innerHTML = `<span class="font-medium tabular-nums text-ink">${esc(monthLabel(p.asOf))}</span>
      <span class="ml-1.5 tabular-nums text-ink-secondary">${count(p.signal)}</span>`;
    tip.classList.remove("opacity-0");
    dots.forEach((d, j) => size(d, j === i));
  };
  const hide = () => {
    tip.classList.add("opacity-0");
    dots.forEach((d) => size(d, false));
  };

  wrap.addEventListener("mouseover", (event) => {
    const hit = (event.target as Element).closest<Element>("[data-rs-hit]");
    const i = Number(hit?.getAttribute("data-rs-hit"));
    if (hit && Number.isFinite(i)) show(i);
  });
  wrap.addEventListener("mouseleave", hide);
  wrap.addEventListener("touchstart", (event) => {
    const hit = (event.target as Element).closest<Element>("[data-rs-hit]");
    const i = Number(hit?.getAttribute("data-rs-hit"));
    if (hit && Number.isFinite(i)) show(i);
  });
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
    .then((data) => {
      render(host, data);
      bindHover(host, (data.history ?? []).filter((h) => Number.isFinite(h.signal)));
    })
    .catch(() => {
      /*
       * 接口挂了不影响页面主体：卡片给一句可读的说明，下面的「收入信号详情」
       * 链接仍然能点（那份数据由收入榜自己的 Worker 侧渲染）。
       */
      host.innerHTML = `<p class="mt-1 text-sm text-ink-muted">收入信号暂时读取失败，可点下方链接到收入榜查看。</p>`;
    });
}