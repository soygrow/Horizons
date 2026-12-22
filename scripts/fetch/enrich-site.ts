import fs from "node:fs";
import path from "node:path";
import type {
  AITool,
  AiInsight,
  Observations,
  OpportunityScore,
  MonetizationBlueprint,
  GrowthPlaybook,
  BuildBlueprint,
  IdeaSpark,
  ModuleInsight,
  PerformanceInsight,
  TagGroup,
  TrafficDecrypt,
} from "@horizons/shared";
import "./config"; // 加载 .env.local
import { config, getProductHuntToken } from "./config";
import {
  fetchHome,
  auditSite,
  fetchRegistrationDate,
  detectPaymentSignals,
} from "./sources/site-audit";
import { detectPricing } from "./sources/pricing";
import { extractContact } from "./sources/contact";
import { DESC_RULES, descProblem } from "./desc-rules";
import { aiInsightProblem, isPlaceholderDesc, trafficDecryptProblem } from "./card-rules";
import { chatJSON, hasLLM } from "./sources/llm";
import { ZH_RE } from "./translate";
import { collectSite } from "../field-collect/collect";
import { normalizeHistory } from "../field-collect/mapping";
import { applyFields } from "./apply-fields";
import { readTrafficMonths, saveTrafficMonths } from "./collect-store";
import { readWorkspace, syncCandidates, type ItemStatus } from "../admin/board-items";
import { createD1Client, d1Configured } from "../admin/d1-client";

/**
 * 单站增强管线：为指定域名的工具补齐 V5/V6 详情页数据（自建爬虫 + field-collect + PH + LLM）。
 * 用法：pnpm tsx scripts/fetch/enrich-site.ts --domain picvo.ai [--dry]
 */

/** --staging：对后台待发布队列（D1 的 board_items）做富化，不碰线上数据 */
const USE_STAGING = process.argv.includes("--staging");
const TOOLS_PATH = path.resolve(process.cwd(), "content/aitools.json");
const CATEGORIES = [
  "AI Chat", "Image Gen", "Video", "Voice & Audio", "Writing", "Coding",
  "Automation", "Marketing", "Productivity", "Data & Analytics", "Other",
] as const;

const ANALYTICS_LABELS = new Set([
  "Google Analytics", "Google Tag Manager", "Amplitude", "Segment",
  "Hotjar", "Plausible", "Fathom", "Mixpanel", "PostHog", "Clarity", "Sentry",
]);

function parseDomain(): string {
  const i = process.argv.indexOf("--domain");
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1].toLowerCase();
  return "picvo.ai";
}

async function loadTools(): Promise<AITool[]> {
  if (USE_STAGING) {
    const { items } = await readWorkspace<AITool>("tools");
    return items;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(TOOLS_PATH, "utf-8")) as
      | AITool[]
      | { items?: AITool[] };
    return Array.isArray(raw) ? raw : (raw.items ?? []);
  } catch {
    return [];
  }
}

async function saveTools(tools: AITool[]): Promise<void> {
  if (!USE_STAGING) {
    fs.writeFileSync(TOOLS_PATH, JSON.stringify(tools, null, 2) + "\n", "utf-8");
    return;
  }
  // 候选池在 D1：只回写当前这一条。整队列重灌会覆盖后台刚做的确认/拒绝
  const domain = parseDomain();
  const tool = tools.find((t) => t.domain === domain) as
    | (AITool & { stage?: string; kind?: string })
    | undefined;
  if (!tool) return;
  await syncCandidates("tools", [
    {
      itemKey: domain,
      name: tool.name,
      url: tool.url ?? `https://${domain}`,
      // stage 沿用库里的现值，富化只更新卡片内容
      status: (tool.stage ?? "candidate") as ItemStatus,
      // 不回传 kind 的话，线上更新条目会被打回 new，两个 tab 就串了
      kind: tool.kind === "refresh" ? "refresh" : "new",
      card: tool,
    },
  ]);
}

/** PH 单站搜索（best-effort，失败返回 null） */
async function searchPH(name: string): Promise<{
  votes: number;
  comments: number;
  createdAt?: string;
} | null> {
  const token = getProductHuntToken();
  if (!token) return null;
  const query = `
    query($search: String!) {
      posts(first: 10, search: $search) {
        edges { node { name votesCount commentsCount createdAt } }
      }
    }`;
  try {
    const res = await fetch("https://api.producthunt.com/v2/api/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": config.userAgent,
      },
      body: JSON.stringify({ query, variables: { search: name } }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      data?: { posts?: { edges?: Array<{ node: { name: string; votesCount: number; commentsCount: number; createdAt: string } }> } };
    };
    const nodes = data?.data?.posts?.edges?.map((e) => e.node) ?? [];
    const hit =
      nodes.find((n) => n.name.toLowerCase() === name.toLowerCase()) ??
      nodes.find((n) => n.name.toLowerCase().includes(name.toLowerCase().replace(/\s+/g, ""))) ??
      nodes[0];
    if (!hit) return null;
    return { votes: hit.votesCount, comments: hit.commentsCount, createdAt: hit.createdAt };
  } catch {
    return null;
  }
}

/** 组装给 LLM 的数据摘要 */
function buildInput(tool: AITool, extra: Record<string, unknown>): string {
  return JSON.stringify(
    {
      name: tool.name,
      domain: tool.domain,
      url: tool.url,
      ...extra,
    },
    null,
    2,
  );
}

/**
 * 从收入榜读当前已发布的收入信号（signal / 档位 / 同类百分位）。
 *
 * 这是「详情页 AI 文案里的收入」和「收入榜」保持同一份数据的关键：
 * 收入信号只由收入榜 recompute → publish 产出，这里只读、不自己算。
 * 工具首次富化时还没进收入榜（recompute 晚于富化），读不到就返回 null，
 * 交给模型写定性变现、不编收入数字；进榜后重跑富化即自动补上。
 *
 * 只在有 D1 凭据时读；失败同样返回 null —— 宁可这轮不写收入信号，
 * 也不要在文案里塞进一个和收入榜对不上的旧口径数字。
 */
interface PublishedSignal {
  signal: number;
  tier: string;
  percentile: number | null;
}

