// 情报分析：把「一个事件」写成「一条深度情报」（六块结构，对应 docs/19）。
//
// 这是每日情报的质量核心：旧版只用模板拼 summary + why，读起来是
// 「英文原文 + 一句套话」；现在交给 DeepSeek 生成中文深度分析。
//
// 分工：
//   - 可核实的事实（来源链接、Star / 分数、发布时间、原文标题）由代码从 raw 取；
//   - 分析性内容（中文标题、详情、为什么重要、相关信息）由 LLM 生成；
//   - 没有 API key 或调用失败时，降级为旧模板口径，保证不空榜。

import { chatJSON, hasLLM } from "../sources/llm";
import type {
  DigestSource,
  Event,
  IntelDetail,
  IntelImage,
  IntelRelated,
  IntelWhy,
  ItemTier,
  ModuleKey,
  RawItem,
} from "./types";

/* ------------------------------- 材料构造 ------------------------------- */

const FEED_LABEL: Record<string, string> = {
  theverge: "The Verge",
  arstechnica: "Ars Technica",
  "bbc-tech": "BBC 科技",
  "mit-tech-review": "MIT 科技评论",
  "openai-blog": "OpenAI 官方博客",
  "deepmind-blog": "DeepMind 官方博客",
  "huggingface-blog": "Hugging Face 博客",
  "google-ai-blog": "Google AI 博客",
  "google-research": "Google Research",
  "meta-engineering": "Meta Engineering",
  "msr-blog": "微软研究院",
  "aws-ml": "AWS ML 博客",
  "nvidia-blog": "NVIDIA 博客",
  qbitai: "量子位",
  "infoq-cn": "InfoQ 中文",
  leiphone: "雷锋网",
  ithome: "IT之家",
  "simon-willison": "Simon Willison",
  "latent-space": "Latent Space",
  "reddit-localllama": "Reddit LocalLLaMA",
  "producthunt-ai": "Product Hunt",
  techcrunch: "TechCrunch",
  "techcrunch-ai": "TechCrunch AI",
  "venturebeat-ai": "VentureBeat AI",
  "the-decoder": "The Decoder",
};

function sourceLabel(item: RawItem): string {
  if (item.source === "github") return `GitHub · ${item.sourceItemId}`;
  if (item.source === "hackernews") return "Hacker News";
  const feed = typeof item.raw.feed === "string" ? item.raw.feed : "";
  return FEED_LABEL[feed] ?? feed ?? "RSS";
}

function sourceTypeOf(item: RawItem): DigestSource["type"] {
  if (item.source === "github") return "repo";
  if (item.source === "hackernews") return "community";
  return item.firstHand ? "official" : "media";
}

/** 从原始条目构造可核对的来源（docs/19：标题 + 发布机构 + 发布时间 + 链接，均由代码生成） */
export function digestSourceOf(item: RawItem): DigestSource {
  const type = sourceTypeOf(item);
  let label: string;
  if (item.source === "github") {
    label = `GitHub · ${item.sourceItemId}`;
  } else if (item.source === "hackernews") {
    label = `Hacker News · ${item.signals.points ?? 0} 分`;
  } else {
    const feed = typeof item.raw.feed === "string" ? item.raw.feed : "";
    label = FEED_LABEL[feed] ?? feed ?? "RSS";
  }
  return {
    type,
    label,
    title: item.title,
    publishedAt: item.publishedAt,
    url: item.url,
    verified: item.firstHand,
  };
}

