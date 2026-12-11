/**
 * 等当期页面真的能打开，而且要等到「这一版」能打开。
 *
 * 日报是静态页（`getStaticPaths` 只覆盖已经存在的期），所以「404 变 200」
 * 就是「这一期已经上线」的可靠信号 —— 但只有**第一次**发布时成立。
 * 重跑当天已经发过的一期时，页面早在早上那次构建里就在线了，`200` 立刻通过，
 * 而新内容的构建还在排队：消息带着链接先飞出去，读者点开看到的是上一版
 * （12-09 就是这样，重跑后手机先收到消息，页面还是旧的）。
 *
 * 所以判据加一条版本戳：页面 HTML 里必须出现这一期的 `generatedAt`。
 * 站点在 `apps/site/src/pages/daily/[date].astro` 里把它渲染成
 * `<div hidden data-digest-rev="…">`，旧版本的页面里没有这个新值，
 * 探测就会一直等到新版构建完成。
 *
 * 会员门禁上线后还要多认一处：匿名请求拿到的是锁页而不是详情页，版本戳在
 * 响应头 `x-digest-rev` 上（Worker 从静态产物里读出来回写），两种判据都认。
 *
 * 用途：推送正文时想把详情链接一起带上，但 dispatch 只是排队，构建要几分钟。
 * 探到就绪再发，链接必然点得开；探不到就由调用方降级成「不带链接但正文照发」，
 * 而不是发一条点开是 404 或旧内容的链接，也不是拆成两条消息。
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface PageReadyOptions {
  /** 详情页绝对地址，如 https://horizons.tools/daily/2026-12-09 */
  url: string;
  /** 期号 YYYY-MM-DD */
  date: string;
  /**
   * 期望的版本戳（`Digest.generatedAt`）。给了就必须在 HTML 里出现，
   * 否则算「还是旧版」；不给则退回「200 + 含日期」的老判据。
   */
  rev?: string;
  timeoutMs?: number;
  intervalMs?: number;
}

/**
 * 一次探测的结果。
 *   live    —— 200、含日期、含版本戳：可以推送
 *   stale   —— 能打开但这期的内容还是旧的（构建没跑完）
 *   down    —— 打不开（404 / 网络失败）
 */
type Probe = "live" | "stale" | "down";

async function probe(url: string, date: string, rev?: string): Promise<Probe> {
  try {
    // 随机参数 + no-store 绕过边缘缓存：刚构建完时缓存里可能还是旧版甚至那个 404
    const res = await fetch(`${url}?probe=${Date.now()}`, {
      headers: { "Cache-Control": "no-cache", Pragma: "no-cache" },
      cache: "no-store",
    });
    if (!res.ok) return "down";

    /*
     * 付费墙之后，匿名拿到的 /daily/<date> 是同一份「会员专享」锁页：
     * 里面既没有这一期的日期，也没有 data-digest-rev，正文判据只能永远判失败，
     * 于是每条推送都退化成不带链接（12-11 实测）。Worker 会在锁页响应上
     * 回写静态产物里的版本戳（见 apps/site/src/worker.ts 的 lockResponse），
     * 这里优先认它 —— 它能同时证明「这一期的页面存在」和「是这一版」。
     */
    const headerRev = res.headers.get("x-digest-rev");
    if (headerRev) {
      const same = !rev || headerRev === rev;
      await res.body?.cancel();
      return same ? "live" : "stale";
    }

    const html = await res.text();
    if (rev && html.includes(rev)) return "live";
    if (!html.includes(date)) return "down";
    return rev ? "stale" : "live";
  } catch {
    return "down";
  }
}

/**
 * 轮询到就绪为止。返回 true = 可以带链接推送，false = 超时（调用方降级）。
 * 不在这里抛错：等不到页面不该让整期推送失败。
 */
export async function waitForPage(opts: PageReadyOptions): Promise<boolean> {
  const { url, date, rev, timeoutMs = 600_000, intervalMs = 10_000 } = opts;
  const startedAt = Date.now();
  let attempts = 0;
  /** 只用于日志：把「一直是旧版」和「一直打不开」区分开，排查时一眼看出卡在哪 */
  let last: Probe = "down";

  while (Date.now() - startedAt < timeoutMs) {
    attempts++;
    last = await probe(url, date, rev);
    if (last === "live") {
      const waited = Math.round((Date.now() - startedAt) / 1000);
      console.log(
        `[page-ready] ${url} 已上线${rev ? `（版本 ${rev}）` : ""}（第 ${attempts} 次探测，等待 ${waited}s）`,
      );
      return true;
    }
    // 10 分钟会探几十次，逐条打印只剩噪音：每 6 次（约 1 分钟）报一次进度
    if (attempts % 6 === 0) {
      const sec = Math.round((Date.now() - startedAt) / 1000);
      console.log(`[page-ready] 已等 ${sec}s，${last === "stale" ? "页面在线但仍是旧版本" : "页面还没上线"}`);
    }
    await sleep(intervalMs);
  }

  const why = last === "stale" ? "页面一直是旧版本（构建没跑完）" : "页面还没上线";
  console.warn(`[page-ready] 等 ${Math.round(timeoutMs / 1000)}s 后放弃：${url} ${why}`);
  return false;
}