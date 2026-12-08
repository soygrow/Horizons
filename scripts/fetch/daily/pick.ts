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
 * 数据来源：content/aitools.json（入库的原始工具库）。收入信号在 D1 的
 * revenue_items，日报进程拿不到 D1，所以这里只讲流量与定价，不编收入数字。
 */

import fs from "node:fs";
import path from "node:path";
import { createD1Client, d1Configured } from "../../admin/d1-client";
import { chatJSON } from "../sources/llm";
import type { DigestItem } from "./types";

/**
 * 读原始工具库而不是 content/dist/tools/index.json。
 *
 * 后者是 build 产物、不进 git（.gitignore 掉），日报在 GitHub Actions 里跑，
 * 拿不到；而 aitools.json 入过库，且 trafficMetrics 里已经带 monthlyVisits
 * 与 monthlyVisitsGrowth，够这一栏用。
 */
const AITOOLS_PATH = path.resolve(process.cwd(), "content/aitools.json");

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

/** content/aitools.json 里这一栏用得到的字段（其余不动） */
interface RawTool {
  name: string;
  domain: string;
  description?: string;
  categories?: string[];
  launchedAt?: string;
  sourceType?: string;
  pricingModel?: string;
  trafficMetrics?: { monthlyVisits?: number; monthlyVisitsGrowth?: number };
}

export interface PickResult {
  item: DigestItem | null;
  note: string;
}

function readTools(): ToolRow[] {
  try {
    const data = JSON.parse(fs.readFileSync(AITOOLS_PATH, "utf8")) as RawTool[];
    if (!Array.isArray(data)) return [];
    return data.map((t) => ({
      domain: t.domain,
      name: t.name,
      desc: t.description,
      cats: t.categories,
      visits: t.trafficMetrics?.monthlyVisits ?? null,
      mom: t.trafficMetrics?.monthlyVisitsGrowth ?? null,
      launchedAt: t.launchedAt ?? null,
      pricing: t.pricingModel ?? null,
    }));
  } catch {
    return [];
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
 * 两条通道都要读：本地期文件只在开发机上有，GitHub Actions 里期文件不入库，
 * 只剩 D1 的 digest_issues。只读本地的话，线上每天都可能推回同一个站。
 */
async function recentDomains(): Promise<Set<string>> {
  const out = new Set<string>();
  // ① 本地期文件（开发时）
  try {
    const dir = path.resolve(process.cwd(), "content/digest");
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      pickDomainsOf(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")), out);
    }
  } catch {
    /* 本地没有期文件是常态 */
  }
  // ② D1（CI 里唯一的历史来源）
  if (d1Configured()) {
    try {
      const res = await createD1Client().query<{ payload: string }>(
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
      console.warn(`[pick] 读 D1 历史失败，本次只按本地去重：${e instanceof Error ? e.message : e}`);
    }
  }
  return out;
}

interface PickCopy {
  angle: string;
  traffic: string;
  copyable: string;
}

function fallbackCopy(t: ToolRow): PickCopy {
  const v = visitsOf(t);
  return {
    angle: `${t.name} 切的是「${(t.cats ?? [])[0] ?? "通用"}」这个具体场景，没有做全平台，只把一件事做到能直接出结果。`,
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
        "根据给定的工具站数据，输出三段中文分析，每段 40–70 字，不要套话，不要编造数据（只能引用输入里的数字）：",
        '1. "angle"：它切的场景与做法，说清「只做一件事」具体是哪件事；',
        '2. "traffic"：流量与增长说明了什么（规模、是否还在长、定价痕迹）；',
        '3. "copyable"：读者一个人一周内能照着做的第一步，要具体到做什么。',
        '只输出 JSON：{"angle":"...","traffic":"...","copyable":"..."}',
      ].join("\n"),
      JSON.stringify(payload),
      900,
      0.5,
    );
    const ok = (s: unknown) => typeof s === "string" && s.trim().length > 10;
    if (!ok(out.angle) || !ok(out.traffic) || !ok(out.copyable)) return fallbackCopy(t);
    return out;
  } catch {
    return fallbackCopy(t);
  }
}

/**
 * 生成今日推荐。没有合格候选时返回 item: null —— 这一栏宁可不发，
 * 也不拿一个大厂产品或者目录站凑数。
 */
export async function buildPick(): Promise<PickResult> {
  const tools = readTools();
  if (tools.length === 0) {
    return { item: null, note: "工具索引为空（content/aitools.json 读不到）" };
  }

  const seen = await recentDomains();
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
    return { item: null, note: "没有合格候选（宽松口径下也不存在）" };
  }

  const best = pool.sort((a, b) => rankOf(b) - rankOf(a))[0];
  const copy = await copyOf(best);
  const v = visitsOf(best);
  const mom = momOf(best);
  const launched = fmtLaunched(best.launchedAt);

  const keyData = [`月访问 ${fmtVisits(v)}`, `环比 ${mom > 0 ? "+" : ""}${mom.toFixed(1)}%`];
  if (best.pricing) keyData.push(`定价：${best.pricing}`);
  if (launched) keyData.push(`上线：${launched}`);
  if ((best.cats ?? []).length > 0) keyData.push(`品类：${(best.cats ?? []).slice(0, 2).join(" / ")}`);

  const item: DigestItem = {
    id: `pick:${best.domain}`,
    status: "drafted",
    evidence: "verified",
    tier: "brief",
    // 卡片标题是一行，超过 30 字在窄屏会折成三行
    headline: `${best.name}：${(best.desc ?? copy.angle).replace(/。$/, "").slice(0, 30)}`,
    title: `${best.name} — ${best.domain}`,
    detail: {
      background: `${best.name}（${best.domain}）${launched ? `${launched}上线，` : ""}目前月访问 ${fmtVisits(v)}，环比 ${mom > 0 ? "+" : ""}${mom.toFixed(1)}%。`,
      coreEvent: best.desc ?? copy.angle,
      keyChange: copy.angle,
      keyData,
    },
    related: [],
    why: {
      coreValue: copy.angle,
      industryImpact: copy.traffic,
      trend: `月访问 ${fmtVisits(v)}、环比 ${mom > 0 ? "+" : ""}${mom.toFixed(1)}%，${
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
  };

  return {
    item,
    note: `${best.name}（${best.domain}）月访问 ${fmtVisits(v)}，环比 ${mom.toFixed(1)}%，候选 ${pool.length} 个${relaxed ? "（放宽口径补位）" : ""}`,
  };
}