/** 把一条原始信息压成 LLM 能读的文本：标题 + 来源 + 时间 + 正文/摘要 + 关键数字 */
function materialOf(item: RawItem, content: string | null): string {
  const lines: string[] = [];
  lines.push(`标题：${item.title}`);
  lines.push(`来源：${sourceLabel(item)}（${item.url}）`);
  if (item.publishedAt) {
    const t = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(item.publishedAt));
    lines.push(`发布时间：${t}（北京时间）`);
  }

  // 关键数字：只有真实存在的才写，LLM 才能据实引用
  const sig = item.signals;
  const nums: string[] = [];
  if (item.source === "github") {
    if (sig.stars !== undefined) nums.push(`Star ${sig.stars}`);
    if (sig.starDelta !== undefined && sig.starDelta > 0) nums.push(`本次较上次 +${sig.starDelta} Star`);
    if (sig.starPerDay !== undefined) nums.push(`平均每日新增约 ${Math.round(sig.starPerDay)} Star`);
    const desc = typeof item.raw.description === "string" ? item.raw.description : "";
    const language = typeof item.raw.language === "string" ? item.raw.language : "";
    const license = typeof item.raw.license === "string" ? item.raw.license : "";
    if (desc) lines.push(`仓库简介：${desc.replace(/\s+/g, " ").slice(0, 400)}`);
    const meta = [language, license ? `许可证 ${license}` : ""].filter(Boolean).join("；");
    if (meta) lines.push(`仓库信息：${meta}`);
  } else if (item.source === "hackernews") {
    if (sig.points !== undefined) nums.push(`HN ${sig.points} 分`);
    if (sig.comments !== undefined) nums.push(`${sig.comments} 条评论`);
  }
  if (nums.length) lines.push(`关键数据：${nums.join("；")}`);

  // 正文优先，feed 摘要兜底
  const body =
    content ??
    (typeof item.raw.summary === "string" ? String(item.raw.summary).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "");
  if (body) lines.push(`正文/摘要：${body.slice(0, 1500)}`);

  return lines.join("\n");
}

/** 事件里除主条目外的其它来源，作为「多来源佐证」 */
function corroborationOf(ev: Event): string {
  const extra = ev.items.slice(1);
  if (extra.length === 0) return "";
  // 合并之后一组可能有七八个来源，全塞进提示词只会稀释主材料；留 4 条 + 一行计数
  const shown = extra.slice(0, 4);
  const lines = shown.map((it) => `- ${sourceLabel(it)}：${it.title}`);
  if (extra.length > shown.length) lines.push(`- 另有 ${extra.length - shown.length} 家来源报道同一事件`);
  return lines.join("\n");
}

/* --------------------------------- 提示词 -------------------------------- */

const SYSTEM_HEADLINE = `你是 AI 情报站「每日情报」的中文主编。用户给你一条 AI 领域事件的材料（标题、来源、正文摘要、关键数据），你要把它写成一条结构化情报。

写作要求：
1. 全部用简体中文；产品名 / 品牌名 / 模型名 / 技术名词保留原文（OpenAI、GitHub、LLM、API、Qwen 等）。
2. 严格基于输入材料，不编造数字、不夸大、不写「最强」「颠覆」「革命性」这类营销词。
3. 拿不出依据的字段写空字符串或空数组，不要凑、不要重复材料里没有的判断。
4. 标题要「说清发生了什么 + 对谁有什么影响」，不要只写一句事实。标题不少于 12 个字，必须出现具体主体（公司 / 产品 / 模型 / 人名 / 机构）；只写「韩国」「AI 竞争」这种两三个字的词等于没写。
5. keyData 只从输入材料里出现的数字提炼，格式如「上下文 100 万 token」「价格下降 50%」；没有就写 []。
6. 一条情报只讲一件事。材料里如果同时出现两件事（比如「开放第三方模型接入」和「发布 Minis」是同一次发布会的两个动作），headline 与 coreEvent 只写与主实体最相关的那个，另一件放进 related 或直接不提 —— 不要把两件事拼成一句话，读者会以为是一件事。背景信息（上个月/上周发生过什么）只交代一句，不要当成今天发生的事来写。

输出必须是合法 JSON，结构如下：
{
  "headline": "一句话中文标题",
  "detail": {
    "background": "事件背景：为什么会发生（2-3 句）",
    "coreEvent": "核心事件：具体发生了什么（2-4 句）",
    "keyChange": "关键变化：与之前相比有什么不同；没有就写「无明显变化」",
    "keyData": ["关键数据，每条只写材料里出现的数字"]
  },
  "why": {
    "coreValue": "核心价值：这件事真正重要的地方（1-2 句）",
    "industryImpact": "行业影响：可能改变哪些技术、产品或市场（1-2 句）",
    "trend": "趋势判断：反映了什么趋势（1 句）",
    "opportunity": "机会洞察：可能带来什么产品/商业/技术机会（1-2 句）",
    "action": "行动建议：开发者/创业者现在可以做什么（1-2 句）"
  },
  "related": [
    {"relation": "历史进展|同类产品|竞争对手|技术生态|上下游", "summary": "独立一句话总结", "label": "来源名", "url": "链接"}
  ]
}

related 从用户提供的「其他候选」里挑 0-3 条真正相关的（同类/竞品/生态/上下游），每条都要有独立的一句话总结；不相关的宁可空数组，也不要硬凑。`;

