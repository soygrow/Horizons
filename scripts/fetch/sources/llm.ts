// LLM 客户端（OpenAI 兼容接口）：中文描述 / 分类 / 定价提取 / 机会榜成稿
//
// 默认走阿里云百炼（DashScope 兼容模式）。所有调用点都用这里的函数取端点，
// 换供应商只动环境变量：
//   LLM_PROVIDER  dashscope（默认）| deepseek，选一个预设
//   LLM_BASE_URL  覆盖预设 base（如 https://dashscope-intl.aliyuncs.com/compatible-mode/v1），
//                 直接写完整的 /chat/completions 也认
//   LLM_MODEL     覆盖预设模型名，必须是该端点下真实存在的名字
//   LLM_API_KEY   供应商 key；百炼也认更明确的 DASHSCOPE_API_KEY
//
// 旧的 DEEPSEEK_API_KEY 已废弃，不再读取：DeepSeek 也统一用 LLM_API_KEY，
// 这样「切回 DeepSeek」只是把 LLM_PROVIDER 改成 deepseek，不用换 secret 名。
import { setDefaultResultOrder } from "node:dns";
import { proxyPostJSON } from "../proxy";

/*
 * 网关域名（阿里云 token-plan 实测就有）同时挂着 AAAA 记录，而 CI runner 没有
 * IPv6 出口：先连 IPv6 只会白等一次 SYN 超时，日志里就是下面这种
 *   [llm] 调用失败（…）：fetch failed（ETIMEDOUT）
 * 显式让 IPv4 排前面。这是进程级设置，对采集请求同样只是「换了个顺序」，无害。
 */
try {
  setDefaultResultOrder("ipv4first");
} catch {
  // 老版本 Node 没有这个函数，忽略
}

/**
 * 供应商预设。base 与 model 成对出现：只给 base 不给 model 时模型名会 404，
 * 只给 model 不给 base 时请求会打到旧供应商的端点 —— 两个默认值必须一起换。
 *
 * 百炼的 qwen-plus 输出上限 8k，长 JSON（机会榜成稿）要用 qwen3-max 这类，
 * 换的时候记得同时把 LLM_MAX_OUTPUT 调上去，否则正文会被掐断。
 */
const PROVIDERS = {
  dashscope: {
    label: "阿里云百炼",
    base: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
  },
  deepseek: {
    label: "DeepSeek",
    base: "https://api.deepseek.com",
    model: "deepseek-chat",
  },
} as const;

type ProviderName = keyof typeof PROVIDERS;

/** 写错的 provider 不静默变成百炼之外的东西：认不出来就按默认走，日志里会有端点可查 */
function preset(): (typeof PROVIDERS)[ProviderName] {
  const raw = (process.env.LLM_PROVIDER ?? "").trim().toLowerCase();
  return raw === "deepseek" ? PROVIDERS.deepseek : PROVIDERS.dashscope;
}

/** key：通用名优先，其次百炼专用名。DEEPSEEK_API_KEY 已废弃，不再兜底 */
export function llmKey(): string {
  return (process.env.LLM_API_KEY ?? "").trim() || (process.env.DASHSCOPE_API_KEY ?? "").trim();
}

export function llmModel(): string {
  return (process.env.LLM_MODEL ?? "").trim() || preset().model;
}

/** 完整对话地址：只写 base 或写全路径都行，尾部斜杠会被吃掉 */
export function llmEndpoint(): string {
  const base = ((process.env.LLM_BASE_URL ?? "").trim() || preset().base).replace(/\/+$/, "");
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

/**
 * 网络类错误与限流 / 5xx 才重试；4xx 参数错误重试也没用。
 *
 * 给到 4：CI runner 在境外，到国内网关（如阿里云 token-plan）的 SYN 偶发被丢，
 * 一次 ETIMEDOUT 就把整批机会榜打回去代价太大——多等几轮通常就通了。
 */
const RETRIES = Number(process.env.LLM_RETRIES ?? 4);
/**
 * 单次调用超时。默认 180s 而不是 90s：
 * 思考型模型光 reasoning 就要吐 1.4–1.6 万 token，90s 会在正文开始前就把连接掐断
 * （表现为 The operation was aborted due to timeout，一条机会都生成不出来）。
 * 走代理时这里的 timeout 是空闲超时，思考持续输出不会触发，所以两边都放宽才一致。
 */
const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 180_000);

