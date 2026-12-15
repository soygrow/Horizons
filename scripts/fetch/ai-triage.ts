/**
 * 目录导入条目的「是不是 AI 工具」判定 + 中文简介。
 *
 * 为什么和翻译放在同一次调用：
 *   两件事的输入完全相同（名称 + 英文一句简介），分两轮问就是两倍的钱和两倍的时间；
 *   300 条一次出四个字段，反而比「先翻后判」更好写、更好对账。
 *
 * 与 fetch-staging 的判定不是一回事：
 *   那边有月访问、PH 票数，判的是「值不值得上榜单」；这里判的是「产品本体是不是
 *   AI 工具」，输出 collect / review / skip 三档建议，不写 tier（档位要等流量采回来）。
 *
 * 输入除了目录站的 tagline，还有 site-probe 抓到的官网实抓证据（title / 小标题 /
 * 正文 / 技术栈）。目录站的简介经常是一句营销话，只看它分不清「AI 主机商」和
 * 「AI 写稿工具」；有了首页证据，skip 才敢直接排除（见 autoDropReason）。
 *
 * 失败不抛错：端点抖动就让整批退回关键词规则，宁可标注粗一点，
 * 也不能因为 LLM 不可用把整轮导入丢掉。
 */
import { aiRelevanceOf } from "./ai-relevance";
import type { SiteProbe } from "./site-probe";
import { exitLabel } from "./proxy";
import { clipToSentence, DESC_RULES_BRIEF, descProblem } from "./desc-rules";
import { chatJSON, endpointHost, errDetail, hasLLM, llmLabel, probeLLM } from "./sources/llm";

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

/** 判定只用到这几项，与 ImportedTool 结构兼容，调用方传原对象即可 */
export interface TriageItem {
  name: string;
  domain: string;
  description?: string;
  /** 简介被改写成中文时置 ai，落库时用它决定 descriptionSource */
  descriptionSource?: string;
  /** 官网实抓证据（site-probe）；没抓到就是 undefined，判定按 tagline 兜底 */
  probe?: SiteProbe;
  /** 判定结果与中文简介回写在这里 */
  check?: TriageCheck;
}

