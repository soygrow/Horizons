/**
 * 目录导入的「判定素材」探测：只抓一次官网首页，纯 HTTP，不起浏览器。
 *
 * 为什么判定前要多抓这一步：
 *   目录站给的简介常常只有一句 marketing copy，模型只看这句话分不清「AI 主机商」
 *   和「AI 写稿工具」，判 skip 的误杀率很高。首页的 title / meta / 小标题 / 正文
 *   加上技术栈，能直接回答「产品本体是不是模型能力」，而且全是免费字段 ——
 *   抓一次约 1~3 秒，比判错一条（占人工复核 + 后面白买一次 Apify）便宜得多。
 *
 * 只做只读 GET：不登录、不点按钮、不抓子页面。定价只判断首页有没有 /pricing 入口，
 * 真正的定价页解析留给富化阶段，避免这里把耗时不大的判定拖成一次爬站。
 */
import type { PageStructure, SiteAudit } from "@horizons/shared";
import { config } from "./config";
import { auditSite } from "./sources/site-audit";

/** 探测结果。字段全部 best-effort：抓不到就是空的，判定那边按「无证据」处理 */
export interface SiteProbe {
  /** 首页抓取是否成功（HTTP 2xx） */
  ok: boolean;
  /**
   * 确定性打不开的原因。有值才允许直接排除：
   *   域名不再解析 / 404 410 451 / 源站 5xx 挂死（521~530）
   * 超时与 403 429 不在这里 —— 那多半是反爬或慢，不等于站没了，留给人工。
   */
  dead?: string;
  status?: number;
  title?: string;
  metaDescription?: string;
  /** h1 + h2，最多 8 条：比正文更能概括产品是什么 */
  headings: string[];
  /** 去标签后的正文前 1600 字，判定时截短再喂给模型 */
  excerpt: string;
  techStack: string[];
  payments: string[];
  /** 首页里出现的 AI 技术痕迹（OpenAI / Claude / prompt / embedding …） */
  aiHints: string[];
  /** 首页有 /pricing 入口 */
  pricing: boolean;
}

/** 首页里的 AI 相关技术信号：命中越多，越像「模型就是产品本体」 */
const AI_HINTS: { re: RegExp; label: string }[] = [
  { re: /openai\.com|api\.openai|\bgpt-[45o]|o[13]-(mini|preview)/i, label: "OpenAI/GPT" },
  { re: /anthropic\.com|claude-(3|4|opus|sonnet|haiku)/i, label: "Anthropic Claude" },
  { re: /generativelanguage\.googleapis|gemini-(pro|flash|ultra)/i, label: "Gemini" },
  { re: /langchain|llamaindex|llama-index/i, label: "LangChain/LlamaIndex" },
  { re: /huggingface|replicate\.com|together\.ai|groq\.com|mistral\.ai/i, label: "模型托管/推理" },
  { re: /\bllms?\b|large language model/i, label: "LLM" },
  { re: /\bprompt(s|ing)?\b/i, label: "Prompt" },
  { re: /\bembedding|vector (store|database|index|search)\b/i, label: "向量/Embedding" },
  { re: /\bagents?\b|\bagentic\b|\bmcp\b/i, label: "Agent" },
  { re: /\bfine-?tun(e|ing)\b|\brag\b/i, label: "微调/RAG" },
  {
    re: /text-to-(image|video|speech)|image generation|diffusion|stable diffusion|\btts\b|speech-to-text|\basr\b/i,
    label: "生成式",
  },
];

/** 只看 GET 结果，不跟随站内跳转：超时压到 12s，99 条默认并发 5 也就三分多钟 */
const PROBE_TIMEOUT_MS = 12_000;

function plainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 从异常里判「这个站确实没了」。
 *
 * 只有 DNS 不解析、4xx 明确不存在、源站 5xx 挂死才算；
 * 403 / 429 / 超时一律不算 —— 那多半是 Cloudflare 挡机器人或站点慢，
 * 当成打不开会把正常产品整批误删。
 */
