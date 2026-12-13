/**
 * 今日推荐：每天从工具榜里挑一个「已经跑起来」的成品工具站，拆给人看。
 *
 * 为什么单独一个模块而不走事件池：
 *   新闻流里没有「这个站一个月多少访问」这类数据，工具榜才有（月访问 / 环比 /
 *   上线时间 / 定价）。而且它回答的问题不一样 —— 头条答「今天变了什么」，
 *   这里答「别人怎么把一个小工具做成生意，我们能抄哪一步」。
 *
 * 选品口径（按顺序卡）：
 *   1. 非大厂：大厂产品没有可抄性，读者看了也没法照做；
 *   2. 规模适中：月访问 1k–50 万。太小没验证，太大已经是公司；
 *   3. 有付费痕迹或正增长：纯免费 + 无增长的不是「生意样本」；
 *   4. 7 天内不重复同一个域名。
 *
 * 数据来源：D1 的 board_listed + board_listed_details（当前 version 的工具榜）。
 * 收入信号在 revenue_items，这里只讲流量与定价，不编收入数字。
 */

import { createD1Client, d1Configured } from "../../admin/d1-client";
import { chatJSON } from "../sources/llm";
import type { DigestItem } from "./types";

/** 大厂与已被大厂收购的产品：月访问再漂亮也不进这一栏 */
const BIG_RE =
  /(openai|anthropic|google|deepmind|microsoft|meta\b|facebook|adobe|canva|midjourney|runway|elevenlabs|suno|perplexity|notion|figma|zapier|shopify|amazon|apple|nvidia|alibaba|tencent|bytedance|baidu|kuaishou|zhipu|moonshot|minimax|deepseek|sensetime|meituan|jd\.com|xiaomi|huawei|stability|huggingface|replicate|vercel|supabase|stripe|salesforce|atlassian|ibm|oracle|samsung|sony|heyvid)/i;

/** 目录站 / 课程站 / 导航站：没有自己的产品，拆了也没东西可抄 */
const AGGREGATOR_RE =
  /(directory|navigator|awesome-|alternatives?|top\s?\d+|best-|review|course|academy|bootcamp|university)/i;

interface ToolRow {
  domain: string;
  name: string;
  desc?: string;
  cats?: string[];
  visits?: number | null;
  mom?: number | null;
  launchedAt?: string | null;
  pricing?: string | null;
}

export interface PickResult {
  item: DigestItem | null;
  note: string;
}

/**
 * 定价字段在库里是 `[{"plan":"方案 1","price":"$14.95"}, …]`，
 * 也有存量数据是字符串。统一压成一行给读者看，取前两档就够。
 */
function pricingText(raw: unknown): string | null {
  let v = raw;
  if (typeof v === "string") {
    const s = v.trim();
    if (!s.startsWith("[") && !s.startsWith("{")) return s || null;
    try {
      v = JSON.parse(s);
    } catch {
      return s || null;
    }
  }
  if (Array.isArray(v)) {
    const parts = v
      .filter((p): p is Record<string, unknown> => !!p && typeof p === "object")
      .map((p) => [p.plan, p.price].filter((x) => typeof x === "string" && x).join(" "))
      .filter(Boolean);
    return parts.length > 0 ? parts.slice(0, 2).join(" / ") : null;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const s = [o.model, o.type, o.plan].find((x) => typeof x === "string" && x);
    return typeof s === "string" ? s : null;
  }
  return null;
}

/**
 * 从 D1 读当前版本的工具榜。
 *
 * 只用 json_extract 取这一栏需要的几个字段：detail 是完整工具卡（含 siteAudit、
 * growthPlaybook 等几十个字段），523 条整取回来是几十 MB，没必要。
 *
 * 「当前版本」跟 hydrate 脚本口径一致，取 app_config 里的 config.current_version ——
 * 库里保留着多个历史版本，不加这条会读到旧榜。
 */
