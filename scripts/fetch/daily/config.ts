// 每日情报：采集配置（全部为免费公开来源）
// 关键词只负责「发现候选」，是否入选由后续 verify + score 决定。

import "../config"; // 副作用导入：加载 .env.local（GITHUB_TOKEN 等）

export interface RssSource {
  name: string;
  url: string;
  /** 官方博客/公告视为一手材料 */
  firstHand?: boolean;
  /**
   * 源权威度权重，乘在影响力上，默认 1。
   *
   * RSS 源没有 points / stars 这类组内信号，归一化后所有条目都拿 50 分，
   * 于是「个人博客的一条工具发布」和「官方模型发布」同权 —— 实测
   * 「Yonkers Rises」这种只有标题的随笔能进头条。个人博客给低于 1 的权重，
   * 让它在分数上与机构来源拉开差距。
   */
  authority?: number;
  /**
   * 只取 feed 的前 N 条，默认全取。
   *
   * 社区类源的日更量远大于媒体，全收进来会把 maxCandidates 挤满、
   * 把新闻类候选挤出榜单，必须截断。
   */
  maxItems?: number;
  /**
   * 覆盖回看窗口（小时）。
   *
   * 默认走 lookbackHours（30h），firstHand 走 firstHandLookbackHours（96h）。
   * 周更的通讯（Interconnects 一周 1–2 篇）在 30h 窗口里几乎恒为 0 条，
   * 需要单独放宽；放宽进来的条目 age 大，由头条的 24h 闸门自己挡。
   */
  lookbackHours?: number;
  /**
   * 覆盖默认 UA。
   *
   * Reddit 对未声明身份的客户端直接 403，它要求 UA 里带平台与联系方式，
   * 形如 `web:horizons.tools:v0.1 (by /u/xxx)`。沿用通用机器人 UA 反而更容易被拦。
   */
  userAgent?: string;
  /**
   * 跳过 `isAiRelevant` 逐条过滤。
   *
   * 只给「取数时已经按 AI 分类」的源用：Product Hunt 的 AI 频道、r/LocalLLaMA
   * 本来就不会混进非 AI 内容，而它们的标题往往只有产品名或模型名，
   * 逐条猜相关性只会整批误杀 —— 12-09 实测 producthunt-ai 50 条被判 AI 相关 0 条，
   * 「一人生意」栏因此连续 10 期空着。
   */
  skipRelevance?: boolean;
}

