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
 * viewBox 宽 300 与卡片实际宽度同量级（右栏约 320px），缩放系数接近 1，
 * 图里 10px 的字渲染出来还是 10px，不会像 640 宽那样被压成 5px。
 */
function chart(points: SignalPoint[]): string {
  const W = 300;
  const H = 96;
  const PAD = { top: 16, right: 10, bottom: 18, left: 10 };
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;

  const values = points.map((p) => p.signal);
  const max = Math.max(...values, 0);
  const min = Math.min(...values, max);

  /*
   * y 轴按区间缩放，不从 0 起。
   *
   * 卡片宽 300px、只有 3 个点，若从 0 起，Suno 这种 11.9M → 12.1M → 12.3M
   * 会画成一条贴顶的直线（变化 3%，肉眼为零），图就白画了；绝对量级已经由
   * 顶部那行大字给出，这里的职责只有「往上走还是往下走」。
   * 为避免缩放造成误读，曲线下方固定标注「纵轴按区间缩放」。
   */
  const span = max - min;
  const pad = span > 0 ? span * 0.25 : Math.max(max * 0.08, 1);
  const top = max + pad;
  const bottom = Math.max(0, min - pad);

  const x = (i: number) =>
    PAD.left + (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => PAD.top + (1 - (v - bottom) / (top - bottom)) * innerH;
  const baseY = PAD.top + innerH;

  const line = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.signal).toFixed(1)}`)
    .join(" ");
  const area = `${line} L${x(points.length - 1).toFixed(1)},${baseY} L${x(0).toFixed(1)},${baseY} Z`;

  const dots = points
    .map((p, i) => {
      const cx = x(i);
      const cy = y(p.signal);
      // 热区按「半个段宽」往两边扩，鼠标不用精确命中 3.5px 的圆点
      const half = points.length > 1 ? innerW / (points.length - 1) / 2 : innerW / 2;
      const left = Math.max(PAD.left, cx - half);
      const right = Math.min(W - PAD.right, cx + half);
      return `
        <rect x="${left.toFixed(1)}" y="${PAD.top}" width="${Math.max(1, right - left).toFixed(1)}" height="${innerH}"
              fill="transparent" data-rs-hit="${i}" />
        <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.5" fill="currentColor"
                pointer-events="none" data-rs-dot="${i}" />
        <text x="${cx.toFixed(1)}" y="${H - 5}" text-anchor="${
          i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"
        }" font-size="10" class="fill-current text-ink-muted" opacity="0.75"
              pointer-events="none">${esc(monthLabel(p.asOf))}</text>`;
    })
    .join("");

  /*
   * 折线/面积/圆点/文字全部 pointer-events="none"，只有那几条透明 rect 收事件：
   * 否则鼠标落在 area 填充上时 target 是 path，closest('[data-rs-hit]') 直接落空，
   * 悬停看着有反应（光标移上去没变化）却永远不出 tooltip。
   */
  return `<svg viewBox="0 0 ${W} ${H}" class="mt-1 h-auto w-full text-primary" role="img"
                aria-label="近 ${points.length} 个月收款信号曲线">
    <path d="${area}" fill="currentColor" opacity="0.10" pointer-events="none" />
    <path d="${line}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"
          stroke-linecap="round" pointer-events="none" />
    ${dots}
  </svg>`;
}

function render(host: HTMLElement, data: SignalPayload): void {
  const history = (data.history ?? []).filter((h) => Number.isFinite(h.signal));

  if (!data.found || !Number.isFinite(data.signal)) {
    host.innerHTML = `
      <p class="mt-1 text-sm leading-relaxed text-ink-muted">
        还没进收入信号榜，暂时没有可比对的信号曲线。
      </p>`;
    return;
  }

  /*
   * 信号为 0 的站是真的在榜（规模榜按访问量也能排进去），但没测到任何收款入口。
   * 这种情况不能画成「0 美元/月 + 一条贴底的线」—— 那看着像「确认零收入」，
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

  host.innerHTML = `
    <div class="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <span class="text-lg font-semibold tabular-nums text-ink">${count(signal)}</span>
      <span class="text-[11px] text-ink-muted">美元/月${tierText ? ` · ${esc(tierText)}` : ""}</span>
      <span class="ml-auto text-[11px] font-medium tabular-nums ${momTone}" title="环比增速：本月信号 ÷ 上月信号">环比 ${mom}</span>
    </div>
    <div class="relative" data-rs-chart>
      ${
        history.length >= 2
          ? chart(history)
          : `<p class="mt-2 text-[11px] text-ink-muted">信号点数不足两个月，暂不画曲线。</p>`
      }
      <div data-rs-tip
           class="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-md border border-border bg-surface px-2 py-1 text-[11px] leading-tight opacity-0 shadow-sm transition-opacity duration-100"></div>
    </div>
    ${
      history.length >= 2
        ? `<p class="mt-0.5 text-[10px] text-ink-muted">纵轴按区间缩放 · 悬停看各月信号</p>`
        : ""
    }`;
}

function bindHover(host: HTMLElement, points: SignalPoint[]): void {
  const wrap = host.querySelector<HTMLElement>("[data-rs-chart]");
  const tip = host.querySelector<HTMLElement>("[data-rs-tip]");
  if (!wrap || !tip || points.length === 0) return;

  const dots = [...wrap.querySelectorAll<SVGCircleElement>("[data-rs-dot]")];
  const show = (i: number) => {
    const p = points[i];
    if (!p) return;
    const dot = dots[i];
    if (!dot) return;

    const box = wrap.getBoundingClientRect();
    const cx = dot.getBoundingClientRect().left + dot.getBoundingClientRect().width / 2 - box.left;
    tip.style.left = `${cx}px`;
    tip.style.top = `${dot.getBoundingClientRect().top - box.top - 6}px`;
    tip.innerHTML = `<span class="font-medium tabular-nums text-ink">${esc(monthLabel(p.asOf))}</span>
      <span class="ml-1.5 tabular-nums text-ink-secondary">${count(p.signal)} 美元/月</span>`;
    tip.classList.remove("opacity-0");
    dots.forEach((d, j) => d.setAttribute("r", j === i ? "5" : "3.5"));
  };
  const hide = () => {
    tip.classList.add("opacity-0");
    dots.forEach((d) => d.setAttribute("r", "3.5"));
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