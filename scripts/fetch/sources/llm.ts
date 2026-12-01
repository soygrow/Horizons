// LLM 客户端（OpenAI 兼容接口）：中文描述 / 分类 / 定价提取 / 机会榜成稿
//
// 供应商通过环境变量切换，调用点不用改：
//   LLM_BASE_URL  OpenAI 兼容 base（如 https://dashscope.aliyuncs.com/compatible-mode/v1），
//                 直接写完整的 /chat/completions 也认
//   LLM_API_KEY   百炼 / DeepSeek / 任何兼容网关的 key
//   LLM_MODEL     模型名，必须是该端点下真实存在的名字
//
// 三者都留空时行为与历史版本一致：DeepSeek 官方 + deepseek-flash + DEEPSEEK_API_KEY。
import { proxyPostJSON } from "../proxy";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-flash";

/** key：LLM_API_KEY 优先，回落到旧的 DEEPSEEK_API_KEY（老 CI secret 不用马上改名） */
export function llmKey(): string {
  return (process.env.LLM_API_KEY ?? "").trim() || (process.env.DEEPSEEK_API_KEY ?? "").trim();
}

export function llmModel(): string {
  return (process.env.LLM_MODEL ?? "").trim() || DEFAULT_MODEL;
}

/** 完整对话地址：只写 base 或写全路径都行，尾部斜杠会被吃掉 */
export function llmEndpoint(): string {
  const base = ((process.env.LLM_BASE_URL ?? "").trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
}

/** 只用于日志与错误提示，不参与请求 */
export function llmLabel(): string {
  const url = llmEndpoint();
  if (/dashscope|aliyuncs/.test(url)) return "阿里云百炼";
  if (/deepseek/.test(url)) return "DeepSeek";
  try {
    return new URL(url).hostname;
  } catch {
    return "LLM";
  }
}

export function hasLLM(): boolean {
  return llmKey().length > 0;
}

/** 网络类错误与限流 / 5xx 才重试；4xx 参数错误重试也没用 */
const RETRIES = Number(process.env.LLM_RETRIES ?? 2);
const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 90_000);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 把 undici 塞在 cause 里的真实原因摊开。
 *
 * 原生 fetch 对外只说一句 "fetch failed"，真因（ENOTFOUND / ECONNRESET /
 * TLS 握手失败）全在 e.cause 里。不打出来的话，CI 日志里看到的就是一行
 * `[policy] 价值判定失败：fetch failed`，完全分不清是 DNS、被墙还是证书问题。
 */
function errDetail(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  const inner = [cause?.code, cause?.message].filter(Boolean).join(" / ");
  return inner ? `${e.message}（${inner}）` : e.message;
}

/** 只用于日志：别把 key 打出来 */
function endpointHost(): string {
  try {
    return new URL(llmEndpoint()).host;
  } catch {
    return "未知端点";
  }
}

/**
 * 「模型没写完」专用错误：被 max_tokens 掐断、返回空内容、或半截 JSON。
 *
 * 和普通错误分开是因为补救方式不同——原样再问一次大概率还是同样的长度，
 * 得先把 token 预算抬高；抬不动就得让调用方把话说短。
 */
export class IncompleteOutputError extends Error {
  /** 是否属于「写到一半被掐断」（而不是「写完了但 JSON 不合法」） */
  readonly truncated: boolean;
  constructor(message: string, truncated: boolean) {
    super(message);
    this.name = "IncompleteOutputError";
    this.truncated = truncated;
  }
}

function retryable(e: unknown): boolean {
  if (e instanceof IncompleteOutputError) return true;
  if (!(e instanceof Error)) return false;
  // 偶发返回内容被截断，重试通常就能过
  if (e instanceof SyntaxError) return true;
  const code = String((e as { cause?: { code?: string } }).cause?.code ?? "");
  const text = `${e.message} ${code}`;
  if (/UND_ERR|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|socket hang up|fetch failed|timeout/i.test(text)) {
    return true;
  }
  return /请求失败 (429|5\d\d)/.test(e.message);
}