const SYSTEM_BRIEF = `你是 AI 情报站「每日情报」的中文编辑。用户给你一条 AI 领域的工具/商业/行动类材料，你要写成一条简洁的结构化情报。

写作要求：
1. 全部用简体中文；产品名 / 技术名词保留原文。
2. 严格基于输入材料，不编造数字、不夸大。
3. 拿不出依据的字段写空字符串或空数组。
4. 标题不少于 12 个字，必须出现具体主体（公司 / 产品 / 模型 / 人名 / 机构）；只写「韩国」「AI 竞争」这种两三个字的词等于没写。
5. keyData 只从材料里出现的数字提炼，没有就写 []。

输出必须是合法 JSON，结构如下：
{
  "headline": "一句话中文标题（说清是什么 + 有什么用）",
  "detail": {
    "background": "一句话背景，没有就空字符串",
    "coreEvent": "具体发生了什么/这个东西是做什么的（2-3 句）",
    "keyChange": "与同类相比的差异；没有就空字符串",
    "keyData": ["关键数据，只写材料里出现的数字"]
  },
  "why": {
    "coreValue": "核心价值（1 句）",
    "industryImpact": "行业影响（1 句，可空）",
    "trend": "趋势判断（1 句，可空）",
    "opportunity": "机会洞察（1 句，可空）",
    "action": "行动建议：怎么上手（1 句）"
  },
  "related": []
}`;

interface LLMOut {
  headline?: string;
  detail?: Partial<IntelDetail>;
  why?: Partial<IntelWhy>;
  related?: IntelRelated[];
  /** 仅「立即行动」栏目会问：读者今天是否真的能自己动手做点什么 */
  actionable?: boolean;
}

/**
 * 「立即行动」的额外口径。
 *
 * 这个栏目的标题直接展示 why.action（见 IntelCard 的 actionMode），所以那句
 * 必须是「读者的第一步」，不能是「某类团队可以……」的旁观建议 —— 12-07 那条
 * 「做 AI 产品合规的团队可直接研读该案未涂黑法庭文件」就是这么来的：内容本身
 * 有价值，但放在「立即行动」下，读者只会问「谁行动、行动什么」。
 *
 * 也允许它自己说不：分类只看标题里的动作词，正文读完发现没有任何读者能执行的
 * 动作（纯公司新闻、财报、人事、诉讼），就该输出 actionable=false，
 * 让上层把这条从栏目里去掉，而不是硬编一个动作。
 */
const ACTION_RULES = `

【这条会放进「立即行动」栏目】
读者点这个栏目，是来找「今天自己能动手做什么」的。因此：
1. why.action 必须具体到可执行：做什么（用哪个文件 / 接口 / 工具 / 模型）+ 大概花多久 + 怎么判断做成了。1-2 句，主语是读者本人。
   不要写「某类团队可以……」「从业者应关注……」这种旁观句，也不要把「值得一读」当动作。
2. headline 与 why.action 同口径：动词开头，说清「做什么 + 做完得到什么」，不要复述新闻。
3. 除上面 JSON 外，额外输出 "actionable"：布尔值。判断标准是「一个 AI 从业者今天能不能在一小时内自己动手做完这件事」。
   纯公司新闻、融资财报、人事变动、诉讼与监管进展、只能围观不能参与的发布会 —— 一律 false。
   false 时 why.action 写空字符串，headline 照实写事件即可，不要为了填栏目编动作。`;