async function readTools(): Promise<ToolRow[]> {
  if (!d1Configured()) return [];
  try {
    const res = await createD1Client().query<{
      name: string;
      url: string | null;
      cats: string | null;
      domain: string | null;
      description: string | null;
      launchedAt: string | null;
      pricing: string | null;
      visits: number | null;
      mom: number | null;
    }>(
      `SELECT l.name, l.url, l.cats,
              json_extract(d.detail,'$.domain')                              AS domain,
              json_extract(d.detail,'$.description')                         AS description,
              json_extract(d.detail,'$.launchedAt')                          AS launchedAt,
              json_extract(d.detail,'$.pricing')                             AS pricing,
              json_extract(d.detail,'$.trafficMetrics.monthlyVisits')        AS visits,
              json_extract(d.detail,'$.trafficMetrics.monthlyVisitsGrowth')  AS mom
         FROM board_listed l
         JOIN board_listed_details d
           ON d.version = l.version AND d.board = l.board AND d.item_key = l.item_key
        WHERE l.board = 'tools'
          AND l.version = (SELECT val FROM app_config WHERE key = 'config.current_version')`,
    );
    return res.results.map((r) => ({
      name: r.name,
      domain: r.domain || hostOf(r.url) || "",
      desc: r.description ?? undefined,
      cats: r.cats ? (JSON.parse(r.cats) as string[]) : undefined,
      visits: r.visits,
      mom: r.mom,
      launchedAt: r.launchedAt,
      pricing: pricingText(r.pricing),
    }));
  } catch (e) {
    console.warn(`[pick] 读 D1 工具榜失败：${e instanceof Error ? e.message : e}`);
    return [];
  }
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return null;
  }
}

const visitsOf = (t: ToolRow) => t.visits ?? 0;
const momOf = (t: ToolRow) => t.mom ?? 0;

/**
 * 选品打分：只用来在合格者里排序，不决定谁能进。
 *
 * 权重按「可抄性」排：正增长的小站 > 稳定的中等站 > 大流量站。
 * 月访问过 30 万的已经不太可能是一个人做出来的，给一点惩罚。
 */
function rankOf(t: ToolRow): number {
  const v = visitsOf(t);
  const mom = momOf(t);
  let s = 0;
  s += Math.min(mom, 100) * 0.6; // 增速是「还在长」的强信号
  s += v >= 5_000 && v <= 200_000 ? 25 : 8; // 一个人能摸到的规模
  s += t.pricing ? 12 : 0; // 有定价页 = 想过怎么收钱
  s += (t.cats?.length ?? 0) > 0 ? 4 : 0;
  if (v > 300_000) s -= 15;
  return s;
}

function eligible(t: ToolRow): boolean {
  const v = visitsOf(t);
  if (!t.domain || !t.name) return false;
  if (v < 1_000 || v > 500_000) return false;
  if (BIG_RE.test(t.name) || BIG_RE.test(t.domain)) return false;
  if (AGGREGATOR_RE.test(t.domain) || AGGREGATOR_RE.test(t.name)) return false;
  // 既没有增长也没有定价：看不出「生意」，不是这一栏要的样本
  if (momOf(t) <= 0 && !t.pricing) return false;
  return true;
}

