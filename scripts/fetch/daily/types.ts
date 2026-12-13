// 每日情报：采集层数据结构
// 这一层只做「拿到什么」，不做判断；判断在 verify/score 阶段完成。

export type SourceName = "hackernews" | "github" | "rss";

/** 一条原始信息（帖子 / 仓库 / 文章），不是「事件」 */
export interface RawItem {
  /** `${source}:${sourceItemId}`，稳定可复现 */
  id: string;
  source: SourceName;
  sourceItemId: string;
  title: string;
  /** 规范化后的链接 */
  url: string;
  author: string | null;
  /** 原始发布时间，ISO；来源未给时为 null */
  publishedAt: string | null;
  fetchedAt: string;
  /** 首次被系统看到的时间（跨天去重索引提供），用于「首次发现」展示 */
  firstSeenAt: string | null;
  /** 是否在之前某天的采集里出现过（旧闻重发信号） */
  repeat: boolean;
  /** 粗分类，只用于后续分配模块，不作为入选依据 */
  category: string | null;
  /** 来源内信号：points / comments / stars / starDelta，跨源不可直接相加 */
  signals: Record<string, number>;
  /** 该源支持「官方一手材料」时为 true（仓库、官方博客等） */
  firstHand: boolean;
  /** 采集时命中的关键词，便于回溯为什么被捞上来 */
  matched: string[];
  /** 精简后的原始载荷，便于人工复核 */
  raw: Record<string, unknown>;
  /** 命中赞助/软广标志时为 true（保守判定，只有媒体源会命中），评分时降权 */
  promotional?: boolean;
}

export interface SourceReport {
  source: string;
  ok: boolean;
  items: number;
  /** 源内重复（同一仓库被多个查询命中） */
  duplicates: number;
  ms: number;
  error: string | null;
  note?: string;
}

export interface RawDigest {
  date: string;
  fetchedAt: string;
  windowHours: number;
  stats: {
    sources: number;
    okSources: number;
    candidates: number;
    unique: number;
    duplicates: number;
  };
  sources: SourceReport[];
  items: RawItem[];
}

/* ---------- 事件层：多条原始信息 → 一个事件 ---------- */

/** 合并后的一个「事件」，是打分和成稿的基本单位 */
export interface Event {
  /** evt_YYYYMMDD_nn，同一天内稳定 */
  id: string;
  /** 合并进本事件的原始条目，[0] 为主条目（信号最强的那个） */
  items: RawItem[];
  /** 去重后的来源类型数；转载不算独立来源 */
  sourceCount: number;
  /** true 表示是靠标题相似度合并的，属于「边界样本」，需要人工复核 */
  mergedByTitle: boolean;
}

/* ---------- 成稿层 ---------- */

/**
 * 证据分级（对应 docs/19 第三步「事实核验」：查一手来源、交叉验证、区分事实与推测）。
 *
 * 与旧版的区别：旧版只有 verified / pending / rumor 三档，且 pending（媒体转述）
 * 被直接丢弃 —— 结果头条天天 0 条。docs/19 的精神是「转述≠错误，标注清楚即可」，
 * 所以拆成四档；rumor 只在热度很高时少量放行（每期 ≤2 条）并标注「未验证」：
 *   verified     官方一手（官方博客 / 官方仓库 / 论文原文）
 *   corroborated ≥2 个独立来源交叉印证（不同媒体/域，无一手）
 *   reported     单一权威来源转述（综合媒体 / 垂直媒体 / 官方社交，authority 足够）
 *   rumor        未发布/未证实/预告/泄露，或仅来自低权威社区且无印证
 */
export type EvidenceLevel = "verified" | "corroborated" | "reported" | "rumor";
/**
 * 五个模块，顺序即读者动作：知道 → 拿来用 → 算账 → 生钱 → 看别人怎么做。
 *
 * action（立即行动）是历史栏目：2026-12 起换成 pick（今日推荐），
 * 保留这个 key 只为渲染旧期（旧期数据里存的是 action）。
 */
/**
 * 栏目键。
 *
 * tools 已拆成 model（模型与论文）+ github（GitHub 飙升榜）：原来一栏里混着
 * 「模型发布」「论文」「代码仓库」三类东西，读者点开前猜不到会看到什么，
 * 而且 Star 数这种可核实指标和「某篇论文准确率 +3%」根本不是一个量级。
 *
 * tools / action 是历史栏目：旧期 payload 里仍是这两个 key，页面要能渲染，
 * 所以留在类型里；新期不再产出（见 score.allocate、build.MODULE_NAME）。
 */
