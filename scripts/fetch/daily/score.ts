// 评分与核验：证据等级优先于分数，传闻不进头条。
// 重要性 = 影响 40 + 新颖 25 + 相关性 20 + 证据 15；热度单独算，不叠加原始分数。

import { dailyConfig, digestQuota } from "./config";
import { categoryOf } from "./normalize";
import type { EvidenceLevel, Event, ModuleKey, RawItem } from "./types";

const RUMOR_HINTS = [
  "rumor", "rumour", "reportedly", "leaked", "allegedly", "said to be",
  "传闻", "据传", "据悉", "泄露", "外泄", "预告", "未证实", "网传",
];

const CN_ECOSYSTEM = [
  "deepseek", "qwen", "kimi", "glm", "智谱", "月之暗面", "通义", "文心",
  // 「千问」是通义千问的独立子品牌，官方稿常只写「千问」；漏了它，
  // 「千问办公 2.0」这类国产模型新闻会被判成「与 AI 主题无关」直接丢掉。
  "千问", "豆包", "混元", "即梦",
  "阿里", "字节", "腾讯", "百度", "商汤", "中文",
  "华为", "小米", "科大讯飞", "讯飞", "美团", "蚂蚁",
];

const BIG_ORGS = [
  "openai", "anthropic", "google", "deepmind", "meta", "microsoft", "nvidia",
  "apple", "amazon", "mistral", "hugging face", "cohere", "xai", "perplexity",
  // 中文媒体惯用译名：relevance 只认英文名会让「纳德拉承认微软放缓招聘」
  // 这类中文新闻的相关性打 0 分，于是进不了头条。补上常见中文公司名。
  "微软", "谷歌", "英伟达", "苹果", "亚马逊", "特斯拉",
];

/**
 * 具体模型 / 产品名：区分「泛泛谈 AI」与「提到了能立刻用的东西」。
 *
 * 与 AI_SUBJECT_EN 的分工不同：那一组只回答「是不是 AI」，因此必须收
 * llm / inference / multimodal 这类抽象词；这里回答「读者能不能马上试」，
 * 只收确定的实体名。一条只说「多模态推理很重要」的文章不该和
 * 「Gemini 3 开放 API」拿同样的相关性分。
 */
const ENTITY_HINTS = [
  "claude", "gemini", "gemma", "llama", "qwen", "deepseek", "kimi", "glm",
  "grok", "sora", "veo", "whisper", "flux", "midjourney", "copilot", "cursor",
  "chatgpt", "gpt-4", "gpt-5", "stable diffusion", "perplexity", "hugging face",
];

const BUSINESS_HINTS = [
  "funding", "raises", "raised", "raise", "valuation", "acquisition", "acquire", "acquired",
  "pricing", "price", "revenue", "ipo",
  "融资", "收购", "估值", "定价", "涨价", "降价", "营收",
];

const ACTION_HINTS = [
  // 「能做」= 能立刻上手/参与的动作：申请、试用、报名、招募、领额度……
  // 刻意不收 release / launch / open source / 开源 / 上线 / 发布 这类「产品可用」信号：
  // 那表示「能直接用」（工具）或「新闻」，不是「能做」。混进来会让「能做」变成
  // 「能用」装不下时的溢出桶，板块内容和标题对不上。
  //
  // 也不收裸 apply / trial / challenge / invite 这类多义词：
  // 「申请驳回诉讼」「free trial」「the trial begins」里的 trial 是三件事，
  // 12-07 的「OpenAI 申请驳回校园枪击案诉讼」正是被裸「申请」判进了「立即行动」。
  // 只收搭配完整的参与者信号，判定口径才能对得上栏目名。
  //
  // try 同理：裸 try 会被「startups try to cut costs」这类新闻命中，
  // 「prompts to try」「try it」才是给读者的动作
  "try now", "try this", "try it", "to try",
  "free trial", "start trial", "trial access", "sign up", "signup",
  "request access", "early access", "waitlist", "waiting list", "join the waitlist",
  // join 只留原形：joins / joined 多是「加入某联盟」的公司新闻，祈使句的
  // Join us / Join X 活动才是给读者的动作；诉讼语境由 LEGAL_RE 单独挡
  "join",
  "public beta", "open beta", "limited beta", "beta signup", "now open",
  "registration open", "open for applications", "open for registration",
  "apply for access", "apply now", "recruiting", "open call", "hackathon", "bounty",
  "试用", "尝鲜", "内测", "公测", "开放申请", "申请试用", "申请体验", "申请加入",
  "申请名额", "申请通道", "申请入口", "接受申请", "报名", "招募", "白名单",
  "抢先体验", "限时免费", "免费试用", "开通申请",
];

/**
 * 法律语境否决：这些词一出现，标题里的「申请」「trial」「challenge」讲的是
 * 诉讼、判决或监管程序，不是读者能参与的开放动作。
 *
 * 「申请驳回诉讼」的「申请」和「申请试用」的「申请」在分词上没有区别，
 * 只能靠语境挡；挡住之后这条会落回头条/未采用，由评分决定去向，
 * 而不是硬塞进「立即行动」。
 */
