/**
 * 目录导入条目的「是不是 AI 工具」判定 + 中文简介。
 *
 * 为什么和翻译放在同一次调用：
 *   两件事的输入完全相同（名称 + 英文一句简介），分两轮问就是两倍的钱和两倍的时间；
 *   300 条一次出四个字段，反而比「先翻后判」更好写、更好对账。
 *
 * 与 fetch-staging 的判定不是一回事：
 *   那边有官网正文、月访问、PH 票数，判的是「值不值得上榜单」；
 *   这里只有目录站给的一行英文简介，只能回答「这产品本身是不是 AI 工具」，
 *   所以输出的是 collect / review / skip 三档建议，不写 tier（档位要等富化后才有依据）。
 *
 * 失败不抛错：端点抖动就让整批退回关键词规则，宁可标注粗一点，
 * 也不能因为 LLM 不可用把整轮导入丢掉。
 */
import { aiRelevanceOf } from "./ai-relevance";
import { chatJSON, hasLLM } from "./sources/llm";
import { ZH_RE } from "./translate";

/** collect = 推荐收录；review = 沾边，交人工；skip = 与 AI 工具无关，建议拒绝 */
export type TriageVerdict = "collect" | "review" | "skip";

export const VERDICT_LABEL: Record<TriageVerdict, string> = {
  collect: "建议收录",
  review: "待人工确认",
  skip: "建议跳过",
};

export interface TriageCheck {
  /** 产品本体是否以 AI / 模型能力为核心（不是「拿 AI 当卖点」） */
  isAI: boolean;
  verdict: TriageVerdict;
  /** 一句话中文理由，直接显示在候选池的「判定」列 */
  reason: string;
  /** llm = 模型判的；rule = 关键词规则兜底（端点不可用时） */
  by: "llm" | "rule";
  at: string;
}

/** 判定只用到这三项，与 ImportedTool 结构兼容，调用方传原对象即可 */
export interface TriageItem {
  name: string;
  domain: string;
  description?: string;
  /** 简介被改写成中文时置 ai，落库时用它决定 descriptionSource */
  descriptionSource?: string;
  /** 判定结果与中文简介回写在这里 */
  check?: TriageCheck;
}

export interface TriageStats {
  /** 模型给了结论的条数 */
  judged: number;
  /** 请求失败、退回关键词规则的条数 */
  failed: number;
  /** 完全没走模型（未配置 key）的条数 */
  fallback: number;
  /** 简介真的被翻成中文的条数 */
  translated: number;
  collect: number;
  review: number;
  skip: number;
}

/**
 * 判定口径写在 system 里而不是靠字段名暗示：
 * 目录站里大量条目是「用 AI 做营销的普通 SaaS」（主机、域名、建站工具），
 * 只说「判断是不是 AI」会让模型把它们算成 true，这一批就白导了。
 */
const SYSTEM = `你是 AI 工具目录的审核编辑，读者是想找方向的独立开发者。
用户给出若干候选工具的名称、域名与英文简介，逐条判断后输出 JSON：
{"items":[{"id":<原样返回的 id>,"isAI":true或false,"verdict":"collect|review|skip","zh":"<中文简介>","reason":"<判定理由>"}]}
判定口径：
- isAI：产品本体是否以 AI / 模型能力为核心。只是拿「AI」当卖点的普通 SaaS、主机、域名、建站托管、通用营销工具，记 false；
- verdict：collect = 确是 AI 工具且对个人开发者有参考价值；review = 沾 AI 但看不准（简介太笼统，或主营是与 AI 无关的通用服务）；skip = 明显不是 AI 工具；
- zh：≤60 字中文，以工具名开头说清它是什么、能做什么。原文没提的功能、价格、用户量、排名一律不写；产品名保持原文；
- reason：≤25 字中文，说明依据（例如「简介提到用 GPT 生成落地页」），不要复述简介。
条数与输入一致，每条都要有结论，不要多余文本。`;

/** 一批 8 条：再大输出容易撞 max_tokens，再小则调用次数翻倍 */
const BATCH = 8;
const MAX_ZH = 100;