export const dailyConfig = {
  /** 时区固定为北京时间，日报按这个时区的「今天」归档 */
  timezone: "Asia/Shanghai",
  /** 回看窗口：覆盖前一晚，避免 08:00 跑任务时漏掉欧美白天发布的内容 */
  lookbackHours: 30,
  /**
   * 官方博客（firstHand）用更宽的窗口。
   *
   * 30 小时窗口对媒体够用，对厂商官网远远不够：12-07 实测 openai-blog 抓回
   * 1447 条、30 小时内 0 条新文章，deepmind/google-research/huggingface 同样为 0。
   * 模型发布这种事一周才两三次，卡 30 小时等于把最重要的信源整批丢掉。
   *
   * 放宽到 96 小时（4 天）后，官方博客「这周发了什么」能稳定进入候选池；
   * 已发过的内容由 build 的 repeat 机制挡掉，不会重复登榜。
   */
  firstHandLookbackHours: 96,
  /** 单期最多保留候选条数，防止免费接口被过度使用 */
  maxCandidates: 500,

  hackernews: {
    /**
     * 只按分数拉窗口内全部候选，再本地做 AI 相关性过滤。
     *
     * 阈值从 25 降到 15：30 小时窗口里 25 分以上的帖子太少，AI 相关的一只手数得过来。
     * 降下来换量，靠 normalize.isAiRelevant 挡噪音 —— 它已经处理过
     * 「agent 命中移民新闻」这类误判，比单纯提高分数阈值更可靠。
     */
    minPoints: 15,
    hitsPerPage: 100,
    maxPages: 3,
  },

  github: {
    /** 每个 topic 两次查询：活跃榜（最近在动）+ 新星榜（新建且涨得快） */
    topics: ["llm", "ai-agents", "mcp", "llm-inference", "ai-coding", "text-to-image"],
    active: { pushedWithinDays: 7, minStars: 200, perQuery: 8 },
    fresh: { createdWithinDays: 120, minStars: 80, perQuery: 8 },
    /** 采样历史保留次数（用于算 Star 增量） */
    keepSamples: 14,
  },

  /**
   * RSS 源：7 个不够。30 小时窗口里 7 个源只能出 100 条上下候选，
   * 头条要凑 10 条就得把门槛一路降到 45 分，等于拿质量换数量。
   * 扩到 21 个源之后候选翻倍，门槛才能回到 62 以上。
   *
   * 三个层次分工明确：
   * - 综合媒体：转述为主，需要第二来源或官方材料才算 verified
   * - 垂直媒体/通讯：信息密度高，但仍是转述
   * - 官方博客（firstHand）：一手材料，直接 verified
   */
  rss: [
    // 综合科技媒体
    { name: "theverge", url: "https://www.theverge.com/rss/index.xml" },
    { name: "arstechnica", url: "https://feeds.arstechnica.com/arstechnica/index" },
    { name: "bbc-tech", url: "https://feeds.bbci.co.uk/news/technology/rss.xml" },
    { name: "mit-tech-review", url: "https://www.technologyreview.com/topic/artificial-intelligence/feed" },
    { name: "techcrunch-ai", url: "https://techcrunch.com/category/artificial-intelligence/feed/" },
    { name: "venturebeat-ai", url: "https://venturebeat.com/category/ai/feed/" },
    { name: "the-decoder", url: "https://the-decoder.com/feed/" },

    // AI 垂直通讯：分析与访谈为主，单条信息量高于综合媒体
    // 个人博客降到 0.7：他的 AI 分析值得看，但 feed 里混着大量自制小工具
    { name: "simon-willison", url: "https://simonwillison.net/tags/llms.atom", authority: 0.7 },
    { name: "latent-space", url: "https://www.latent.space/feed", authority: 0.85 },
    // Nathan Lambert：模型发布的第一时间解读，开源生态的判断比媒体准。
    // 周更，30h 窗口里恒为 0 条，单独放宽到 96h。
    { name: "interconnects", url: "https://www.interconnects.ai/feed", authority: 0.9, lookbackHours: 96 },

    // 官方博客：一手材料
    { name: "openai-blog", url: "https://openai.com/news/rss.xml", firstHand: true },
    // 阿里 Qwen 是少数提供 RSS 的国产厂商（/research/rss），其他几家走 sources/official.ts
    { name: "qwen-blog", url: "https://qwen.ai/research/rss", firstHand: true },
    { name: "deepmind-blog", url: "https://deepmind.google/blog/rss.xml", firstHand: true },
    { name: "google-ai-blog", url: "https://blog.google/technology/ai/rss/", firstHand: true },
    { name: "google-research", url: "https://research.google/blog/rss/", firstHand: true },
    { name: "huggingface-blog", url: "https://huggingface.co/blog/feed.xml", firstHand: true },
    { name: "meta-engineering", url: "https://engineering.fb.com/feed/", firstHand: true },
    { name: "msr-blog", url: "https://www.microsoft.com/en-us/research/feed/", firstHand: true },
    { name: "aws-ml", url: "https://aws.amazon.com/blogs/machine-learning/feed/", firstHand: true },
    { name: "nvidia-blog", url: "https://blogs.nvidia.com/feed/", firstHand: true },

    // 中文源：国产模型与国内生态，英文源基本不覆盖。
    // 全是转述媒体，不设 firstHand；authority 与官方博客拉开——
    // InfoQ 技术社区信息密度高，IT之家快讯快但转述多（降权 + 截断）。
    { name: "qbitai", url: "https://www.qbitai.com/feed", authority: 0.85 },
    { name: "infoq-cn", url: "https://www.infoq.cn/feed", authority: 0.9 },
    { name: "leiphone", url: "https://www.leiphone.com/feed", authority: 0.85 },
    { name: "ithome", url: "https://www.ithome.com/rss/", authority: 0.8, maxItems: 40 },

    /*
     * 社区 / 首发榜。
     *
     * 这两个源的价值不在「权威」，而在「早」——r/LocalLLaMA 经常比媒体先
     * 半天出现一手实测，Product Hunt 是新产品首发处。
     * 但它们的日更量远大于媒体，且单条价值不稳定，
     * 所以统一用低权威度 + 截断，让它们补充而不主导排名。
     *
     * 不接 arXiv：论文是「方法出处」，不是「今天发生了什么」。它进头条突兀、
     * 进钱与机会更不对，在单独开「研究」区块之前先不收。
     *
     * Reddit 对未声明身份的客户端返回 403，按官方要求写清平台与联系方式；
     * 失败只记 note，不影响整轮。
     */
    {
      name: "reddit-localllama",
      url: "https://www.reddit.com/r/LocalLLaMA/.rss",
      authority: 0.75,
      maxItems: 60,
      userAgent: "web:horizons.tools:v0.1 (by /u/horizons_tools)",
    },
    /*
     * Product Hunt 是「一人生意」唯一的稳定供给：读者能抄的不是新闻，
     * 而是「最近有人发布了什么、卖多少钱」。它的标题永远不含 AI 关键词
     * （形如「产品名 — 一句话说明」），所以豁免相关性过滤，由
     * score.ts 的独立门槛（MONETIZE_FLOOR）决定去留。
     *
     * 窗口放宽到 96 小时：这个 feed 给的是「最近在涨的产品」而不是「今天上线的产品」
     * （实测 50 条里发布时间横跨 10 天，只有 2 条落在 30 小时内），
     * 而栏目讲的是「可抄的新品」，不必是当天发布。已发过的由 repeat 挡掉。
     */
    {
      name: "producthunt-ai",
      url: "https://www.producthunt.com/feed?category=artificial-intelligence",
      authority: 0.6,
      maxItems: 40,
      lookbackHours: 96,
      skipRelevance: true,
    },
  ] as RssSource[],
};