/** 响应里我们真正用到的字段（网关的 OpenAI 兼容体，字段名以实测为准） */
interface ChatResponse {
  choices?: Array<{
    message?: { content?: string; reasoning_content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: {
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

/** 单次输出预算的硬上限：再高多数模型会直接 400 */
const HARD_MAX_OUTPUT = 32_000;

/** 日志里贴一小段样本：整段正文倒进 CI 既没用又难读 */
function snippet(text: string, max = 160): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** 模型偶尔仍会套 ```json 或前后加客套话，先把 JSON 本体剥出来 */
function extractJSON(text: string): string {
  const t = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  const body = (fenced ? fenced[1] : t).trim();
  if (body.startsWith("{") || body.startsWith("[")) return body;
  const start = body.search(/[[{]/);
  const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
  return start >= 0 && end > start ? body.slice(start, end + 1) : body;
}

/** 用量摘要：思考模型把预算全烧在 reasoning 上时，一眼就能看出来 */
function usageText(usage: ChatResponse["usage"]): string {
  if (!usage) return "";
  const parts: string[] = [];
  if (typeof usage.completion_tokens === "number") parts.push(`${usage.completion_tokens} tokens`);
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  if (typeof reasoning === "number" && reasoning > 0) parts.push(`其中思考 ${reasoning}`);
  return parts.length ? `，用量 ${parts.join(" / ")}` : "";
}

/** 截断后重试的预算：翻倍，但不越过 LLM_MAX_OUTPUT 与硬上限 */
function growLimit(limit: number, cap: number): number {
  const ceil = Math.min(cap > 0 ? cap : HARD_MAX_OUTPUT, HARD_MAX_OUTPUT);
  return Math.min(Math.max(limit * 2, limit + 1500), ceil);
}

/**
 * 默认模型由 LLM_MODEL 决定，未配置时 deepseek-flash（DeepSeek 官方 API 当前有效名，
 * 对应 V4.1-Flash-1017）。描述/分类/翻译等常规任务与机会榜成稿（长 JSON 输出）都走它。
 *
 * 换到输出上限更低的模型（如 qwen-plus 8192）时，调用方传的 maxTokens 会被该模型
 * 直接 400 拒绝 —— 用 LLM_MAX_OUTPUT 在环境变量里压住上限，不必改代码。
 *
 * 注意 LLM_MAX_OUTPUT 是「所有调用」的天花板：思考类模型的 reasoning token 也从这个
 * 预算里扣，压得太低会让正文刚开个头就被掐断（表现为 JSON 半截或空内容）。
 */
export async function chatJSON<T>(
  system: string,
  user: string,
  maxTokens = 4000,
  temperature = 0.4,
  model = llmModel(),
): Promise<T> {
  const key = llmKey();
  if (!key) throw new Error("未配置 LLM_API_KEY（或 DEEPSEEK_API_KEY）");

  const cap = Number(process.env.LLM_MAX_OUTPUT ?? 0);
  let limit = cap > 0 ? Math.min(maxTokens, cap) : maxTokens;

  /** 可选：显式关掉思考（百炼 / DeepSeek 的 OpenAI 兼容体都认这个开关，不支持会 400） */
  const thinking = (process.env.LLM_THINKING ?? "").trim();
  const thinkingOff = thinking === "0" || thinking.toLowerCase() === "false";

  for (let attempt = 0; ; attempt++) {
    try {
      const body = JSON.stringify({
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        response_format: { type: "json_object" },
        temperature,
        max_tokens: limit,
        ...(thinkingOff ? { enable_thinking: false } : {}),
      });

      const res = await proxyPostJSON(llmEndpoint(), body, {
        headers: { Authorization: `Bearer ${key}` },
        timeoutMs: TIMEOUT_MS,
      });
      if (!res.ok) {
        throw new Error(
          `${llmLabel()} 请求失败 ${res.status}: ${(await res.text()).slice(0, 200)}`,
        );
      }

      const raw = await res.text();
      let data: ChatResponse;
      try {
        data = JSON.parse(raw) as ChatResponse;
      } catch {
        // 连外层信封都不完整：是网关/代理把响应截断了，不是模型写不动
        throw new IncompleteOutputError(
          `响应体不是完整 JSON（收到 ${raw.length} 字节，多半是网关截断）：${snippet(raw)}`,
          true,
        );
      }

      const choice = data.choices?.[0];
      const content = choice?.message?.content ?? "";
      const finish = choice?.finish_reason ?? "?";
      const usage = usageText(data.usage);
      const thinkLen = (choice?.message?.reasoning_content ?? "").length;

      // 空内容：思考模型把 8000 预算全花在 reasoning 上时就是这个表现
      if (!content.trim()) {
        throw new IncompleteOutputError(
          `模型返回空内容（finish_reason=${finish}${usage}${
            thinkLen ? `，思考内容 ${thinkLen} 字` : ""
          }，max_tokens=${limit}）`,
          finish === "length",
        );
      }
      // 明确被掐断：不要拿去 JSON.parse，报错信息里带上真实长度才能判断该加多少预算
      if (finish === "length") {
        throw new IncompleteOutputError(
          `模型输出被截断（finish_reason=length${usage}，max_tokens=${limit}，已收到 ${content.length} 字）`,
          true,
        );
      }

      try {
        return JSON.parse(extractJSON(content)) as T;
      } catch {
        throw new IncompleteOutputError(
          `模型返回的 JSON 不合法（finish_reason=${finish}${usage}，${content.length} 字，末尾「${snippet(
            content.slice(-60),
            60,
          )}」）`,
          false,
        );
      }
    } catch (e) {
      // 最后一次仍失败就抛出，由调用方记录该站失败
      if (attempt >= RETRIES || !retryable(e)) {
        // 放弃前打一行带端点和真因的：调用方那边只剩一句 "fetch failed"，没法排查
        const label = llmLabel();
        const host = endpointHost();
        console.warn(
          `[llm] 调用失败（${label === host.split(":")[0] ? host : `${label}（${host}）`}）：${errDetail(e)}`,
        );
        throw e;
      }

      const wait = 1500 * (attempt + 1);
      let immediate = false;
      let note = `${wait}ms 后重试`;
      if (e instanceof IncompleteOutputError && e.truncated) {
        // 同样的预算原样再问一次，大概率还是同样的长度：优先加预算
        const next = growLimit(limit, cap);
        if (next > limit) {
          note = `预算 ${limit} → ${next} token 后重试`;
          limit = next;
          immediate = true;
        } else {
          note = `预算已到 ${limit} token${
            cap > 0 ? "（LLM_MAX_OUTPUT）" : ""
          } 抬不动，原样重试`;
        }
      }
      console.warn(`[llm] 第 ${attempt + 1} 次失败，${note}：${errDetail(e)}`);
      if (!immediate) await sleep(wait);
    }
  }
}