const LEGAL_HINTS = [
  "lawsuit", "litigation", "sue", "sues", "sued", "court", "judge", "ruling",
  "appeal", "injunction", "settlement", "verdict", "deposition", "subpoena",
  "plaintiff", "defendant", "attorney", "prosecutor", "indictment",
  "诉讼", "起诉", "被诉", "驳回", "上诉", "判决", "裁定", "庭审", "听证",
  "禁令", "和解", "诉状", "法院", "法庭", "律师", "指控", "监管处罚",
];

/**
 * 「生钱之道」：面向个人的赚钱机会（AI 工具站、AI app 想法、副业、独立变现）。
 *
 * 与 BUSINESS_HINTS（公司级融资/收购/估值/营收）是两件事 —— 这里收的是
 * 「读者自己能不能复制」的信号词。刻意不收 revenue/定价/订阅这类泛词，
 * 否则和 business 分类打架；只收「个人 + 变现」的特化表达。
 */
const MONETIZE_HINTS = [
  "变现", "赚钱", "副业", "被动收入", "独立开发", "独立开发者", "一人公司", "小而美",
  "side project", "side hustle", "indie hacker", "bootstrapped", "bootstrapping",
  "monetize", "monetization", "profitable", "recurring revenue",
  "sold for", "launched on product hunt",
];

/**
 * 把词表编译成「按词边界匹配」的正则，中文仍按子串。
 *
 * 原来的 `text.includes(word)` 有个隐蔽的错误：`valuation` 是 `evaluation`
 * 的子串，于是 arXiv 论文摘要里一句 "for evaluation" 就把条目判成了商业信号，
 * 论文因此占满「钱与机会」。英文必须卡词边界，否则只要有一个词是另一个词的
 * 前缀/后缀（price/priceless、raise/raised、ipo/ipod），判定就不可信。
 */
function buildWordRe(words: string[]): RegExp {
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const en = escaped.filter((w) => !/[\u4e00-\u9fa5]/.test(w));
  const cn = escaped.filter((w) => /[\u4e00-\u9fa5]/.test(w));
  const parts: string[] = [];
  if (en.length) parts.push(`(?:^|[^a-z0-9])(?:${en.join("|")})(?:[^a-z0-9]|$)`);
  parts.push(...cn);
  return new RegExp(parts.join("|"), "i");
}

const BUSINESS_RE = buildWordRe(BUSINESS_HINTS);
const ACTION_RE = buildWordRe(ACTION_HINTS);
const LEGAL_RE = buildWordRe(LEGAL_HINTS);
const MONETIZE_RE = buildWordRe(MONETIZE_HINTS);

/**
 * 主体词：命中即说明「这条讲的就是 AI / 智能体 / 技术本身」。
 *
 * 与 config 里 keywordGroups 的分工不同 —— 那一组是「发现候选」的宽关键词，
 * 命中只能说明可能有关；这里是准入闸门。
 *
 * 刻意不收 model / training / token / agent 这类泛词：商业文章里的
 * 「business model」、招聘里的「training」都会误判成 AI。
 * 要放也只放带修饰的形态（language model / model weights / ai agent）。
 */
const AI_SUBJECT_EN = [
  "openai", "anthropic", "claude", "gemini", "gemma", "llama", "qwen", "deepseek",
  "kimi", "glm", "zhipu", "mistral", "grok", "hugging face", "huggingface",
  "cohere", "perplexity", "midjourney", "sora", "veo", "whisper", "flux",
  "stable diffusion", "text-to-image", "text-to-video", "image generation",
  "llm", "language model", "foundation model", "model weights", "open-weight",
  "neural network", "transformer", "diffusion", "embedding", "fine-tuning",
  "fine-tuned", "model training", "post-trained",
  // 复数要单列：词边界匹配下 "ai agent" 不会命中 "ai agents"，
  // 「Where scientists draw the line on AI agents」曾因此被判无关。
  "ai agent", "ai agents", "llms",
  "agentic", "multimodal", "machine learning", "deep learning", "copilot",
  "chatbot", "gpt", "ai model", "ai models", "artificial intelligence",
  // 算力与硬件：AI 框架、AI 芯片、GPU、算力本身就是技术题材，
  // 「Nvidia 暂停芯片出货」「ARTEX AI framework」靠它们入闸。
  "ai framework", "ai chip", "ai chips", "gpu", "gpus", "chip", "chips", "compute",
  // 机器人算科技题材；标题里没有 AI 字样时靠它入闸
  "robot", "robots", "robotics",
  // 以 AI 为主业的公司与产品名：标题不必再写 AI
  //（「Sierra ... with Codex」「Taiwan's Gigabyte says Nvidia servers ...」）。
  "codex", "vibe coding", "vibe-coding", "windsurf",
  "nvidia", "英伟达",
  // AI 顶会：投稿/录用新闻标题里常只有会名
  "aaai", "neurips", "icml", "iclr", "cvpr", "acl",
];

const AI_SUBJECT_CN = [
  "模型", "大模型", "基础模型", "开源模型", "智能体", "人工智能", "机器学习",
  "微调", "提示词", "上下文", "推理加速", "训练数据", "多模态", "模型权重",
  "芯片", "算力", "显卡", "推理引擎", "机器人",
  // 「框架」「参数」单独出现会撞建筑与配置单，只收带修饰的形态
  "训练框架", "推理框架", "参数规模", "参数量",
];