/**
 * 「模型与论文」的额外口径：必须带可核对的指标。
 *
 * 这一栏准入时已经要求原文能读到数字（见 score.ts 的 MODEL_METRIC_RE），但那只是
 * 「原文有数字」；阅读价值在于成稿把数字放在了标题和 keyData 里。所以这里再要求
 * 一次：写成一句话时数字不能丢。build.ts 会剔除 keyData 为空的条目作为最后一道。
 */
const MODEL_RULES = `

【这条会放进「模型与论文」栏目】
0. 这一栏只讲 AI 本身：新模型发布、论文结论、算法或架构突破。材料若是硬件（芯片、GPU、工作站、服务器）、商业落地（客户案例、行业部署、签约接入）或开发者工具（CLI、SDK、插件、MCP），说明分流错了——照实写，不要把应用成果包装成「模型进展」。
1. keyData 必须至少一条：优先写材料里出现的数字——参数量、上下文长度、跑分（含基线与分数）、价格、推理速度、训练量。
2. headline 要带一个关键数字或基准结论（例：「Qwen3 放出 235B 开源权重，AIME 2025 得分 91.2」），不要只写「发布新模型」。
3. 论文写清「解决什么问题 + 相比基线的提升」：材料里有数字就用数字；纯方法论文（摘要里没有跑分）改写可核对的事实——研究任务、对比基线、结论，不要为了凑数字编造参数或分数，也不要复述摘要套话。`;

/**
 * 「GitHub 飙升榜」的额外口径：Star 数必须进标题。
 *
 * 榜单的价值是「今天涨得最快」，读者第一眼要看到规模与增速 —— 只写仓库名和
 * 一句简介，和其他栏目没有区别。
 */
const GITHUB_RULES = `

【这条会放进「GitHub 飙升榜」栏目】
1. headline 必须以仓库名开头（「orca：…」「blender-skills 把…」），名字后面用冒号或直接接一句话。读者要靠这个名字去搜仓库，写成「把全球法律条文装进 Git」这种没有名字的句子等于没给入口。
2. headline 只写「这个仓库是什么、为什么今天在涨」。不要自己拼 Star 数与增速——末尾的（★ 1.7 万，今日 +1.8 千）由程序按统一口径追加，你写了也会被替换。
3. keyData 至少两条：Star 总数、今日新增；今日新增取不到就给语言、许可证。口径只有「今日」「较上次上榜」「新进榜」三种，不要写「本次」或「日均」。
4. 说清「这个仓库解决什么问题、为什么今天在涨」，不要只翻译 README 第一句。`;

/**
 * 「GitHub 飙升榜」的尾巴由代码统一拼，不让模型自由发挥。
 *
 * 12-10 那一版同一栏出现三种口径：「今日 +1847」「本次 +1592」「日均 +422」——
 * 前两个是 starDelta（相对上次采样，间隔几小时到一天不等），第三个是 starPerDay
 * （累计 Star ÷ 存活天数，老仓库其实是历史平均）。三个数字量级都不同，读者没法比。
 *
 * 现在一律（★ 总量，今日 +增量）；没有昨日基线（昨天没采过这个仓库）就写
 * 「新进榜」，不拿别的字段冒充今日增量。
 */
