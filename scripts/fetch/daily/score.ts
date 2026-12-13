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
/**
 * 「哪家公司的新闻」识别表，只用于头条的公司级席位上限。
 *
 * 12-11 实测：一条头条是 AWS 官方博客、第二条也是 AWS 官方博客、第三条还是
 * 亚马逊（Ars 报道 2027 年移动 AI 设备）—— 三条讲的事互不重复，但读者看到的是
 * 「亚马逊刷屏」。原有的上限只看 feed 与域名：前两条同源被卡在 2 条，
 * 第三条换了媒体出口就漏过去了。
 *
 * 顺序即优先级：一条标题同时提到两家时，按先出现的条目归属，
 * 宁可少算一家，也不要把「微软与亚马逊合作」算成两条冲突的计数。
 */
const COMPANY_PATTERNS: Array<[string, RegExp]> = [
  ["Amazon", /\bamazon\b|\baws\b|\bbedrock\b|\bsagemaker\b|亚马逊/i],
  ["Google", /\bgoogle\b|\balphabet\b|\bgemini\b|\bdeepmind\b|谷歌/i],
  ["Microsoft", /\bmicrosoft\b|\bazure\b|\bcopilot\b|微软/i],
  ["Meta", /\bmeta\b|\bfacebook\b|\bllama\b/i],
  ["OpenAI", /\bopenai\b|\bchatgpt\b|\bgpt\b|gpt-\d/i],
  ["Anthropic", /\banthropic\b|\bclaude\b/i],
  ["DeepSeek", /\bdeepseek\b|深度求索/i],
  ["Nvidia", /\bnvidia\b|英伟达/i],
  ["Apple", /\bapple\b|苹果/i],
  ["xAI", /\bxai\b|\bgrok\b/i],
  ["Alibaba", /\balibaba\b|\bqwen\b|阿里|通义|千问/i],
  ["ByteDance", /\bbytedance\b|\btiktok\b|字节|豆包/i],
  ["Tencent", /\btencent\b|腾讯/i],
  ["Baidu", /\bbaidu\b|百度|文心/i],
  ["Huawei", /\bhuawei\b|华为/i],
  ["Xiaomi", /\bxiaomi\b|小米/i],
  ["Mistral", /\bmistral\b/i],
  ["Perplexity", /\bperplexity\b/i],
  ["Tesla", /\btesla\b|特斯拉/i],
  ["Samsung", /\bsamsung\b|三星/i],
];

function companyOf(title: string): string {
  for (const [name, re] of COMPANY_PATTERNS) if (re.test(title)) return name;
  return "";
}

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
 * 资本信号：只有命中这些词，「资本动向」才收。
 *
 * 12-10 实测两条不该进来：
 *   -「雷神科技确认参展 CES 2027」—— 展会预热公关稿，被 ithome 标成 business；
 *   -「中兴通讯把 All in RISC-V 定为芯片主战略」—— 公司战略与产品发布，不是钱的事。
 * 两条都命不中下面的词，所以这里改成**正向门**：不是「排除展会稿」，而是
 * 「必须真的是融资/并购/财报/估值/上市」，否则不进。宁可少一条，不要拉低整栏。
 */
const CAPITAL_RE =
  /融资|募资|收购|并购|IPO|上市|财报|营收|净利|亏损|估值|市值|参投|领投|入股|增持|减持|亿美元|亿元|破发|招股|(?:种子|天使|Pre-?A|[A-F])\+?\s*轮|valuation|raises?\b|funding|acquir|earnings|revenue|series [a-f]|seed round|\$\d/i;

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

/**
 * 招聘广告不是情报。
 *
 * 12-12 头条第 10 条是「Ars Technica 招聘资深 AI 记者」—— 标题里有 AI，
 * 相关性判定放行，补位时又刚好够分，就顶上了头条。读者要的是「发生了什么」，
 * 不是「谁在招人」。
 *
 * 只认招聘广告本身（媒体招记者、公司招工程师、官网 careers 的 we're hiring），
 * 不认用工政策：「微软放缓招聘」「Meta 冻结招聘」是产业信号，照样要收。
 * 所以「招聘/诚聘」必须和岗位名同现才算广告，光有「招聘」二字不算。
 */
