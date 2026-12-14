/**
 * 外部目录站导入的公共件：类型 + 轻量 HTTP + 域名归一。
 *
 * 与 Product Hunt / HN 那些源的差别：这里的产出**只有域名、名称、简介**，
 * 不碰热度、不买流量、不做判定 —— 用途是往候选池里补新工具域名，
 * 等人工在后台勾选后再走既有的富化（流量）链路。
 *
 * 所以三个源（TrustMRR / IndieMakerList / AI IDE List）都只实现
 * 「拉列表 → 归一成 ImportedTool[]」，落库与去重由 scripts/admin/import-sources.ts 统一做。
 */
import { getDomain } from "tldts";

export interface ImportedTool {
  /** 展示名；源站没有就用域名主体 */
  name: string;
  /** 注册域（不带 www、不带路径），落库的 item_key 就是它 */
  domain: string;
  description: string;
  /** 该条目在源站上的页面，仅供后台追溯 */
  sourceUrl: string;
}

export const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * 抓取源的可选参数。
 *
 * `skipUrls` 是「已经进过候选池的条目的源站地址」（来自 card.sourceUrl）。源模块
 * 应该用它**在列表阶段就过滤**，而不是照抓不误、等落库再去重：目录源的列表里
 * 只有 slug，官网必须抓详情页才拿得到，所以详情页是这里最贵的资源 ——
 * 一条已经导过的站再抓一次，等于白占一份限流配额。
 */
export interface FetchOptions {
  skipUrls?: ReadonlySet<string>;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 429（限流）专用错误。
 *
 * 为什么单列一个类型：4xx 一律「放弃这一条」是合理的默认，但限流不是条目问题，
 * 是「此刻的出口 IP 不行」。调用方需要知道冷却多久、并且能据此停下整条流水线 ——
 * 继续按原速往下打，只会让剩下的几百条请求全部落在同一个限流窗口里，
 * 既拿不到数据，还可能把惩罚期拖长。
 */
export class RateLimitError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
    /** 建议冷却时长：优先取 Retry-After，拿不到就按 CDN 常见窗口给 30 秒 */
    readonly waitMs: number,
  ) {
    super(`HTTP ${status}（限流）${url}`);
    this.name = "RateLimitError";
  }
}

/**
 * 带超时与重试的 GET。
 *
 * 这些目录站都很慢（IndieMakerList 的 /products/ 实测 30–47 秒），
 * 默认 30 秒必然超时；重试只对网络错误与 5xx 生效，4xx 直接放弃 ——
 * 被墙/被限流时重试三次只会把整个 Action 拖到超时。
 *
 * `throwOn429` 是给「批量抓同一站几百个详情页」的场景准备的：那些调用方
 * 需要区分「这条没内容」与「整个站开始拒绝我」，前者跳过，后者必须停下。
 * 不传时行为不变（429 也走 4xx 分支，放弃这一条）。
 */
export async function getText(
  url: string,
  opts: {
    timeoutMs?: number;
    retries?: number;
    headers?: Record<string, string>;
    throwOn429?: boolean;
  } = {},
): Promise<string | null> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const retries = opts.retries ?? 2;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          ...(opts.headers ?? {}),
        },
      });
      if (!res.ok) {
        // 429 在 4xx 里单独摘出来：它带得出冷却时间，且调用方可能想整体暂停
        if (res.status === 429 && opts.throwOn429) {
          const retryAfter = Number(res.headers.get("retry-after"));
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 30_000;
          throw new RateLimitError(url, 429, waitMs);
        }
        if (res.status < 500) {
          console.warn(`[import] ${url} → HTTP ${res.status}，放弃`);
          return null;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.text();
    } catch (e) {
      // 限流不能进重试循环：原样抛给调用方去冷却，这里退避没有任何意义
      if (e instanceof RateLimitError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      if (attempt === retries) {
        console.warn(`[import] ${url} 抓取失败（${msg}）`);
        return null;
      }
      await sleep(1500 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export async function postJson<T>(
  url: string,
  body: unknown,
  opts: { timeoutMs?: number } = {},
): Promise<T | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 30_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "User-Agent": UA,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.warn(`[import] POST ${url} → HTTP ${res.status}`);
      return null;
    }
    return (await res.json()) as T;
  } catch (e) {
    console.warn(`[import] POST ${url} 失败：`, e instanceof Error ? e.message : e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 域名归一：只保留注册域。
 *
 * 与采集链路其余部分同一口径（tldts 的 getDomain），所以 a.com 与
 * www.a.com/path 会撞成同一条，不会在候选池里留下两份。
 * 拿不到注册域（裸 IP、localhost、非法 URL）就返回 null，由调用方丢弃。
 */
export function normalizeDomain(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const withScheme = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try {
    const host = new URL(withScheme).hostname.replace(/^www\./i, "").toLowerCase();
    const d = getDomain(host) ?? host;
    if (!d || !d.includes(".") || d.includes(" ")) return null;
    return d;
  } catch {
    return null;
  }
}

/** 从域名生成兜底名称：my-tool.com → My Tool */
export function nameFromDomain(domain: string): string {
  const base = domain.split(".")[0] ?? domain;
  return base
    .split(/[-_]+/)
    .filter(Boolean)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(" ");
}

/** HTML 实体只解最常见的几种：目录站的简介里偶尔带 &#x27; / &amp; */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
