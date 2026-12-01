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

function retryable(e: unknown): boolean {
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

/**
 * 默认模型由 LLM_MODEL 决定，未配置时 deepseek-flash（DeepSeek 官方 API 当前有效名，
 * 对应 V4.1-Flash-1017）。描述/分类/翻译等常规任务与机会榜成稿（长 JSON 输出）都走它。
 *
 * 换到输出上限更低的模型（如 qwen-plus 8192）时，调用方传的 maxTokens 会被该模型
 * 直接 400 拒绝 —— 用 LLM_MAX_OUTPUT 在环境变量里压住上限，不必改代码。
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
  const limit = cap > 0 ? Math.min(maxTokens, cap) : maxTokens;

  const body = JSON.stringify({
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    response_format: { type: "json_object" },
    temperature,
    max_tokens: limit,
  });

  for (let attempt = 0; ; attempt++) {
    try {
      const res = await proxyPostJSON(llmEndpoint(), body, {
        headers: { Authorization: `Bearer ${key}` },
        timeoutMs: TIMEOUT_MS,
      });
      if (!res.ok) {
        throw new Error(
          `${llmLabel()} 请求失败 ${res.status}: ${(await res.text()).slice(0, 200)}`,
        );
      }
      const data = JSON.parse(await res.text()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content ?? "";
      return JSON.parse(content) as T;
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
      console.warn(`[llm] 第 ${attempt + 1} 次失败，${wait}ms 后重试：${errDetail(e)}`);
      await sleep(wait);
    }
  }
}