const AI_SUBJECT_RE = buildWordRe(AI_SUBJECT_EN);

/**
 * 模型名常把版本号紧贴在后面写（Qwen4-35B-A3B、Llama3-8B、Gemma3），
 * 而 buildWordRe 要求词前后都是非字母数字 —— 「Qwen4」里的 qwen
 * 会被判成不命中，模型发布稿因此被当成无关内容丢掉。
 * 这里允许紧跟数字，只禁止紧跟字母（「llamasoft」不算模型名）。
 */
const AI_MODEL_RE =
  /(^|[^a-z0-9])(?:qwen|llama|gemma|deepseek|kimi|glm|mistral|grok|phi|doubao|minimax)(?![a-z])/i;

/**
 * 泛词："AI" 只表明这条提到了 AI，不区分它在句子里是主语还是定语 ——
 * 定语的情况正是漏进汽车稿的原因：
 * 「东风本田 2027 款英仕派上市，搭载 13 寸 AI 智能屏与 360° 全景影像」
 * 靠一个 AI 形容词过闸门，再按「上市」归到商业类，占掉「钱与机会」的席位。
 *
 * 它仍然保留为「标题级信号」：标题里出现 AI，说明事件本身在讲 AI；
 * 标题里连 AI 都没有、只有摘要顺带一提的，交给下面的主体词兜底。
 */
const AI_GENERIC_EN = ["ai"];
const AI_GENERIC_RE = buildWordRe(AI_GENERIC_EN);

/**
 * 受众词：独立开发者 / 一人公司 / 科技爱好者 / AI 使用者关心的话题。
 *
 * 站点的定位不是「只发 AI」——《关于我们》写的是「第三方 AI 工具与公开市场
 * 数据的索引」，读者是准备动手做产品的人。所以他们关心的开发工具、开源项目、
 * 独立开发与变现、芯片与云基础设施，都属于情报范围；而汽车上市、楼盘、
 * 综艺、民生消费不属于。
 *
 * 这一组只收「必须靠它才认得出题材」的词，不收云、框架、接口这类会撞车的
 * 单字：「云南」「政策框架」「充电接口」都会误判。
 */
const AUDIENCE_EN = [
  // 开发与工程
  "developer", "developers", "programmer", "programmers", "coding",
  "open source", "open-source", "sdk", "api", "apis", "cli", "ide",
  "plugin", "plugins", "editor", "database", "postgres", "sqlite", "mysql",
  "redis", "docker", "kubernetes", "linux", "serverless", "self-hosted",
  "webhook", "typescript", "python", "golang", "rust-lang", "next.js",
  "svelte", "tailwind", "vllm", "ollama", "langchain", "gradio",
  // 独立开发与生意
  "indie hacker", "indie hackers", "indie", "solopreneur", "bootstrapped",
  "saas", "mrr", "churn", "pricing", "subscription", "monetization",
  "startup", "startups",
  // 科技产业与基础设施
  "semiconductor", "data center", "datacenter", "server", "cloud", "nand", "dram",
  "hbm", "wafer", "foundry", "chipmaker",
  // Web 平台与安全（浏览器、协议、加密的变动直接影响开发者）
  "web", "browser", "browsers", "chrome", "firefox", "safari", "encryption",
  "tls", "dns", "cdn", "privacy", "surveillance",
  // 云与托管
  "aws", "azure", "gcp", "sagemaker", "bedrock", "cloudflare", "vercel", "npm",
  // 大厂：科技新闻的主体，标题常常只写公司名
  "google", "alphabet", "microsoft", "apple", "amazon", "meta", "intel", "amd",
  "samsung", "qualcomm", "tsmc",
];

const AUDIENCE_CN = [
  // 开发与工程
  "开发者", "程序员", "编程", "代码", "开源", "插件", "编辑器", "开发工具",
  "开发框架", "数据库", "部署", "服务器", "云服务", "云计算", "云端",
  "无服务器", "容器", "微服务", "命令行", "终端", "无代码", "低代码", "爬虫",
  // 独立开发与生意
  "独立开发", "独立开发者", "个人开发者", "一人公司", "副业", "出海", "变现",
  "订阅制", "定价", "付费", "冷启动", "获客", "转化率",
  // 科技产业与基础设施
  "创业公司", "创业", "融资", "收购", "半导体", "数据中心", "台积电",
  "闪存", "晶圆", "光刻", "制程", "存储芯片", "操作系统", "鸿蒙",
  // Web 平台与安全
  "浏览器", "加密", "漏洞", "隐私",
  // 大厂：科技新闻的主体
  "谷歌", "微软", "苹果", "亚马逊", "英特尔", "三星", "高通", "华为",
  "腾讯", "阿里", "字节", "百度", "小米",
];

const AUDIENCE_RE = buildWordRe([...AUDIENCE_EN, ...AUDIENCE_CN]);

/**
 * 明确不属于 AI / 智能体 / 科技的情报题材。
 *
 * 命中这些词但标题没有点名 AI 主体时直接出局：汽车上市稿、楼盘、综艺、
 * 体育、消费日用品的评测，哪怕正文里提了一句 AI，也不是本站该发的内容。
 * 汽车行业的「自动驾驶大模型」这类真 AI 新闻标题里一定有主体词，不会被误伤。
 */
