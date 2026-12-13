/**
 * AI 工具详情页的「收入信号」卡片。
 *
 * 页面是静态预渲染的，构建时读不到 D1 里的收入数据，所以这里在浏览器侧
 * 补一次 `/api/revenue/signal`，把当前批次的收入信号 + 近 3 个月曲线画进卡片。
 *
 * 一次请求填两个宿主：
 *   - `[data-revenue-signal]`：左栏数字块（量级 / 档位 / 环比）；
 *   - `[data-revenue-chart]`：右栏图区（标题 / 折线 / 口径说明）。
 * 两个都在同一个卡片里，分开渲染是为了让图独占右栏，而不是挤在数字旁边。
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
 * 近 N 个月的趋势图（当前 3 个月），折线 + 渐变面积。
 *
 * 宽度自适应容器（`w-full` + viewBox 等比），右栏多宽图就多宽；
 * 高度锁在 132，横轴因此不会随容器被拉长，三个点之间的坡度始终读得出来。
 *
 * 纵轴按区间缩放，不从 0 起。从 0 起当然更"诚实"，但 398K→460K 在 130px 的
 * 画布上会压成一条几乎水平的线，读者会以为这三个月停滞 —— 对一个只回答
 * 「涨还是跌」的迷你图，那才是更大的误导。真实数值标在点上，图下方写明缩放。
 */
