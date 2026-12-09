/**
 * 大模型厂商官网（Anthropic / Kimi / DeepSeek / Qwen / xAI / Mistral / MiniMax）的采集。
 *
 * 为什么单独一个采集器：这批站**都不提供 RSS**（2026-12 实测）。
 *   - Qwen 例外：https://qwen.ai/research/rss 直接可用，已加进 config.rss
 *   - Anthropic / Kimi / MiniMax 是服务端渲染的 Next.js 页面，列表在 <a> 里
 *   - DeepSeek 是 Docusaurus，所有 news 页共用同一个侧边栏菜单
 * 所以这里按站点写正则，而不是做一站通用的 HTML 解析 —— 通用解析抓不准
 * 「哪一段是文章标题」，反而会把导航和页脚当成新闻。
 *
 * 两个刻意的设计：
 *   1. 时间窗用 firstHandLookbackHours（96h）。厂商一周发两三篇，30 小时窗口
 *      等于整批丢掉（12-07 实测 openai-blog 1447 条里 0 条落在 30h 内）。
 *   2. 单个站点失败只记 note、不抛错。官网改版会让正则静默失效，
 *      这种情况必须是「今天少一个源」，而不是「今天没有日报」。
 *
 * 站点结构变化时，跑 `tsx scripts/fetch/daily/official-probe.ts` 重新看结构。
 */

import { dailyConfig } from "../config";
import { getText } from "../http";
import { makeItem, withinWindow, windowStartIso } from "../normalize";
import type { RawItem } from "../types";

interface SiteConfig {
  /** 内部标识，进 note 与 raw，不展示 */
  key: string;
  /** 展示名 */
  label: string;
  /** 列表页（DeepSeek 这类用任一详情页也行，侧边栏是全站共享的） */
  listUrl: string;
  /** 相对链接的拼接前缀 */
  baseUrl: string;
  /** 来源权威度，官方一手给 0.95 */
  authority: number;
  /** 捕获组 1 = 相对路径，捕获组 2 = 标题（允许含内联标签） */
  itemRe: RegExp;
  /** 可选：从路径解析发布日期，返回 ISO */
  dateFromPath?: (p: string) => string | null;
  /**
   * 可选：日期在第 N 个捕获组里（1-based，日期在标题前后都能用）。
   *
   * 优先于 nearbyDate —— 当卡片结构是「链接 → 图片 → 标题 → footer 日期」时，
   * 从链接位置向后找根本够不到本卡片的日期，只能一路取到隔壁卡片的，
   * 结果是整列日期错位一位。把日期写进正则的捕获组就没有这种歧义。
   */
  dateGroup?: number;
  maxItems?: number;
  /**
   * 列表里没有日期时，是否当作「今天新发」收下（默认丢弃）。
   *
   * 只有更新极慢的站才开：Kimi 博客全站 7 篇，没有 datetime 也没有日期文本，
   * 关掉就等于永远收不到；开着最坏是首次把旧文当新，之后被 repeat 机制挡住。
   */
  assumeFresh?: boolean;
  /** 该站是否曾因网络不可达而未能验证结构（本机网络限制，CI 可达） */
  unverified?: boolean;
}

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/**
 * 捕获组里的日期 → ISO。接受 `dateTime="2026-12-04T12:00:00.000Z"` 的完整值，
 * 也接受页面上只写的 `2026-12-04`（当天的 00:00 UTC）。
 * 统一成 ISO 是因为 withinWindow 按字符串比较。
 */
const isoDate = (raw: string | undefined): string | null => {
  if (!raw) return null;
  const t = Date.parse(raw.trim());
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};

/**
 * 从文章标题附近找发布日期。
 *
 * 列表页的日期几乎都写在标题**前面**（Anthropic 是 `<time>Dec 5, 2026</time>`，
 * 中间还夹着分类名），所以往前找 800 字符、往后找 40 字符，取距离最近的。
 *
 * 日期在标题之后的站不要用这个（会取到隔壁卡片的日期），改用 dateGroup。
 */
