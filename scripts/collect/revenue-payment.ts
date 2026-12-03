/**
 * 收款渠道检测：识别工具官网用什么收钱。
 *
 * 两个阶段：
 *   静态  抓首页 + 定价页 HTML，跑域名正则。快，但只能看到服务端返回的那部分。
 *   渲染  静态没命中才启动无头浏览器，一次进页面采集全部信号：
 *         请求过的 host、window 上的支付全局、cookie 名、点击价格卡后跳转的域名。
 *
 * 为什么必须渲染：
 *   多数 SaaS 的支付 SDK 是运行时注入的（stripe.js 由自己的 bundle 动态 import），
 *   静态 HTML 里连 js.stripe.com 都不出现。实测 40 个「自助结账但识别不出服务商」的站：
 *   加抓 /checkout /billing 新增 0 个；渲染 + 点价格卡后从 8% 提到 19%。
 *   Wappalyzer 的 Stripe 指纹里就含 cookie __stripe_mid —— 那个只有 JS 跑过才存在。
 *
 * 判定口径：
 *   providers  命中的支付服务商
 *   checkout   self-serve   页面上有公开收银台/订阅入口
 *              sales-led   没检测到收银台，但有「联系销售 / 预约演示」
 *              unknown     两样都没有（或抓取失败）。**这是「没看到」，不是「没有」**：
 *                          后端收费、App 内购、登录后才出收银台的站，公开页面永远看不到。
 *
 * 用法：
 *   pnpm exec tsx scripts/collect/revenue-payment.ts --limit 20      # 抽样验证
 *   pnpm exec tsx scripts/collect/revenue-payment.ts                 # 全量（静态；有收入的站再渲染）
 *   pnpm exec tsx scripts/collect/revenue-payment.ts --render-all    # 零信号的站也渲染，慢一倍
 *   pnpm exec tsx scripts/collect/revenue-payment.ts --no-render     # 只跑静态
 *   pnpm exec tsx scripts/collect/revenue-payment.ts --stale 30      # 只重查 30 天前的
 */
import type { Browser, BrowserContext } from "playwright";
import { createD1Client } from "../admin/d1-client";
import { loadToolsSync } from "../lib/d1-tools";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/**
 * 服务商标识 → 特征。宁可少判，也不把「文中提到 Stripe」当成「用 Stripe」。
 *
 * 渲染后才有的信号（host 白名单、全局变量、cookie 名）也写进同一条正则里：
 * 匹配的是把这些来源拼成的一段文本，所以不需要区分「这是 URL 还是 cookie」。
 */
