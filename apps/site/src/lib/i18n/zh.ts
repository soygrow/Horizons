/**
 * 详情页字典（对齐哥伦布站点分析页文案）。
 * zh 为基准全量；en 为同构 Partial，缺失 key 回落 zh（英文版最后补齐）。
 */
export const zh = {
  hero: {
    visitSite: "访问站点",
    favorite: "收藏",
    favorited: "已收藏",
    copyData: "复制数据",
    copied: "已复制",
    copyFailed: "复制失败，请重试",
    desktop: "桌面端",
    mobile: "移动端",
    screenshotPending: "截图待采集",
  },
  anchorNav: {
    performance: "产品表现",
    opportunity: "值不值得做",
    traffic: "流量情况",
    business: "这门生意",
    playbook: "怎么复制",
    ideas: "你能做什么",
  },
  sections: {
    performance: {
      no: "01",
      title: "产品表现",
      desc: "它现在有多大、增长多快。",
      snapshot: "数据快照",
      synced: "同步于",
      updated: "最后更新",
    },
    opportunity: {
      no: "02",
      title: "值不值得做",
      desc: "一眼判断：这个赛道现在还能不能进、值不值得入场。",
    },
    traffic: {
      no: "03",
      title: "流量情况",
      desc: "流量从哪来、用户从哪来、靠什么被搜到——它的流量故事。",
    },
    business: {
      no: "04",
      title: "这门生意",
      desc: "它怎么赚钱、怎么冷启动，哪些值得借鉴、哪些要避开。",
    },
    playbook: {
      no: "05",
      title: "怎么复制",
      desc: "你需要什么技术、多少成本、多少周期。",
    },
    ideas: {
      no: "06",
      title: "你能做什么",
      desc: "基于这个产品，你能直接开干的几个变体方向。",
    },
  },
  metrics: {
    monthlyVisits: "月访问量",
    monthlyVisitsGrowth: "环比增长",
    organicSearchVisits: "自然搜索量",
    directVisits: "直接访问量",
    referralVisits: "引荐流量",
    socialVisits: "社交媒体流量",
    monthlyPageviews: "月页面浏览量",
    avgVisitDuration: "平均访问时长",
    organicShare: "自然搜索占比",
    domainWeight: "域名权重",
    /** 01 第 6 格：DFS 域名权重下线后换成所属国家 */
    country: "所属国家",
    /**
     * 详情页展示用：产品上线时间。
     *
     * 不是 Wayback 首快照 —— 那是「第一次被存档」，通常晚于真实上线，会造成
     * 「9 月已有流量、页面写 10 月上线」的矛盾。口径见 lib/tool-fields 的
     * getLaunchedAt：流量月 / 注册月 / 首个可用快照，取时间线自洽的区间。
     */
    launchedAt: "上线时间",
    registeredAt: "域名注册",
    snapshot: "数据快照：{period}",
    lastSync: "最后同步：{time}",
    pending: "待接入",
  },
  performanceInsight: {
    highlightTag: "AI 解读",
    what: "是什么",
    pain: "解决什么痛点",
    can: "能干什么",
    trait: "特点",
    wedge: "切入点",
    wedgeSub: "解决什么",
    model: "商业模式与卖点",
    modelSub: "怎么赚钱",
    moat: "业务数据匹配度",
    moatSub: "护城河",
    trafficTruth: "流量结构真相",
    trafficTruthSub: "用户从哪来",
    growthEdge: "增长势能与软肋",
    growthEdgeSub: "生死局",
    newPlayerEntry: "新玩家切入点",
    newPlayerEntrySub: "行动指南",
    pending: "分析生成中",
  },
  /**
   * aiInsight 词条：页面已无渲染位（01 板块瘦身时删掉了「AI 解读」整块）。
   * 数据仍在 JSON 里、由 site-markdown 输出给 AI 爬虫，词条留着方便后台/未来复用；
   * 判断类结论请用上面的 performanceInsight 词条，两者不要再同屏出现。
   */
  aiInsight: {
    label: "AI 解读",
    analyzedAt: "分析于 {time}",
    confidence: "置信度 {value}%",
    question: "这门生意在解决什么痛点？",
    before: "以前怎么做",
    now: "现在怎么做",
    comparison: "相比之下",
    audiences: "帮的是谁",
    hooks: "靠什么打动人",
    willingness: "付费意愿",
    willingnessLow: "低",
    willingnessMid: "中等",
    willingnessHigh: "高",
    growthDriver: "增长是怎么起来的",
    acquisition: "它是怎么获客的",
    moat: "护城河在哪",
    monetization: "怎么收费",
  },

  /** 各模块的 AI 补充分析（moduleInsights） */
  moduleInsight: {
    label: "AI 补充",
    analysis: "分析",
    soWhat: "所以呢",
    performance: "产品表现",
    growth: "增长",
    keywords: "关键词与搜索",
    competition: "竞争格局",
  },
  trafficDecrypt: {
    overview: "流量总览",
    insight: "数据洞察",
    takeaway: "创业启发",
  },
  traffic: {
    trend: "流量趋势",
    monthsRange: "近 {count} 个月",
    totalSeries: "总访问量",
    organicSeries: "自然搜索",
    noHistory: "暂无历史数据",
    sources: "渠道结构",
    countries: "主要国家",
    searchRanks: "搜索与排名",
    rankDistribution: "关键词排名分布",
    engagement: "互动指标",
    bounceRate: "跳出率",
    pagesPerVisit: "页均访问",
    timeOnSite: "停留时长",
    noRecord: "—",
    ranks: "排名",
    globalRank: "全球排名",
    countryRank: "国内排名",
    /** 行业（Similarweb 类目）内排名；低流量站常为空，格子保留显示 — */
    categoryRank: "行业排名",
    rankN: "第 {n} 名",

    /* ---- AI 引荐（10 渠道里的 gen-ai 单独展开） ---- */
    aiReferral: "AI 引荐",
    aiShare: "AI 平台引荐占比",
    aiVisits: "推算访问量",
    aiProviderDistribution: "平台分布",
    aiProviderHint: "Similarweb 对小站通常不返回分平台占比，这里显示 — 表示未采到，不是 0",

    /* ---- 搜索表现（SERP 采样） ---- */
    serpTitle: "关键词排名（采样）",
    serpPosition: "排名",
    serpNotRanked: "未进前 20",
    serpSampleHint: "基于 {count} 个采样词",
    serpSampledAt: "采样于 {date}",
    top10: "TOP 10",
    top20: "TOP 20",

    /* ---- 上线时间可信度 ---- */
    launchConfidence: "可信度 {level}",
    /** 关键词区标题右侧：已采到的关键词总数 */
    keywordTotal: "共 {count} 个关键词",
    channels: {
      direct: "直接访问",
      organicSearch: "自然搜索",
      referral: "外链引荐",
      displayAds: "展示广告",
      organicSocial: "自然社交",
      email: "邮件",
      affiliates: "联盟推广",
      paidSearch: "付费搜索",
      aiAssistants: "AI 助手",
      paidSocial: "付费社交",
    },
  },
  backlinks: {
    title: "外链",
    total: "外链总数",
    refDomains: "引荐域名",
    dofollowShare: "{percent}% dofollow",
    detail: "外链明细",
    tableSource: "来源页",
    tableDr: "DR",
    tableAnchor: "锚文本",
  },
  keywords: {
    title: "头部关键词",
    term: "关键词",
    volume: "搜索量",
    cpc: "CPC",
    traffic: "流量",
  },
  monetization: {
    tagsTitle: "标签",
    teardown: "站点拆解",
    techCard: "技术与商业化",
    seoCard: "SEO 与链接",
    techStack: "技术栈",
    analytics: "分析工具",
    pricingClues: "定价线索",
    wordCount: "正文字数",
    pageLang: "页面语言",
    internalLinks: "内链数",
    outboundLinks: "出站链接数",
    images: "图片数",
    imagesMissingAlt: "缺 alt 图片",
    structuredData: "结构化数据",
    outboundDomains: "出站域名",
    expandMore: "展开剩余 {count} 个",
    collapse: "收起",
    pageDetail: "页面结构与链接明细",
    pageDetailDesc: "标题、Meta、H1–H3、内链与出站链接",
    pageStructure: "页面结构",
    pageTitle: "页面标题",
    metaDescription: "Meta 描述",
    canonical: "Canonical",
    robotsDirective: "收录指令",
    internalLinkDetail: "内链明细",
    outboundLinkDetail: "出站链接明细",
  },
  observations: {
    cardTitle: "做法与疑点",
    practices: "值得关注的做法",
    concerns: "疑点",
    competitors: "竞品",
  },
  // 创业机会雷达（差异化模块）
  opportunity: {
    /** 04 顶部「站点标签卡」：原在 Hero，占了首屏 300px 且与下方板块重复，挪到这里 */
    tagCard: "站点标签卡",
    tagCardDesc: "变现、获客与成熟度的定性标签。具体数字见上方「流量情况」，打法见下方「增长复盘」。",
    scoreLabel: "机会评分",
    scoreOf: "/ 100",
    verdicts: { "值得入场": "值得入场", "谨慎": "谨慎", "别碰": "别碰" },
    entryAngle: "唯一机会",
    dimensions: "分项拆解",
    dimensionsHint: "5 个维度均为机会分，分数越高越值得入场",
    monetization: "变现蓝图",
    model: "商业模式",
    tiers: "定价阶梯",
    /** 官网抓到的官方价格档位（事实数据），与上面的 LLM「定价阶梯」解读区分 */
    pricePlans: "官方价格",
    /**
     * 收入信号：这个站有没有在收钱、量级多少、近 3 个月往哪走。
     * 与收入榜同一口径、同一文案 —— 两处叫法不同会让读者以为是两个指标。
     * 早期叫「收款信号」，已并入这里；「收款方式」是另一回事，指收入榜里的
     * 那一列（服务商 / 结账形态），两处不要混为一谈。
     */
    payment: "收入信号",
    /** 收入榜详情页专用：那一页 02 区已有信号曲线，这一格只留官网可验证的收款线索 */
    paymentFacts: "收款线索",
    pricingAdvice: "起步定价建议",
    growth: "增长复盘",
    coldStart: "冷启动路径",
    channels: "有效渠道",
    copyable: "值得借鉴",
    avoid: "要避开的坑",
    build: "启动蓝图",
    techStack: "技术栈",
    thirdParty: "依赖的 API / 模型",
    mvpScope: "MVP 范围",
    devTime: "开发周期",
    monthlyCost: "月成本",
    sparks: "灵感点子",
    sparksDesc: "基于这个产品，你能直接开干的几个变体",
    angle: "切入点",
    why: "为什么有机会",
  },
  // 数据模块
  evidence: {
    trend: "搜索流量估算趋势",
    monthsRange: "近 {count} 个月",
    backlinks: "反链汇总",
    keywords: "排名关键词",
    relatedKeywords: "相关关键词",
    rankDistribution: "关键词排名分布",
    pageAudit: "页面结构",
  },
  // 各模块右侧分析
  analysis: {
    pending: "待获取",
    awaitingAI: "待生成（AI 解读）",
    noData: "数据源未收录该站",
    performance: "产品表现分析",
    growth: "增长分析",
    keywords: "需求分析",
    competition: "竞争分析",
    opportunity: "一句话结论",
    soWhat: "这对你意味着什么",
    ideaSource: "灵感来源",
  },
  github: {
    list: {
      title: "GitHub 榜",
      subtitle: "给想做产品却没想法的人：这些开源项目能被做成什么、怎么做、能带来什么效果。",
      repoCount: "收录 {n} 个开源 AI 项目",
      searchPlaceholder: "搜索项目 / 描述 / owner",
      sortScore: "按综合得分",
      sortStars: "按星标",
      sort7d: "近 7 天增速",
      sort30d: "近 30 天增速",
      filterLang: "语言",
      filterCat: "用途",
      filterLicense: "可商用",
      all: "全部",
      licenseYes: "可商用",
      results: "显示 {n} 项，共 {total} 项 / {pages} 页",
      empty: "没有符合条件的项目",
    },
    cols: {
      rank: "#",
      repo: "项目",
      score: "综合得分",
      updated: "最后提交",
      desc: "简介",
      trend: "星标趋势",
      cat: "用途",
      stars: "星标",
      growth: "周均增速",
      lang: "语言",
      license: "许可",
    },
    detail: {
      back: "返回 GitHub 榜",
      updated: "数据同步于",
      viewOnGithub: "在 GitHub 查看",
      stars: "Stars",
      forks: "Forks",
      openIssues: "Open Issues",
      contributors: "贡献者",
      pushedAt: "最近提交",
      createdAt: "创建于",
      profile: { no: "01", title: "项目画像", desc: "它是什么、解决什么、技术亮点。" },
      what: "它是什么",
      activity: {
        no: "02",
        title: "热度与活跃",
        desc: "Stars 增长与社区活跃度，数据来自 GitHub 官方。",
        starTrend: "Star 趋势（近 30 天）",
        noHistory: "趋势待积累（每日采集后更新）",
        commitActivity: "近 52 周提交活跃",
        licenseHint: "许可证",
      },
      useCases: {
        no: "03",
        title: "能用来创业什么",
        desc: "基于这个项目，你能直接开干的几个方向。",
        how: "怎么落地",
      },
      risks: { no: "04", title: "风险与门槛", desc: "商业化约束与入场风险。" },
      focus: { no: "05", title: "聚焦机会", desc: "一个更具体、可落地的切入点。" },
      blueprint: {
        no: "06",
        title: "上手蓝图",
        desc: "你需要什么技术、多少成本、多少周期。",
        techStack: "技术栈",
        thirdParty: "依赖第三方",
        mvp: "MVP 范围",
        devTime: "开发周期",
        cost: "预估月成本",
      },
      ideas: { no: "07", title: "灵感触发", desc: "换场景 / 换人群 / 换商业模式的变体方向。", angle: "角度" },
    },
    license: { permissive: "可商用", copyleft: "注意约束" },
    pending: "待生成（AI 解读）",
  },
} as const;

/** 拓宽字面量为 string，便于 en 局部覆盖 */
type Widen<T> = T extends string
  ? string
  : { [K in keyof T]: Widen<T[K]> };
export type Dict = Widen<typeof zh>;

/** 二层 Partial（en 只需覆盖到分组级） */
export type DictPartial = {
  [K in keyof Dict]?: Dict[K] extends string ? string : Partial<Dict[K]>;
};