export function nearbyDate(html: string, index: number): string | null {
  const from = Math.max(0, index - 800);
  const ctx = html.slice(from, index + 40);
  const hits: Array<{ at: number; iso: string }> = [];

  for (const m of ctx.matchAll(/\b([A-Z][a-z]{2})[a-z]* (\d{1,2}), (20\d{2})\b/g)) {
    const mm = MONTHS[m[1].toLowerCase()];
    if (mm) hits.push({ at: m.index ?? 0, iso: `${m[3]}-${mm}-${m[2].padStart(2, "0")}T00:00:00.000Z` });
  }
  for (const m of ctx.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) {
    hits.push({ at: m.index ?? 0, iso: `${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z` });
  }
  if (hits.length === 0) return null;

  // 取离标题最近的那个：一条卡片前面可能还有上一条的日期，取第一个会错位一天以上
  const target = index - from;
  hits.sort((a, b) => Math.abs(a.at - target) - Math.abs(b.at - target));
  return hits[0].iso;
}

/** `/news/news261113/` → 2026-11-13（DeepSeek 的 slug 就带日期） */
const deepseekDate = (p: string): string | null => {
  const m = /news(\d{2})(\d{2})(\d{2})/.exec(p);
  if (!m) return null;
  const [, yy, mm, dd] = m;
  return `20${yy}-${mm}-${dd}T00:00:00.000Z`;
};

/**
 * 站点清单。正则都是照实际 HTML 写的，改动前先跑 official-probe。
 */
export const SITES: SiteConfig[] = [
  {
    key: "anthropic",
    label: "Anthropic News",
    listUrl: "https://www.anthropic.com/news",
    baseUrl: "https://www.anthropic.com",
    authority: 0.95,
    // <a href="/news/xxx"><h3>标题</h3>…（摘要不一定在 p 里，不能强制要求）
    itemRe: /href="(\/news\/[a-z0-9-]{4,})"[^>]*>\s*<h3[^>]*>([\s\S]*?)<\/h3>/gi,
    maxItems: 20,
  },
  {
    key: "kimi",
    label: "Kimi Research",
    listUrl: "https://www.kimi.com/en/blog",
    baseUrl: "https://www.kimi.com",
    authority: 0.9,
    /**
     * <a href="/en/blog/xxx">标题</a>
     *
     * 列表页、文章页、sitemap 全都没有发布日期（2026-12 实测，只有 CDN 图片
     * 路径里带日期，那是图片上传时间）。原先为了收到内容开了 assumeFresh，
     * 结果 7 篇历史文章全被当成「今天新发」，K3 / K3.1 Pro 这种几个月前的
     * 旧文连着进头条。
     *
     * 现在不开：无日期即丢弃。代价是 Kimi 官网一条都收不到，但 Kimi 的真实
     * 发布当天就会被中文媒体（量子位等）和 Interconnects 报出来，比拿旧文
     * 充头条好。哪天官网补了 dateTime，删掉这段注释、正常配正则即可。
     */
    itemRe: /href="(\/en\/blog\/[a-z0-9-]{3,})"[^>]*>([^<]{6,120})</gi,
    maxItems: 15,
  },
  {
    key: "deepseek",
    label: "DeepSeek News",
    listUrl: "https://api-docs.deepseek.com/news/news250325/",
    baseUrl: "https://api-docs.deepseek.com",
    authority: 0.95,
    // Docusaurus 侧边栏：<a class="menu__link" href="/news/news261113/">标题
    itemRe: /href="(\/news\/news\d{6}\/)"[^>]*>([^<]{2,120})</gi,
    dateFromPath: deepseekDate,
    maxItems: 15,
  },
  {
    key: "xai",
    label: "xAI News",
    listUrl: "https://x.ai/news",
    baseUrl: "https://x.ai",
    authority: 0.95,
    // 结构未在本机验证（x.ai 在采集机上不可达，CI 出口在海外）
    itemRe: /href="(\/news\/[a-z0-9-]{4,})"[^>]*>([^<]{4,120})</gi,
    maxItems: 15,
    unverified: true,
  },
  {
    key: "mistral",
    label: "Mistral News",
    listUrl: "https://mistral.ai/news",
    baseUrl: "https://mistral.ai",
    authority: 0.9,
    itemRe: /href="(\/news\/[a-z0-9-]{4,})"[^>]*>([^<]{4,120})</gi,
    maxItems: 15,
    unverified: true,
  },
  {
    key: "minimax",
    label: "MiniMax Blog",
    listUrl: "https://www.minimax.io/blog",
    baseUrl: "https://www.minimax.io",
    authority: 0.95,
    /**
     * 卡片：<a data-scroll-reveal="card" href="/blog/m4"><article><div><img srcset="…"></div>
     *       <div><h2 class="BlogList_title…">标题</h2><footer><time dateTime="2026-02-12T00:00:00.000Z">
     *
     * 三个坑：
     *   1. 全站导航菜单也用 /blog/<slug>，且标题在 <span> 里。用 tempered 的
     *      (?:(?!</a>)[\s\S]) 把匹配限制在同一个 <a> 内，菜单项走不出自己的 </a>。
     *   2. 卡片里 <img srcset> 有 8 个尺寸、每条 URL 近 200 字符，href 到 <h2>
     *      实测在 1500–3000 字符之间，上限给 4000（原来按 900 写，命中 0 条）。
     *   3. 日期在标题之后的 footer 里。用 dateGroup 直接捕获，不走 nearbyDate ——
     *      从链接位置向后找够不到本卡片的日期，会取到上一条的，整列错位。
     */
    itemRe: /href="(\/blog\/[a-z0-9-]{2,})"(?:(?!<\/a>)[\s\S]){0,4000}?<h2[^>]*>([\s\S]{4,180}?)<\/h2>[\s\S]{0,200}?dateTime="([^"]{8,40})"/gi,
    dateGroup: 3,
    maxItems: 20,
  },
];

