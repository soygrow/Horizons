/**
 * 收款渠道检测：抓工具官网首页与定价页，识别它用什么收钱。
 *
 * 为什么必须重抓，不能读现有字段：
 * 采集阶段其实已经检测过一次（`scripts/fetch/sources/site-audit.ts` 里的
 * PAYMENT_PROVIDERS 正则），但结果只进了 LLM prompt，**没有落库** ——
 * `siteAudit` 只存了 techStack / analytics / outboundDomains，
 * `paymentDetected` 被丢掉了。detail JSON 里那个同名字段是 LLM 写的中文句子，
 * 里面「未检测到 Stripe」也会命中 stripe 关键词，直接用会把没接入的标成接入。
 *
 * 所以这里做一次干净的、可复现的检测，结果落 tool_payments 表，供榜单复用。
 *
 * 判定口径：
 *   providers  命中的支付服务商（Stripe / Paddle / Lemon Squeezy / PayPal …）
 *   checkout   self-serve  页面里有公开收银台或订阅按钮
 *              sales-led   没检测到收银台，但有「联系销售 / 预约演示 / 询价」
 *              unknown     两样都没有（或抓取失败）
 *
 * 用法：
 *   pnpm exec tsx scripts/collect/revenue-payment.ts --limit 20   # 抽样验证
 *   pnpm exec tsx scripts/collect/revenue-payment.ts              # 全量
 *   pnpm exec tsx scripts/collect/revenue-payment.ts --stale 7    # 只重查 7 天前的
 */
import { createD1Client } from "../admin/d1-client";
import { loadToolsSync } from "../lib/d1-tools";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/** 服务商标识 → 脚本/域名特征。宁可少判，也不把「提到 Stripe」当成「用 Stripe」 */
const PROVIDERS: { label: string; pattern: RegExp }[] = [
  { label: "Stripe", pattern: /js\.stripe\.com|checkout\.stripe\.com|buy\.stripe\.com|stripe\.network|data-stripe=/i },
  { label: "Paddle", pattern: /cdn\.paddle\.com|js\.paddle\.com|buy\.paddle\.com|paddle\.io\/v\d|paddlejs/i },
  { label: "Lemon Squeezy", pattern: /lemonsqueezy\.com|app\.lemonsqueezy|ls\.sessions/i },
  { label: "PayPal", pattern: /paypal\.com\/sdk|paypalobjects\.com|smart-payment-button/i },
  { label: "Chargebee", pattern: /chargebee\.com\/js|js\.chargebee/i },
  { label: "Recurly", pattern: /js\.recurly\.com/i },
  { label: "Braintree", pattern: /js\.braintreegateway\.com|braintree-web/i },
  { label: "FastSpring", pattern: /fastspring\.com\/sbl|onsite\.fastspring/i },
  { label: "Gumroad", pattern: /gumroad\.com\/l\/|gumroad\.com\/s\//i },
  { label: "Creem", pattern: /creem\.io/i },
];

/** 有公开收银台/订阅入口的语言特征（只在这些词命中时推断 self-serve） */
const SELF_SERVE = /(start (free )?trial|subscribe|upgrade now|buy now|add to cart|checkout|开始使用|立即购买|立即订阅|免费试用)/i;

/** 销售成单特征 */
const SALES_LED = /(contact sales|book a demo|request a quote|talk to sales|联系我们|预约演示|获取报价|商务合作)/i;

/** 定价页候选：命中第一个能返回 2xx 且含价格或收银台特征的 */
const PRICING_PATHS = ["/pricing", "/price", "/plans", "/zh/pricing"];

interface Probe {
  providers: string[];
  checkout: "self-serve" | "sales-led" | "unknown";
  evidence: string | null;
  ok: boolean;
}

function detect(html: string): { providers: string[]; evidence: string | null } {
  const providers: string[] = [];
  let evidence: string | null = null;
  for (const p of PROVIDERS) {
    const m = p.pattern.exec(html);
    if (m) {
      providers.push(p.label);
      evidence ??= `${p.label}: ${html.slice(Math.max(0, m.index - 40), m.index + 80).replace(/\s+/g, " ")}`;
    }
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

async function probe(domain: string, url: string): Promise<Probe> {
  const home = await get(url);
  if (!home) return { providers: [], checkout: "unknown", evidence: "首页抓取失败", ok: false };

  let providers = detect(home).providers;
  let evidence = detect(home).evidence;

  // 首页通常内联支付 SDK；但不少站只在 pricing 页嵌 checkout，要点进去看
  if (providers.length === 0) {
    for (const p of PRICING_PATHS) {
      const page = await get(new URL(p, url).toString(), 7000);
      if (!page) continue;
      const d = detect(page);
      if (d.providers.length) {
        providers = d.providers;
        evidence = `${p} ${d.evidence}`;
        break;
      }
      // 定价页存在但没有支付脚本：留作 sales-led 证据，继续看下一个路径
      if (SELF_SERVE.test(page) || SALES_LED.test(page)) {
        evidence = evidence ?? `${p} 可访问（无支付脚本）`;
      }
    }
  }

  const hasSelf = providers.length > 0 || SELF_SERVE.test(home);
  const checkout: Probe["checkout"] = hasSelf ? "self-serve" : SALES_LED.test(home) ? "sales-led" : "unknown";
  return { providers, checkout, evidence, ok: true };
}

function parseArgs(): { limit: number | null; staleDays: number | null; concurrency: number } {
  const argv = process.argv.slice(2);
  const num = (flag: string): number | null => {
    const i = argv.indexOf(flag);
    if (i < 0) return null;
    const v = Number(argv[i + 1]);
    return Number.isFinite(v) ? v : null;
  };
  return { limit: num("--limit"), staleDays: num("--stale"), concurrency: num("--concurrency") ?? 6 };
}

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function main() {
  const { limit, staleDays, concurrency } = parseArgs();
  const { tools, version } = loadToolsSync();
  if (!version) throw new Error("数据源不是 D1（快照兜底），收款检测需要线上 url，请先修好 D1 连接");

  const client = createD1Client();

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
      (staleDays !== null ? `（>${staleDays} 天未查）` : ""),
  );

  let done = 0;
  let okCount = 0;
  const providerHits: Record<string, number> = {};

  for (const group of chunk(targets, concurrency)) {
    const results = await Promise.all(
      group.map(async (t) => ({ tool: t, probe: await probe(t.domain, t.url!) })),
    );

    const stmts = results.map(({ tool, probe: p }) => {
      if (p.ok) okCount += 1;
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
    console.log(`[payment] ${done}/${targets.length} 已写入（抓取成功 ${okCount}）`);
  }

  const total = await client.query<{ n: number; with_provider: number; self: number; sales: number }>(
    `SELECT COUNT(*) AS n,
            SUM(CASE WHEN providers <> '[]' THEN 1 ELSE 0 END) AS with_provider,
            SUM(CASE WHEN checkout = 'self-serve' THEN 1 ELSE 0 END) AS self,
            SUM(CASE WHEN checkout = 'sales-led' THEN 1 ELSE 0 END) AS sales
       FROM tool_payments`,
  );
  const s = total.results[0];
  console.log(`[payment] 完成。库内 ${s?.n ?? 0} 条 · 有支付服务商 ${s?.with_provider ?? 0} · 自助结账 ${s?.self ?? 0} · 销售成单 ${s?.sales ?? 0}`);
  console.log("[payment] 服务商分布:", providerHits);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});