async function readPublishedRevenueSignal(domain: string): Promise<PublishedSignal | null> {
  if (!d1Configured()) return null;
  try {
    const client = createD1Client();
    const batch = await client.query<{ id: string }>(
      "SELECT id FROM revenue_batches WHERE status = 'published' ORDER BY published_at DESC LIMIT 1",
    );
    const id = batch.results[0]?.id;
    if (!id) return null;

    const row = await client.query<{ signal: number; tier: string; card: string | null }>(
      "SELECT signal, tier, card FROM revenue_items WHERE batch_id = ? AND board = 'scale' AND domain = ?",
      [id, domain],
    );
    const r = row.results[0];
    if (!r || !Number.isFinite(r.signal)) return null;

    let percentile: number | null = null;
    if (r.card) {
      try {
        const card = JSON.parse(r.card) as { percentile?: number | null };
        if (Number.isFinite(card.percentile as number)) percentile = card.percentile as number;
      } catch {
        /* 坏卡当没有百分位 */
      }
    }
    return { signal: r.signal, tier: r.tier, percentile };
  } catch (e) {
    console.warn(
      "[enrich-site] 读收入榜信号失败，AI 文案这轮不写收入信号：",
      e instanceof Error ? e.message.slice(0, 160) : String(e),
    );
    return null;
  }
}

/* ------------------------------- LLM prompts ------------------------------- */

const SYSTEM_BASIC = `你是 AI 工具目录的资深编辑，面向"想创业的个人开发者"写作。根据工具信息输出 JSON：
- descriptionZh: 中文介绍，按下面的写作要求写（材料是全站抓取结果，信息充足，不要写成「面向 X 的 Y 工具」）；
- segmentLabel: 6~12 字细分赛道，如「AI 视频生成」；
- categories: 从 ${CATEGORIES.join("/")} 选 1~3 个（按贴合度排序）；
- featureTags: 3 个卖点标签（如「品牌驱动」「All In One」「多语言」），每个 ≤8 字；
- categoryTags: 5~8 个品类词（如「视频制作」「AI 视频生成器」「文字转视频」），每个 ≤8 字；
  不得与 segmentLabel 相同或近义重复，彼此不得近义重复，不要用斜杠/竖线把多个词拼成一个；
- tagGroups: 数组，元素 {label, values: string[]}，label 从「变现方式」「SEO 打法」「成熟度信号」「使用模型」「模型家族」「流量结构」「目标市场」中取，最多 6 组、每组 3~8 个值、每个值 ≤10 字；
  只写定性判断，禁止写具体数字、百分比、金额、访问量或排名（这些由采集数据统一在流量板块呈现，写在这里会与精确值冲突）。
${DESC_RULES}
只输出 JSON。`;

const SYSTEM_INSIGHT = `你是面向个人开发者创业者的 AI 产品分析师。基于给定的真实采集数据（流量/关键词/技术栈/收入信号/页面结构），输出客观、可执行的解读。输出 JSON：
- aiInsight: {question,intro,before,now,comparison,audiences[3],hooks[{title,desc}×4],willingness{level:"低"|"中等"|"高",score:1|2|3,reason}}
  其中 before/now/comparison 是「以前/现在/相比之下」三段叙事，只讲用户处境的变化，不写数据结论。
  不要写 growthDriver / acquisition / moat / monetization / trafficQuality —— 增长、获客、壁垒、收费四个主题由 performanceInsight 统一负责，
  同一个页面出现两套同题判断时，两段文案必然互相打脸（曾出现「护城河尚未形成」与「壁垒在工作流整合」相邻同屏）。
- trafficDecrypt: {overview, sections:[{title,highlights[string×2],insight,takeaway}×3]}，这是「流量情况解密」报告，以「资深增长黑客与连续创业者」视角撰写，语言犀利、直戳本质，让读者有「原来如此」的顿悟感。
  overview 是「流量总览」一段话（定性这个盘的底子、命门与截胡窗口）；sections 固定 3 段，title 带 emoji 前缀与编号、保留小标题结构：
    📊 1. 流量趋势与结构（它是怎么活下来的？）／🌍 2. 地域分布（它在赚谁的钱？）／🔍 3. 搜索与排名（它的命门在哪？）。
  每段 highlights 给 2 个高光标签（如「点状爆发」「流量寄生」），insight 是数据洞察、takeaway 是创业启发，均须引用给定真实数据（趋势数值、channelShares 渠道占比、geo 国家份额、keywordCount 关键词量、seo.samples 实况排名、aiTraffic AI 引荐占比）。
  第 3 段必须基于 seo：samples 是实际抽样的关键词排名（position 为 null 表示未进前 20），top10/top20 是命中数，样本量少时用「采样」措辞，不要说成全站排名。rankDistribution 字段已下线，不要引用。
  **硬性约束**：若输入的 channelShares / geoDistribution / seo.samples / aiTraffic 中某项为空或缺失，只能写「该项数据未采集到，暂无法判断」，**禁止由「数据为空」推断任何关于流量来源、地域打法、搜索依赖的结论**。曾出现过「channelShares、aiTraffic、seo 三块全部为空，说明这个站的流量不是被搜索找到的」—— 那是把「我们没采到」当成「站点没有」，属于最严重的错误。
- observations: {practices[3~4],concerns[2~3],competitors[4~6 个域名]}
- moduleInsights: {keywords:{analysis,soWhat},competition:{analysis,soWhat}}
  只写「关键词需求」与「竞争格局」两个模块（分别对应 03 流量板块的两块卡片）；analysis 是客观解读（引用具体数字），soWhat 是一句「这对创业者意味着什么」的结论（30 字内）。
  不再输出 performance / growth：产品表现与增长趋势已由 01 板块的 7 格指标和 performanceInsight 覆盖，再解读一遍只是把同样的话说第三次。
  **收入信号口径**：inputData 里的 revenueSignal 是收入榜统一计算的「相对量级指数」（signal 量级 / tier 档位 / percentile 同类百分位），不代表真实收入、不等于金额。revenueSignal 为 null 表示还没进收入榜，不要编造任何收入数字；有值时只复述量级与档位，禁止换算成美元/月流水/月入/营收金额，禁止出现货币符号或「美元」字样。
只输出 JSON。`;