const OFF_DOMAIN_WORDS = [
  // 汽车：新车上市 / 配置参数 / 终端价格 / 交付量
  "车型", "新车", "车展", "试驾", "车主", "购车", "提车", "座舱",
  "变速箱", "轴距", "马力", "扭矩", "续航", "油耗", "轮毂", "汽车",
  "电动车", "纯电", "混动", "增程", "车企", "整车", "交付量", "万辆",
  "进气格栅", "全景影像", "权益价", "万元起", "4s店", "经销商",
  // 房产 / 家居
  "楼盘", "房价", "楼市", "房贷", "拿地",
  // 医疗 / 健康（AI 医疗自有主体词兜底）
  "医院", "门诊", "药品", "减肥", "养生",
  // 娱乐 / 体育
  "综艺", "票房", "演唱会", "联赛", "球队", "世界杯", "奥运",
  // 消费 / 日常（不收「空调」：AI 机房液冷是科技产业新闻）
  "冰箱", "洗衣机", "护肤品", "美食", "餐厅", "酒店", "机票", "旅游",
  "餐饮", "食品", "美妆", "服装", "母婴",
];

/**
 * 车企名单独一组：品牌名不等于题材。
 *
 * 「小米发布自驾大模型技术报告」是真 AI 新闻，标题里有主体词，不该因为
 * 带品牌名就出局；而「本田 CR-V 上市，18.99 万起」这种只有品牌的，出局。
 *
 * 不收「特斯拉」：它同时是 AI/机器人公司，「马斯克称 AI 领域赢家寥寥」
 * 这种稿子会因为品牌名被误判成汽车题材。
 */
const AUTO_BRAND_WORDS = [
  "本田", "丰田", "奥迪", "宝马", "奔驰", "比亚迪", "蔚来", "极氪", "荣威",
  "问界", "智己", "领克", "阿维塔", "零跑", "埃安", "岚图", "五菱", "吉利",
  "奇瑞", "长安", "小鹏", "理想汽车", "小米汽车", "红旗", "别克",
];

/** 「2027 款」「2026款」这类年度车型写法，单字「款」太泛，不能单独收 */
const PRODUCT_TITLE_RE = new RegExp(
  `(?:${buildWordRe(OFF_DOMAIN_WORDS).source})|\\d{4}\\s*款|\\d+(?:\\.\\d+)?\\s*万(?:元)?起`,
  "i",
);
const AUTO_BRAND_RE = buildWordRe(AUTO_BRAND_WORDS);

/**
 * 合辑式标题：早报/晚报、或三条以上新闻用「；」拼在一行。
 * 它不是「一个事件」，深度分析必然跑偏（实测「奥迪工厂产能…；Anthropic 套现…；
 * 小鹏智驾订阅…」被当成一条头条发了出去）。
 */
const ROUNDUP_TITLE_RE = /(早报|午报|晚报|要闻速览|一周要闻|新闻汇总)/;

function isRoundup(title: string): boolean {
  if (ROUNDUP_TITLE_RE.test(title)) return true;
  return (title.match(/[；;]/g) ?? []).length >= 2;
}

function textOf(item: RawItem): string {
  const description = typeof item.raw.description === "string" ? item.raw.description : "";
  const summary = typeof item.raw.summary === "string" ? item.raw.summary : "";
  return `${item.title} ${description} ${summary}`.toLowerCase();
}

function hit(text: string, words: string[]): boolean {
  return words.some((w) => text.includes(w));
}

/**
 * 相关性硬门槛：不相关的直接不进候选，连分数都不必算。
 *
 * 判据不是「有没有出现 AI 这个词」，而是「这条对本站读者有没有用」——
 * 读者是独立开发者、一人公司、科技爱好者与 AI 使用者，他们要靠这些信息
 * 决定用什么工具、做什么产品、往哪个方向下注。所以：
 *
 *   收：AI 模型 / 智能体 / AI 编程、开发工具与开源项目、独立开发与变现、
 *       芯片与云基础设施、科技公司的产品与商业动作。
 *   不收：汽车上市、楼盘、医疗养生、综艺票房、民生消费 —— 哪怕正文里
 *         提了一句 AI，那也只是配置单或卖点。
 *
 * 扩头条席位到 10 条之后，原来只靠分数排序的软相关性把房地产新闻、
 * 漏洞悬赏公告一起放进了头条 —— 分数够，但不是这份情报该有的内容。
 *
 * 仓库不参与判断：采集时已按 llm / mcp / ai-coding 等 topic 取过，
 * 再要求标题命中反而会漏掉描述写得很朴素的真仓库。
 *
 * 官方博客（firstHand）也不给豁免：OpenAI 会发安全公告与招聘，
 * 那是一手材料但不是情报。有模型名的公告照样能命中词表，不会漏。
 */