/**
 * 重试节奏：1.5s → 3s → 6s → 12s（网络类翻到 2s 起）。
 * 抖动往往是几秒到十几秒的事，固定 1.5s 连打三轮基本是撞同一堵墙。
 */
function backoffMs(attempt: number, network: boolean): number {
  return Math.min((network ? 2000 : 1500) * 2 ** attempt, 15_000);
}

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
/** undici 塞在 cause 上的底层错误字段（Node 的 net 错误结构） */
interface NetCause {
  code?: string;
  message?: string;
  syscall?: string;
  address?: string;
  port?: number;
  hostname?: string;
}

export function errDetail(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  /*
   * 除了 code，还要带上 address / port / syscall。
   * 2026-12-14 那次 ETIMEDOUT 只留下了「ETIMEDOUT」这一个词，没有地址，
   * 于是分不清是「SYN 被丢」（connect 超时，出口不通）还是「连接已死」
   * （read 超时，中间设备掐了空闲连接）——两者的修法完全不同。
   * undici 把这几项都塞在 cause 上，白拿的信息不该丢。
   */
  const cause = (e as { cause?: NetCause & { errors?: NetCause[] } }).cause;

  /*
   * Node 18+ 的双栈连接（autoSelectFamily）在**所有**地址都失败时抛 AggregateError：
   * 它自己只有一句空 message，每个地址的真实原因埋在 cause.errors 里。
   * 不展开的话，日志里就只剩「fetch failed（ETIMEDOUT）」，看不出到底试了几个地址、
   * 是不是全都不通 —— 而这正是判断「端点被墙」还是「偶发丢包」的唯一依据。
   */
  const nested = cause?.errors;
  if (Array.isArray(nested) && nested.length > 0) {
    const lines = nested.map((sub) => {
      const where = sub.address ? `${sub.address}${sub.port ? `:${sub.port}` : ""}` : sub.hostname;
      return [sub.code, where, sub.syscall].filter(Boolean).join(" ");
    });
    return `${e.message}（${nested.length} 个地址全失败：${lines.join(" | ")}）`;
  }

  const addr = cause?.address ? `${cause.address}${cause.port ? `:${cause.port}` : ""}` : "";
  const inner = [cause?.code, addr || cause?.hostname, cause?.syscall, cause?.message]
    .filter(Boolean)
    .join(" / ");
  return inner ? `${e.message}（${inner}）` : e.message;
}

/** 只用于日志：别把 key 打出来 */
export function endpointHost(): string {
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
  if (isNetworkError(e)) return true;
  return /请求失败 (429|5\d\d)/.test(e.message);
}

/**
 * 连接层失败（DNS / TCP / TLS / 被中途掐断），与「请求已经到达服务端、
 * 服务端给了 4xx/5xx」区分开。
 *
 * 差别很实际：4xx 是我们参数写错，重试一百次也一样；连接层失败则说明
 * 这个出口到端点是「不通」，继续逐条跑就是把采集费一条条烧掉。
 */
export function isNetworkError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = String((e as { cause?: { code?: string } }).cause?.code ?? "");
  return /UND_ERR|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EPIPE|socket hang up|fetch failed/i.test(
    `${e.message} ${code}`,
  );
}

export interface LlmProbe {
  ok: boolean;
  ms: number;
  detail: string;
}

/**
 * 端点连通性预检：批量富化开跑前打一枪。
 *
 * 为什么值得单跑一次：单站的字段采集要先花钱（Similarweb / Serp 约
 * $0.004~0.02/站），LLM 在采集之后才调。端点整体不可达时，逐条跑的结果是
 * 「每条都先烧掉采集费，再在最后一步失败」—— 2026-12-03 就是这样白烧了 36 条
 * （日志里 36 条全是 ETIMEDOUT，采集费已经花完了）。
 *
 * 用 max_tokens=1 的真实补全请求，而不是 HEAD /models：套餐类端点（百炼
 * token-plan 这类）往往只开通 chat 路由，探 /models 会 404，被误判成「端点坏了」。
 * 不重试：预检的意义就是一次判定，重试三次只会让后台多等 3 分钟。
 */