const SYSTEM_OPPORTUNITY = `你是面向个人开发者创业者的创业顾问。基于给定数据，输出「这个赛道/产品值不值得入场」的行动建议。输出 JSON：
- opportunity: {score:0~100, verdict:"值得入场"|"谨慎"|"别碰", reason:一句话结论, dimensions:[{label,score:0~100,note}×5]}，5 个维度固定为「竞争度」「变现成熟度」「增长可复制性」「技术门槛」「启动成本」。要求：每个 note 必须引用给定数据里的具体数值（如流量、关键词数、外链数、注册时间、技术栈、收入信号），给出准确、可验证的判断，不要泛泛而谈。verdict 三档必须与 score 及 reason 自洽：值得入场（score≈70~100，需求真、竞争可打、变现可行）、谨慎（score≈40~69，正面竞争有风险但细分/垂直/差异化有机会）、别碰（score≈0~39，需求伪/赛道死/垄断或合规雷，连细分都不值得做）。
- monetizationBlueprint: {model,tiers[string],paymentDetected[string],pricingAdvice}
- growthPlaybook: {coldStart,channels[string],copyable[string 值得借鉴，用「借鉴/参考/沿用/复用」等表述，禁止出现「抄」字],avoid[string 是坑别踩]}
- buildBlueprint: {techStack[string],thirdParty[string 依赖的API/模型],mvpScope,devTime,monthlyCost}
- ideaSparks: [{title,angle,why,source}×6]，angle 从「换场景/换人群/换商业模式/换语区/换收费/换技术路线」中取，6 条的角度必须互不重复，每个给创业者一个可落地的变体点子。若该产品确实凑不出第 6 个真正有差异的方向，宁可只给 5 条，也绝不能为凑数而重复角度或写空话——质量优先于数量。source 是「灵感来源」，说明这个点子是基于哪个数据点或竞品特征得来的（如「源自它的多语言页面打法」）。
- performanceInsight: {overview:{what,pain,can,trait},wedge,model,moat,trafficTruth,growthEdge,newPlayerEntry,entryTag}
  · overview：顶部高光结论「产品画像四要素」，把产品讲清楚，不写反差口号、不写营销腔，各字段 20~50 字：
    - what「是什么」：一句话定义产品定位（做什么、给谁用、什么形态）；
    - pain「解决什么痛点」：目标人群苦于什么、它如何解决；
    - can「能干什么」：核心功能 / 能力清单（2~4 项）；
    - trait「特点」：差异化卖点或壁垒信号（如聚合多模型、免费额度、多语言）。
  · wedge：切入点（解决什么），产品形态帮谁解决什么；
  · model：商业模式与卖点（怎么赚钱），靠什么打动用户、怎么收钱；
  · moat：业务数据匹配度（护城河），结合自然搜索占比 / 直接访问占比 / 关键词采样排名 与 域名注册时间判断是真技术还是早期红利；不要引用域名权重（数据源已下线）。注意 registeredAt 是「域名首次注册」时间，老域名常被新产品收购（1999 年注册的域名可能对应 2024 年才上线的产品），不能直接当作产品年龄或团队资历，除非另有迹象支持；
  · trafficTruth：流量结构真相（用户从哪来），对比自然搜索与直接访问定性来源；
  · growthEdge：增长势能与软肋（生死局），结合访问量与增长率看爆发点与天花板；
  · newPlayerEntry：新玩家切入点（行动指南），方向必须与 opportunity.verdict 同档：
      - 值得入场 → 写怎么正面切入 / 照做 + 差异化优化点；
      - 谨慎 → 别正面照抄红海，写具体「切垂直细分 / 换人群 / 换语区」的截胡动作；
      - 别碰 → 写为什么别碰（需求伪、赛道死、垄断、合规雷等），不写切入建议、不鼓励入场。
  · entryTag：2~8 字结论标签，必须与 opportunity.verdict 同档、且与 newPlayerEntry 正文互相印证：
      - 值得入场 → 「值得入场」「值得入场·可照做」；
      - 谨慎 → 「谨慎·切细分」「可切细分」「避开正面·切细分」等，点明「细分可做、正面别碰」，禁止「强烈推荐」；
      - 别碰 → 「别碰」「不建议入场」，禁止出现「切细分」「推荐」等鼓励措辞。
  除 overview 外各字段 40~80 字，必须引用给定数据中的具体数值；全文禁止出现「抄」字。
  **收入信号口径**：inputData 里的 revenueSignal 是收入榜统一计算的「相对量级指数」（signal 量级 / tier 档位 / percentile 同类百分位），只用于横向比较，不代表真实收入、不等于金额。引用收入时只能复述量级与档位（如「收入信号处于 T4 档、同类前 30%」），禁止换算成美元/月流水/月入/营收金额，禁止出现货币符号或「美元」字样。revenueSignal 为 null 表示该工具还没进收入榜：此时不要编造任何收入数字，变现只做定性判断（有没有付费入口、收费方式、定价档位高低）；官网套餐标价可以引用，但要说「套餐标价」，不能说成收入。
只输出 JSON。`;

/* ------------------------------ 标签字段清洗 ------------------------------ */

/**
 * 品类词清洗：去空、去重、去掉与 segmentLabel 完全相同的项。
 *
 * prompt 里已经写了「不得与 segmentLabel 重复」，但 LLM 经常还是把赛道名塞进品类词，
 * 表现就是详情页上 Hero 一行写「AI 短视频剪辑」、下一行标签里又出现同一个词。
 * 这里做程序兜底：完全相同的直接去掉，长度失控的也丢掉（长句不是品类词）。
 */
function normalizeCategoryTags(raw: string[] | undefined, segmentLabel?: string): string[] {
  const seg = String(segmentLabel ?? "").trim();
  const out: string[] = [];
  for (const item of raw ?? []) {
    const v = String(item ?? "").trim();
    if (!v || v.length > 12 || v === seg || out.includes(v)) continue;
    out.push(v);
    if (out.length >= 8) break;
  }
  return out;
}

/** 含数字、且沾了流量/排名/收入口径的标签：与 03 流量板块的精确值必然冲突 */
const TRAFFIC_METRIC = /(访问|浏览|占比|排名|收入|营收|美元|万次|%)/;

/**
 * 标签组清洗：组名与值去空去重，单组最多 8 个值、总计最多 6 组。
 *
 * 重点是把「月访问约 1.9 万」「自然搜索占 27.6%」这类量化标签丢掉 ——
 * 它们和流量板块用的是同一份数据的两种口径，读者一对照就是两个数，伤可信度。
 * 「免费试用 7 天」这种产品侧的定量描述不在此列（不沾流量口径，保留）。
 */