/**
 * 各模块的席位。
 *
 * headline = 10 是**固定**席位：读者打开日报，第一屏就该是「今天有 10 件事」，
 * 每条都是完整的六块深度分析（见 types.ts 的 ItemTier）。
 *
 * 为守住这个数量，`allocate()` 按「让步代价从小到大」跑六级补位阶梯：
 * 62 → 55 → 50（同源 3）→ 50（同源 4）→ 45 → 45 且不卡定性。
 * 证据关卡（rumor 不进、单一来源需足够权威）全程不放 —— 数量可以让步，
 * 可信度不行。
 *
 * pick = 1 也是固定席位，但数据不来自新闻流：它从工具榜里挑一个跑起来的成品站
 * （见 pick.ts），因此不参与 allocate 的事件池竞争。
 *
 * model（模型与论文）/ github（GitHub 飙升榜）由原来的「开源速递」一栏拆出来：
 * 前者是模型发布与论文（必须带参数量 / 跑分 / 上下文这类可核对的指标），
 * 后者是当天 Star 涨得最快的仓库（必须带 Star 总数与日增）。两类东西量级不同，
 * 混在一栏里读者点开前不知道会看到什么。
 *
 * 其余各栏是上限，凑不满只告警、不阻止发布。
 */
export const digestQuota = {
  headline: 10,
  model: 3,
  github: 5,
  money: 3,
  monetize: 3,
  pick: 1,
} as const;

/**
 * 关键词 → 模块粗分类，只用于打标签，不决定是否入选。
 *
 * 顺序有意义：`primaryCategory` 取第一个命中组。所以把「模型」排在首位，
 * 「发布」放到后面的 product_launch —— 一条「腾讯混元发布 3D 大模型」会先
 * 命中 model_release，而不是 product_launch。
 *
 * 中文词用子串匹配（见 normalize.matchKeywords），别用单个太泛的字；
 * 「模型」「大模型」这种成词，足够区分「发布模型」与「发布汽车/办公套件」。
 */
export const keywordGroups: Record<string, string[]> = {
  model_release: [
    "model", "llm", "release", "weights", "benchmark",
    "模型", "大模型", "基础模型", "开源模型", "权重",
  ],
  ai_agent: ["agent", "agents", "智能体", "多智能体", "mcp", "tool use", "workflow"],
  ai_coding: ["coding", "code assistant", "copilot", "ide", "programming", "编程", "代码"],
  product_launch: [
    "launch", "launched", "now available", "available", "beta",
    "上线", "开放", "发布", "推出", "开放申请",
  ],
  open_source: ["open source", "open-source", "github", "开源", "self-hosted", "mit license"],
  business: [
    "funding", "raises", "raised", "valuation", "acquisition", "acquire", "acquired",
    "pricing", "revenue", "ipo",
    "融资", "收购", "估值", "定价", "营收", "上市", "套现", "涨价", "降价",
    // 芯片/算力供应链的新闻（暂停出货、算力押注）属商业与市场动态，而非「模型发布」
    "chip", "chips", "gpu", "gpus", "芯片", "算力", "出货",
  ],
  // 生钱之道：个人可复制的新赚钱机会（AI 工具站、AI app 想法、副业、独立变现）。
  // 与 business（公司级融资/收购/估值/营收）分开 —— 这里收「读者能不能自己做」的信号词。
  monetize: [
    "变现", "赚钱", "副业", "被动收入", "独立开发", "独立开发者", "一人公司", "小而美",
    "side project", "side hustle", "indie hacker", "bootstrapped", "bootstrapping",
    // 注意：不要放 mrr / arr 这类短缩写 —— matchKeywords 是子串匹配，
    // 「arr」会误命中 carried / arrange 等普通词（实测 DWP 网络攻击新闻被判成生钱之道）。
    "monetize", "monetization", "profitable", "recurring revenue", "sold for",
    "launched on product hunt",
  ],
};

/** GitHub Token：匿名也能用，但限流严重；个人 PAT 免费且额度高得多 */
export function githubToken(): string | null {
  return process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? null;
}

/** 北京时间「今天」，YYYY-MM-DD */
export function todayInTimezone(timezone = dailyConfig.timezone): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(new Date());
}