function compactNum(n: number): string {
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)} 千`;
  return String(Math.round(n));
}

function githubSuffix(sig: Record<string, number>, board: BoardInfo | null): string {
  const parts: string[] = [];
  if (sig.stars !== undefined) parts.push(`★ ${compactNum(sig.stars)}`);
  if (sig.starToday !== undefined) {
    parts.push(sig.starToday > 0 ? `今日 +${compactNum(sig.starToday)}` : "今日持平");
  } else if (board?.lastDate && board.lastStars !== null && sig.stars !== undefined && sig.stars > board.lastStars) {
    // 昨天没采到基线，但上次上榜时的总量是知道的：用两次上榜之间的净增，比「新进榜」准确
    parts.push(`较 ${board.lastDate.slice(5)} +${compactNum(sig.stars - board.lastStars)}`);
  } else if (board && board.streakDays >= 2) {
    parts.push(`连续 ${board.streakDays} 天在榜`);
  } else if (board?.lastDate) {
    parts.push("再次上榜");
  } else {
    parts.push("新进榜");
  }
  return `（${parts.join("，")}）`;
}

/** 摘掉模型自己拼的 Star 尾巴（「（★ 9.8 万，今日 +3.1k）」这类），换成统一写法 */
function withGithubSuffix(headline: string, sig: Record<string, number>, board: BoardInfo | null): string {
  const stripped = headline
    .replace(/\s*[（(][^（）()]*[★+＋][^（）()]*[）)]\s*$/u, "")
    .replace(/\s*[（(][^（）()]*star[^（）()]*[）)]\s*$/iu, "")
    .trim();
  return `${stripped}${githubSuffix(sig, board)}`;
}

/**
 * 仓库名必须在标题里。
 *
 * 12-12 实测 5 条里 4 条以仓库名开头，独独一条写成「把全球法律条文按国家、
 * 条款和日期装进 Git……」—— 内容没错，但读者没法复制关键词去搜，卡片上也没
 * 任何可点的识别信息。模型偶尔会漏，这里补一道确定性兜底：没写名字就补在句首。
 */
function withRepoName(headline: string, sourceItemId: string): string {
  const short = sourceItemId.split("/").pop() ?? "";
  if (!short || headline.toLowerCase().includes(short.toLowerCase())) return headline;
  return `${short}：${headline}`;
}

/* ------------------------------- 图片 ------------------------------- */

/** GitHub 仓库的 og:image 是稳定的官方卡片图，直接拼 URL，不额外抓取 */
function imagesOf(ev: Event, headline: string): IntelImage[] {
  const primary = ev.items[0];
  if (primary.source !== "github") return [];
  return [
    {
      url: `https://opengraph.githubassets.com/1/${primary.sourceItemId}`,
      caption: headline,
    },
  ];
}

/* ------------------------------- 降级口径 ------------------------------- */

function categoryZh(category: string): string {
  const map: Record<string, string> = {
    model_release: "模型发布",
    business: "商业动态",
    monetize: "生钱之道",
    ai_agent: "AI 智能体",
    product_launch: "产品上线",
    open_source: "开源项目",
    ai_coding: "AI 编程工具",
    other: "AI 动态",
  };
  return map[category] ?? "AI 动态";
}

/**
 * 仓库简介的第一句。GitHub 条目的 title 只有「owner/repo」，标题里只放名字
 * 读者不知道这是什么，所以降级稿把简介并进标题；超长就截断，别把整段
 * README 搬上去。
 */
function blurbOf(desc: string): string {
  const flat = desc.replace(/\s+/g, " ").trim();
  // 在第一个句子边界断开，但跳过括号内的句点 ——「(e.g. Claude Code…)」
  // 否则会被劈成「(e.g」；断点太靠前（「v1. x」）也不断，免得只剩两个字
  const re = /[。！？；!?]|\.\s/g;
  let cut = -1;
  for (let m = re.exec(flat); m; m = re.exec(flat)) {
    const head = flat.slice(0, m.index);
    const open = (head.match(/[（(]/g) ?? []).length;
    const close = (head.match(/[）)]/g) ?? []).length;
    if (open !== close || m.index <= 10) continue;
    cut = m.index;
    break;
  }
  const first = cut > 0 ? flat.slice(0, cut) : flat;
  if (first.length <= 70) return first.trim();

  // 截断落在词中间、或落进没闭合的括号里都不好看：退回最近的空格，
  // 括号不闭合就整段丢掉，宁可少说一句也不留「(e.g」这种残片
  const tail = /[\s,，、;；:：-]+$/;
  let out = first.slice(0, 70);
  const sp = out.lastIndexOf(" ");
  if (sp > 40) out = out.slice(0, sp);
  out = out.replace(tail, "");
  const open = (out.match(/[（(]/g) ?? []).length;
  const close = (out.match(/[）)]/g) ?? []).length;
  if (open > close) {
    const paren = out.lastIndexOf("(");
    if (paren > 20) out = out.slice(0, paren).replace(tail, "");
  }
  return `${out}…`;
}