export interface TriageStats {
  /** 模型给了结论的条数 */
  judged: number;
  /** 最终仍停在关键词规则上的条数（请求失败、补判也没拿回来） */
  failed: number;
  /** 整轮没走模型（未配置 key，或端点预检两次都不通）的条数 */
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
 *
 * 两条硬约束都是为了让「skip 直接剔除」站得住：
 *   1. 有官网证据时以官网为准 —— tagline 是目录站自己写的营销话，经常与产品本体不符；
 *   2. skip 必须点出具体品类证据，并明确告知 skip 会被直接丢弃、不再进人工队列，
 *      让它在拿不准时选 review（review 只多占一次人工，skip 判错就再也回不来）。
 */
const SYSTEM = `你是 AI 工具目录的审核编辑，读者是想找方向的独立开发者。
用户给出若干候选工具，每条含 name / domain / tagline（目录站给的一句英文简介），部分条目还带 home —— home 是我们实际抓取官网首页得到的证据：title、meta、headings（小标题）、excerpt（正文摘录）、stack（技术栈与 AI 痕迹）、pricing（是否有定价页）。
逐条判断后输出 JSON：
{"items":[{"id":<原样返回的 id>,"isAI":true或false,"verdict":"collect|review|skip","zh":"<中文简介>","reason":"<判定理由>"}]}
判定口径：
- 有 home 证据时以官网为准，tagline 只作参考；home.dead 表示官网确定打不开，直接 skip；
- isAI：产品本体是否以 AI / 模型能力为核心。只是拿「AI」当卖点的普通 SaaS、主机、域名、建站托管、通用营销工具、招聘/电商代运营，记 false；
- verdict：
  · collect = 确是 AI 工具（模型能力是产品本体）且对个人开发者有参考价值；
  · review = 看不准。tagline 太笼统、home 没抓到、证据互相矛盾，都属于这一档；
  · skip = 你确定它不是 AI 工具。此时 reason 必须点出具体品类证据（例如「官网只卖域名与主机」「首页是招聘信息」），不能写「看起来不像」；
- skip 会被系统直接剔除，不再进入人工复核队列，判错一次这条就再也回不来；拿不准时一律选 review；
- zh：中文简介，按下面的写作要求写（输入只有 tagline 和部分官网证据，材料有限，长度以材料为准）；tagline 是英文时必须翻成中文；
${DESC_RULES_BRIEF}
- reason：≤25 字中文，说明依据并尽量引用证据（例如「官网首页写着用 GPT 生成落地页」），不要复述简介。
条数与输入一致，每条都要有结论，不要多余文本。`;

/** 一批 8 条：再大输出容易撞 max_tokens，再小则调用次数翻倍 */
const BATCH = 8;
/** 简介收口上限：超过就走 clipToSentence 按句号收，绝不从中间切 */
const MAX_ZH = 140;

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

/**
 * 把官网探测结果压成判定证据。
 *
 * 正文截 700 字：8 条一批，再长会把一批的输入推到上万 token，模型反而开始漏条；
 * 一段正文开头通常已经把「这产品是干什么的」说完了，后面的定价表与页脚没有增量。
 */
function homeEvidence(p?: SiteProbe): Record<string, unknown> | undefined {
  if (!p) return undefined;
  if (p.dead) return { dead: p.dead };
  if (!p.ok) return undefined;
  const stack = [...new Set([...p.aiHints, ...p.techStack])].slice(0, 8);
  return {
    title: p.title?.slice(0, 120),
    meta: p.metaDescription?.slice(0, 200),
    headings: p.headings.slice(0, 6),
    excerpt: p.excerpt.slice(0, 700),
    stack: stack.length ? stack : undefined,
    pricing: p.pricing,
  };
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
    /*
     * 关键词没命中不判 skip：规则只看得见词，看不见产品本体，
     * 而 skip 会被直接剔出候选池（见 autoDropReason），误杀一次就再也回不来。
     * 名字和简介都不提 AI 更可能是「简介写得太营销」，交人工扫一眼最省事。
     */
    return {
      isAI: false,
      verdict: "review",
      reason: "名称与简介里没有 AI 相关词，需人工确认",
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

/**
 * 自动排除：落库前判断这条要不要直接丢掉（进 discarded，不在候选池出现）。
 *
 * 只认三种确定性足够的结论，其余一律留人工：
 *   · 官网确定打不开（site-probe 给出 dead：DNS 没了 / 404 / 源站挂死）
 *   · 模型判 skip 且 isAI=false（prompt 已要求这种结论必须点出具体品类证据）
 *   · by=rule 的一概不排除 —— 规则只看得见词，看不见产品
 *
 * 别的都留着：review 只多占一次人工，误删一条永远回不来。
 */
export function autoDropReason(t: TriageItem): string | null {
  if (t.probe?.dead) return t.probe.dead;
  const c = t.check;
  if (!c) return null;
  if (c.by !== "llm") return null;
  if (c.isAI !== false || c.verdict !== "skip") return null;
  return c.reason || "AI 判定为非 AI 工具";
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

  /*
   * 端点预检。整个判定阶段只有一个端点、一把 key，所以「通不通」是全有或全无的。
   *
   * 不预检的代价：端点不通时每批都要把 chatJSON 的重试跑满（约 30 秒），300 条 38 批
   * 就是二十分钟，最后仍全部退回关键词规则。2026-12-14 那次 import 任务卡了十几分钟，
   * 就是从这个口子漏出去的。预检一次只花 12 秒上限、$0 量级（max_tokens=1）。
   *
   * 失败给两次机会：境外 runner 到国内网关的抖动常常几秒就过，一次预检失败就整轮降级
   * 会把「抖一下」误判成「挂了」。两次都不通才认。
   */
  log(`[triage] 端点 ${llmLabel()}（${endpointHost()}）· 出口 ${exitLabel()}`);
  let probe = await probeLLM();
  if (!probe.ok) {
    log(`::warning::[triage] 端点预检失败（${probe.ms}ms）：${probe.detail}，3 秒后再试一次`);
    await sleep(3000);
    probe = await probeLLM();
  }
  if (!probe.ok) {
    for (const t of items) t.check = ruleCheck(t, now);
    stats.fallback = items.length;
    log(
      `::warning::[triage] LLM 端点不可用（${probe.ms}ms：${probe.detail}），${items.length} 条退回关键词规则；` +
        `端点修好后点「重跑判定」会重新判，不必重新导入`,
    );
    return tally(stats, items);
  }
  log(`[triage] 端点连通 ${probe.ms}ms`);

  // 先切批再遍历：补判要按「批」重来，边切边跑就没得补了
  const batches: TriageItem[][] = [];
  for (let i = 0; i < items.length; i += BATCH) batches.push(items.slice(i, i + BATCH));
  log(`[triage] ${items.length} 条待判定（${batches.length} 批）`);

  /**
   * 判一批：成功返回 ok。
   *
   * 失败时只写规则兜底，把原因原样交给调用方 —— 由它决定要不要补判。
   * 这一层不吞掉「失败了」这个事实，是补判能存在的前提。
   */
  const judgeChunk = async (chunk: TriageItem[]): Promise<{ ok: boolean; error?: string }> => {
    const payload = JSON.stringify(
      chunk.map((t, idx) => ({
        id: idx,
        name: t.name,
        domain: t.domain,
        // 简介截 300 字：目录站偶尔塞整段 marketing copy，全给会挤掉别的条目
        tagline: (t.description ?? "").slice(0, 300),
        home: homeEvidence(t.probe),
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
        // clip 会在切口补「…」，那是看得见的截断；这里按句子边界收口
        const zhText = clipToSentence((row.zh ?? "").trim(), MAX_ZH);
        /*
         * 简介不是「有中文就算」：这里是候选池简介的入口之一，写进来什么，
         * 后台表格就显示什么。规则与生成端共用同一份校验（desc-rules），
         * 不合格宁可留英文原文 —— 英文原文至少是真实信息，凑数的短句不是。
         *
         * min 传 0：这一档手里只有 tagline 和半份官网证据，逼它写满 55 字只能靠编。
         */
        const zhProblem = zhText ? descProblem(target, zhText, { min: 0 }) : "没有输出";
        if (zhProblem === null) {
          target.description = zhText;
          target.descriptionSource = "ai";
          stats.translated++;
        } else if (zhText) {
          zhRejected++;
        }

        target.check = {
          isAI: normalize(row.isAI, verdict),
          verdict,
          reason: clip(row.reason ?? "", 60) || VERDICT_LABEL[verdict],
          by: "llm",
          at: now,
        };
      }

      // 模型少返几条时，缺的那几条用规则补上，不让它们留在「无判定」状态
      for (const t of chunk) if (!t.check) t.check = ruleCheck(t, now);
      return { ok: true };
    } catch (e) {
      // 补判时会覆盖掉上一次的失败痕迹，所以这里只管写兜底，成功与否由返回值说话
      for (const t of chunk) t.check = ruleCheck(t, now);
      // errDetail 带上 address / port / syscall：只有一句 fetch failed 分不清是 DNS 还是被墙
      return { ok: false, error: errDetail(e).slice(0, 160) };
    }
  };

  /** 简介被判不合格（太短/含价格/没以工具名开头）而保留原文的条数 */
  let zhRejected = 0;

  const failedChunks: TriageItem[][] = [];
  for (let i = 0; i < batches.length; i++) {
    const chunk = batches[i];
    const res = await judgeChunk(chunk);
    if (!res.ok) {
      failedChunks.push(chunk);
      log(`::warning::[triage] 批次 ${i + 1} 失败（${chunk.length} 条先按关键词规则）：${res.error}`);
    }

    const done = Math.min((i + 1) * BATCH, items.length);
    if (done % 40 < BATCH) {
      const s = tally({ ...stats }, items.slice(0, done));
      log(`[triage] ${done}/${items.length}：收录 ${s.collect} / 待确认 ${s.review} / 跳过 ${s.skip}`);
    }
    if (i + 1 < batches.length) await sleep(200);
  }

  /*
   * 收尾补判：上面失败的批次多半是几十秒的抖动，端点恢复后重判就补回来了。
   * 补判前再探一次端点 —— 不通就别再逐批撞墙，直接认这一轮的规则兜底。
   * 补判仍失败的保持 by=rule，后台能看出是「没判到」，而不是「判成非 AI」。
   */
  if (failedChunks.length > 0) {
    const n = failedChunks.reduce((sum, c) => sum + c.length, 0);
    log(`::warning::[triage] ${failedChunks.length} 批失败（${n} 条暂按关键词规则），准备补判一次`);
    await sleep(3000);
    const again = await probeLLM();
    if (!again.ok) {
      log(`::warning::[triage] 端点仍不通（${again.detail}），放弃补判：${n} 条留作规则兜底`);
    } else {
      let recovered = 0;
      for (const chunk of failedChunks) {
        const res = await judgeChunk(chunk);
        if (res.ok) recovered += chunk.length;
        await sleep(200);
      }
      if (recovered > 0) {
        log(`[triage] 补判成功 ${recovered}/${n} 条，其余留作规则兜底`);
      } else {
        log(`::warning::[triage] 补判仍未拿回结果，${n} 条留作规则兜底`);
      }
    }
  }

  /*
   * 统计口径按最终结果重算，不再逐次累加：
   * 补判会把一批 by=rule 改成 by=llm，累加的计数这时就多算了。
   * 走到这里说明端点可用，所以 by=rule 的只剩「模型没返」和「重试没救回来」两种。
   */
  if (zhRejected > 0) {
    log(
      `::warning::[triage] ${zhRejected} 条的简介不合格（太短 / 含价格 / 未以工具名开头），已保留英文原文；` +
        `目录导入会在判定后自动补翻一次，仍失败的可用 scripts/admin/rewrite-descriptions.ts 补写`,
    );
  }

  stats.judged = items.filter((t) => t.check?.by === "llm").length;
  stats.failed = items.filter((t) => t.check?.by === "rule").length;
  return tally(stats, items);
}