export type ModuleKey =
  | "headline"
  | "model"
  | "github"
  | "money"
  | "monetize"
  | "pick"
  | "tools"
  | "action";
/**
 * 一条情报的深浅：
 *   headline —— 完整六块深度分析（标题 / 详情 / 相关信息 / 为什么重要 / 来源 / 图片）
 *   brief    —— 结构化简洁版（标题 / 详情 / 为什么重要 / 来源，相关信息与图片可少）
 */
export type ItemTier = "headline" | "brief";

export interface DigestSource {
  type: "official" | "repo" | "community" | "media";
  /** 发布机构（GitHub · repo / Hacker News / 媒体名） */
  label: string;
  /** 原文标题，docs/19 要求一手来源注明「标题」 */
  title?: string;
  /** 原始发布时间，ISO；来源未给时为 null。docs/19 要求注明「发布时间」 */
  publishedAt?: string | null;
  url: string;
  verified: boolean;
}

export interface IntelImage {
  url: string;
  caption: string;
}

export interface IntelRelated {
  /** 历史进展 / 同类产品 / 竞争对手 / 技术生态 / 上下游 */
  relation: string;
  /** 独立的一句话内容总结，不是只给链接 */
  summary: string;
  label?: string;
  url?: string;
}

export interface IntelDetail {
  /** 事件背景：为什么会发生这件事 */
  background: string;
  /** 核心事件：具体发生了什么 */
  coreEvent: string;
  /** 关键变化：与之前相比有哪些不同 */
  keyChange: string;
  /** 关键数据：只写材料里出现的数字（参数 / 性能 / 规模 / 价格 / 时间） */
  keyData: string[];
}

export interface IntelWhy {
  /** 核心价值：这件事真正重要的地方 */
  coreValue: string;
  /** 行业影响：可能改变哪些技术、产品或市场格局 */
  industryImpact: string;
  /** 趋势判断：它反映了什么发展趋势 */
  trend: string;
  /** 机会洞察：可能出现哪些产品、商业或技术机会 */
  opportunity: string;
  /** 行动建议：开发者、创业者可以做什么 */
  action: string;
}

/**
 * 一条正式情报（六块结构，对应 docs/19）。
 *
 * 与旧版的区别：旧版每条只有 summary + why 两句模板话，这条是完整的深度分析。
 * sources / signals / score / heat 是代码从原始材料算出来的（可核实，不靠模型），
 * headline / detail / why / related 由 LLM 生成（见 analyze.ts）。
 */
export interface DigestItem {
  id: string;
  /** 单条状态：drafted=已生成可预览；discarded=已废弃（不发布）。发布后的状态由榜单体现 */
  status: "drafted" | "discarded";
  /** 整条情报的证据等级（官方一手 / 多源印证 / 单一来源 / 未证实），用于透明标注 */
  evidence: EvidenceLevel;
  tier: ItemTier;
  /** 中文情报标题：一句话说清发生了什么 + 核心价值 */
  headline: string;
  /** 原文标题，保留用于核对出处 */
  title: string;
  detail: IntelDetail;
  related: IntelRelated[];
  why: IntelWhy;
  sources: DigestSource[];
  images: IntelImage[];
  category: string;
  score: number;
  /** 1–5 */
  heat: number;
  firstSeenAt: string | null;
  signals: Record<string, number>;
  /**
   * 「样本数据」一行，仅今日推荐（pick.ts）写：
   * `2021 年 2 月上线，目前月访问 1.6 万，环比 +152.2%`。
   *
   * 卡片折叠态要能一眼看出这站多大、还长不长；signals 里是裸数字，
   * 拼成一句话的逻辑放在生成端，避免站点各处各拼一遍。
   */
  sample?: string;
  /** 抓取原文正文（去标签后的纯文本，截断存储），供后台核对；抓取失败时无此字段 */
  content?: string;
}

/**
 * 一期的话头：页面第一屏就是它，条目列表围绕它展开。
 */
export interface DailySummary {
  /** 2–3 句中文总结，讲清这一期的方向与量级 */
  lead: string;
  /** 3 条中文要点，各一句，指向下面的具体条目 */
  points: string[];
}

export interface Digest {
  date: string;
  generatedAt: string;
  stats: { candidates: number; merged: number; verified: number; published: number };
  /** 一期总结；早期 payload 没有这个字段，页面会现算一份 */
  brief?: DailySummary;
  modules: Array<{ key: ModuleKey; items: DigestItem[] }>;
  sourceHealth: SourceReport[];
}

/** GitHub Star 采样历史：只保留最近若干次，用于算增量而不是累计值 */
export interface StarSample {
  at: string;
  stars: number;
}

export type StarState = Record<string, StarSample[]>;
