/**
 * L3 语义复核：问一次模型「这个站的核心卖点是不是 AI 能力」。
 *
 * 为什么关键词判不准：A1 只能看名称和简介里有没有 AI 字眼。通用 SaaS 的
 * tagline 几乎都会蹭一句 "AI-powered"，一个 \bai\b 就把它们放进来了；
 * 反过来，真正做 AI 的站（比如名字是品牌词、简介一句话带过）也可能漏掉。
 * 关键词是「宁可漏掉」的粗筛，这一层是发布前的语义闸门。
 *
 * 成本：一次调用约 300 token 输入 + 80 输出，比买一次 vortex 流量
 * （40~90 秒 + $0.00001/域，还常常查不到）便宜且快，所以值得对可疑条目跑。
 *
 * 失败一律返回 null：模型不可用不该把整轮采集打回去，退回关键词结论即可。
 */
import type { AITool } from "@horizons/shared";
import { chatJSON, hasLLM } from "./sources/llm";

export interface RelevanceVerdict {
  /** 产品本体是不是以 AI 能力为核心卖点 */
  isAi: boolean;
  /** 0~1 模型自评置信度 */
  confidence: number;
  /** 20 字以内的中文概括，直接写进后台拒绝理由 */
  coreClaim: string;
}

const SYSTEM = `你是 AI 工具榜的准入审核员。判断一个网站的产品本体是不是「以 AI 能力为核心卖点」的工具。

判定口径：
- 是（isAi=true）：核心流程依赖模型能力。包括两类：
  ① AI 应用——AI 写作、生图、视频、客服、转写、编程助手、搜索、Agent、世界模型；
  ② 围绕模型的配套基础设施——LLM 网关与路由、模型评测、prompt 管理、向量检索、AI 应用可观测/安全/数据。这些产品抽掉 AI 就不存在，属于本榜受众会做的方向。
- 不是（isAi=false）：核心流程与模型无关，AI 只是附加功能或纯营销词。例如虚拟主机、域名、建站平台、剪贴板、笔记、表单、项目管理、纯 SEO 工具、DevOps、招聘、电商、返利、VPN、健康管理、健身器材电商。
- 判断方法：把 AI 抽掉，核心流程是否照旧成立？成立就是 false。
- 唯一例外：模型厂商自家官网（openai.com、anthropic.com、deepseek.com 这类）和大模型开放平台判 false —— 那是厂商入口，不是受众要复刻的工具。

只输出 JSON 对象，不要任何解释：
{"isAi": true 或 false, "confidence": 0 到 1 之间的小数, "coreClaim": "不超过 20 字的中文短语，说明它在卖什么"}`;

interface LLMOut {
  isAi?: unknown;
  confidence?: unknown;
  coreClaim?: unknown;
}

/** 单条复核。没有 key、没有文本、调用失败都返回 null（调用方保持原结论） */
export async function llmRelevanceOf(
  t: Pick<AITool, "name" | "description" | "domain">,
): Promise<RelevanceVerdict | null> {
  if (!hasLLM()) return null;
  const name = (t.name ?? "").trim();
  const desc = (t.description ?? "").trim();
  // 品牌名 + 一句 tagline 都没有时，模型也只能瞎猜
  if ((name + desc).trim().length < 3) return null;

  try {
    /*
     * max_tokens 给 2000 而不是 200：百炼的 flash 是思考模型，实测一次判定
     * 会先花掉约 1300 token 的 reasoning，预算 200 时必然返回空内容，
     * 触发一次「加预算重试」——每条白打一次请求。上限不产生成本，
     * 实际按用量计费，给足反而更省。
     */
    const out = await chatJSON<LLMOut>(
      SYSTEM,
      `域名：${t.domain}\n名称：${name || "（无）"}\n简介：${desc || "（无）"}`,
      2000,
      0,
    );
    if (typeof out?.isAi !== "boolean") return null;
    const conf = Number(out.confidence);
    return {
      isAi: out.isAi,
      confidence: Number.isFinite(conf) ? Math.min(Math.max(conf, 0), 1) : 0.5,
      coreClaim: String(out.coreClaim ?? "").slice(0, 40),
    };
  } catch (e) {
    console.warn(
      `[relevance] ${t.domain} 复核失败，按关键词结论处理：${e instanceof Error ? e.message : String(e)}`,
    );
    return null;
  }
}

/**
 * 批量复核，并发 4。
 *
 * 并发不能大：采集链路本来就在打 LLM 网关，翻页 + 判定同时压上去容易触发限流，
 * 而这一层的结论只影响 tier，慢一点没关系。
 */
export async function assessRelevanceBatch(
  tools: Array<Pick<AITool, "name" | "description" | "domain">>,
  opts: { concurrency?: number; limit?: number } = {},
): Promise<Map<string, RelevanceVerdict>> {
  const out = new Map<string, RelevanceVerdict>();
  if (!hasLLM() || tools.length === 0) return out;

  const limit =
    opts.limit && opts.limit > 0
      ? Math.min(opts.limit, tools.length)
      : tools.length;
  const queue = tools.slice(0, limit);
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 8));
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const i = cursor++;
      if (i >= queue.length) return;
      const t = queue[i];
      const v = await llmRelevanceOf(t);
      if (v) out.set(t.domain.toLowerCase(), v);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return out;
}

/** 后台理由：审核员要能直接看懂「为什么判它非 AI」 */
export function relevanceReasonOf(v: RelevanceVerdict): string {
  const pct = Math.round(v.confidence * 100);
  const claim = v.coreClaim ? `「${v.coreClaim}」` : "";
  return `A1 语义复核：${claim}核心卖点不是 AI（置信 ${pct}%）`;
}