function normalizeTagGroups(raw: TagGroup[] | undefined): TagGroup[] {
  const out: TagGroup[] = [];
  for (const g of raw ?? []) {
    const label = String(g?.label ?? "").trim();
    if (!label) continue;
    const values: string[] = [];
    for (const item of g?.values ?? []) {
      const v = String(item ?? "").trim();
      if (!v || v.length > 14 || values.includes(v)) continue;
      if (/\d/.test(v) && TRAFFIC_METRIC.test(v)) continue;
      values.push(v);
      if (values.length >= 8) break;
    }
    if (!values.length) continue;
    if (!out.some((x) => x.label === label)) out.push({ label, values });
    if (out.length >= 6) break;
  }
  return out;
}

/* --------------------------------- 主流程 --------------------------------- */

/** 数据快照期数：按月采集，当前运行月份 - 1（如 10 月运行 → 快照为 2026-09 的数据） */
function lastPeriod(): string {
  const d = new Date();
  const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
  return `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}`;
}

async function main(): Promise<void> {
  const domain = parseDomain();
  /** 只补免费字段：跳过付费采集（vortex/SERP）与 LLM，仅做页面抓取 + 体检 */
  const freeOnly = process.argv.includes("--free-only");
  const dry = process.argv.includes("--dry");
  /** 只补 AI 解读（aiInsight + 关键词/竞争两模块 + 流量解密），跳过基础标签与创业洞察，省 token */
  const insightOnly = process.argv.includes("--insight-only");
  /** 只补创业洞察（performanceInsight / opportunity 等），跳过基础标签与解读 */
  const oppOnly = process.argv.includes("--opp-only");
  /**
   * 只补基础档（中文简介 / 分类 / 标签），跳过两段分析与所有采集。
   *
   * 存在的理由：简介是文案里最容易「存量坏了要批量重写」的一块（占位「XX 官网」、
   * 老句式、被截断），而重跑整条管线会连带重采（付费）和重写解读（贵且没必要）。
   */
  const basicOnly = process.argv.includes("--basic-only");
  /** 只采集、不重跑文案（三段 LLM 全跳过），用于「刷新截图/流量但文案已定稿」 */
  const noLlm = process.argv.includes("--no-llm");
  /**
   * 强制重采：field-collect 对同域名有一个月缓存（数据源月更，重复买没意义）。
   * 但「线上更新」要的正是把上个月的数据换成这个月，命中缓存等于跑了个寂寞 ——
   * 所以后台点更新时一律带 --force。
   */
  const force = process.argv.includes("--force");
  // 这四个开关的共同点：不采集、只重写文案。basicOnly 也算 —— 简介重写不需要再买一次数据
  const analysisOnly =
    process.argv.includes("--analysis-only") || insightOnly || oppOnly || basicOnly;
  console.log(`[enrich-site] 目标：${domain}${dry ? "（dry-run）" : ""}`);

  const tools = await loadTools();
  const tool = tools.find((t) => t.domain === domain);
  if (!tool) {
    console.error(`[enrich-site] 未找到 ${domain}，请先收录该工具`);
    process.exit(1);
  }

  // 抓取相关变量（analysis-only 时保留 tool 中的最新值，供输入 LLM）
  let pageStructure = tool.pageStructure;
  let siteAudit = tool.siteAudit;
  let paymentDetected: string[] = [];
  let registeredAt = tool.metrics?.registeredAt;
  let homeHtml = "";
  let metrics = tool.metrics;
  let trend = tool.trend;
  // 候选池里的 card 没有 keywords 字段 → 这里是 undefined。
  // 后面「!keywords.some(...)」和遍历直接跪，DFS 未配置时每个站点都崩在这里。
  let keywords = tool.keywords ?? [];
  let geo = tool.geoDistribution;
  let backlinks = tool.backlinks;
  let competitors = tool.observations?.competitors ?? [];
  let searchTraffic = tool.searchTraffic;
  let keywordCount = tool.keywordCount;
  let phUpvotes = tool.phUpvotes;
  let phComments = tool.phComments;
  let pricingPlans = tool.pricing;
  /**
   * 本轮实际采到的快照月份（月度序列里最后一个有访问量的月）。
   * 不能拿「当前月 - 1」硬算：月初/月末跑会漂一个月，
   * 导致页面「数据快照」和 trafficMetrics 里的数是两个月份。
   */
  let collectedPeriod: string | undefined;

  if (!analysisOnly) {
  // 1) 自建爬虫：页面结构 + 技术栈 + 收入信号 + 定价线索 + RDAP 注册时间
  try {
    const { html, headers, finalUrl } = await fetchHome(tool.url);
    homeHtml = html;
    const audit = auditSite(html, headers, finalUrl);
    pageStructure = audit.pageStructure;
    siteAudit = audit.siteAudit;
    paymentDetected = audit.paymentDetected;
    // 收入信号：首页 + 定价页联合检测（首页可能未嵌入支付 SDK）
    const morePayment = await detectPaymentSignals(tool.url, html);
    paymentDetected = [...new Set([...paymentDetected, ...morePayment])];
    // 注册时间：RDAP 优先（对 .ai 等 ccTLD 比 DFS whois 准）
    const rdapDate = await fetchRegistrationDate(domain);
    if (rdapDate) registeredAt = rdapDate;
    console.log(
      `[enrich-site] 爬虫：tech=${siteAudit.techStack?.join("/") || "—"}｜收款=${paymentDetected.join("/") || "—"}｜注册=${registeredAt ?? "—"}｜H1~H3=${pageStructure.h1?.length}/${pageStructure.h2?.length}/${pageStructure.h3?.length}`,
    );
  } catch (e) {
    console.warn("[enrich-site] 爬虫失败：", e instanceof Error ? e.message : e);
  }

  // 1.5) 截图不再单独启动浏览器：collectSite 内部用 Playwright 一次性拍好桌面 + 移动，
  //      这里复用它的产物，省一次 cold start（每站约 2~4 秒）。

  // 定价线索
  if (homeHtml) {
    try {
      const pricing = await detectPricing(tool.url, homeHtml);
      if (pricing?.length) {
        pricingPlans = pricing;
        siteAudit = { ...(siteAudit ?? {}), pricingClues: pricing.map((p) => p.price) };
      }
    } catch {
      /* ignore */
    }
  }

  // 从 techStack 分离分析工具
  if (siteAudit?.techStack?.length) {
    const analytics = siteAudit.techStack.filter((t) => ANALYTICS_LABELS.has(t));
    const tech = siteAudit.techStack.filter((t) => !ANALYTICS_LABELS.has(t));
    siteAudit = { ...siteAudit, techStack: tech, analytics };
  }

  // 2) 采集复用：field-collect 的 73 字段（vortex 已由准入付费，这里命中 collect_raw，$0）
  //
  // 与旧 DataForSEO 方案的区别：
  //   - DFS 给的是「搜索流量」口径，页面展示的是「总访问量」，两套数放一起必然对不上；
  //   - 同一个域名准入阶段已经买过 vortex 当月快照，再调 DFS 属于重复付费；
  //   - 渠道结构、国家分布、互动指标、AI 引荐这些 DFS 根本给不了。
  //
  // 免费模式跳过：collectSite 的免费步骤（爬虫）上面已经单独做过一遍了。
  if (!freeOnly) {
    try {
      const payload = await collectSite({
        url: tool.url,
        jobId: `enrich-${domain}-${Date.now()}`,
        persist: false,
        force,
        /*
         * 闸门只该决定「候选站值不值得花钱准入」，不该决定「已收录的条目能不能采」。
         *
         * 富化只跑在已经存在的条目上（人工收录 / 上一轮已富化），这本身就是人工
         * 确认过的动作；再让 AI 闸门拦一次，结果是 whimsical.com（757k 访问、
         * 手工收录）这类站永远拿不到渠道结构、地域、关键词 —— 而且没有任何
         * 人工放行入口。闸门结论照样写回 card.aiGate，后台仍能看到「非 AI 站」。
         */
        allowNonAi: true,
      });
      /*
       * 先把本轮拿到的月度序列落进 traffic_history，再读 6 格窗口。
       *
       * 顺序反了会永远读到上一轮的表：vortex 一次只给 3 个月，缺的 6 格靠这张表
       * 逐月累积。更新链路以前完全不写表，曲线就永远停在「5 个 0 + 当月」；
       * 写入后每刷新一次补几个月，6 格会自己长满。
       */
      /*
       * 闸门结论落到卡片：这条没有流量到底是因为「站挂了 / 闸门判成非 AI / 没配 token」，
       * 后台要能直接看出来，不必回 Actions 翻日志。目录导入的条目尤其需要 ——
       * 导入阶段判 collect、富化阶段被闸门拦下，是这个流程唯一会产生「无流量」的岔口，
       * 运营看到这条才知道该手动终结还是补配凭据重跑。
       */
      if (payload.aiGate) (tool as AITool & { aiGate?: unknown }).aiGate = payload.aiGate;

      // 闸门结论仍要留痕：它不是「采集失败」，但能解释为什么这类站的流量数据要人工确认
      if (payload.aiGate?.verdict === "not_ai") {
        console.warn(
          `[enrich-site] ${domain} 被判为非 AI 相关；条目已收录，仍按人工意图采集流量：${payload.aiGate.summary}`,
        );
      }

      const histField = payload.fields.find((f) => f.key === "monthly_visits_history");
      const fieldMonths = Array.isArray(histField?.value)
        ? (histField.value as { month?: string; visits?: number }[])
        : [];
      /*
       * 归一化字段偶尔是 null（actor 换了月序列的形态就会这样），只认它会得出
       * 「本轮没采到月份」的错误结论：snapshotMonth 停在上一版、trend 不更新，
       * 但 monthly_visits 已经写成本月数值 —— 页面「数据快照」和数字就对不上了
       * （Pexo 那次就是：数值是 10 月的 462049，标签还是 2026-09）。
       * 所以退回 vortex 原始回包再解析一次，两种形态都要吃。
       */
      const rawBase = payload.raw?.similarwebBase as
        | { monthlyVisitsDateFormat?: unknown; monthlyVisits?: unknown }
        | undefined;
      const payloadMonths = fieldMonths.length
        ? fieldMonths
        : normalizeHistory(rawBase?.monthlyVisitsDateFormat ?? rawBase?.monthlyVisits);
      await saveTrafficMonths(
        domain,
        payloadMonths
          .filter(
            (m): m is { month: string; visits: number } =>
              typeof m.month === "string" && typeof m.visits === "number",
          )
          .map((m) => ({ month: m.month, visits: m.visits })),
        { source: "vortex_base", snapshotDate: new Date().toISOString().slice(0, 10) },
      );
      const history = await readTrafficMonths(domain, { months: 6 });

      /*
       * 快照月份取「最后一个有访问量的月份」，不是序列末项。
       * vortex 会补一个当月但还没出数的空壳月份（visits 为 0 或缺失），
       * 直接取末项会让 monthlyVisits 是 10 月的值、snapshotMonth 却标成 11 月，
       * 后台与详情页的「数据快照」就跟采集结果对不上了。
       */
      const lastMonth = payloadMonths
        .filter((m) => typeof m.visits === "number" && m.visits > 0)
        .map((m) => m.month)
        .filter((m): m is string => typeof m === "string")
        .sort()
        .pop();

      const applied = applyFields(tool, payload, {
        at: payload.collectedAt?.slice(0, 10),
        period: lastMonth,
        // 保留补 0 的月份：趋势图固定 6 格，滤掉就成了「有几个画几个」，
        // 新站会显得和老站一样完整。collected=false 让前端把空格画成待累积而不是掉到 0。
        history,
      });
      console.log(
        `[enrich-site] 字段映射：写入 ${applied.written.length} 项` +
          `${applied.skipped.length ? `｜保留原值 ${applied.skipped.join("/")}` : ""}` +
          `｜采集花费 ≈$${payload.cost?.total ?? 0}`,
      );

      /*
       * 这一趟已经把流量买回来了（或命中 collect_raw 拿到了数），
       * 导入阶段打的「本轮没排到」标记就该失效 —— 只有重跑判定会清理它，
       * 富化路径不清的话，后台流量列会一直挂「待买」，看起来像还得再点一次。
       *
       * 只在真拿到月访问时才清：Similarweb 没收录的站留着标记，
       * 下次重跑判定还值得再问一次（新站过一个月就有数了）。
       */
      if ((tool.trafficMetrics?.monthlyVisits ?? 0) > 0) {
        const pendingFlag = tool as AITool & { previewPending?: boolean };
        if (pendingFlag.previewPending) delete pendingFlag.previewPending;
      }

      // 两个视口分开判断：移动版拍失败时不能把已有的手机截图覆盖成空
      if (payload.screenshots.desktop) tool.screenshotDesktopUrl = payload.screenshots.desktop;
      if (payload.screenshots.mobile) tool.screenshotMobileUrl = payload.screenshots.mobile;
      if (payload.screenshots.desktop || payload.screenshots.mobile) {
        console.log("[enrich-site] 截图：复用 collectSite 产物");
      }

      /*
       * 关键词（含搜索量）一律以本轮采集为准。
       * 旧值是 DFS 时代的残留，不能因为它「有 volume」就挡住 vortex 刚写进来的结果 ——
       * 那样结尾的 `tool.keywords = keywords` 会把新关键词覆盖回旧数组。
       */
      if (tool.keywords?.length) {
        keywords = tool.keywords;
        keywordCount = tool.keywords.length;
      }

      /*
       * 这些局部变量在第 2) 步之前就取成了旧值，必须同步一次。
       * 否则结尾的 `tool.trend = trend` / `tool.geoDistribution = geo`
       * 会把 applyFields 刚写好的 6 个月趋势和地域分布覆盖回去 —— 明明采到了，页面还是空的。
       */
      trend = tool.trend;
      geo = tool.geoDistribution;
      backlinks = tool.backlinks;
      searchTraffic = tool.searchTraffic;
      keywordCount = tool.keywordCount ?? keywordCount;
      metrics = tool.metrics;
      collectedPeriod = lastMonth;
    } catch (e) {
      console.warn("[enrich-site] 采集复用失败：", e instanceof Error ? e.message : e);
    }
  } else {
    console.log("[enrich-site] 免费模式，跳过 Similarweb 采集复用");
  }

  // 3) Product Hunt 信号
  try {
    const ph = await searchPH(tool.name);
    if (ph) {
      phUpvotes = ph.votes;
      phComments = ph.comments;
      /*
       * 不拿 PH 发布时间覆盖上线时间。
       *
       * 这是「产品帖发布日」，可能比真实上线晚几个月（先上线、后发帖），
       * 而且这里是无条件覆盖 —— 连带把富化阶段多来源推算的结果一起盖掉，
       * 就会出现「流量图里有 9 月、上线时间写 11 月」。上线时间统一由
       * field-collect 的 launch 组推算（apply-fields 落库）。
       */
      console.log(`[enrich-site] PH：votes=${ph.votes} comments=${ph.comments}`);
    }
  } catch {
    /* ignore */
  }

  }

  // 3.5) 免费模式：只写回抓取与体检结果，跳过 DFS 与 LLM
  if (freeOnly) {
    tool.pageStructure = pageStructure;
    tool.siteAudit = siteAudit;
    if (siteAudit?.techStack?.length) tool.techStack = siteAudit.techStack;
    if (pricingPlans?.length) tool.pricing = pricingPlans;
    if (!tool.contact && homeHtml) {
      const c = extractContact(homeHtml, tool.url);
      if (c) tool.contact = c;
    }
    tool.collectedAt = new Date().toISOString();
    if (dry) {
      console.log(`[enrich-site] ${domain}：dry-run，免费字段未写入`);
    } else {
      await saveTools(tools);
      console.log(`[enrich-site] ${domain}：免费字段已写回`);
    }
    return;
  }

  // 4) LLM 生成（三次调用）
  if (!hasLLM()) {
    console.error("[enrich-site] 未配置 LLM_API_KEY");
    process.exit(1);
  }

  // 以最新 vortex 流量为准（analysis-only 时 legacy metrics 仍是旧值，必须覆盖）
  const tm = tool.trafficMetrics;
  const metricsForLLM = tm
    ?       {
        monthlyVisits: tm.monthlyVisits,
        organicVisits: tm.organicSearchVisits,
        organicShare:
          tm.monthlyVisits && tm.organicSearchVisits
            ? Math.round((tm.organicSearchVisits / tm.monthlyVisits) * 1000) / 10
            : undefined,
        directVisits: tm.directVisits,
        momGrowth: tm.monthlyVisitsGrowth,
        // 必须用本轮刚查到的（RDAP 优先）值：这里若读 tool.metrics 的旧值，
        // 后面 {...metrics, ...metricsForLLM} 会用 undefined 把新注册时间冲掉
        registeredAt: registeredAt ?? tool.metrics?.registeredAt,
        // 域名权重（DR）来自已下线的 DataForSEO，存量值是冻结的旧快照，
        // 不喂给模型也不写回，避免它继续出现在新文案里
      }
    : metrics;

  // 收入信号来自收入榜（最新已发布批次），不在这里自算；还没进榜（首次富化）时读不到即为 null
  const publishedSignal = await readPublishedRevenueSignal(domain);

  const inputData = {
    // 只喂「我们自己采集的真实数据」，不喂任何哥伦布种子字段
    officialTitle: pageStructure?.title,
    officialDescription: pageStructure?.metaDescription,
    metrics: metricsForLLM,
    trend: trend?.slice(-7),
    keywords: keywords?.slice(0, 10),
    keywordCount: keywords?.length ?? keywordCount,
    // DFS 的 rankDistribution 已下线，改用 vortex 采样出的 SERP 实况（含排名、采样数）
    seo: tool.seoStanding ?? null,
    aiTraffic: tool.aiTraffic ?? null,
    channelShares: tool.channelShares ?? null,
    geo,
    engagement: tool.engagement ?? null,
    ranks: tool.ranks ?? null,
    backlinks: backlinks
      ? { total: backlinks.total, refDomains: backlinks.refDomains, dofollow: backlinks.totalDofollowShare }
      : null,
    competitors,
    siteAudit,
    pageStructure: pageStructure
      ? { title: pageStructure.title, h1: pageStructure.h1, h2: pageStructure.h2, h3: pageStructure.h3 }
      : null,
    paymentDetected,
    revenueSignal: publishedSignal,
    phUpvotes,
    phComments,
  };

  type BasicOut = {
    descriptionZh?: string;
    segmentLabel?: string;
    categories?: string[];
    featureTags?: string[];
    categoryTags?: string[];
    tagGroups?: TagGroup[];
  };
  type InsightOut = {
    aiInsight?: AiInsight;
    observations?: Observations;
    moduleInsights?: ModuleInsight;
    trafficDecrypt?: TrafficDecrypt;
  };
  type OppOut = {
    opportunity?: OpportunityScore;
    monetizationBlueprint?: MonetizationBlueprint;
    growthPlaybook?: GrowthPlaybook;
    buildBlueprint?: BuildBlueprint;
    ideaSparks?: IdeaSpark[];
    performanceInsight?: PerformanceInsight;
  };

  /*
   * 三段 LLM 并发跑。
   *
   * 三段 prompt 吃的是同一份 inputData，彼此没有任何依赖（buildInput 只取
   * name/domain/url），以前串行 await 再加 300ms 间隔：一条站光等模型就要 1~2 分钟，
   * 占了单站总耗时的大头（实测单站 3~4 分钟，30 条跑满 Actions 的 60 分钟只到第 17 条）。
   * 并发后这段耗时 ≈ 最慢的那一段。
   *
   * 用 Promise.all 而不是 allSettled：任何一段失败仍然整条失败，与串行时一致 ——
   * 半套文案写进库里比报错更难查（页面上新旧两套判断会互相打脸）。
   */
  /*
   * 预算是「思考 + 正文」共享的，不是纯正文额度。
   *
   * 实测（deepseek-v4.1-flash）：insight 给 6000 时思考吃掉 3930、正文只剩 2071，
   * 写到 4064 字就被掐断；opp 给 7000 时思考吃掉 4514、正文 2487，写到 5290 字被掐断。
   * 两路都是「思考占 64%，正文差一半」——原预算只够发一半的成稿。
   *
   * insight 的纯正文需求约 2500 token、opp 约 4000 token（字段多：performanceInsight
   * 七个 40~80 字字段 + ideaSparks 六条 + 三份 blueprint），加上思考按 1.5 倍预留，
   * 一次到位给 10000 / 12000。max_tokens 只是上限、按实际用量计费，给足了不会多花钱，
   * 但能省掉一次 50s 的失败重跑和重跑时的整份 prompt 输入。
   */
  const prompt = buildInput(tool, inputData);

  /**
   * 解读这一路必须「验完再收」。
   *
   * 线上出过两种残次品，而且都安安静静上了页面：
   *   · `{overview:"", sections:[]}` → 流量总览整块空白（quickcreator.io）
   *   · `{overview:"…", sections:[]}` → 三段分析全丢（zush.ai / mokker.ai / zanfia.com）
   * 模型返回的是合法 JSON，所以原来的链路（判 `if (insight.trafficDecrypt)`）照单全收。
   * 现在只要结构不完整就带着失败原因重问一次；仍不合格就返回 null —— 宁可不写，
   * 也不能拿旧内容换一个空骨架（旧内容至少是完整的）。
   */
  const insightTask = async (): Promise<InsightOut | null> => {
    if (oppOnly || basicOnly || noLlm) return null;
    const first = await chatJSON<InsightOut>(SYSTEM_INSIGHT, prompt, 10000);
    const problem = trafficDecryptProblem(first?.trafficDecrypt) ?? aiInsightProblem(first?.aiInsight);
    if (!problem) return first;
    console.warn(`[enrich-site] 解读输出不完整（${problem}），带反馈重试一次`);
    const again = await chatJSON<InsightOut>(
      SYSTEM_INSIGHT,
      `${prompt}\n\n【上一次输出不合格：${problem}】` +
        `trafficDecrypt 必须是「非空 overview（≥40 字）+ 恰好 3 段 sections（每段 title/insight/takeaway 均非空）」；` +
        `aiInsight 的 question 与 intro 必须非空。数据缺失时按硬性约束写「该项数据未采集到」，不要留空字段，也不要省略 sections。`,
      12000,
    );
    const againProblem = trafficDecryptProblem(again?.trafficDecrypt) ?? aiInsightProblem(again?.aiInsight);
    if (againProblem) {
      console.warn(`[enrich-site] 解读重试仍不合格（${againProblem}），本轮不写解读文案`);
      return null;
    }
    return again;
  };

  const [basic, insight, opp] = await Promise.all([
    // basicOnly 时 basic 才是主角；其余 analysis-only 场景仍然跳过基础档
    (basicOnly || !analysisOnly) && !noLlm
      ? chatJSON<BasicOut>(SYSTEM_BASIC, prompt, 8000)
      : Promise.resolve(null),
    insightTask(),
    !insightOnly && !basicOnly && !noLlm
      ? chatJSON<OppOut>(SYSTEM_OPPORTUNITY, prompt, 12000)
      : Promise.resolve(null),
  ]);

  if (basic) {
    /*
     * 已有中文简介时不无条件保留，而是先问一句「它合不合现在的规则」。
     *
     * 以前是「目录导入的一律保留」，理由是导入时那句按「原文没提的不写」翻译，更贴产品；
     * 但那套口径是「≤40 字、面向 X 的 Y 工具」，而 60-85 字规则上线后，保留下来的全是
     * 老句式 —— 规则改了，存量却因为这条分支永远跟着工具走，不会再被重写。
     * 现在只有 descProblem 通过（说明已经是新规则写的）才保留，否则用模型这次的结果覆盖。
     */
    const existingZh = ZH_RE.test(tool.description ?? "") ? (tool.description ?? "") : "";
    /*
     * 占位简介（「Jeanphilai 官网」）必须先判死。
     *
     * 它含中文、长度也可能刚好落在合格区间（`cleanup-sw` 写的是
     * 「XX 官方网站，月访问量 1234。详情请见官网。」），单靠 descProblem 会误判成合格，
     * 于是「已有简介」被保留，AI 解读写得再细也换不掉这一句空话。
     */
    const existingProblem = !existingZh
      ? "没有中文简介"
      : isPlaceholderDesc(existingZh, tool.name, tool.domain)
        ? "占位简介"
        : descProblem(tool, existingZh);
    const keepExisting = existingZh !== "" && !force && existingProblem === null;

    const nextZh = basic.descriptionZh?.trim() ?? "";
    const nextProblem = nextZh ? descProblem(tool, nextZh) : "模型没给简介";
    if (!keepExisting && nextZh && nextProblem === null) {
      tool.description = nextZh;
      tool.descriptionSource = "ai";
      // 打出来才能判断这条到底是「没触发重写」还是「重写了但模型又写回老句式」：
      // 后台点「更新」时带 --force，日志里没有这行就是链路没走到
      console.log(`[enrich-site] 简介已更新（${[...nextZh].length} 字）：${nextZh}`);
    } else if (keepExisting) {
      console.log("[enrich-site] 已有中文简介且符合规则，保留不覆盖；要重写请带 --force");
    } else {
      // 不合格就留原值：写一条半成品进库，校验就白做了
      console.warn(`[enrich-site] 模型给的简介不合格（${nextProblem}），保留原简介`);
    }
    if (basic.segmentLabel) tool.segmentLabel = basic.segmentLabel;
    if (basic.categories?.length) {
      tool.categories = basic.categories.filter((c): c is AITool["categories"][number] =>
        (CATEGORIES as readonly string[]).includes(c),
      );
    }
    tool.featureTags = (basic.featureTags ?? []).slice(0, 3);
    // 用 tool.segmentLabel（上面刚赋过值）而不是 basic 的，避免 LLM 漏给时丢失去重依据
    tool.categoryTags = normalizeCategoryTags(basic.categoryTags, tool.segmentLabel);
    tool.tagGroups = normalizeTagGroups(basic.tagGroups);
    console.log(`[enrich-site] LLM#1 基础：${tool.description}`);
  }

  if (insight) {
    /*
     * 逐块判「有没有内容」再写，不判「字段在不在」。
     *
     * 空 aiInsight 最坑的地方是下面这行 analyzedAt：它会被写成当前时间，
     * 后台看板上这条就变成「今天刚分析过」，而页面上什么都没有 ——
     * 一旦写进去，排查的人会以为数据是新的，只会去查渲染，永远查不到源头。
     */
    if (insight.aiInsight && !aiInsightProblem(insight.aiInsight)) {
      tool.aiInsight = {
        ...insight.aiInsight,
        // 完整时间戳：以前只写到 `YYYY-MM`，前端把它当日期解析，月初 00:00Z 在东八区
        // 就显示成「11-01 08:00」——看着像 11 月 1 日分析的，其实只精确到月。
        analyzedAt: new Date().toISOString(),
      };
    } else if (insight.aiInsight) {
      console.warn(`[enrich-site] aiInsight 为空（${aiInsightProblem(insight.aiInsight)}），保留旧解读`);
    }
    if (insight.moduleInsights) tool.moduleInsights = insight.moduleInsights;
    if (insight.observations && Object.keys(insight.observations).length) {
      tool.observations = insight.observations;
    }
    const tdProblem = trafficDecryptProblem(insight.trafficDecrypt);
    if (!tdProblem) tool.trafficDecrypt = insight.trafficDecrypt;
    else console.warn(`[enrich-site] 流量总览不合格（${tdProblem}），保留旧内容`);
    console.log("[enrich-site] LLM#2 解读完成");
  }

  if (opp) {
    if (opp.opportunity) tool.opportunity = opp.opportunity;
    if (opp.monetizationBlueprint) {
      tool.monetizationBlueprint = {
        ...opp.monetizationBlueprint,
        paymentDetected: opp.monetizationBlueprint.paymentDetected?.length
          ? opp.monetizationBlueprint.paymentDetected
          : paymentDetected,
      };
    }
    if (opp.growthPlaybook) tool.growthPlaybook = opp.growthPlaybook;
    if (opp.buildBlueprint) tool.buildBlueprint = opp.buildBlueprint;
    if (opp.ideaSparks?.length) tool.ideaSparks = opp.ideaSparks;
    if (opp.performanceInsight?.overview?.what || opp.performanceInsight?.wedge) tool.performanceInsight = opp.performanceInsight;
    console.log("[enrich-site] LLM#3 创业洞察完成");
  }

  // 写回
  if (analysisOnly) {
    // 仅更新分析文本与快照，保留刚抓取的 vortex 流量字段（尤其 channelShares）
    tool.metrics = metricsForLLM;
    tool.dataSnapshot = {
      // 没跑采集时沿用已入库的快照月份，不要用「当前月 - 1」硬算覆盖它
      period: tool.trafficMetrics?.snapshotMonth ?? lastPeriod(),
      syncedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    };
    tool.collectedAt = new Date().toISOString();
    if (dry) {
      console.log("[enrich-site] dry-run，未写入");
    } else {
      await saveTools(tools);
      console.log(`[enrich-site] 已写入 ${domain}（仅分析文本）`);
    }
    return;
  }

  // 月访问量口径：vortex（总访问量）优先，DFS 只补两者都缺的字段。
  // 若直接写 metrics，会把「总访问量」覆盖成「搜索流量」，页面卡片口径就变了。
  tool.metrics = tm ? { ...metrics, ...metricsForLLM } : metrics;
  tool.trend = trend;
  tool.keywords = keywords;
  tool.geoDistribution = geo;
  tool.backlinks = backlinks;
  tool.searchTraffic = searchTraffic;
  tool.keywordCount = keywordCount;
  tool.pageStructure = pageStructure;
  tool.siteAudit = siteAudit;
  // 技术栈 / 定价 / 联系方式与 siteAudit 同源（同一次首页抓取），在这里一并写回，
  // 免得为了这三个字段再跑一遍 enrich.ts（重复抓首页 + 重复检测）
  if (siteAudit?.techStack?.length) tool.techStack = siteAudit.techStack;
  if (pricingPlans?.length) tool.pricing = pricingPlans;
  if (!tool.contact && homeHtml) {
    const c = extractContact(homeHtml, tool.url);
    if (c) tool.contact = c;
  }
  tool.phUpvotes = phUpvotes;
  tool.phComments = phComments;
  // 真实竞品优先于 LLM 猜的竞品
  if (competitors.length) {
    tool.observations = { ...(tool.observations ?? {}), competitors };
  }
  // 渠道占比只有 vortex 能给：已跑过 apify 的站要保留，否则先 apify 后 enrich 会把渠道清空
  if (!tool.trafficMetrics) tool.channelShares = undefined;
  tool.dataSnapshot = {
    /*
     * 与 trafficMetrics.snapshotMonth 用同一个月份：三个来源（dataSnapshot /
     * trafficMetrics / 准入阶段）只要有一个用「当前月 - 1」硬算，页面快照标签
     * 就会和实际数据差一个月。
     */
    period: collectedPeriod ?? tool.trafficMetrics?.snapshotMonth ?? lastPeriod(),
    syncedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
  };
  tool.collectedAt = new Date().toISOString();

  if (dry) {
    console.log("[enrich-site] dry-run，未写入");
  } else {
    await saveTools(tools);
    console.log(`[enrich-site] 已写入 ${domain}`);
  }
}

main().catch((e) => {
  console.error("[enrich-site] 失败：", e);
  process.exit(1);
});