interface RawItem {
  id?: number;
  isAI?: boolean;
  verdict?: string;
  zh?: string;
  reason?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 正则源码不适合直接给人看：`/\bgpt\b/i` → `gpt` */
function signalText(signal: string | undefined): string {
  if (!signal) return "AI 相关词";
  return clip(signal.replace(/^\/|\/[a-z]*$/g, "").replace(/\\b/g, ""), 16);
}

/**
 * 关键词兜底。
 *
 * 一律不给 collect：规则只看词，看不出「AI 主机商」和「AI 写稿工具」的区别，
 * 直接推荐等于把模型的活儿伪装成规则做的。
 */
function ruleCheck(t: TriageItem, at: string): TriageCheck {
  const r = aiRelevanceOf({ name: t.name, description: t.description ?? "", domain: t.domain });
  if (r.kind === "hit") {
    return {
      isAI: true,
      verdict: "review",
      reason: `命中 AI 关键词「${signalText(r.signal)}」，建议人工确认`,
      by: "rule",
      at,
    };
  }
  if (r.kind === "suspect") {
    return {
      isAI: true,
      verdict: "review",
      reason: `只蹭到 AI 字眼，主营看起来是${r.offtopic ?? "通用服务"}`,
      by: "rule",
      at,
    };
  }
  if (r.kind === "miss") {
    return {
      isAI: false,
      verdict: "skip",
      reason: "名称与简介里没有任何 AI 相关信号",
      by: "rule",
      at,
    };
  }
  return { isAI: false, verdict: "review", reason: "源站没给简介，无从判断", by: "rule", at };
}

/**
 * 模型偶尔自相矛盾（isAI=false 却说 collect）。以 verdict 为准做一次归一，
 * 免得后台同时出现「非 AI」和「建议收录」两个标签。
 */
function normalize(isAI: boolean | undefined, verdict: TriageVerdict): TriageCheck["isAI"] {
  const ai = isAI ?? verdict !== "skip";
  if (!ai && verdict === "collect") return false;
  return ai && verdict === "skip" ? false : ai;
}

function tally(stats: TriageStats, items: readonly TriageItem[]): TriageStats {
  stats.collect = 0;
  stats.review = 0;
  stats.skip = 0;
  for (const t of items) {
    const v = t.check?.verdict;
    if (v) stats[v]++;
  }
  return stats;
}

/**
 * 原地改写 items：补中文简介、写 check，返回统计。
 *
 * 调用方负责把 stats 打进日志与任务结果 —— 数字不对（比如 skip 特别多）
 * 通常说明某一批解析失败退回了规则，重跑一次就能补上。
 */
export async function triageInPlace(
  items: TriageItem[],
  log: (msg: string) => void = (m) => console.log(m),
): Promise<TriageStats> {
  const stats: TriageStats = {
    judged: 0,
    failed: 0,
    fallback: 0,
    translated: 0,
    collect: 0,
    review: 0,
    skip: 0,
  };
  if (items.length === 0) return stats;

  const now = new Date().toISOString();

  if (!hasLLM()) {
    for (const t of items) t.check = ruleCheck(t, now);
    stats.fallback = items.length;
    log(
      `::warning::[triage] 未配置 LLM_API_KEY，${items.length} 条退回关键词规则（简介保持原文）`,
    );
    return tally(stats, items);
  }

  log(`[triage] ${items.length} 条待判定（${Math.ceil(items.length / BATCH)} 批）`);

  for (let i = 0; i < items.length; i += BATCH) {
    const chunk = items.slice(i, i + BATCH);
    const payload = JSON.stringify(
      chunk.map((t, idx) => ({
        id: idx,
        name: t.name,
        domain: t.domain,
        // 简介截 300 字：目录站偶尔塞整段 marketing copy，全给会挤掉别的条目
        tagline: (t.description ?? "").slice(0, 300),
      })),
    );

    try {
      const out = await chatJSON<{ items?: RawItem[] }>(SYSTEM, payload, 2400, 0.2);
      for (const row of out.items ?? []) {
        const target = typeof row.id === "number" ? chunk[row.id] : undefined;
        if (!target) continue;

        const verdict: TriageVerdict =
          row.verdict === "collect" || row.verdict === "review" || row.verdict === "skip"
            ? row.verdict
            : "review";
        const zh = (row.zh ?? "").trim();

        // 模型原样返回英文（或空串）不算翻译成功：简介留原文，判定照用
        if (zh && ZH_RE.test(zh)) {
          target.description = clip(zh, MAX_ZH);
          target.descriptionSource = "ai";
          stats.translated++;
        }

        target.check = {
          isAI: normalize(row.isAI, verdict),
          verdict,
          reason: clip(row.reason ?? "", 60) || VERDICT_LABEL[verdict],
          by: "llm",
          at: now,
        };
        stats.judged++;
      }

      // 模型少返几条时，缺的那几条用规则补上，不让它们留在「无判定」状态
      for (const t of chunk) if (!t.check) t.check = ruleCheck(t, now);
    } catch (e) {
      stats.failed += chunk.length;
      for (const t of chunk) t.check = ruleCheck(t, now);
      log(
        `::warning::[triage] 批次 ${Math.floor(i / BATCH) + 1} 失败（${
          chunk.length
        } 条退回规则）：${e instanceof Error ? e.message.slice(0, 120) : String(e)}`,
      );
    }

    const done = Math.min(i + BATCH, items.length);
    if (done % 40 < BATCH) {
      const s = tally({ ...stats }, items.slice(0, done));
      log(`[triage] ${done}/${items.length}：收录 ${s.collect} / 待确认 ${s.review} / 跳过 ${s.skip}`);
    }
    if (i + BATCH < items.length) await sleep(200);
  }

  return tally(stats, items);
}