export async function probeLLM(
  timeoutMs = Number(process.env.LLM_PROBE_TIMEOUT_MS ?? 12_000),
): Promise<LlmProbe> {
  const key = llmKey();
  if (!key) return { ok: false, ms: 0, detail: "未配置 LLM_API_KEY（或 DASHSCOPE_API_KEY）" };

  const started = Date.now();
  try {
    const res = await proxyPostJSON(
      llmEndpoint(),
      JSON.stringify({
        model: llmModel(),
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
      { headers: { Authorization: `Bearer ${key}` }, timeoutMs },
    );
    const body = (await res.text()).slice(0, 200);
    return {
      ok: res.ok,
      ms: Date.now() - started,
      detail: res.ok ? `HTTP ${res.status}` : `HTTP ${res.status}: ${body}`,
    };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, detail: errDetail(e) };
  }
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

/**
 * 截断后重试的预算：翻倍，但不越过 LLM_MAX_OUTPUT 与硬上限。
 *
 * 步长 4000 而不是 1500：思考型模型的正文需求是固定的（那一份 prompt 要写完的字段不变），
 * 缺多少就是缺多少，小步长只会多撞几轮。实测 6000 → 12000 一次就够，
 * 而 6000 → 7500 → 9000 会让每次重试都白烧 50s 和整份 prompt 输入。
 */
function growLimit(limit: number, cap: number): number {
  const ceil = Math.min(cap > 0 ? cap : HARD_MAX_OUTPUT, HARD_MAX_OUTPUT);
  return Math.min(Math.max(limit * 2, limit + 4000), ceil);
}

/**
 * 默认模型由 LLM_MODEL 决定，未配置时取 LLM_PROVIDER 预设（默认百炼 qwen-plus）。
 * 描述/分类/翻译等常规任务与机会榜成稿（长 JSON 输出）都走它。
 *
 * 换到输出上限更低的模型（如 qwen-plus 8192）时，调用方传的 maxTokens 会被该模型
 * 直接 400 拒绝 —— 用 LLM_MAX_OUTPUT 在环境变量里压住上限，不必改代码。
 *
 * 注意 LLM_MAX_OUTPUT 是「所有调用」的天花板：思考类模型的 reasoning token 也从这个
 * 预算里扣，压得太低会让正文刚开个头就被掐断（表现为 JSON 半截或空内容）。
 */
export interface ChatOptions {
  /**
   * 本次调用是否允许思考，缺省跟随环境变量 LLM_THINKING。
   *
   * 为什么需要按次给：同一个模型在两件事上要的答案不同 ——
   * 「判断这条机会成不成立」值得让它想（draft 结构深，权衡多），
   * 「把结论写成页面字段」只是转写，想 1.6 万字再把 max_tokens 烧光
   * 只会换来 finish_reason=length 和空正文。按次开关比全局关掉更准。
   */
  thinking?: boolean;
}

export async function chatJSON<T>(
  system: string,
  user: string,
  maxTokens = 4000,
  temperature = 0.4,
  model = llmModel(),
  options: ChatOptions = {},
): Promise<T> {
  const key = llmKey();
  if (!key) throw new Error("未配置 LLM_API_KEY（或 DASHSCOPE_API_KEY）");

  let cap = Number(process.env.LLM_MAX_OUTPUT ?? 0);
  let limit = cap > 0 ? Math.min(maxTokens, cap) : maxTokens;

  /** 已经因为「模型输出上限比我们要的小」压过一次预算了吗（只压一次，压完还失败就是真失败） */
  let squeezed = false;

  /*
   * 两个「端点不认这个参数」的开关。
   *
   * 换供应商时最容易踩的就在这里：百炼的部分模型要求 prompt 里出现 json 字样才允许
   * JSON mode，也有模型不认 enable_thinking。这两种 400 都是「参数本身不被支持」，
   * 摘掉参数就能跑，不该让整条数据失败。
   */
  let dropJsonFormat = false;
  let dropThinking = false;

  /**
   * 显式关掉思考（百炼 / DeepSeek 的 OpenAI 兼容体都认这个开关，不支持会 400）。
   * 调用方按次指定优先；没指定才看环境变量 —— 环境变量是全局兜底，
   * 按次参数是为了让「判断层开着、成稿层关掉」同时成立。
   */
  const thinking = (process.env.LLM_THINKING ?? "").trim();
  const envThinkingOff = thinking === "0" || thinking.toLowerCase() === "false";
  const thinkingOff = options.thinking === undefined ? envThinkingOff : !options.thinking;

  // 全程计时：最后一次失败时报「累计」，用来判断是秒回还是耗了十几分钟才放弃
  const firstAt = Date.now();
  for (let attempt = 0; ; attempt++) {
    // 每次尝试单独计时：日志里「第 n 次失败」旁边不带耗时，就分不清是秒回还是卡了两分钟
    const startedAt = Date.now();
    try {
      const body = JSON.stringify({
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        ...(dropJsonFormat ? {} : { response_format: { type: "json_object" } }),
        temperature,
        max_tokens: limit,
        ...(thinkingOff && !dropThinking ? { enable_thinking: false } : {}),
      });

      const res = await proxyPostJSON(llmEndpoint(), body, {
        headers: { Authorization: `Bearer ${key}` },
        timeoutMs: TIMEOUT_MS,
      });
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 300);

        /*
         * 400 + 提到 max_tokens：不是参数写错，是「模型输出上限比这次请求的预算小」。
         * 换成百炼后这条会经常出现——机会榜成稿按 16000 请求，而 qwen-plus 只到 8192。
         * 原样重试永远是 400，所以压到 8192 再跑一次，并把后续「截断了就加倍」的上限
         * 一起钉在 8192，免得又翻回 16000 再撞一次。
         */
        if (
          !squeezed &&
          res.status === 400 &&
          limit > 8192 &&
          /max_tokens|max output|output tokens|maximum context|长度/i.test(detail)
        ) {
          squeezed = true;
          const fallback = Math.min(limit, 8192);
          console.warn(
            `[llm] ${model} 不接受 max_tokens=${limit}，压到 ${fallback} 重试：${detail.slice(0, 120)}`,
          );
          limit = fallback;
          cap = cap > 0 ? Math.min(cap, fallback) : fallback;
          continue;
        }

        /* 端点不认 enable_thinking / response_format：摘掉再试，别把整条数据判死 */
        if (
          res.status === 400 &&
          thinkingOff &&
          !dropThinking &&
          /enable_thinking|thinking/i.test(detail)
        ) {
          dropThinking = true;
          console.warn(`[llm] ${model} 不认 enable_thinking，摘掉该参数重试：${detail.slice(0, 120)}`);
          continue;
        }
        if (
          res.status === 400 &&
          !dropJsonFormat &&
          /response_format|json_object|json mode|json mode is not supported/i.test(detail)
        ) {
          dropJsonFormat = true;
          console.warn(
            `[llm] ${model} 不接受 response_format=json_object，摘掉后重试（改为让 extractJSON 兜底）：${detail.slice(0, 120)}`,
          );
          continue;
        }

        throw new Error(`${llmLabel()} 请求失败 ${res.status}: ${detail.slice(0, 200)}`);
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
          `[llm] 调用失败（${label === host.split(":")[0] ? host : `${label}（${host}）`}，${
            attempt + 1
          } 次尝试 / 耗时 ${((Date.now() - firstAt) / 1000).toFixed(1)}s）：${errDetail(e)}`,
        );
        throw e;
      }

      const network = isNetworkError(e);
      const wait = backoffMs(attempt, network);
      let immediate = false;
      let note = `${wait / 1000}s 后重试${network ? "（网络层失败，等它缓过来）" : ""}`;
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
      console.warn(
        `[llm] 第 ${attempt + 1} 次失败（耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s），${note}：${errDetail(e)}`,
      );
      if (!immediate) await sleep(wait);
    }
  }
}