const PROVIDERS: { label: string; pattern: RegExp }[] = [
  {
    label: "Stripe",
    pattern:
      /js\.stripe\.com|checkout\.stripe\.com|buy\.stripe\.com|invoice\.stripe\.com|pay\.stripe\.com|m\.stripe\.network|api\.stripe\.com|__stripe_mid|__stripe_sid|pk_live_|data-stripe=/i,
  },
  {
    label: "Paddle",
    pattern:
      /cdn\.paddle\.com|js\.paddle\.com|buy\.paddle\.com|sandbox-cdn\.paddle\.com|paddle\.io\/v\d|paddlejs|Paddle\.Setup|Paddle\.Environment/i,
  },
  { label: "Lemon Squeezy", pattern: /lemonsqueezy\.com|app\.lemonsqueezy|ls\.sessions|lemon\.js/i },
  { label: "PayPal", pattern: /paypal\.com\/sdk|paypalobjects\.com|smart-payment-button|paypal\.me/i },
  { label: "Chargebee", pattern: /chargebee\.com\/js|js\.chargebee|cb_instance/i },
  { label: "Recurly", pattern: /js\.recurly\.com|recurly\.js/i },
  { label: "Braintree", pattern: /js\.braintreegateway\.com|braintree-web|braintree\.client/i },
  { label: "FastSpring", pattern: /fastspring\.com\/sbl|onsite\.fastspring/i },
  { label: "Gumroad", pattern: /gumroad\.com\/l\/|gumroad\.com\/s\//i },
  { label: "Creem", pattern: /creem\.io|creem\.checkout/i },
  { label: "Polar", pattern: /polar\.sh\/checkout|@polar-sh\/checkout/i },
];

/** 有公开收银台/订阅入口的语言特征（只在这些词命中时推断 self-serve） */
const SELF_SERVE =
  /(start (free )?trial|subscribe|upgrade now|buy now|add to cart|checkout|get started|开始使用|立即购买|立即订阅|免费试用)/i;

/** 销售成单特征 */
const SALES_LED = /(contact sales|book a demo|request a quote|talk to sales|联系我们|预约演示|获取报价|商务合作)/i;

/** 价格卡里可点的付费动作；只点这些，点了页头 CTA 会跳注册页，等于白跑 */
const PLAN_BUTTON =
  /(start (free )?trial|subscribe|upgrade|buy now|get started|choose plan|select plan|开始使用|立即购买|立即订阅|免费试用)/i;

/** 定价页候选：命中第一个能返回 2xx 且含价格或收银台特征的 */
const PRICING_PATHS = ["/pricing", "/price", "/plans", "/zh/pricing"];

interface Probe {
  providers: string[];
  checkout: "self-serve" | "sales-led" | "unknown";
  evidence: string | null;
  ok: boolean;
  /** 命中路径：static = 静态 HTML 就够；render = 必须跑浏览器 */
  via: "static" | "render" | "none";
}

function detect(text: string, source: string): { providers: string[]; evidence: string[] } {
  const providers: string[] = [];
  const evidence: string[] = [];
  for (const p of PROVIDERS) {
    const m = p.pattern.exec(text);
    if (!m) continue;
    providers.push(p.label);
    const around = text.slice(Math.max(0, m.index - 30), m.index + 60).replace(/\s+/g, " ");
    evidence.push(`${p.label}@${source}: ${around}`);
  }
  return { providers, evidence };
}

async function get(url: string, timeoutMs = 9000): Promise<string | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
      redirect: "follow",
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const type = res.headers.get("content-type") ?? "";
    // 只认 HTML：PDF / 图片返回 200 但不含脚本
    if (type && !/text\/html|application\/xhtml/i.test(type)) return null;
    const buf = await res.arrayBuffer();
    // 首页正常在 200KB 内；超过就不解析了，避免把一个 10MB 的 SPA 读进内存
    if (buf.byteLength > 2 * 1024 * 1024) return new TextDecoder().decode(buf.slice(0, 2 * 1024 * 1024));
    return new TextDecoder().decode(buf);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 阶段一：静态 HTML。命中就不必开浏览器，绝大多数站靠这步就够了 */
async function probeStatic(url: string): Promise<Probe> {
  const home = await get(url);
  if (!home) return { providers: [], checkout: "unknown", evidence: "首页抓取失败", ok: false, via: "none" };

  const d = detect(home, "home");
  let providers = d.providers;
  let evidence = d.evidence;

  // 首页通常内联支付 SDK；但不少站只在 pricing 页嵌 checkout，要点进去看
  if (providers.length === 0) {
    for (const p of PRICING_PATHS) {
      const page = await get(new URL(p, url).toString(), 7000);
      if (!page) continue;
      const dp = detect(page, p);
      if (dp.providers.length) {
        providers = dp.providers;
        evidence = dp.evidence;
        break;
      }
      if (SELF_SERVE.test(page) || SALES_LED.test(page)) {
        evidence = evidence.length ? evidence : [`${p} 可访问（无支付脚本）`];
      }
    }
  }

  const hasSelf = providers.length > 0 || SELF_SERVE.test(home);
  const checkout: Probe["checkout"] = hasSelf ? "self-serve" : SALES_LED.test(home) ? "sales-led" : "unknown";
  return {
    providers,
    checkout,
    evidence: evidence.length ? evidence.join(" | ") : null,
    ok: true,
    via: providers.length ? "static" : "none",
  };
}

/** 点价格卡片里的付费按钮（只点祖先 5 层内含价格的，避开页头 CTA） */
async function clickPlanButton(ctx: BrowserContext): Promise<boolean> {
  const page = ctx.pages()[0];
  if (!page) return false;
  return page
    .evaluate((src: string) => {
      const re = new RegExp(src, "i");
      const els = Array.from(document.querySelectorAll("button, a")) as HTMLElement[];
      for (const el of els) {
        const t = (el.innerText ?? "").trim();
        if (!t || t.length > 40 || !re.test(t)) continue;
        let p: HTMLElement | null = el;
        let inCard = false;
        for (let i = 0; i < 5 && p; i++) {
          // 价格卡内一定有 $ / € / £ / ¥ + 数字；页头 CTA 的祖先里没有
          if (/[$€£¥]\s?\d/.test(p.innerText ?? "")) {
            inCard = true;
            break;
          }
          p = p.parentElement;
        }
        if (!inCard) continue;
        el.click();
        return true;
      }
      return false;
    }, PLAN_BUTTON.source)
    .catch(() => false);
}

/**
 * 阶段二：渲染。一次进页面，把所有能看到的信号拼成一段文本再跑同一套正则。
 *
 * 采集顺序：请求域名（脚本/iframe/跳转）+ window 全局 + cookie 名 + 点价格卡后新增的域名。
 * 前三个不需要交互，最后一个才是「点完才加载 stripe.js」那类站的关键。
 */
async function probeRender(browser: Browser, url: string): Promise<Probe> {
  const ctx = await browser.newContext({
    userAgent: UA,
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
  });

  const hosts = new Set<string>();
  ctx.on("request", (r) => {
    try {
      hosts.add(new URL(r.url()).hostname.toLowerCase());
    } catch {
      /* data: / blob: 等忽略 */
    }
  });

  let ok = false;
  try {
    const page = await ctx.newPage();
    const go = async (target: string, timeout: number) => {
      try {
        await page.goto(target, { waitUntil: "domcontentloaded", timeout });
        ok = true;
        await page.waitForTimeout(1200);
      } catch {
        /* 超时也继续，能拿到多少算多少 */
      }
    };

    await go(url, 18000);

    // 全局变量：Stripe.js 加载后挂 window.Stripe，Paddle 挂 window.Paddle
    const globals = await page
      .evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        return ["Stripe", "Paddle", "ls", "PayPal", "braintree", "Chargebee", "recurly", "Creem"]
          .filter((k) => k in w)
          .join(",");
      })
      .catch(() => "");

    const cookies = (await ctx.cookies().catch(() => [])).map((c) => c.name).join(" ");

    // 首页没信号就去定价页再试一次（同一个 context，hosts 继续累积）
    const quick = detect([...hosts].join(" "), "req");
    if (quick.providers.length === 0) {
      await go(new URL("/pricing", url).toString(), 12000);
    }

    const clicked = await clickPlanButton(ctx);
    if (clicked) await page.waitForTimeout(2000);

    const dom = await page.evaluate(() => document.documentElement.outerHTML.slice(0, 600_000)).catch(() => "");

    const blob = [Array.from(hosts).join(" "), globals, cookies, dom].join("\n");
    const d = detect(blob, clicked ? "render+click" : "render");

    const hasSelf = d.providers.length > 0 || SELF_SERVE.test(dom);
    const checkout: Probe["checkout"] = hasSelf ? "self-serve" : SALES_LED.test(dom) ? "sales-led" : "unknown";

    return {
      providers: d.providers,
      checkout,
      evidence: d.evidence.length ? d.evidence.join(" | ") : null,
      ok: ok || clicked,
      via: d.providers.length ? "render" : "none",
    } as Probe;
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function probe(url: string, browser: Browser | null): Promise<Probe> {
  const stat = await probeStatic(url);
  if (stat.providers.length || !browser) return stat;
  if (!stat.ok) return stat;

  const rendered = await probeRender(browser, url).catch(() => null);
  if (!rendered) return stat;

  // 渲染结果优先：它能给出更具体的服务商，且能补上静态判定不准的 checkout
  return {
    providers: rendered.providers.length ? rendered.providers : stat.providers,
    checkout: rendered.checkout !== "unknown" ? rendered.checkout : stat.checkout,
    evidence: rendered.evidence ?? stat.evidence,
    ok: true,
    via: rendered.via,
  };
}

/**
 * 已发布批次里 signal > 0 的域名。
 *
 * 零信号的站本来就没有公开付费入口（没流量或没定价），渲染它们只是白等 30 秒 ——
 * 实测零信号站渲染命中率是个位数，而有收入的站能到两成。这道过滤把全量耗时砍一半。
 */
async function loadRevenueDomains(client: ReturnType<typeof createD1Client>): Promise<Set<string>> {
  const out = new Set<string>();
  const b = await client.query<{ id: string }>(
    `SELECT id FROM revenue_batches WHERE status = 'published' ORDER BY published_at DESC LIMIT 1`,
  );
  const id = b.results[0]?.id;
  if (!id) return out;
  const rows = await client.query<{ domain: string }>(
    `SELECT DISTINCT domain FROM revenue_items WHERE batch_id = ? AND signal > 0`,
    [id],
  );
  for (const r of rows.results) out.add(r.domain);
  return out;
}

function parseArgs(): {
  limit: number | null;
  staleDays: number | null;
  concurrency: number;
  render: boolean;
  renderAll: boolean;
} {
  const argv = process.argv.slice(2);
  const num = (flag: string): number | null => {
    const i = argv.indexOf(flag);
    if (i < 0) return null;
    const v = Number(argv[i + 1]);
    return Number.isFinite(v) ? v : null;
  };
  return {
    limit: num("--limit"),
    staleDays: num("--stale"),
    concurrency: num("--concurrency") ?? 6,
    render: !argv.includes("--no-render"),
    renderAll: argv.includes("--render-all"),
  };
}

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function main() {
  const { limit, staleDays, concurrency, render, renderAll } = parseArgs();
  const { tools, version } = loadToolsSync();
  if (!version) throw new Error("数据源不是 D1（快照兜底），收款检测需要线上 url，请先修好 D1 连接");

  const client = createD1Client();

  // 渲染只给「有收入」的站：零信号的站连付费入口都没有，渲染是纯开销
  const revenueDomains = render && !renderAll ? await loadRevenueDomains(client) : null;

  // 已经查过且够新的站跳过：重算是常态操作，不能每次都把 500 个站抓一遍
  const checked = new Map<string, number>();
  const existing = await client.query<{ domain: string; checked_at: number }>(
    "SELECT domain, checked_at FROM tool_payments",
  );
  for (const r of existing.results) checked.set(r.domain, r.checked_at);

  const cutoff = staleDays === null ? 0 : Date.now() - staleDays * 86_400_000;

  const targets = tools
    .filter((t) => !!t.domain && !!t.url)
    .filter((t) => {
      const at = checked.get(t.domain);
      return at === undefined || at < cutoff;
    })
    .slice(0, limit ?? undefined);

  console.log(
    `[payment] 数据源 ${version} · 工具 ${tools.length} · 待检测 ${targets.length}` +
      (staleDays !== null ? `（>${staleDays} 天未查）` : "") +
      ` · 模式 ${render ? (renderAll ? "静态 + 全量渲染" : `静态 + 渲染有收入站(${revenueDomains?.size ?? 0})`) : "仅静态"}` +
      ` · 并发 ${concurrency}`,
  );

  // 浏览器只在真正需要时才起：静态能命中的站不占用它。
  // CI 上没装 chromium 时降级成纯静态，不能让整次采集挂掉。
  let browser: Browser | null = null;
  if (render) {
    try {
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true });
    } catch (e) {
      console.warn(`[payment] 浏览器启动失败，本次降级为仅静态：${(e as Error).message.slice(0, 120)}`);
    }
  }

  let done = 0;
  let okCount = 0;
  let renderHits = 0;
  const providerHits: Record<string, number> = {};

  try {
    for (const group of chunk(targets, concurrency)) {
      const results = await Promise.all(
        group.map(async (t) => {
          const mayRender = browser !== null && (revenueDomains === null || revenueDomains.has(t.domain));
          return { tool: t, probe: await probe(t.url!, mayRender ? browser : null) };
        }),
      );

      const stmts = results.map(({ tool, probe: p }) => {
        if (p.ok) okCount += 1;
        if (p.via === "render") renderHits += 1;
        for (const x of p.providers) providerHits[x] = (providerHits[x] ?? 0) + 1;
        return {
          sql: `INSERT INTO tool_payments (domain, providers, checkout, evidence, checked_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (domain) DO UPDATE SET
                  providers = excluded.providers,
                  checkout  = excluded.checkout,
                  evidence  = excluded.evidence,
                  checked_at = excluded.checked_at`,
          params: [
            tool.domain,
            JSON.stringify(p.providers),
            p.checkout,
            p.evidence?.slice(0, 400) ?? null,
            Date.now(),
          ] as const,
        };
      });

      await client.batch(stmts);
      done += results.length;
      console.log(
        `[payment] ${done}/${targets.length} 已写入（抓取成功 ${okCount} · 渲染才命中 ${renderHits}）`,
      );
    }
  } finally {
    await browser?.close().catch(() => {});
  }

  const total = await client.query<{ n: number; with_provider: number; self: number; sales: number }>(
    `SELECT COUNT(*) AS n,
            SUM(CASE WHEN providers <> '[]' THEN 1 ELSE 0 END) AS with_provider,
            SUM(CASE WHEN checkout = 'self-serve' THEN 1 ELSE 0 END) AS self,
            SUM(CASE WHEN checkout = 'sales-led' THEN 1 ELSE 0 END) AS sales
       FROM tool_payments`,
  );
  const s = total.results[0];
  console.log(
    `[payment] 完成。库内 ${s?.n ?? 0} 条 · 有支付服务商 ${s?.with_provider ?? 0} · 自助结账 ${s?.self ?? 0} · 销售成单 ${s?.sales ?? 0}`,
  );
  console.log("[payment] 服务商分布:", providerHits);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});