export function chart(points: SignalPoint[]): string {
  const W = 300;
  const H = 132;
  // 左右各留 28：横轴要放得下 `2026/08` 这种完整年月，PAD 太小时首尾标签会出界
  const PAD = { top: 26, right: 28, bottom: 26, left: 28 };
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const baseY = PAD.top + innerH;

  const values = points.map((p) => p.signal);
  const max = Math.max(...values);
  const min = Math.min(...values, max);
  const span = max - min;
  const pad = span > 0 ? span * 0.28 : Math.max(max * 0.08, 1);
  const topV = max + pad;
  const botV = Math.max(0, min - pad);

  const n = points.length;
  const xAt = (i: number) => PAD.left + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW);
  const yAt = (v: number) => PAD.top + (1 - (v - botV) / (topV - botV)) * innerH;

  const pts = points.map((p, i) => [xAt(i), yAt(p.signal)] as const);
  const line = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `${line} L${pts[n - 1][0].toFixed(1)},${baseY.toFixed(1)} L${pts[0][0].toFixed(1)},${baseY.toFixed(1)} Z`;

  const marks = points
    .map((p, i) => {
      const [x, y] = pts[i];
      const last = i === n - 1;
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${last ? 4 : 3.2}"
          fill="${last ? "currentColor" : "var(--color-surface, #fff)"}" stroke="currentColor" stroke-width="2">
          <title>${esc(monthLabel(p.asOf))} · ${count(p.signal)}</title>
        </circle>
        <text x="${x.toFixed(1)}" y="${(y - 9).toFixed(1)}" text-anchor="middle"
              class="fill-ink-secondary" font-size="11" font-weight="600">${esc(count(p.signal))}</text>
        <text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="middle"
              class="fill-ink-muted" font-size="10">${esc(monthLabel(p.asOf))}</text>`;
    })
    .join("");

  return `<svg viewBox="0 0 ${W} ${H}" class="block h-auto w-full text-primary"
       role="img" aria-label="近 ${n} 个月收入信号：${points.map((p) => `${monthLabel(p.asOf)} ${count(p.signal)}`).join("，")}">
    <defs>
      <linearGradient id="rs-area" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="currentColor" stop-opacity="0.28" />
        <stop offset="100%" stop-color="currentColor" stop-opacity="0.03" />
      </linearGradient>
    </defs>
    <path d="${area}" fill="url(#rs-area)" />
    <line x1="${PAD.left}" y1="${baseY.toFixed(1)}" x2="${(W - PAD.right).toFixed(1)}" y2="${baseY.toFixed(1)}"
          class="stroke-border/70" stroke-width="1" />
    <path d="${line}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round"
          stroke-linecap="round" />
    ${marks}
  </svg>`;
}

/** 没有曲线可画时占位：虚线框与站内 Pending 同一种语言，不额外占文案 */
const chartEmpty = `<p class="rounded-xl border border-dashed border-border px-4 py-12 text-center text-[11px] leading-relaxed text-ink-muted">
  暂无月度信号曲线
</p>`;

/** 左栏：量级 + 档位 + 环比 */
function signalBlock(data: SignalPayload): string {
  const signal = data.signal as number;
  const tierText = data.tier ? `${data.tier} 档` : "";
  const mom = momLabel(data.mom);
  const momTone =
    (data.mom ?? 0) > 0 ? "text-accent" : (data.mom ?? 0) < 0 ? "text-danger" : "text-ink-muted";

  /*
   * 信号只是「相对量级」的指数，不是金额：任何位置都不出现货币符号或「美元」字样，
   * 与收入榜列表/详情保持同一口径（那边也只有裸数字 + 档位）。
   */
  return `<div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <span class="text-lg font-semibold leading-none tracking-tight tabular-nums text-ink">${count(signal)}</span>
      ${tierText ? `<span class="rounded-md border border-border bg-surface px-1.5 py-0.5 text-[11px] leading-none text-ink-secondary">${esc(tierText)}</span>` : ""}
      <span class="text-[11px] font-medium tabular-nums ${momTone}" title="环比增速：本月信号 ÷ 上月信号">环比 ${mom}</span>
    </div>`;
}

/** 右栏：标题 + 折线 + 口径说明（说明固定在图下方，不随数据变化） */
function chartBlock(history: SignalPoint[]): string {
  return `<figure class="m-0">
      <figcaption class="text-xs font-medium text-ink-secondary">近 ${history.length} 个月收入信号</figcaption>
      <div class="mt-3">${chart(history)}</div>
      <p class="mt-3 text-[11px] leading-relaxed text-ink-muted">
        收入信号基于公开数据计算，是用于横向比较的相对量级指数，不代表真实收入。纵轴按区间缩放，仅用于判断走势方向。
      </p>
    </figure>`;
}

/**
 * 卡片有 4 种状态：接口挂了 / 未上榜（含会员锁）/ 在榜但信号为 0 / 正常。
 * 一次性算出两个宿主的内容，避免两边各写一遍状态判断而口径不一致。
 */
function view(data: SignalPayload): { signal: string; chart: string } {
  const locked = data.reason === "members_only";
  const history = (data.history ?? []).filter((h) => Number.isFinite(h.signal));

  if (!data.found || !Number.isFinite(data.signal)) {
    /*
     * 公开详情页（精选免费看全文）也会请求这个接口，未登录拿到的是
     * found:false + reason:"members_only" —— 那不是「没上榜」，只是没权限，
     * 照原话渲染会把一条在榜的站说成不在榜。
     */
    const msg = locked
      ? "收入信号为会员内容，升级后可看该站的信号量级与月度曲线。"
      : "还没进收入信号榜，暂时没有可比对的信号曲线。";
    return {
      signal: `<p class="text-sm leading-relaxed text-ink-muted">${msg}</p>`,
      chart: chartEmpty,
    };
  }

  /*
   * 信号为 0 的站是真的在榜（规模榜按访问量也能排进去），但没测到任何收款入口。
   * 这种情况不能画成「0 + 一条贴底的线」—— 那看着像「确认没有收入」，
   * 而我们知道的只是「没抓到」，两者对读者的判断完全相反。
   */
  if ((data.signal as number) <= 0) {
    return {
      signal: `<p class="text-sm leading-relaxed text-ink-muted">
        已进收入信号榜${data.tier ? `（${esc(data.tier)} 档）` : ""}，但公开页面还没测到可验证的收入信号。
      </p>`,
      chart: chartEmpty,
    };
  }

  return {
    signal: signalBlock(data),
    chart: history.length >= 2 ? chartBlock(history) : chartEmpty,
  };
}

/** 入口：详情页上只有一个这样的卡片，没有就静默返回 */
export function initRevenueSignal(): void {
  const signalHost = document.querySelector<HTMLElement>("[data-revenue-signal]");
  const chartHost = document.querySelector<HTMLElement>("[data-revenue-chart]");
  if (!signalHost && !chartHost) return;
  const domain = signalHost?.dataset.revenueSignal || chartHost?.dataset.revenueChart || "";
  if (!domain) return;

  fetch(`/api/revenue/signal?domain=${encodeURIComponent(domain)}`, {
    headers: { accept: "application/json" },
    credentials: "same-origin",
  })
    .then((res) => (res.ok ? (res.json() as Promise<SignalPayload>) : Promise.reject(res.status)))
    .then((data) => {
      const { signal, chart: figure } = view(data);
      if (signalHost) signalHost.innerHTML = signal;
      if (chartHost) chartHost.innerHTML = figure;

      /* 没上榜就没有详情页：留着「收入信号详情 →」会点进 404（链接在标题行，不在本卡内） */
      const locked = data.reason === "members_only";
      if ((!data.found || !Number.isFinite(data.signal)) && !locked) {
        document.querySelector("[data-revenue-detail-link]")?.remove();
      }
    })
    .catch(() => {
      /*
       * 接口挂了不影响页面主体：卡片给一句可读的说明，下面的「收入信号详情」
       * 链接仍然能点（那份数据由收入榜自己的 Worker 侧渲染）。
       */
      const msg = `<p class="text-sm leading-relaxed text-ink-muted">收入信号暂时读取失败，可点上方链接到收入榜查看。</p>`;
      if (signalHost) signalHost.innerHTML = msg;
      if (chartHost) chartHost.innerHTML = chartEmpty;
    });
}