export function isOnTopic(ev: Event): boolean {
  const primary = ev.items[0];
  if (primary.source === "github") return true;

  const title = primary.title;
  // Show HN / Launch HN：独立开发者自己发布的小产品，正是本站读者的日常
  if (/^(show|launch) hn\b/i.test(title)) return true;

  // 合辑不是事件：拆不开，也就无法写出「这件事为什么重要」
  if (isRoundup(title)) return false;

  const text = ev.items.map(textOf).join(" ");
  // 标题点名了 AI 主体、或讲的是受众关心的技术/开发/独立开发/产业话题
  const audienceInTitle =
    AI_SUBJECT_RE.test(title) ||
    AI_MODEL_RE.test(title) ||
    hit(title, AI_SUBJECT_CN) ||
    AUDIENCE_RE.test(title);

  // 标题本身就是产品稿（新车上市、价格配置、楼市、综艺…）：直接出局，
  // 哪怕写着「AI 智能屏」「AI 座舱」—— 那只是配置单上的形容词。
  if (PRODUCT_TITLE_RE.test(title)) return false;

  // 只有汽车品牌、没有别的题材信号时按汽车稿处理：
  // 「本田 CR-V 上市」出局，「小鹏发布自驾大模型技术报告」留。
  if (AUTO_BRAND_RE.test(title) && !audienceInTitle) return false;

  if (audienceInTitle) return true;

  // 标题里有「AI」：事件本身在讲 AI（外媒与 HN 的常规写法）
  if (AI_GENERIC_RE.test(title)) return true;

  // 科技热点兜底：HN 高分说明技术圈正在讨论，标题里没有关键词也算。
  // 只认互动数、不认多源转载 —— 汽车楼盘的转载同样会多源，不能当热点信号。
  const hot = ev.items.some(
    (it) => it.source === "hackernews" && (it.signals?.points ?? 0) >= 150,
  );
  if (hot) return true;

  // 标题里连关键词都没有：只有正文点名 AI 主体才算。
  // 「《绝地求生》创始人工厂破产」正是因为摘要里提了一句「生成式 AI」
  // 才被发进「立即行动」，这条规则把它挡住。
  return AI_SUBJECT_RE.test(text) || AI_MODEL_RE.test(text) || hit(text, AI_SUBJECT_CN);
}

/** 独立出处：RSS 按 feed 区分，github 按 owner，HN 按帖子 —— 交叉印证要数「家」，不是数「类型」 */
function originKeyOf(item: RawItem): string {
  if (item.source === "rss") {
    const feed = typeof item.raw.feed === "string" ? item.raw.feed : "rss";
    return `rss:${feed}`;
  }
  if (item.source === "github") {
    const owner = (item.sourceItemId || "").split("/")[0] || item.sourceItemId || "github";
    return `github:${owner}`;
  }
  return `${item.source}:${item.sourceItemId || "?"}`;
}

/**
 * 证据分级（docs/19 第三步「事实核验」）：
 * 查一手来源、交叉验证、区分事实与推测。转述≠错误 —— 不再把媒体转述直接丢弃，
 * 而是分「多源印证」与「单一来源」两档，由 allocate 决定哪类能进头条。
 */
export function gradeEvidence(ev: Event): { evidence: EvidenceLevel; missing?: string } {
  const primary = ev.items[0];
  const text = ev.items.map(textOf).join(" ");

  if (hit(text, RUMOR_HINTS)) {
    return { evidence: "rumor", missing: "未发布或未证实，只有转述与预告" };
  }
  if (ev.items.some((it) => it.firstHand)) {
    return { evidence: "verified" };
  }
  const origins = new Set(ev.items.map(originKeyOf));
  if (origins.size >= 2) {
    return { evidence: "corroborated", missing: "多家转述交叉印证，暂缺一手材料" };
  }
  return { evidence: "reported", missing: `单一来源转述（${primary.source}），发布时标注出处` };
}

/** 分类权重：模型发布与商业信号对读者的行动价值更高 */
const CATEGORY_WEIGHT: Record<string, number> = {
  model_release: 12,
  business: 11,
  monetize: 10,
  ai_agent: 9,
  product_launch: 9,
  open_source: 7,
  ai_coding: 6,
  other: 3,
};

export interface Scored {
  ev: Event;
  score: number;
  heat: number;
  evidence: EvidenceLevel;
  missing?: string;
  category: string;
  rank: number;
  /** 是否在受众范围内（AI / 技术 / 独立开发 / 科技产业）；false 的不参与分配 */
  onTopic: boolean;
}

/** 源名 → 权威度。RSS 没有 points/stars 这类组内信号，只能靠源本身分层 */
const RSS_AUTHORITY = new Map<string, number>(
  dailyConfig.rss.map((s) => [s.name, s.authority ?? 1]),
);

function authorityOf(item: RawItem): number {
  if (item.source === "github") return 1;
  // 社区热度 ≠ 权威：HN 单帖没有第二家报道跟进，不足以单独支撑头条
  if (item.source === "hackernews") return 0.7;
  const feed = typeof item.raw.feed === "string" ? item.raw.feed : null;
  return (feed && RSS_AUTHORITY.get(feed)) || 1;
}

