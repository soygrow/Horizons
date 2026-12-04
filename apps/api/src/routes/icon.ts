import { Hono } from "hono";
import type { Env } from "../env";

/**
 * 站点图标代理：GET /api/icon/:domain
 *
 * 为什么不让前端直连第三方：原来 <img src="https://icons.duckduckgo.com/ip3/...">
 * 是客户端去拉，DuckDuckGo 在中国大陆不可达，用户那边就是一片破图 / 空白格。
 * 改成同域代理后，抓取发生在 Cloudflare 边缘，读者的网络只看到本站请求。
 *
 * 顺序是「准确度优先」而不是「成功率优先」：
 *   1. apple-touch-icon  —— 站点自己给的方形大图，比 favicon.ico 清晰
 *   2. favicon.ico       —— 兜底，老站都有
 *   3. Google s2         —— 站点没放 icon 时它替我们解析一次
 *   4. DuckDuckGo        —— 最后再试
 *
 * 全失败返回 404，前端在图片下面永远垫着一个首字母方块，所以最差也只是
 * 看到首字母，不会出现空白的方框。
 */
export const icon = new Hono<{ Bindings: Env }>();

const DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(\.(?!-)[a-z0-9-]{1,63})+$/i;

/** 内网 / 回环 / 链路本地：防止被当成 SSRF 跳板 */
function isPrivateHost(domain: string): boolean {
  return /^(localhost|.*\.local|.*\.internal)$/i.test(domain) ||
    /^(\d{1,3}\.){3}\d{1,3}$/.test(domain) ||
    /^(0|10|127|169\.254|192\.168)\./.test(domain) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(domain);
}

function candidates(domain: string): string[] {
  return [
    `https://${domain}/apple-touch-icon.png`,
    `https://${domain}/favicon.ico`,
    `https://www.google.com/s2/favicons?domain=${domain}&sz=64`,
    `https://icons.duckduckgo.com/ip3/${domain}.ico`,
  ];
}

icon.get("/:domain", async (c) => {
  const domain = c.req.param("domain").toLowerCase();
  if (!DOMAIN_RE.test(domain) || isPrivateHost(domain)) {
    return c.body(null, 400, { "cache-control": "no-store" });
  }

  const cacheKey = new Request(new URL(`/api/icon/${domain}`, c.req.url).toString());
  const cache = (caches as unknown as { default?: Cache }).default;
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  for (const url of candidates(domain)) {
    try {
      const res = await fetch(url, {
        headers: { accept: "image/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(4000),
      });
      const type = res.headers.get("content-type") ?? "";
      // 不少站对 /favicon.ico 回 HTML 错误页，必须校验类型，否则会把 HTML 当图片
      if (!res.ok || !type.startsWith("image/")) continue;
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 100) continue;

      const out = new Response(buf, {
        headers: {
          "content-type": type,
          // 图标几乎不变，长缓存；域名换了图也就是一周内自然过期
          "cache-control": "public, max-age=604800, immutable",
        },
      });
      if (cache) c.executionCtx.waitUntil(cache.put(cacheKey, out.clone()));
      return out;
    } catch {
      /* 换下一个来源 */
    }
  }

  return c.body(null, 404, { "cache-control": "public, max-age=3600" });
});