const JOB_AD_RE =
  /(招聘|诚聘|招募|急招)[^，。；]{0,12}(记者|编辑|主编|工程师|开发|设计师|运营|实习生|研究员)|we'?re hiring|now hiring|\bis hiring\b|looking to hire|to hire an?|join (?:our|the) team|job openings?\b|open roles\b|apply if that'?s you/i;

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

  // 招聘广告不是事件：谁在招人不影响读者用什么工具
  if (JOB_AD_RE.test(title)) return false;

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

  /**
   * 只看主条目。合并之后，一条次条目的摘要里带「reportedly」就能把整组降成
   * rumor、直接掉出头条 —— 那是把整件事判成传闻，而主条目其实是一手材料。
   * 传闻判定回答的是「这件事本身有没有被证实」，主条目才是这件事的陈述。
   */
  if (hit(textOf(primary), RUMOR_HINTS)) {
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

/**
 * 「资本动向」只收钱的事：融资、并购、财报、估值、上市。
 *
 * isBusiness 会放过「参展 CES 2027」「把芯片定为公司主战略」这类 business 分类的
 * 厂商稿，它们既不是投融资也不是财报，混进来会把这一栏拉成公关稿合集。
 * 所以加一道正向门：标题必须真的命中资本信号才收。
 */
export function isCapitalEvent(s: Scored): boolean {
  if (!isBusiness(s)) return false;
  return CAPITAL_RE.test(s.ev.items[0].title);
}

/** 「生钱之道」：个人可以复制的赚钱机会，只在标题里找（同 isBusiness 一样避免正文误判） */
export function isMonetize(s: Scored): boolean {
  if (s.category === "monetize") return true;
  return MONETIZE_RE.test(s.ev.items[0].title);
}

/**
 * 「一人生意」的供给源：新品首发榜。
 *
 * 关键词判据在这一栏上恒为 0 —— 12-09 实测 RSS 全量 92 条候选，标题和摘要
 * 都命中不到一个生钱词。真正能抄的东西不写在新闻标题里，而在「今天有人发布了
 * 什么、卖多少钱」里：Product Hunt 的条目形如「产品名 — 一句话说明 + $10/月」，
 * 标题永远不含独立开发/副业这类词，所以判据要换成「来源 + 形态」。
 *
 * 另：`isAiRelevant` 会把 PH 整批判成无关（实测 0/50），采集层用
 * `skipRelevance` 豁免了这个源 —— 源本身已经按 AI 分类，不需要再猜一遍。
 */
const MONETIZE_FEEDS = new Set(["producthunt-ai"]);

/**
 * 「一人生意」的独立门槛（20 分），不能复用 `eligible` 的 45。
 *
 * PH 条目只有「产品名 + 一句话」，没有大厂词、没有融资/模型发布这类事件信号，
 * 实测分数上限 28 —— 卡 45 等于这一栏永远空着。但门槛也不能没有：
 * 20 分以下的基本是纯 tagline 噪音。
 */
const MONETIZE_FLOOR = 20;

/** 是不是「一人生意」的候选：首发榜来源直接算，其余仍按关键词 */
export function isMonetizeCandidate(s: Scored): boolean {
  const feed = typeof s.ev.items[0].raw.feed === "string" ? (s.ev.items[0].raw.feed as string) : "";
  if (MONETIZE_FEEDS.has(feed)) return true;
  return isMonetize(s);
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
function headlineEligible(s: Scored, allowReported = false, allowCommunity = false): boolean {
  if (s.evidence === "rumor") return false;
  if (s.evidence === "reported") {
    /**
     * 兜底位（10 席的最后两名）允许「单一来源」。默认仍排除社区帖与个人博客：
     * HN 单帖当天热、第二天就没人跟进，拿它撑头条等于拿一天的热度冒充事件。
     * 权威媒体的一家之言至少是「有编辑部背书的报道」。
     *
     * 只有在连权威媒体都凑不满 10 条时（源少的日子），才退到 allowCommunity
     * 收社区帖 —— 数量是硬指标，此时优先守住「今天有 10 件事」。
     */
    if (allowReported) {
      if (allowCommunity) return true;
      return authorityOf(s.ev.items[0]) >= 0.5 && s.ev.items[0].source !== "hackernews";
    }
    return authorityOf(s.ev.items[0]) >= 0.8;
  }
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
  /** 分数与来源都够、只因超过 24h 时效闸门而未进头条的条数 */
  stale: number;
  /**
   * 分数、来源、时效都够，只因为是「回顾稿」（今天发的、讲上周的事）被挡在
   * 头条外的条目。单独返回而不是只计数：build 要把它们的标题打进日志，
   * 否则「头条为什么少了一条」只能靠猜。
   */
  retrospective: Scored[];
}

/**
 * 模块分配：每个事件只进一个模块，不重复出现。
 *
 * 只发已核验（有一手材料）的：传闻与「只有转述、缺一手材料」的条目一律不发布。
 * 原先还留了一档 pending 并在页面上标「待核实」，读者看到的第一反应是
 * 「你自己都没核实，为什么发给我」—— 既然拿不出可核对的出处，就不该占版面。
 */
export function allocate(scored: Scored[], opts: { now?: number } = {}): Allocation {
  /**
   * 时效闸门的时间基准。
   *
   * 默认是「现在」，但重出旧期必须传采集时刻 —— 12-13 重跑 12-12 那期时，
   * 头条池里的 52 条全部被判成「超过 24h」，头十条一条都排不出来，整栏直接空掉。
   * 稿子的新鲜度是相对**它被采集的那一刻**说的，不是相对重跑的那一天。
   */
  const nowMs = opts.now ?? Date.now();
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
  /** 同一家公司在头条最多占几席（详见 takeHeadline 里的说明） */
  const MAX_PER_COMPANY_HEADLINE = 2;

  function originOf(s: Scored): string {
    const feed = s.ev.items[0].raw.feed;
    return typeof feed === "string" ? feed : s.ev.items[0].source;
  }

  // 头条只从新闻类来源挑：仓库 Star 数容易刷，不该决定「今天最大的事」；
  // 仓库类内容全部进开源/产品模块，两条轨道不互相挤占。
  //
  // 候选池从 30 分起，而不是沿用 eligible 的 45 分：末两席允许降标准补满 10 条，
  // 池子必须先装得下低分候选。45 分以上的顺序不受影响（阶梯仍按分数从高到低走）。
  const HEADLINE_FLOOR = 30;

  /**
   * 头条时效硬闸门：超过 24 小时的条目一律不进头条。
   *
   * 之前时效只影响 novelty 分（最高 25 分里扣 22 分），靠 impact/relevance/
   * evidence 仍能过 62 分门槛 —— 12-09 实测两条几个月前的 Kimi 旧文进了头条，
   * 就卡在「分数够、但不是今天的新闻」。头条回答的是「今天最需要知道什么」，
   * 这是一条规则，不是加分项，所以放在候选池入口，连兜底阶梯和 rumor 一起挡。
   *
   * 没有 publishedAt 的也挡：判不出新旧，就不能冒充当日新闻。
   * 代价是头条可能凑不满 10 条 —— 那比掺一条旧闻好，数量由 tools/money 补。
   */
  const HEADLINE_MAX_AGE_HOURS = 24;
  const ageHours = (iso?: string): number | null => {
    if (!iso) return null;
    const t = Date.parse(iso);
    return Number.isNaN(t) ? null : (nowMs - t) / 3_600_000;
  };
  const freshEnough = (s: Scored): boolean => {
    const h = ageHours(s.ev.items[0].publishedAt);
    return h !== null && h <= HEADLINE_MAX_AGE_HOURS;
  };

  /**
   * 「回顾稿」：来源是今天发的，内容讲的是上周/上个月的事。
   *
   * 时效闸门只看 publishedAt，管不住这类稿子：厂商博客常在大会后一周才补发
   * 技术细节文，导语第一句就是「Last week at AWS re:Invent, we expanded…」。
   * 12-10 的头条第一条就是这么来的 —— 发布时间 12-09、事件发生在 11-29，
   * 读者看到的是九天前的事被当成「今天最大的事」。
   *
   * 判据放在导语而不是全文：正文里出现「此前/过去」是正常行文，导语写
   * 「上周在…」才是「这篇讲的是旧事」这个信号。命中就只挡头条，
   * 钱/技术/仓库栏照收（技术细节本身仍有价值，只是不该占今日头条）。
   */
  const RETRO_HEAD_RE =
    /^\s*(?:<[^>]+>\s*)*(?:(?:last|earlier)\s+(?:week|month|year)|(?:上周|上个月|上月|去年))/i;
  const RETRO_LEAD_RE =
    /\b(?:last|earlier)\s+(?:week|month)\b[^.]{0,60}\b(?:at|during|in|on)\b|(?:上周|上个月|上月)[^。]{0,24}(?:在|于|的)/i;

  function retrospectiveOf(s: Scored): string | null {
    const primary = s.ev.items[0];
    const summary = String((primary.raw as Record<string, unknown> | undefined)?.summary ?? "");
    const head = summary.slice(0, 80);
    const m = head.match(RETRO_HEAD_RE) ?? summary.match(RETRO_LEAD_RE);
    return m ? m[0].replace(/<[^>]+>/g, "").trim().slice(0, 40) : null;
  }

  const headlinePool = sorted
    .filter(
      (s) =>
        s.onTopic &&
        s.evidence !== "rumor" &&
        !s.ev.items[0].repeat &&
        s.ev.items[0].source !== "github" &&
        s.score >= HEADLINE_FLOOR &&
        freshEnough(s) &&
        !retrospectiveOf(s),
    )
    .sort((a, b) => headlinePriority(b) - headlinePriority(a));

  /** 分数、来源、时效都够，只因为是「回顾稿」被挡在头条外 —— 单独计数，供日志解释 */
  const retrospective = sorted.filter(
    (s) =>
      s.onTopic &&
      s.evidence !== "rumor" &&
      !s.ev.items[0].repeat &&
      s.ev.items[0].source !== "github" &&
      s.score >= HEADLINE_FLOOR &&
      freshEnough(s) &&
      Boolean(retrospectiveOf(s)),
  );

  /** 分数够、来源够，只是不够新 —— 单独计数，用来解释「今天头条为什么不满 10 条」 */
  const stale = sorted.filter(
    (s) =>
      s.onTopic &&
      s.evidence !== "rumor" &&
      !s.ev.items[0].repeat &&
      s.ev.items[0].source !== "github" &&
      s.score >= HEADLINE_FLOOR &&
      !freshEnough(s),
  ).length;

  /**
   * 标题可识别的「软性内容」：案例、教程、观点、清单。
   *
   * 这类稿子几乎都来自官方博客，所以 evidence 是 verified、分数天然达标，
   * 却不是「今天发生了什么」。原先用 `category !== "other"` 挡，但那个判据
   * 两头都不准：AWS 的「How CrossnoKaye ...」被判成 model_release 混进来，
   * 而「Claude Fable 5.2」这种没有 model 字样的真新闻反被判成 other 挡在门外。
   *
   * 换成看标题句式：「How/Why/Guide/Opinion」开头的是论述，不是事件。
   *
   * 第二组是云厂商博客的「客户案例 / 上手教程」句式：Migrate your…、Scale your…、
   * Join…（活动报名）。12-08 实测 AWS ML 博客一天发了 8 篇，其中 5 篇是这类
   * 客户故事，标题里都有 AWS/Amazon 这些大厂词，分数比真新闻还高 ——
   * 只按分数排会让一整屏头条变成一家人家的营销稿。
   */
  const SOFT_TITLE_RE =
    /^(how|why|what|when|where|who|understanding|a guide|guide to|best practices|the case for|opinion|recipe|tutorial|lessons?|migrate|scale|join|deploy|run|manage|secure|govern|connect|optimize|automate|accelerate|streamline|monitor|evaluate|fine-tune|integrate)\b/i;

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
  /**
   * 域名级席位上限。`perOrigin` 按 feed 计数，而同一家站点常常拆成多个 feed
   * （aws.amazon.com 的 machine-learning / big-data 各一个），于是「同源最多 2 条」
   * 被绕过去了 —— 12-08 实测 AWS 官方博客在 10 席里占了 3 条客户案例。
   * 域名是更接近读者观感的单位：连读三条同一家厂商的案例，就是觉得这版被买了。
   */
  const headlineDomain = new Map<string, number>();
  const hostOf = (url?: string): string => {
    try {
      return url ? new URL(url).host.replace(/^www\./, "") : "";
    } catch {
      return "";
    }
  };
  /**
   * 公司级席位上限：同一家公司在头条里最多占 2 席。
   *
   * feed 与域名两道闸只看「出口」，改换出口就漏过去了 —— 12-11 头条里两条来自
   * AWS 官方博客（AgentCore 可观测性、SageMaker 编目集成），第三条是 Ars 报的
   * 亚马逊 2027 移动 AI 设备，三件事互不重复，但头十条里三成是同一家公司，
   * 读者第一眼就是「亚马逊刷屏」。补位时放宽到 3，与同源上限同一节奏。
   */
  const headlineCompany = new Map<string, number>();
  const companySkips = new Map<string, number>();
  const takeHeadline = (
    n: number,
    pick: (s: Scored) => boolean,
    perOrigin = MAX_PER_ORIGIN_HEADLINE,
    maxDomain = 2,
    maxCompany = MAX_PER_COMPANY_HEADLINE,
  ): Scored[] => {
    const out: Scored[] = [];
    for (const s of headlinePool) {
      if (out.length >= n) break;
      if (used.has(s.ev.id) || !pick(s)) continue;
      const origin = originOf(s);
      const count = headlineOrigin.get(origin) ?? 0;
      /**
       * 官方博客（firstHand）的席位上限全程不跟着补位放宽。
       *
       * 媒体转述一条新闻是「报道」，两家媒体报两件事很正常；厂商博客连着发
       * 几条客户案例，讲的是同一批产品线。补位时放宽到 3 的只给媒体，
       * 官方源始终 2 条 —— 12-08 实测 AWS ML 博客在 10 席里占 4 条，正是
       * 因为上限跟着放宽了。
       */
      const cap = s.ev.items[0].firstHand ? Math.min(perOrigin, MAX_PER_ORIGIN_HEADLINE) : perOrigin;
      if (count >= cap) continue;
      const host = hostOf(s.ev.items[0].url);
      const hostCount = host ? (headlineDomain.get(host) ?? 0) : 0;
      if (host && hostCount >= maxDomain) continue;
      // 公司闸放在最后：先让分高、来源合规的条目排上，再看同一家是否已占满
      const company = companyOf(s.ev.items[0].title);
      const companyCount = company ? (headlineCompany.get(company) ?? 0) : 0;
      if (company && companyCount >= maxCompany) {
        companySkips.set(company, (companySkips.get(company) ?? 0) + 1);
        continue;
      }
      headlineOrigin.set(origin, count + 1);
      if (host) headlineDomain.set(host, hostCount + 1);
      if (company) headlineCompany.set(company, companyCount + 1);
      used.add(s.ev.id);
      out.push(s);
    }
    return out;
  };

  /**
   * 头条补位阶梯：席位固定 10 条，按「让步代价从小到大」逐级放宽。
   *
   * 头条是本站唯一的固定席位栏目（digestQuota.headline = 10），读者打开第一屏
   * 就该看到 10 件事，所以宁可降级也不能空着。但补位不等于抓几条凑数，
   * 只能按下面的顺序让步：
   *
   *   62 分（同源 2）→ 55 分（同源 2）→ 50 分（同源 3）
   *   → 50 分（同源 4）→ 45 分（同源 4）→ 45 分且不卡定性
   *
   * 先降分数，再放宽同源上限，最后才放弃「标题点名实体 / 不是教程稿」。
   * 证据关卡（rumor 不进、单一来源需足够权威）全程不放：那是「能不能信」，
   * 与「够不够格当头条」是两件事 —— 读者能接受一条不那么重要的新闻，
   * 不能接受一条查不到出处的新闻。
   *
   * 同源上限放到 3 就停：官方博客分数天然偏高（一手材料 + 大厂词），
   * 放开后一家厂商的内容营销稿能占掉一半席位（12-08 实测 AWS 博客在 10 席里
   * 占了 4 席）。宁可这一家少进，也不要头条变成一家公司的产品线。
   * github 全程不进头条：Star 数能刷，不该决定「今天最大的事」。
   */
  const q = digestQuota;
  interface Round {
    min: number;
    perOrigin: number;
    /** 要求不是教程/案例、且标题点名实体 */
    strict: boolean;
    /** 允许「单一来源」的权威媒体（仍排除 HN 与个人博客） */
    allowReported?: boolean;
    /** 连社区帖也收（源少的日子用来守住 10 席） */
    allowCommunity?: boolean;
    /** 同一域名在头条最多占几席（正常 2；源少时逐级放开） */
    maxDomain?: number;
    /** 同一家公司在头条最多占几席（正常 2；补位时放到 3） */
    maxCompany?: number;
  }
  // 正常阶梯：分数从高到低，同源上限从小放到 3，最后才放弃「点名实体 / 不是教程」
  const headlineRounds: Round[] = [
    { min: 62, perOrigin: MAX_PER_ORIGIN_HEADLINE, strict: true },
    { min: 55, perOrigin: MAX_PER_ORIGIN_HEADLINE, strict: true },
    { min: 50, perOrigin: 3, strict: true },
    { min: 50, perOrigin: 3, strict: true },
    { min: 45, perOrigin: 3, strict: true },
    { min: 45, perOrigin: 3, strict: false },
  ];
  /**
   * 兜底阶梯：只在前面的阶梯（含高热度传闻）仍不满 10 条时启用。
   *
   * 席位是硬指标，这里明确接受质量让步：允许单一来源的权威媒体，
   * 再把分数底线从 40 放到 30。rumor 依然不进 —— 那是「查不到出处」，
   * 与「不够重要」不是一回事。
   *
   * 公司席位不跟着放大：兜底阶段同源能放到 4-6，是因为「把 10 席填满」比
   * 「别总是同一家媒体」更要紧；但一家公司占三席以上，读者不会觉得是媒体多，
   * 只觉得是这家公司在刷屏。只有最后的社区兜底（源最少的日子）才放到 3。
   */
  const fallbackRounds: Round[] = [
    { min: 40, perOrigin: 4, strict: false, allowReported: true, maxDomain: 3, maxCompany: MAX_PER_COMPANY_HEADLINE },
    { min: 30, perOrigin: 6, strict: false, allowReported: true, maxDomain: 4, maxCompany: MAX_PER_COMPANY_HEADLINE },
    { min: 30, perOrigin: 6, strict: false, allowReported: true, allowCommunity: true, maxDomain: 6, maxCompany: 3 },
  ];

  // 头条超取 4 条：终审去重（dedupe-final.ts）会删掉同事件的重复项，
// 多取的这几条用来补位。实测一天能并掉 3-5 组（12-10：OpenAI 暴力干预 3 条、
// Gemini Minis 5 条、App Store 榜单 2 条），缓冲太小去重后头条会掉到 7-8 条。
  const HEADLINE_BUFFER = 4;
  const headlineCap = q.headline + HEADLINE_BUFFER;

  const primaryText = (s: Scored): string => {
    const p = s.ev.items[0];
    const summary = String((p.raw as Record<string, unknown> | undefined)?.summary ?? "").slice(0, 300);
    return `${p.title} ${summary} ${p.category ?? ""}`;
  };

  /**
   * 纯论文：英文学术式标题（「Name: Subtitle」）+ 全英文摘要。
   *
   * 12-10 实测「Qwen-SVG: Unified Vision-Language-Audio Generation via Pure Code
   * Representation」进了头条。它是多模态底层方法的论文，不是「今天发生了什么」，
   * 读者要在【模型与论文】读结论，而不是在第一屏读摘要。这类条目改走 model 池，
   * 头条席位留给事件。
   */
  const CJK_RE = /[\u4e00-\u9fa5]/;
  const isAcademic = (s: Scored): boolean => {
    const p = s.ev.items[0];
    const title = p.title.trim();
    if (CJK_RE.test(title) || !/:\s+\S/.test(title)) return false;
    const summary = String((p.raw as Record<string, unknown> | undefined)?.summary ?? "").slice(0, 400);
    return !CJK_RE.test(summary);
  };

  /**
   * 常规软件微调：改字体 / 换图标 / 挪按钮 / 加个入口。
   *
   * 12-10 实测「微软公布 Win11 版 OneNote 全新视觉设计」进了头条第 3 位。
   * 这类更新对读者不是「今天的大事」，而且没有任何可核对指标 —— 判据要求
   * 「外观类名词 + 更新动词」同时出现，避免把「Gemini 更新支持 1M 上下文」
   * 这种真发布一起清掉（上下文不是外观词）。
   */
  const COSMETIC_RE = /字体|图标|界面|视觉设计|主题|皮肤|深色模式|浅色模式|布局|入口|按钮|菜单|角标|圆角|动效|配色|排版/i;
  const UPDATE_VERB_RE = /更新|升级|改版|优化|新增|增强|调整|重做|微调|换新/;
  const isCosmetic = (s: Scored): boolean => {
    const title = s.ev.items[0].title;
    return COSMETIC_RE.test(title) && UPDATE_VERB_RE.test(title);
  };
  /** 不该占头条的两类：论文归模型栏，外观微调整期不发 */
  const notHeadline = (s: Scored): boolean => isAcademic(s) || isCosmetic(s);

  const headline: Scored[] = [];
  const runRounds = (rounds: Round[]): void => {
    for (const round of rounds) {
      if (headline.length >= headlineCap) break;
      headline.push(
        ...takeHeadline(
          headlineCap - headline.length,
          (s) =>
            s.score >= round.min &&
            !notHeadline(s) &&
            headlineEligible(s, round.allowReported === true, round.allowCommunity === true) &&
            (!round.strict || (!isSoft(s) && hasEntity(s))),
          round.perOrigin,
          round.maxDomain ?? MAX_PER_ORIGIN_HEADLINE,
          round.maxCompany ?? MAX_PER_COMPANY_HEADLINE,
        ),
      );
    }
  };

  runRounds(headlineRounds);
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
        s.ev.items[0].source !== "github" &&
        !notHeadline(s) &&
        freshEnough(s),
    )
    .sort((a, b) => b.heat - a.heat || b.score - a.score);
  let rumorTaken = 0;
  for (const s of hotRumors) {
    if (rumorTaken >= MAX_RUMOR_HEADLINE) break;
    // 正闻已经占满（含超取缓冲）时不再补传闻，避免一天变成 14 条
    if (headline.length >= headlineCap) break;
    if (used.has(s.ev.id) || isSoft(s) || !hasEntity(s)) continue;
    used.add(s.ev.id);
    headline.push(s);
    rumorTaken++;
  }

  // 正常阶梯 + 高热度传闻仍不满 10 条：降标准补满（末两席）
  runRounds(fallbackRounds);

  if (companySkips.size > 0) {
    const detail = [...companySkips].map(([c, n]) => `${c} ${n} 条`).join("、");
    console.log(`[allocate] 公司席位闸（每司 ≤${MAX_PER_COMPANY_HEADLINE}）：挡下 ${detail}`);
  }
  const dense = [...headlineCompany].filter(([, n]) => n >= 2);
  if (dense.length > 0) {
    console.log(`[allocate] 头条里不止一条的公司：${dense.map(([c, n]) => `${c} ${n} 条`).join("、")}`);
  }

  const rest = eligible;

  /**
   * 「GitHub 飙升榜」：只收仓库来源。
   *
   * repeat 不挡仓库 —— 仓库连续几天在榜是常态，不等于「旧闻」。repeat 只挡
   * 新闻（同一篇文章昨天发过今天不该再发），拿它挡仓库会把 star 增量最大的
   * 仓库（orca +2307、ARTEX +1445）埋掉。
   *
   * 分数门槛比原来放宽到 40：仓库的长尾分数天然偏低（标题只有仓库名 + 一句话），
   * 而这一栏的价值在「今天涨得最快」，不是「今天最重要」。Star 是硬指标，
   * 页面必须带出来（见 site 的 signalText）。
   */
  const githubPool = sorted.filter(
    (s) =>
      s.onTopic &&
      s.evidence !== "rumor" &&
      s.ev.items[0].source === "github" &&
      s.score >= 40,
  );

  /**
   * 「模型与论文」：模型发布、论文、评测结论 —— 且必须读得到数字。
   *
   * 强制指标是这一栏的准入条件，不是渲染时的建议：没有参数量 / 跑分 / 上下文 /
   * 价格这类可核对数字的条目，读者无法判断「这次发布到底有多大」，放进栏目
   * 只会变成一句厂商宣传语。原料里读不到数字就不收，宁可少一条。
   *
   * 与 github 栏互斥（仓库走上面那栏），教程/客户案例（isSoft）不收。
   */
  const MODEL_TOPIC_RE =
    /模型|大模型|论文|评测|跑分|权重|参数|上下文|推理|微调|预训练|蒸馏|MoE|model|paper|benchmark|weights|context|fine-?tun|pretrain|distill/i;
  const MODEL_METRIC_RE =
    /\d+(?:\.\d+)?\s*(?:B|M|K|G|亿|万|%|token|tokens|倍|分|维)|\d{2,}\s*(?:亿|万)?\s*参数|\d+\.\d+\s*分|\d+(?:\.\d+)?\s*[- ]?(?:billion|million|thousand)\b/i;

  /**
   * 「模型与论文」的准入是硬规则，不是排序偏好。
   *
   * 这一栏只回答一个问题：**AI 本身进化到哪了**。所以只收三类：
   *   1. 新发布的模型（开源/闭源权重、API 新模型）；
   *   2. arXiv / 顶会论文（NeurIPS、ICLR、CVPR、ACL…）；
   *   3. 核心算法或架构突破。
   *
   * 三类硬性排除，都是「看起来很技术、其实归别处」的稿子：
   *   - 硬件：芯片、GPU/TPU/NPU、工作站、整机、服务器、数据中心 —— 那是产业新闻，归头条；
   *   - 商业落地：客户案例、行业部署、签约接入 —— 是应用新闻，归头条；
   *   - 开发者工具：CLI、SDK、插件、IDE、MCP、脚手架 —— 是「拿来用」的东西，归 GitHub 飙升榜或一人生意。
     *
    * 12-13 实测漏网的四条：Google「眼科 AI 筛查落地 10 年、100 万次」（应用成果）、
    * 「Sex, drugs, and security clearances…」（政策评论）、「Decision Models for
    * Security」（厂商横评）、「Into the Omniverse…」（平台宣传）。前两条是标题里
    * 有数字、后两条只是「英文 + 冒号 + 副标题」被 isAcademic 当成论文放了进来。
    * 所以「像论文」不等于「是论文」，见 isPaper。
    *
    * 排除表先跑，论文放行在后：`case`、`framework` 这类词在论文标题里很常见，
    * 但真正的论文会在标题里带 arXiv/顶会，或正文有方法学叙述，不会误伤。
    */
    const MODEL_HARDWARE_RE =
     /芯片|显卡|工作站|整机|主板|内存|固态|散热|服务器|数据中心|机架|算力卡|晶圆|代工|封装|制程|AI ?PC|一体机|\bGPU\b|\bTPU\b|\bNPU\b|\bHBM\b|\bSSD\b/i;
    const MODEL_TOOLING_RE =
     /\bCLI\b|命令行|\bSDK\b|插件|plugin|扩展|extension|\bIDE\b|VS ?Code|Cursor|\bMCP\b|脚手架|工具链|toolkit|桌面客户端|npm|pip install/i;
    /** 商业落地：客户案例、行业部署、规模化应用成果 —— 归头条 */
    const MODEL_COMMERCIAL_RE =
     /客户案例|案例|落地|商用|接入|部署于|上线运行|企业实践|行业实践|case study|customer story|screenings?\b|deploy(?:ed|ment)\b|in production\b|rollout\b|\d+\s*(?:million|万|亿)\s*(?:次|人|patients|customers|users|images)/i;
    const MODEL_RELEASE_RE =
     /发布|上线|开源|开放|推出|释出|放出|宣布|available|release|launch|introduc|unveil|open-?sourc|weights?/i;

  /** 标题里就写着 arXiv / 顶会 / 论文 —— 这一条最硬，命中即算 */
  const PAPER_MARK_RE =
    /arxiv|openreview|neurips|iclr|icml|cvpr|iccv|eccv|\bacl\b|emnlp|naacl|aaai|ijcai|jmlr|预印本|论文|paper|preprint/i;
  /** 方法学叙述：论文会说「我们提出」、会给数据集与消融，新闻不会 */
  const PAPER_METHOD_RE =
    /we (?:propose|present|introduce|show|find)|our (?:method|approach|model|framework|work)|et al\.|实验|数据集|消融|ablation|state-of-the-art|\bSOTA\b/i;

  /**
   * 真论文：先得「像论文」（英文学术式标题 + 全英文摘要），再得有学术信号。
   *
   * 只靠「英文 + 冒号」会把两类东西放进来，12-13 实测各一条：
   *   - 「Decision Models for Security: Gemini Leads…」—— 标题里有 Models，
   *     其实是厂商的横评文章；
   *   - 「Into the Omniverse: How Developers Turn Ideas Into Simulations」——
   *     开发者平台的宣传稿，归头条或 GitHub。
   * 所以「像论文」只是入场券：标题里必须有 arXiv/顶会/论文，或者标题讲模型
   * 且正文有方法学叙述（we propose、数据集、消融实验）。
   */
  const isPaper = (s: Scored): boolean => {
    const title = s.ev.items[0].title;
    if (PAPER_MARK_RE.test(title)) return true;
    if (!isAcademic(s)) return false;
    return MODEL_TOPIC_RE.test(title) && PAPER_METHOD_RE.test(primaryText(s));
  };

  const isModelMaterial = (s: Scored): boolean => {
    const title = s.ev.items[0].title;
    const text = primaryText(s);
    // 只看标题：摘要里提一句「需要 GPU」「客户案例见附录」不该把整条砍掉
    if (MODEL_HARDWARE_RE.test(title) || MODEL_TOOLING_RE.test(title) || MODEL_COMMERCIAL_RE.test(title)) {
      return false;
    }
    if (isPaper(s)) return true;
    return MODEL_RELEASE_RE.test(title) && MODEL_TOPIC_RE.test(text);
  };

  const modelPool = sorted.filter(
    (s) =>
      s.onTopic &&
      s.evidence !== "rumor" &&
      !s.ev.items[0].repeat &&
      s.ev.items[0].source !== "github" &&
      s.score >= 45 &&
      !isSoft(s) &&
      isModelMaterial(s) &&
      // 纯论文即使原材料里没有跑分也归这一栏，让模型去读结论；
      // 发布类条目仍然必须有可核对数字
      ((MODEL_TOPIC_RE.test(primaryText(s)) && MODEL_METRIC_RE.test(primaryText(s))) || isPaper(s)),
  );

  // 顺序即优先级：先认「公司商业动态」（money），再认「个人赚钱机会」（monetize），
  // 技术/开源两栏各有独立池。
  // 否则「能直接用的」会被 Star 高的仓库占满，商业/生钱信号一条都进不来。
  //
  // pick（今日推荐）不在这里分：它取自工具榜（跑起来的成品站），不是新闻事件，
  // 由 build.ts 调 pick.ts 生成后插到第 5 位。
  // 「资本动向」用 isCapitalEvent 而不是 isBusiness：后者会把「参展 CES」这类
  // 展会预热稿当成商业事件（12-10 实测雷神科技一条，见函数注释）
  const money = take(rest, q.money, isCapitalEvent);

  /**
   * 「一人生意」用独立池，不挤 `eligible`（45 分）。
   *
   * 这一栏的内容是「新品首发」而不是新闻：PH 条目只有产品名和一句话，
   * 分数天然在 20–28 之间，和头条/钱/工具抢同一池等于永远抢不到 ——
   * 12-09 之前连续 10 期 0 条就是这么来的。所以给它单独的门槛和来源判据，
   * 但仍然保留同一条底线：不重复、不是传闻、题材得对。
   */
  const monetizePool = sorted.filter(
    (s) =>
      s.onTopic &&
      s.evidence !== "rumor" &&
      !s.ev.items[0].repeat &&
      s.score >= MONETIZE_FLOOR &&
      isMonetizeCandidate(s) &&
      // 大厂在首发榜上发的模型/服务不是「一个人能抄的生意」：
      // 实测 PH 里排头的「Cohere Transcribe 2」是开放权重的 ASR 模型，
      // 放进这一栏读者只会觉得栏目跑偏了。
      !hit(s.ev.items[0].title.toLowerCase(), BIG_ORGS),
  );
  const monetize = take(monetizePool, q.monetize, isMonetizeCandidate);

  const model = take(modelPool, q.model);

  /**
   * 模型栏空了、头条却把模型稿先拿走了：从头条让回一条。
   *
   * 头条先排，`used` 是全局的，排在前面的栏先吃池子。12-13 实测：Ai2 把 Molmo 3
   * （4B/8B 开放权重）开源了，它分数够高排进头条第 9 席，模型栏因此一条不剩 ——
   * 结果那一栏被一台惠普迷你工作站顶上来，正是这次要修的病。
   *
   * 只让最靠后的一条：头条的排序本身有意义（越靠前越是「今天真正变的事」），
   * 让出去的这条在新栏里是唯一一条，两边都不至于失衡；腾出的席位再按原阶梯补。
   */
  if (model.length === 0) {
    let lastModelAt = -1;
    headline.forEach((s, i) => {
      if (isModelMaterial(s)) lastModelAt = i;
    });
    // 至少留 3 条在头条：整期只有模型稿的日子，不能把头条掏空
    if (lastModelAt >= 0 && headline.length > 3) {
      const moved = headline.splice(lastModelAt, 1)[0];
      if (moved) {
        model.push(moved);
        runRounds(headlineRounds);
        console.log(`[allocate] 模型与论文：从头条让回「${moved.ev.items[0].title.slice(0, 40)}」`);
      }
    }
  }

  const github = take(githubPool, q.github);

  /**
   * 「模型与论文」是唯一允许整栏缺席的栏目。
   *
   * 空栏由下面的 `modules.filter(items.length > 0)` 自动隐藏，站点与简报都按
   * 「这一期有哪些栏目」渲染（见 site 的 publishedDigest、compose.ts 的 countOf）。
   * 这里只负责喊一声：0 条时不是出错，是当天真的没有模型进展 —— 拿芯片稿、
   * 客户案例凑数才是错的。
   */
  if (model.length === 0) {
    console.log("[allocate] 模型与论文：今日 0 条符合硬性准入，栏目隐藏");
  }

  const modules: Array<{ key: ModuleKey; items: Scored[] }> = [
    { key: "headline", items: headline },
    { key: "model", items: model },
    { key: "github", items: github },
    { key: "money", items: money },
    { key: "monetize", items: monetize },
  ];

  const shortfall = modules
    .filter((m) => m.items.length < q[m.key])
    .map((m) => ({ key: m.key, want: q[m.key], got: m.items.length }));

  // 头条是固定席位：兜底阶梯跑完还短，说明当天候选真的不够（或关卡卡得太死），
  // 必须在日志里喊出来，而不是悄悄少发几条。
  const headlineShort = shortfall.find((x) => x.key === "headline");
  if (headlineShort) {
    console.warn(
      `[allocate] 头条未满席 ${headlineShort.got}/${headlineShort.want}；候选池 ${headlinePool.length} 条，` +
        `因超过 ${HEADLINE_MAX_AGE_HOURS}h 被挡 ${stale} 条，已用 ${headline.length}`,
    );
  }

  /*
   * 其余三栏凑不满只告警、不阻止发布 —— 但「一人生意」得喊出来：
   * 它曾经连续 10 期 0 条而没人发现，空栏目比少一条更伤可信度。
   */
  const monetizeShort = shortfall.find((x) => x.key === "monetize");
  if (monetizeShort) {
    console.warn(
      `[allocate] 一人生意未满席 ${monetizeShort.got}/${monetizeShort.want}；` +
        `首发池 ${monetizePool.length} 条（门槛 ${MONETIZE_FLOOR} 分），请检查 producthunt-ai 源的产出`,
    );
  }

  return {
    modules: modules.filter((m) => m.items.length > 0),
    dropped: scored.length - used.size,
    shortfall,
    offTopic,
    stale,
    retrospective,
  };
}