/**
 * 没有 LLM 或调用失败时的降级口径。不编造分析，只用代码可核实的事实
 * （分类 / 来源 / Star / HN 分数）拼一个能看懂的中文结构；正文摘要保留原文，
 * 但明确标注「原文」，不再让读者看到一堆裸英文却不知道是什么。
 */
function fallbackOut(
  ev: Event,
  category: string,
  _tier: ItemTier,
  board: BoardInfo | null = null,
): Omit<AnalyzeOutput, "images"> {
  const primary = ev.items[0];
  // 用成稿阶段重算后的分类，而不是 raw 里抓取时的快照（见 normalize.categoryOf）
  const catZh = categoryZh(category ?? "other");

  const nums: string[] = [];
  const sig = primary.signals;
  if (primary.source === "github") {
    if (sig.stars !== undefined) nums.push(`Star ${sig.stars}`);
    if (sig.starPerDay !== undefined) nums.push(`日均新增约 ${Math.round(sig.starPerDay)} Star`);
  } else if (primary.source === "hackernews") {
    if (sig.points !== undefined) nums.push(`HN ${sig.points} 分`);
    if (sig.comments !== undefined) nums.push(`${sig.comments} 条评论`);
  }
  const numText = nums.length ? `（${nums.join("，")}）` : "";

  const desc =
    typeof primary.raw.description === "string" && primary.raw.description.trim()
      ? primary.raw.description.replace(/\s+/g, " ").trim().slice(0, 200)
      : "";

  /**
   * 走模板时也必须交代发生了什么：feed 摘要有就写摘要，没有就退回原文标题。
   * 原来没摘要时这里只剩「来源：BBC 科技。」一句，成稿体检会判成空壳把它打回，
   * 于是「模型失败 → 降级」这条保底通道在无摘要的源上等于不存在。
   */
  const coreEvent = [
    `来源：${sourceLabel(primary)}${numText}。`,
    desc ? `原文简介：${desc}` : `原文标题：${primary.title}。`,
  ].join("\n");

  const blurb = primary.source === "github" ? blurbOf(desc) : "";
  const titleText = blurb ? `${primary.title}：${blurb}` : primary.title;

  const fallbackHeadline = `${catZh}｜${titleText}`;
  return {
    headline:
      primary.source === "github"
        ? withGithubSuffix(fallbackHeadline, primary.signals, board)
        : fallbackHeadline,
    detail: {
      background: "",
      coreEvent,
      keyChange: "",
      keyData: nums,
    },
    why: {
      coreValue: `这是一条「${catZh}」类信息，未生成深度分析，详情以来源原文为准。`,
      industryImpact: "",
      trend: "",
      opportunity: "",
      action: "",
    },
    related: [],
  };
}

/* --------------------------------- 入口 --------------------------------- */

export interface AnalyzeOutput {
  headline: string;
  detail: IntelDetail;
  why: IntelWhy;
  related: IntelRelated[];
  images: IntelImage[];
  /**
   * 是否真的「可执行」。只有「立即行动」栏目会拿到 false —— 表示正文读完
   * 没有读者能动手的下一步，调用方应把这条从栏目里去掉，而不是勉强登榜。
   * 其它栏目与降级口径恒为 true。
   */
  actionable: boolean;
}

/** 这个仓库在前几期榜单里的痕迹（没有历史就是 null） */
export interface BoardInfo {
  /** 最近一次上榜的日期（YYYY-MM-DD） */
  lastDate: string;
  /** 那次上榜时的 Star 总数；取不到为 null */
  lastStars: number | null;
  /** 连续在榜天数（不含今天） */
  streakDays: number;
}