function deadFromError(e: unknown): string | undefined {
  /*
   * Node 的 fetch 把底层错误塞在 cause 里：DNS 解析失败时 message 只有
   * "fetch failed"，真正的 ENOTFOUND 在 e.cause.code —— 只看 message 会把
   * 死域名当成「超时」放过。所以 message 与 cause 拼在一起匹配。
   */
  const cause = e instanceof Error ? (e as { cause?: unknown }).cause : undefined;
  const causeText =
    cause instanceof Error
      ? `${cause.message} ${(cause as { code?: string }).code ?? ""}`
      : String(cause ?? "");
  const msg = `${e instanceof Error ? e.message : String(e)} ${causeText}`;

  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|NXDOMAIN/i.test(msg)) return "域名无法解析";
  if (/ECONNREFUSED|ETIMEDOUT|UND_ERR|aborted|timeout/i.test(msg)) return undefined;

  const m = /HTTP (\d{3})/.exec(msg);
  if (!m) return undefined;
  const code = Number(m[1]);
  if (code === 404 || code === 410 || code === 451) return `官网返回 ${code}（页面不存在）`;
  if (code === 521 || code === 522 || code === 523 || code === 530) return `官网不可达（HTTP ${code}）`;
  return undefined;
}

function hintsOf(html: string): string[] {
  return AI_HINTS.filter((h) => h.re.test(html)).map((h) => h.label);
}

/** 探测单个域名，永不抛异常 */
export async function probeSite(domain: string): Promise<SiteProbe> {
  const empty: SiteProbe = { ok: false, headings: [], excerpt: "", techStack: [], payments: [], aiHints: [], pricing: false };
  let res: Response;
  try {
    res = await fetch(`https://${domain}`, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { "User-Agent": config.userAgent, Accept: "text/html,application/xhtml+xml" },
    });
  } catch (e) {
    if (process.env.PROBE_DEBUG) console.warn(`[probe] ${domain} 抓取失败：`, e);
    return { ...empty, dead: deadFromError(e) };
  }
  if (!res.ok) {
    return { ...empty, status: res.status, dead: deadFromError(new Error(`HTTP ${res.status}`)) };
  }

  try {
    const html = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const audit = auditSite(html, headers, res.url || `https://${domain}`);
    const page: PageStructure = audit.pageStructure;
    const site: SiteAudit = audit.siteAudit;
    return {
      ok: true,
      status: res.status,
      title: page.title,
      metaDescription: page.metaDescription,
      headings: [...(page.h1 ?? []), ...(page.h2 ?? [])].slice(0, 8),
      excerpt: plainText(html).slice(0, 1600),
      techStack: site.techStack ?? [],
      payments: audit.paymentDetected,
      aiHints: hintsOf(html),
      pricing: /href=["'][^"']*\/pricing/i.test(html),
    };
  } catch {
    // 拿到了 2xx 但解析崩了：当「无证据」，不判死
    return { ...empty, status: res.status };
  }
}

/**
 * 批量探测，返回 domain → probe。
 *
 * 并发压到 5：这些是别人的生产站，一次导入最多几十个域名，跑太快容易被
 * Cloudflare 统一拦成 403，反而把所有条目都判成「无证据」。
 */
export async function probeSites(
  domains: readonly string[],
  concurrency = 5,
  log: (msg: string) => void = (m) => console.log(m),
): Promise<Map<string, SiteProbe>> {
  const out = new Map<string, SiteProbe>();
  if (domains.length === 0) return out;

  let cursor = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(concurrency, domains.length) }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= domains.length) return;
      const domain = domains[idx];
      out.set(domain, await probeSite(domain));
      done++;
      if (done % 20 === 0 || done === domains.length) log(`[probe] ${done}/${domains.length} 官网已探测`);
    }
  });
  await Promise.all(workers);
  return out;
}
