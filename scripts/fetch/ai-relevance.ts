/**
 * A1 粗筛：从「名称 + 一句话简介」判断像不像 AI 产品。
 *
 * 为什么需要这一层：通用 launch 平台和 HN 首页既有 AI 工具也有 VPN、
 * 社交营销、人脸搜索这类产品。此前采集器把所有卡片都当候选，全靠人工在
 * 后台逐条拒，一次 10 条里能用的只有三四条。
 *
 * 这里是**关键词粗筛**，不是语义判断。历史上只看「有没有 AI 词」，结果
 * simply.com（主机/域名）这类站只要 tagline 蹭一句 "AI-powered" 就进来了；
 * 而 PH 的 AI topic 里几乎每个通用产品都会蹭这一句，白名单等于没有筛。
 *
 * 现在改成三段：
 *   1. 强 AI 信号（gpt/llm/agent/generative/transcribe…）→ hit，直接放行
 *   2. 只有弱 AI 词（光一个 "AI"）且命中品类负向词（hosting/domain/vpn…）
 *      → suspect，不剔除但降级到观察区，由人工看一眼
 *   3. 一个 AI 词都没有 → miss（自动源剔除；人工指定只降级，见 judge 的 a1Downgrade）
 *
 * 取向仍是「宁可漏掉，不可放过」：真被误杀的条目会以 rejected 落库，
 * 后台点「恢复」即可救回。
 */
import type { AITool } from "@horizons/shared";

/** 弱信号：单独一个 "AI" 不足以证明产品本体是 AI，通用 SaaS 也这么写 */
const WEAK_AI_PATTERNS: readonly RegExp[] = [
  /\bai\b/i,
  /\ba\.i\./i,
  /\bprompt/i,
  /\brag\b/i,
  /\bembeddings?\b/i,
];

/**
 * 强信号：出现即认为主营是 AI 能力，品类负向词不再否决。
 * 例如「AI agent for web hosting companies」是真产品，不该被 hosting 误杀。
 */
const STRONG_AI_PATTERNS: readonly RegExp[] = [
  /artificial intelligence/i,
  /\bgpt\b/i,
  /\bllms?\b/i,
  /\bai[-\s]?agents?\b/i,
  /\bagentic\b/i,
  /fine[-\s]?tun/i,
  /chatbot|chat\s?bot/i,
  /copilot/i,
  /machine learning|deep learning|neural net/i,
  /generative|\bgen[-\s]?ai\b/i,
  /text[-\s]to[-\s](image|video|speech|audio|voice|text)/i,
  /(image|video|voice|music)\s?gen(eration|erator)?\b/i,
  /transcri(be|pt|ption)/i,
  /summari[sz]e|summarization/i,
  /paraphrase|rewrit(e|ing) (with|using)/i,
  /openai|anthropic|chatgpt|claude|gemini|mistral|llama|stable diffusion|midjourney|deepseek|hugging ?face/i,
];

/**
 * 品类负向词：命中说明主营是主机/域名/建站/电商这类通用服务，不是 AI 产品。
 *
 * 只收「整品类不可能是 AI 原生」的词。像 "automation"、"analytics" 这种
 * AI 产品也会用的词不能进，否则会把整批误降级。
 */
const OFFTOPIC_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "web hosting",
    /\b(web|shared|wordpress|cloud|vps|reseller)\s?host(ing|er)\b/i,
  ],
  ["hosting", /\bhosting\b/i],
  [
    "域名注册",
    /\bdomain (name )?(registration|register)\b|\bdomain registrar\b|\bregistrar\b/i,
  ],
  ["建站平台", /\bwebsite builder\b|\bsite builder\b|\bweb ?site builder\b/i],
  ["VPN", /\bvpn\b/i],
  ["杀毒软件", /\banti-?virus\b|\bantivirus\b/i],
  [
    "电商平台",
    /\b(shopping cart|ecommerce platform|online store builder|merchant of record)\b/i,
  ],
  ["SEO 服务", /\bseo (agency|agencies|services?|consultancy|audit)\b/i],
  ["域名/邮箱", /\bemail hosting\b|\bbusiness email\b/i],
];

/** A1 判定结果 */
export type AiRelevanceKind =
  /** 有强 AI 信号，或只有弱信号但品类不冲突 */
  | "hit"
  /** 只有弱 AI 信号且命中品类负向词：像通用服务蹭 AI，降级不剔除 */
  | "suspect"
  /** 没有任何 AI 信号 */
  | "miss"
  /** 名称与简介都没采到（占位卡），无从判断，不能据此判 A1 */
  | "no-data";

export interface AiRelevance {
  kind: AiRelevanceKind;
  /** 命中的 AI 信号（正则源码），写进日志与后台理由 */
  signal?: string;
  /** 命中的品类负向词，人工核对的依据 */
  offtopic?: string;
}

function firstMatch(
  patterns: readonly RegExp[],
  text: string,
): string | undefined {
  for (const re of patterns) if (re.test(text)) return String(re);
  return undefined;
}

function offTopicSignalOf(text: string): string | undefined {
  for (const [label, re] of OFFTOPIC_PATTERNS) if (re.test(text)) return label;
  return undefined;
}

/** 返回命中的 AI 信号（用于日志），未命中返回 null。保留给老调用方 */
export function aiSignalOf(text: string): string | null {
  return firstMatch([...STRONG_AI_PATTERNS, ...WEAK_AI_PATTERNS], text) ?? null;
}

/**
 * 名称 + 简介的 A1 判定。
 *
 * 只看这两个字段：分类字段在多数源里恒为 "Other"，正文要富化之后才有，
 * 拿它们判会把整批都判成非 AI。
 *
 * domain 只用来识别占位卡（name 直接等于域名），此时返回 no-data ——
 * 没采到 title 和 meta description 的站不能说它「不像 AI 产品」。
 */
export function aiRelevanceOf(
  t: Pick<AITool, "name" | "description"> & { domain?: string },
): AiRelevance {
  const name = (t.name ?? "").trim();
  const desc = (t.description ?? "").trim();
  const text = `${name} ${desc}`.trim();
  const domain = (t.domain ?? "").toLowerCase().replace(/^www\./, "");

  // 占位卡：name 就是域名，desc 空 —— 采集失败，不是「非 AI」
  if (!desc && (!name || name.toLowerCase().replace(/^www\./, "") === domain)) {
    return { kind: "no-data" };
  }
  if (!text) return { kind: "no-data" };

  const offtopic = offTopicSignalOf(text);
  const strong = firstMatch(STRONG_AI_PATTERNS, text);
  if (strong) return { kind: "hit", signal: strong, offtopic };

  const weak = firstMatch(WEAK_AI_PATTERNS, text);
  if (weak) {
    // 「AI 主机商」这类：蹭了 AI 但主营是通用服务 → 降级，交人工
    return offtopic
      ? { kind: "suspect", signal: weak, offtopic }
      : { kind: "hit", signal: weak };
  }

  return { kind: "miss", offtopic };
}

/**
 * 名称 + 简介是否像 AI 产品。
 *
 * suspect 仍算 true：这类条目留下来观察，剔除交给判定端的 a1Downgrade，
 * 粗筛阶段直接扔会连带扔掉「面向主机商的 AI 客服」这种真产品。
 */
export function looksLikeAiProduct(
  t: Pick<AITool, "name" | "description">,
): boolean {
  const kind = aiRelevanceOf(t).kind;
  return kind === "hit" || kind === "suspect";
}