export function scoreEvent(ev: Event, rank: number, now: number = Date.now()): Scored {
  const primary = ev.items[0];
  const text = ev.items.map(textOf).join(" ");
  const { evidence, missing } = gradeEvidence(ev);
  // 在评分阶段按最新 keywordGroups 重算分类，而不是读 raw 里抓取时的快照
  const category = categoryOf(primary);

  // 影响：源内归一化后的强度（0–100）+ 分类权重，上限 40，再乘源权威度
  const baseImpact = Math.min(40, Math.round((rank / 100) * 28) + (CATEGORY_WEIGHT[category] ?? 3));
  // PR / 软广降权：花钱买的位置不代表今天的重要性
  const prFactor = primary.promotional ? 0.6 : 1;
  const impact = Math.round(baseImpact * authorityOf(primary) * prFactor);

  /**
   * 新颖（0–25）：按新鲜度严格递减，不再给 15 的底分。
   *
   * 原先是「底 15 + 12 小时内再 +6」，等于窗口内所有条目都白拿 18–21 分，
   * 30 小时的回看窗口里根本没有区分度 —— 这是 62 分门槛失效的头号原因。
   * 现在按 6 小时一档递减，超出窗口只象征性留 3 分。
   *
   * 时间缺失按 24 小时算：发布时间不明不该被当作「刚发布」。
   */
  const ageHours = primary.publishedAt
    ? (now - Date.parse(primary.publishedAt)) / 3600_000
    : 24;
  let novelty: number;
  if (ageHours <= 6) novelty = 25;
  else if (ageHours <= 12) novelty = 21;
  else if (ageHours <= 18) novelty = 17;
  else if (ageHours <= 24) novelty = 13;
  else if (ageHours <= 30) novelty = 8;
  else novelty = 3;
  const createdAt = typeof primary.raw.createdAt === "string" ? Date.parse(primary.raw.createdAt) : NaN;
  if (!Number.isNaN(createdAt) && now - createdAt < 30 * 86_400_000) novelty += 4;
  // 重复出现（前几期已发）不是扣分而是近乎作废：读者不想看第二遍
  if (primary.repeat) novelty = Math.round(novelty * 0.3);
  novelty = Math.max(0, Math.min(25, novelty));

  /**
   * 相关性（0–20）：只看标题，取消 10 的底分。
   *
   * 原先「底 10 + 大厂/中国生态各 5」意味着随便一条新闻就先有 10 分。更要紧的是
   * 判据取自全文：Simon Willison 的随笔「Yonkers Rises」摘要里顺带提了几个模型名，
   * 相关性就拿满 14 分 —— 但这条讲的并不是那些模型。读者在意的是
   * 「这条新闻说的是谁」，那是标题的事，不是正文里出现过谁。
   */
  const headlineText = primary.title.toLowerCase();
  let relevance = 0;
  if (hit(headlineText, BIG_ORGS)) relevance += 10;
  if (hit(headlineText, CN_ECOSYSTEM)) relevance += 6;
  if (hit(headlineText, ENTITY_HINTS)) relevance += 4;
  relevance = Math.min(20, relevance);

  const evidenceScore =
    evidence === "verified" ? 15 :
    evidence === "corroborated" ? 12 :
    evidence === "reported" ? 8 : 3;

  const score = Math.max(0, Math.min(100, impact + novelty + relevance + evidenceScore));
  return {
    ev,
    score,
    heat: Math.max(1, Math.min(5, Math.ceil(score / 20))),
    evidence,
    missing,
    category,
    rank,
    onTopic: isOnTopic(ev),
  };
}

export function isBusiness(s: Scored): boolean {
  if (s.category === "business") return true;
  // 「基金/收购/估值/营收」这类商业事件几乎一定写进标题；只在标题里找。
  // 旧版查全文 —— 「RoboScience 发布 GenSight」的正文提到过「资本蜂拥而入」、
  // 「How Clay Builds GTM Agents」的摘要里出现 acquire（acquire customers），
  // 于是两条都不是融资事件的内容被误塞进了「钱与机会」。
  return BUSINESS_RE.test(s.ev.items[0].title);
}

/** 「生钱之道」：个人可以复制的赚钱机会，只在标题里找（同 isBusiness 一样避免正文误判） */
export function isMonetize(s: Scored): boolean {
  if (s.category === "monetize") return true;
  return MONETIZE_RE.test(s.ev.items[0].title);
}

export function isActionable(s: Scored): boolean {
  if (s.evidence === "rumor") return false;
  const primary = s.ev.items[0];
  // 「能做」= 能立刻上手/参与的动作（申请、试用、报名、招募…），不是「能直接用的工具」。
  // 只在标题里找动作词，并且只看非 github 来源：github 仓库是「能用」的候选，
  // 一旦放进「能做」，它就变成 tools 配额满了之后的溢出桶 —— 这正是「能做」板块
  // 内容与标题不匹配的根源。也不再拿「新鲜」当动作信号：新建仓库、刚发的新闻都很新鲜，
  // 但新鲜 ≠ 能做，去掉它才能让「能做」名副其实。
  if (primary.source === "github") return false;
  // 诉讼 / 判决 / 监管程序类标题一律不进：那里的「申请」是向法院提申请，
  // 读者没有可参与的动作。12-07「OpenAI 申请驳回校园枪击案诉讼」就是这条。
  if (LEGAL_RE.test(primary.title)) return false;
  return ACTION_RE.test(primary.title);
}

/**
 * 头条排序：只在新闻类来源之间比较，已核验再加一点。
 * 仓库类直接不进头条池——Star 数能刷，它说明不了「今天最大的事」；
 * 只降权不够，实测仍会让个人仓库挤掉第 4 条头条。
 */
function headlinePriority(s: Scored): number {
  const evidenceBonus =
    s.evidence === "verified" ? 6 :
    s.evidence === "corroborated" ? 3 : 0;
  return s.score + evidenceBonus;
}