/** 去掉标题里的内联标签、压缩空白、反转义常见实体 */
const clean = (s: string): string =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export interface OfficialResult {
  items: RawItem[];
  notes: string[];
}

export async function collectOfficial(sites: SiteConfig[] = SITES): Promise<OfficialResult> {
  const since = windowStartIso(dailyConfig.firstHandLookbackHours);
  const items: RawItem[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();

  for (const site of sites) {
    try {
      const html = await getText(site.listUrl);
      const re = new RegExp(site.itemRe.source, site.itemRe.flags.includes("g") ? site.itemRe.flags : `${site.itemRe.flags}g`);
      let kept = 0;
      let all = 0;
      let undated = 0;
      for (const m of html.matchAll(re)) {
        const [, href, rawTitle] = m;
        if (!href) continue;
        const title = clean(rawTitle ?? "");
        if (title.length < 4) continue;
        const url = href.startsWith("http") ? href : `${site.baseUrl}${href}`;
        if (seen.has(url)) continue;
        seen.add(url);
        all++;
        const publishedAt =
          (site.dateFromPath ? site.dateFromPath(href) : null) ??
          (site.dateGroup ? isoDate(m[site.dateGroup]) : null) ??
          nearbyDate(html, m.index ?? 0) ??
          (site.assumeFresh ? new Date().toISOString() : null);
        // 没有日期的站宁可丢：把三年前的公告当成「今天变的事」，比少一条糟得多
        if (!publishedAt) {
          undated++;
          continue;
        }
        if (!withinWindow({ publishedAt } as RawItem, since)) continue;
        // 这里**不做** isAiRelevant 过滤：采的就是大模型厂商官网，每条都是模型/
        // 产品动态。标题常常只写型号（「MiniMax M4: The Intelligence Frontier」），
        // 一个 AI 词都没有，过滤会把最重要的发布判成无关。AI 词表留给媒体源用。
        const item = makeItem({
          source: "rss",
          sourceItemId: `${site.key}:${href}`,
          title,
          url,
          author: site.label,
          publishedAt,
          firstHand: true,
          raw: { officialSite: site.key, authority: site.authority },
        });
        item.signals = { ...item.signals, authority: site.authority };
        items.push(item);
        kept++;
        if (site.maxItems && kept >= site.maxItems) break;
      }
      notes.push(
        `${site.label} ${kept}/${all}${undated > 0 ? `（${undated} 条无日期已丢）` : ""}${
          site.unverified ? "（结构未验证）" : ""
        }`,
      );
    } catch (e) {
      notes.push(`${site.label} 抓取失败：${(e as Error).message.slice(0, 60)}`);
    }
  }

  return { items, notes };
}