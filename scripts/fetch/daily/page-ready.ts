/**
 * 等当期页面真的能打开。
 *
 * 日报是静态页（`getStaticPaths` 只覆盖已经存在的期），所以「404 变 200」
 * 就是「这一期已经上线」的可靠信号 —— 比等 Deploy Site 的 run 状态更贴近
 * 读者实际会遇到的结果。
 *
 * 用途：推送正文时想把详情链接一起带上，但 dispatch 只是排队，构建要几分钟。
 * 探到就绪再发，链接必然点得开；探不到就由调用方降级成「不带链接但正文照发」，
 * 而不是发一条点开是 404 的链接，也不是拆成两条消息。
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 页面是否已上线：200 + 正文含该日期，两者都满足才算数 */
async function isLive(url: string, date: string): Promise<boolean> {
  try {
    // 带随机参数绕过边缘缓存：刚构建完时旧缓存里可能还是那个 404
    const res = await fetch(`${url}?probe=${Date.now()}`, {
      headers: { "Cache-Control": "no-cache" },
    });
    if (!res.ok) return false;
    const html = await res.text();
    return html.includes(date);
  } catch {
    return false;
  }
}

/**
 * 轮询到就绪为止。返回 true = 可以带链接推送，false = 超时（调用方降级）。
 * 不在这里抛错：等不到页面不该让整期推送失败。
 */
export async function waitForPage(
  url: string,
  date: string,
  timeoutMs = 600_000,
  intervalMs = 10_000,
): Promise<boolean> {
  const startedAt = Date.now();
  let attempts = 0;

  while (Date.now() - startedAt < timeoutMs) {
    attempts++;
    if (await isLive(url, date)) {
      const waited = Math.round((Date.now() - startedAt) / 1000);
      console.log(`[page-ready] ${url} 已上线（第 ${attempts} 次探测，等待 ${waited}s）`);
      return true;
    }
    // 10 分钟会探几十次，逐条打印只剩噪音：每 6 次（约 1 分钟）报一次进度
    if (attempts % 6 === 0) {
      console.log(`[page-ready] 已等 ${Math.round((Date.now() - startedAt) / 1000)}s，页面仍未上线`);
    }
    await sleep(intervalMs);
  }

  console.warn(`[page-ready] 等 ${Math.round(timeoutMs / 1000)}s 后 ${url} 仍未上线`);
  return false;
}