export interface AnalyzeContext {
  event: Event;
  category: string;
  tier: ItemTier;
  /** 目标栏目：action 有额外的「必须能动手」口径 */
  module: ModuleKey;
  /** 抓到的正文（可空） */
  content: string | null;
  /** 当天其它候选（用于「相关信息」的候选池），按分数降序，最多取前若干 */
  peers: Array<{ title: string; url: string; label: string }>;
  /** 仅 github 栏用：该仓库往期上榜情况，决定标题尾巴写「今日 +X」「较 12-10 +X」还是「新进榜」 */
  board?: BoardInfo | null;
}

function emptyDetail(): IntelDetail {
  return { background: "", coreEvent: "", keyChange: "", keyData: [] };
}
function emptyWhy(): IntelWhy {
  return { coreValue: "", industryImpact: "", trend: "", opportunity: "", action: "" };
}

function clean(s: unknown, max = 500): string {
  return typeof s === "string" ? s.trim().slice(0, max) : "";
}

/** 去掉空白与标点后的实际字数：`"其他｜"`、`"韩国。"` 这类不能按字符数算长度 */
function bodyLength(s: string): number {
  return s.replace(/[\s\p{P}\p{S}]/gu, "").length;
}

/**
 * 成稿有没有实质内容。
 *
 * 判据从「headline 非空」改成「正文里至少两块写到 12 字以上，且必须先交代发生了什么」。
 * 12-20 那条 BBC 社会新闻就是反例：模型只回了 headline「韩国」，detail 与 why 全空。
 * 旧判定只看 headline 非空，于是空壳被当成正常稿发出去 —— 读者点开只有一行字，
 * 展开后「事件背景 / 核心事件 / 为什么重要」全是空的。
 */
export function hasSubstance(detail: IntelDetail, why: IntelWhy): boolean {
  const blocks = [
    detail.background,
    detail.coreEvent,
    detail.keyChange,
    why.coreValue,
    why.industryImpact,
    why.trend,
    why.opportunity,
  ];
  const filled = blocks.filter((s) => bodyLength(s) >= 12).length;
  // 展开后第一眼看到的是「事件背景 / 核心事件」，这两块空着，其余写得再好也读不懂
  const event = bodyLength(detail.coreEvent) >= 12 || bodyLength(detail.background) >= 12;
  return event && filled >= 2;
}

/**
 * 标题是不是残句。
 *
 * 8 个字符（去标点）是很低的门槛：正常中文标题都在 15 字以上，仓库栏还得先带仓库名。
 * 卡在这里的基本只有模型敷衍出来的两三个词（「韩国」「AI 竞争」），它既没交代谁做的，
 * 也没交代做了什么，读者无从判断要不要点开。
 */
export function isStubHeadline(headline: string): boolean {
  return bodyLength(headline) < 8;
}