function fmtVisits(n: number): string {
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`;
  return `${(n / 1_000).toFixed(1)} 千`;
}

function fmtLaunched(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
}

/** 一期 payload 里已推过的域名 */
function pickDomainsOf(payload: unknown, out: Set<string>): void {
  const modules = (payload as { modules?: Array<{ key?: string; items?: Array<{ id?: string }> }> })?.modules;
  for (const m of modules ?? []) {
    if (m.key !== "pick") continue;
    for (const it of m.items ?? []) {
      const dom = String(it.id ?? "").replace(/^pick:/, "");
      if (dom) out.add(dom);
    }
  }
}

/**
 * 近 7 天推过的域名：避免同一周反复推同一个站。
 *
 * 只读 D1 的 digest_issues —— 期文件不入库，CI 里根本不存在，本地能读到、
 * 线上读不到，等于线上从来没有去重。
 */
async function recentDomains(excludeDate?: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (!d1Configured()) return out;
  try {
    // 重出某一期时必须把**这一期自己**排除掉：否则重跑当天时，选品去重会把
    // 上午刚推过的那个站当成「近 7 天推过」直接踢掉，一重发就换了个工具。
    const res = excludeDate
      ? await createD1Client().query<{ payload: string }>(
          "SELECT payload FROM digest_issues WHERE date <> ? ORDER BY date DESC LIMIT 7",
          [excludeDate],
        )
      : await createD1Client().query<{ payload: string }>(
          "SELECT payload FROM digest_issues ORDER BY date DESC LIMIT 7",
        );
    for (const row of res.results) {
      try {
        pickDomainsOf(JSON.parse(row.payload), out);
      } catch {
        /* 单期 payload 坏了不影响选品 */
      }
    }
  } catch (e) {
    console.warn(`[pick] 读 D1 历史失败，本次不去重：${e instanceof Error ? e.message : e}`);
  }
  return out;
}

interface PickCopy {
  /** 卡片标题用的钩子：一句话说清它替谁干掉了哪件麻烦事 */
  hook: string;
  angle: string;
  traffic: string;
  copyable: string;
}

function fallbackCopy(t: ToolRow): PickCopy {
  const v = visitsOf(t);
  const cat = (t.cats ?? [])[0] ?? "通用";
  return {
    hook: `${cat} 里只做一件事的单点工具`,
    angle: `${t.name} 切的是「${cat}」这个具体场景，没有做全平台，只把一件事做到能直接出结果。`,
    traffic: `月访问 ${fmtVisits(v)}，环比 ${momOf(t) > 0 ? "+" : ""}${momOf(t).toFixed(0)}%${t.pricing ? "，有公开定价页" : ""}。`,
    copyable: `先找一个你每天都在重复的小动作，把它做成一个能独立收钱的单点工具，定价页第一天就挂上去。`,
  };
}

async function copyOf(t: ToolRow): Promise<PickCopy> {
  const payload = {
    name: t.name,
    domain: t.domain,
    desc: t.desc ?? "",
    categories: t.cats ?? [],
    monthlyVisits: visitsOf(t),
    momPercent: Number(momOf(t).toFixed(1)),
    launchedAt: t.launchedAt ?? null,
    pricing: t.pricing ?? null,
  };
  try {
    const out = await chatJSON<PickCopy>(
      [
        "你是独立开发者视角的产品分析师。读者是一人公司/小团队，想照着做一个能收钱的小工具。",
        "根据给定的工具站数据，输出四段中文，不要套话，不要编造数据（只能引用输入里的数字）：",
        '0. "hook"：卡片标题用的一句话钩子，20 字以内，写清「谁在什么场景下用它、省掉了哪件麻烦事」；' +
          "要具体、可想象（「把国会交易数据包成一行 API」好过「强大的数据服务」），不要形容词堆砌，不要出现产品名；",
        '1. "angle"：它切的场景与做法，说清「只做一件事」具体是哪件事（40–70 字）；',
        '2. "traffic"：流量与增长说明了什么（规模、是否还在长、定价痕迹）（40–70 字）；',
        '3. "copyable"：读者一个人一周内能照着做的第一步，要具体到做什么（40–70 字）。',
        '只输出 JSON：{"hook":"...","angle":"...","traffic":"...","copyable":"..."}',
      ].join("\n"),
      JSON.stringify(payload),
      1000,
      0.5,
    );
    const ok = (s: unknown) => typeof s === "string" && s.trim().length > 10;
    const okHook = (s: unknown) => typeof s === "string" && s.trim().length >= 6;
    if (!okHook(out.hook) || !ok(out.angle) || !ok(out.traffic) || !ok(out.copyable)) return fallbackCopy(t);
    return out;
  } catch {
    return fallbackCopy(t);
  }
}

/**
 * 生成今日推荐。没有合格候选时返回 item: null —— 这一栏宁可不发，
 * 也不拿一个大厂产品或者目录站凑数。
 */
export async function buildPick(opts: { date?: string } = {}): Promise<PickResult> {
  const tools = await readTools();
  if (tools.length === 0) {
    // 这一栏是固定席位，空了一定要喊出来 —— 之前只 return note，CI 日志里
    // 一行「工具索引为空」混在几百行输出里，连续十天没人发现
    console.warn("[pick] 工具榜为空：D1 读不到当前版本的 tools（检查 D1 凭证与 config.current_version）");
    return { item: null, note: "工具榜为空（D1 board_listed 读不到当前版本）" };
  }

  const seen = await recentDomains(opts.date);
  let pool = tools.filter((t) => eligible(t) && !seen.has(t.domain));
  let relaxed = false;

  if (pool.length === 0) {
    /**
     * 兜底口径：这一栏是固定 1 条，不能空着。
     *
     * 只放宽「规模与增长」——月访问从 1000 降到 500、不再要求有增长或定价；
     * 「非大厂、非目录站」两条不放：那两条决定的是「有没有可抄性」，
     * 与大厂产品或导航站凑一个名额比空着更糟。
     */
    pool = tools.filter(
      (t) =>
        t.domain &&
        t.name &&
        visitsOf(t) >= 500 &&
        !seen.has(t.domain) &&
        !BIG_RE.test(t.name) &&
        !BIG_RE.test(t.domain) &&
        !AGGREGATOR_RE.test(t.domain) &&
        !AGGREGATOR_RE.test(t.name),
    );
    relaxed = true;
  }

  if (pool.length === 0) {
    console.warn("[pick] 没有合格候选（宽松口径下也不存在），今日推荐将缺席");
    return { item: null, note: "没有合格候选（宽松口径下也不存在）" };
  }

  const best = pool.sort((a, b) => rankOf(b) - rankOf(a))[0];
  const copy = await copyOf(best);
  const v = visitsOf(best);
  const mom = momOf(best);
  const launched = fmtLaunched(best.launchedAt);

  const momText = mom === 0 ? "环比持平" : `环比 ${mom > 0 ? "+" : ""}${mom.toFixed(1)}%`;
  /**
   * 卡片折叠态的那一行数字：`2021 年 2 月上线，目前月访问 1.6 万，环比 +152.2%`。
   *
   * 三个数必须连成一句读：读者要判断的是「这生意多大、还长不长」，拆成徽标和
   * 胶囊就得在两个位置来回对数字。写了这一行，关键数据里就不再重复同样三块，
   * 只留定价与品类。
   */
  const sample = `${launched ? `${launched}上线，` : ""}目前月访问 ${fmtVisits(v)}，${momText}`;
  const keyData: string[] = [];
  if (best.pricing) keyData.push(`定价：${best.pricing}`);
  if ((best.cats ?? []).length > 0) keyData.push(`品类：${(best.cats ?? []).slice(0, 2).join(" / ")}`);

  /**
   * 卡片标题是一行，超过 30 字在窄屏会折成三行。
   *
   * 标题只用「钩子」：读者在列表里滑过时，决定点不点的是「这东西替我解决了什么」，
   * 不是「月访问 2.5 万」—— 数据放卡片上的指标条（月访问 / 环比增速）与正文里，
   * 塞进标题只会把钩子挤掉（12-11 的标题就只剩「金融另类数据 API」这种品类名）。
   *
   * 钩子优先用模型写的 copy.hook；拿不到就退回简介第一句（先摘掉开头的产品名，
   * 否则会变成「OpenBot：OpenBot 是一个…」）。
   */
  const blurb = (best.desc ?? copy.angle)
    .replace(/^[（(]?[\u4e00-\u9fa5A-Za-z0-9 .-]{0,20}[）)]?\s*是一个?/, "是")
    .replace(/。$/, "")
    .replace(new RegExp(`^${best.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s：:，,、—\\-]*`), "")
    // 取第一个短句：硬切 24 字会切出「可用自己的 Ch」这种半截英文
    .split(/[，,。；;]/)[0]!
    .replace(/^是(?:一个|一款|个)?/, "")
    .trim();
  const hook = (copy.hook || blurb).replace(/[。；;，,、\s]+$/, "").trim();
  const headline = hook
    ? `${best.name}：${hook.slice(0, 26)}`
    : `${best.name}：月访问 ${fmtVisits(v)}，${momText}`;

  const item: DigestItem = {
    id: `pick:${best.domain}`,
    status: "drafted",
    evidence: "verified",
    tier: "brief",
    headline,
    title: `${best.name} — ${best.domain}`,
    detail: {
      // 规模数字已经在卡片顶部那行 sample 里，这里只交代它是什么、什么时候开始的
      background: `${best.name}（${best.domain}）是「${(best.cats ?? [])[0] ?? "通用"}」方向的工具${
        launched ? `，${launched}上线` : ""
      }${best.pricing ? `，公开定价 ${best.pricing}` : ""}。`,
      coreEvent: best.desc ?? copy.angle,
      keyChange: copy.angle,
      keyData,
    },
    related: [],
    why: {
      coreValue: copy.angle,
      industryImpact: copy.traffic,
      trend: `月访问 ${fmtVisits(v)}、${momText}，${
        mom > 20 ? "还在爬坡，说明需求没被满足" : "已经进入平稳期，靠复购而不是拉新"
      }。`,
      opportunity: copy.copyable,
      // 「可抄的部分」已经在 opportunity 里，action 再写一遍就是同一段话出现两次
      action: "",
    },
    sources: [
      {
        type: "official",
        label: best.domain,
        title: best.name,
        publishedAt: best.launchedAt ?? null,
        url: `https://${best.domain}`,
        verified: true,
      },
    ],
    category: "tool_pick",
    score: 60,
    heat: Math.min(5, Math.max(1, Math.round(mom / 20))),
    firstSeenAt: null,
    signals: { visits: v, ...(mom ? { mom: Math.round(mom) } : {}) },
    sample,
  };

  return {
    item,
    note: `${best.name}（${best.domain}）月访问 ${fmtVisits(v)}，环比 ${mom.toFixed(1)}%，候选 ${pool.length} 个${relaxed ? "（放宽口径补位）" : ""}`,
  };
}