/**
 * 头条可信度门槛：rumor 不要；单源转述（reported）只收权威机构，
 * HN / 个人博客的单一来源贴不进头条 —— 连第二家报道都没有，撑不起「今天最大的事」。
 * verified / corroborated 直接放行。
 */
function headlineEligible(s: Scored): boolean {
  if (s.evidence === "rumor") return false;
  if (s.evidence === "reported") return authorityOf(s.ev.items[0]) >= 0.8;
  return true;
}

export interface Allocation {
  modules: Array<{ key: ModuleKey; items: Scored[] }>;
  /** 分数不足或重复出现而未采用 */
  dropped: number;
  /** 实际条数没到席位的模块，供发布前告警（不影响发布） */
  shortfall: Array<{ key: ModuleKey; want: number; got: number }>;
  /** 因与 AI 主题无关被挡在候选之外的条数 */
  offTopic: number;
}

/**
 * 模块分配：每个事件只进一个模块，不重复出现。
 *
 * 只发已核验（有一手材料）的：传闻与「只有转述、缺一手材料」的条目一律不发布。
 * 原先还留了一档 pending 并在页面上标「待核实」，读者看到的第一反应是
 * 「你自己都没核实，为什么发给我」—— 既然拿不出可核对的出处，就不该占版面。
 */