/** 对一条事件做深度分析。失败不抛错，降级返回模板口径。 */
export async function analyzeEvent(ctx: AnalyzeContext): Promise<AnalyzeOutput> {
  const ev = ctx.event;
  const primary = ev.items[0];
  const material = materialOf(primary, ctx.content);
  const corroboration = corroborationOf(ev);
  const board = ctx.board ?? null;

  const peersText =
    ctx.peers.length > 0
      ? ctx.peers.map((p) => `- [${p.label}] ${p.title}（${p.url}）`).join("\n")
      : "（无其他候选）";

  const user = [
    "【本事件材料】",
    material,
    corroboration ? `\n【多来源佐证】\n${corroboration}` : "",
    `\n【当天其他候选（用于判断「相关信息」）】\n${peersText}`,
  ].join("\n");

  const isAction = ctx.module === "action";
  const base = ctx.tier === "headline" ? SYSTEM_HEADLINE : SYSTEM_BRIEF;
  const moduleRules =
    ctx.module === "action" ? ACTION_RULES :
    ctx.module === "model" ? MODEL_RULES :
    ctx.module === "github" ? GITHUB_RULES :
    "";
  const system = `${base}${moduleRules}`;
  const maxTokens = ctx.tier === "headline" ? 3000 : 1500;

  if (!hasLLM()) {
    // 降级稿没有可执行内容，但也不能因此清空栏目：交给评分与人工复核
    const out = fallbackOut(ev, ctx.category, ctx.tier, board);
    return { ...out, images: imagesOf(ev, out.headline), actionable: true };
  }

  try {
    const raw = await chatJSON<LLMOut>(system, user, maxTokens, 0.5);
    const detail: IntelDetail = {
      background: clean(raw.detail?.background),
      coreEvent: clean(raw.detail?.coreEvent, 800),
      keyChange: clean(raw.detail?.keyChange),
      keyData: Array.isArray(raw.detail?.keyData)
        ? raw.detail!.keyData!.filter((k): k is string => typeof k === "string" && k.trim().length > 0).slice(0, 8)
        : [],
    };
    const why: IntelWhy = {
      coreValue: clean(raw.why?.coreValue),
      industryImpact: clean(raw.why?.industryImpact),
      trend: clean(raw.why?.trend),
      opportunity: clean(raw.why?.opportunity),
      action: clean(raw.why?.action),
    };
    const related: IntelRelated[] = (Array.isArray(raw.related) ? raw.related : [])
      .filter((r) => r && typeof r.summary === "string" && r.summary.trim().length > 0)
      .slice(0, 3)
      .map((r) => ({
        relation: clean(r.relation, 20) || "相关信息",
        summary: clean(r.summary, 200),
        label: clean(r.label, 40) || undefined,
        url: clean(r.url, 400) || undefined,
      }));

    const rawHeadline = clean(raw.headline, 120) || primary.title;
    // 只有仓库栏补仓库名：RSS 的 sourceItemId 是 URL 片段，套上去会变成「?p=43999：…」
    const plain = ctx.module === "github" ? withRepoName(rawHeadline, primary.sourceItemId) : rawHeadline;
    // 榜单的 Star 尾巴一律由代码统一追加，模型写的会被替换（见 withGithubSuffix）
    let headline = ctx.module === "github" ? withGithubSuffix(plain, primary.signals, board) : plain;
    /**
     * 成稿体检，两道闸门分开算，因为修法不同：
     *
     * - 正文是空壳（模型敷衍或只输出标题就结束）→ 整条换成降级稿：模板至少带来源、
     *   原文简介与关键数据，读者知道发生了什么，比一条只有两字标题的空卡强；
     * - 正文写全了、只有标题是残句（模型把 headline 写成「韩国」）→ 保留正文，
     *   只把标题换成降级口径（「分类｜原文标题」），不白扔一次完整的分析。
     */
    if (!hasSubstance(detail, why)) {
      console.warn(
        `[analyze] ${ev.id} 成稿正文为空壳（标题「${headline.slice(0, 20)}」，filled 不足 2 块），改用降级模板`,
      );
      const out = fallbackOut(ev, ctx.category, ctx.tier, board);
      return { ...out, images: imagesOf(ev, out.headline), actionable: true };
    }
    if (isStubHeadline(headline)) {
      const fallbackHeadline = fallbackOut(ev, ctx.category, ctx.tier, board).headline;
      console.warn(
        `[analyze] ${ev.id} 标题过短（「${headline}」），换成「${fallbackHeadline.slice(0, 40)}」`,
      );
      headline = fallbackHeadline;
    }
    // 只有「立即行动」需要这一判断；false 表示读完全文也没有读者能动手的下一步，
    // 由调用方丢弃，宁可这个栏目当天少一条
    const actionable = !isAction || raw.actionable !== false;
    return { headline, detail, why, related, images: imagesOf(ev, headline), actionable };
  } catch (e) {
    console.warn(
      `[analyze] ${ev.id} 分析失败，降级为模板：${e instanceof Error ? e.message.slice(0, 120) : e}`,
    );
    const out = fallbackOut(ev, ctx.category, ctx.tier, board);
    return { ...out, images: imagesOf(ev, out.headline), actionable: true };
  }
}