export function allocate(scored: Scored[]): Allocation {
  const sorted = [...scored].sort((a, b) => b.score - a.score);
  const eligible = sorted.filter(
    (s) =>
      s.onTopic &&
      s.evidence !== "rumor" &&
      !s.ev.items[0].repeat &&
      s.score >= 45,
  );
  const offTopic = scored.length - scored.filter((s) => s.onTopic).length;

  const used = new Set<string>();
  const take = (pool: Scored[], n: number, pick: (s: Scored) => boolean = () => true): Scored[] => {
    const out: Scored[] = [];
    for (const s of pool) {
      if (out.length >= n) break;
      if (used.has(s.ev.id) || !pick(s)) continue;
      used.add(s.ev.id);
      out.push(s);
    }
    return out;
  };

  /**
   * 同一来源在头条里最多占的席位数。
   *
   * 官方博客的分数天然偏高（一手材料 + 大厂词），实测 AWS ML 博客一天能发
   * 七八条，其中既有「Nemotron 上线 SageMaker」这种真新闻，也有
   * 「How X 用 Bedrock 做 Y」这种客户案例。不设上限时，一家厂商的
   * 内容营销稿能占掉头条一半席位 —— 那不是「今天最大的事」。
   *
   * 上限只管头条：工具榜、行动榜本来就该被同源占满（一个仓库方发多条很正常）。
   */
  const MAX_PER_ORIGIN_HEADLINE = 2;

  function originOf(s: Scored): string {
    const feed = s.ev.items[0].raw.feed;
    return typeof feed === "string" ? feed : s.ev.items[0].source;
  }

  // 头条只从新闻类来源挑：仓库 Star 数容易刷，不该决定「今天最大的事」；
  // 仓库类内容全部进开源/产品模块，两条轨道不互相挤占。
  const headlinePool = eligible
    .filter((s) => s.ev.items[0].source !== "github")
    .sort((a, b) => headlinePriority(b) - headlinePriority(a));

  /**
   * 头条兜底只降分数，不再按分类放宽。
   *
   * 三轮门槛：62 → 55 → 45（仅当不足 3 条）。原先第二轮就放到 45，
   * 结果是「llm-anthropic 0.31」这种库版本公告靠兜底占掉席位 ——
   * 重标定后 45 分只代表「勉强相关」，不足以当今日头条。
   *
   * 席位凑不满只告警、不填数：宁可 6 条，也不拿 45 分的公告占位。
   * github 全程不进头条：Star 数能刷，不该决定「今天最大的事」。
   */
  /**
   * 标题可识别的「软性内容」：案例、教程、观点、清单。
   *
   * 这类稿子几乎都来自官方博客，所以 evidence 是 verified、分数天然达标，
   * 却不是「今天发生了什么」。原先用 `category !== "other"` 挡，但那个判据
   * 两头都不准：AWS 的「How CrossnoKaye ...」被判成 model_release 混进来，
   * 而「Claude Fable 5.2」这种没有 model 字样的真新闻反被判成 other 挡在门外。
   *
   * 换成看标题句式：「How/Why/Guide/Opinion」开头的是论述，不是事件。
   */
  const SOFT_TITLE_RE =
    /^(how|why|what|when|where|who|understanding|a guide|guide to|best practices|the case for|opinion|recipe|tutorial|lessons?)\b/i;

  /** 纯「包名 + 版本号」标题：库更新公告，读者不需要从头条知道 */
  const VERSION_ONLY_RE = /^[a-z0-9][a-z0-9._-]*\s+v?\d+(\.\d+)+$/i;

  function isSoft(s: Scored): boolean {
    const title = s.ev.items[0].title.trim();
    return SOFT_TITLE_RE.test(title) || VERSION_ONLY_RE.test(title);
  }

  /**
   * 头条必须点名「谁的事」。
   *
   * onTopic 只管「题材对不对」，不管「值不值得当头条」；
   * 但头条要回答「今天最需要知道什么」，标题里连公司名、模型名都没有的稿子
   * —— 教育政策评论、七层框架白皮书 —— 读者无从判断与自己是否相关。
   */
  function hasEntity(s: Scored): boolean {
    const title = s.ev.items[0].title.toLowerCase();
    return hit(title, BIG_ORGS) || hit(title, CN_ECOSYSTEM) || hit(title, ENTITY_HINTS);
  }

  const headlineOrigin = new Map<string, number>();
  const takeHeadline = (n: number, pick: (s: Scored) => boolean): Scored[] => {
    const out: Scored[] = [];
    for (const s of headlinePool) {
      if (out.length >= n) break;
      if (used.has(s.ev.id) || !pick(s)) continue;
      const origin = originOf(s);
      const count = headlineOrigin.get(origin) ?? 0;
      if (count >= MAX_PER_ORIGIN_HEADLINE) continue;
      headlineOrigin.set(origin, count + 1);
      used.add(s.ev.id);
      out.push(s);
    }
    return out;
  };

  const q = digestQuota;
  const headline = takeHeadline(q.headline, (s) =>
    s.score >= 62 && headlineEligible(s) && !isSoft(s) && hasEntity(s),
  );
  if (headline.length < q.headline) {
    headline.push(
      ...takeHeadline(q.headline - headline.length, (s) =>
        s.score >= 55 && headlineEligible(s) && !isSoft(s) && hasEntity(s),
      ),
    );
  }
  if (headline.length < 3) {
    // 极端日子才放宽「分数与同源上限」，定性门槛（事件性 / 实体 / 证据可信度）始终保留：
    // 宁愿少一条，也不放教程、谣言或单源社区贴凑数。
    for (const s of headlinePool) {
      if (headline.length >= 3) break;
      if (used.has(s.ev.id) || s.score < 45) continue;
      if (!headlineEligible(s) || isSoft(s) || !hasEntity(s)) continue;
      used.add(s.ev.id);
      headline.push(s);
    }
  }
  /**
   * 高热度未验证新闻（rumor）：热度很高的大新闻即使还没一手证实也值得读者知道，
   * 但「未验证」是负信号，全期最多 2 条、只进头条、排在头条末尾，页面标「未验证」。
   *
   * 闸门不放 low：heat ≥ 4（评分 ~61 分以上，对 rumor 而言要影响/新颖/相关都接近拉满），
   * 且必须点名实体、且是事件而非教程 —— 否则「传闻/预告」会被当成今天的事实误发。
   */
  const MAX_RUMOR_HEADLINE = 2;
  const hotRumors = sorted
    .filter(
      (s) =>
        s.onTopic &&
        s.evidence === "rumor" &&
        s.heat >= 4 &&
        !s.ev.items[0].repeat &&
        s.ev.items[0].source !== "github",
    )
    .sort((a, b) => b.heat - a.heat || b.score - a.score);
  let rumorTaken = 0;
  for (const s of hotRumors) {
    if (rumorTaken >= MAX_RUMOR_HEADLINE) break;
    if (used.has(s.ev.id) || isSoft(s) || !hasEntity(s)) continue;
    used.add(s.ev.id);
    headline.push(s);
    rumorTaken++;
  }

  const rest = eligible;

  /**
   * 工具榜的候选池与头条/钱/行动不同：github 仓库是「能直接用的」耐用工具，
   * 连续几天出现在热榜上是常态，不等于「旧闻」。repeat 只挡新闻（同一篇文章
   * 昨天发过今天不该再发），不能挡仓库 —— 否则 star 增量最大的仓库（orca +2307、
   * ARTEX +1445）因为昨天也在榜上就被埋掉，工具榜反被新闻案例充数。
   */
  const toolPool = sorted.filter(
    (s) =>
      s.onTopic &&
      s.evidence !== "rumor" &&
      s.score >= 45 &&
      (s.ev.items[0].source === "github" || !s.ev.items[0].repeat),
  );

  // 顺序即优先级：先认「公司商业动态」（money），再认「个人赚钱机会」（monetize），
  // 能直接用的东西走独立工具池，最后才是可执行动作。
  // 否则「能直接用的」会被 Star 高的仓库占满，商业/生钱信号一条都进不来。
  const money = take(rest, q.money, isBusiness);
  const monetize = take(rest, q.monetize, isMonetize);
  const tools = take(toolPool, q.tools, (s) =>
    s.ev.items[0].source === "github" ||
    s.category === "open_source" ||
    s.category === "ai_agent" ||
    s.category === "ai_coding",
  );
  const action = take(rest, q.action, (s) => isActionable(s) && !isBusiness(s) && !isMonetize(s));

  const modules: Array<{ key: ModuleKey; items: Scored[] }> = [
    { key: "headline", items: headline },
    { key: "tools", items: tools },
    { key: "money", items: money },
    { key: "monetize", items: monetize },
    { key: "action", items: action },
  ];

  const shortfall = modules
    .filter((m) => m.items.length < q[m.key])
    .map((m) => ({ key: m.key, want: q[m.key], got: m.items.length }));

  return {
    modules: modules.filter((m) => m.items.length > 0),
    dropped: scored.length - used.size,
    shortfall,
    offTopic,
  };
}