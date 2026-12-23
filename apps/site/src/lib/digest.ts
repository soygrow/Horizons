/**
 * 每日情报：构建期读取 content/digest/*.json。
 *
 * 这些文件不是手写、也不入库 —— 唯一真源是 D1 的 digest_issues，
 * 每次 `pnpm data` 先跑 scripts/admin/hydrate-digest.ts 把它们物化出来，
 * 之后照旧静态生成（/daily 与 /daily/[date] 都是纯静态路径）。
 *
 * 每条情报是六块深度结构（标题 / 详情 / 相关信息 / 为什么重要 / 来源 / 图片），
 * 由 scripts/fetch/daily/analyze.ts 用 LLM 生成。旧期（迁到 D1 之前）是
 * summary + why 两句结构，这里在读入时统一规整成新结构。
 */

import { formatDate as formatYMD } from "./format";

/* ------------------------------- 类型 ------------------------------- */

export type EvidenceLevel = "verified" | "corroborated" | "reported" | "rumor";
/**
 * tools（开源速递）已拆成 model（模型与论文）+ github（GitHub 飙升榜）：
 * 一栏里混着模型发布、论文结论和代码仓库，读者点开前猜不到会看到什么，
 * 而且「论文跑分 +3%」和「仓库今天 +3k Star」根本不是一个量级的东西。
 *
 * action（立即行动）、tools 都是历史栏目：旧期数据里存的是它们，所以 key 保留，
 * 在 MODULE_META 里标 legacy，新期不再产出。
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
export type ItemTier = "headline" | "brief";

/**
 * 当前在用的栏目，按阅读顺序。
 *
 * 放在这里而不是 MODULE_META 旁边，是因为 deriveBrief 在模块初始化期
 * （`digests` 的计算）就会读它，晚于它的 const 会撞 TDZ。
 */
export const MODULE_ORDER: ModuleKey[] = [
  "headline",
  "model",
  "github",
  "money",
  "monetize",
  "pick",
];

export interface DigestSource {
  type: "official" | "repo" | "community" | "media";
  label: string;
  title?: string;
  publishedAt?: string | null;
  url: string;
  verified: boolean;
}

export interface IntelImage {
  url: string;
  caption: string;
}

export interface IntelRelated {
  relation: string;
  summary: string;
  label?: string;
  url?: string;
}

export interface IntelDetail {
  background: string;
  coreEvent: string;
  keyChange: string;
  keyData: string[];
}

export interface IntelWhy {
  coreValue: string;
  industryImpact: string;
  trend: string;
  opportunity: string;
  action: string;
}

export interface DigestItem {
  id: string;
  status?: "drafted" | "discarded";
  tier?: ItemTier;
  /** 中文情报标题（新结构） */
  headline?: string;
  /** 原文标题 */
  title: string;
  detail?: IntelDetail;
  related?: IntelRelated[];
  why?: IntelWhy | string;
  sources: DigestSource[];
  images?: IntelImage[];
  category: string;
  evidence?: EvidenceLevel;
  score: number;
  heat: number;
  firstSeenAt: string | null;
  signals: Record<string, number>;
  /** 「样本数据」一行，仅今日推荐用（见 sampleLine） */
  sample?: string;
  /** 旧结构字段，读入时规整进 detail/why 后删掉 */
  summary?: string;
  missing?: string;
}

export interface DailySummary {
  lead: string;
  points: string[];
}

export interface Digest {
  date: string;
  generatedAt: string;
  stats: { candidates: number; merged: number; verified: number; published: number };
  brief?: DailySummary;
  modules: Array<{ key: ModuleKey; items: DigestItem[] }>;
  sourceHealth: Array<{
    source: string;
    ok: boolean;
    items: number;
    duplicates: number;
    ms: number;
    note: string | null;
    error: string | null;
  }>;
}

/* --------------------------- 旧结构 → 新结构 --------------------------- */

function emptyDetail(): IntelDetail {
  return { background: "", coreEvent: "", keyChange: "", keyData: [] };
}
function emptyWhy(): IntelWhy {
  return { coreValue: "", industryImpact: "", trend: "", opportunity: "", action: "" };
}

/**
 * 旧 payload 的每条是 `summary`（发生了什么）+ `why`（所以呢）两句。
 * 迁到六块结构后，这两句对应 detail.coreEvent 与 why.coreValue，其余字段留空。
 * 这样旧期（2026-10-30 / 2026-11-03）不用重跑也能按新页面渲染。
 */
function normalizeItem(item: DigestItem): DigestItem {
  const next: DigestItem = { ...item };

  if (typeof next.why === "string") {
    const text = next.why;
    next.why = { ...emptyWhy(), coreValue: text };
  }
  if (next.summary) {
    next.detail = {
      background: "",
      coreEvent: next.summary,
      keyChange: "",
      keyData: [],
    };
    delete next.summary;
  }
  next.detail = next.detail ?? emptyDetail();
  next.why = next.why ?? emptyWhy();
  next.related = next.related ?? [];
  next.images = next.images ?? [];
  next.headline = next.headline || next.title;
  next.tier = next.tier ?? (next.category ? "brief" : "headline");
  return next;
}

const RAW = import.meta.glob<{ default: Digest }>("../../../../content/digest/*.json", {
  eager: true,
});

/** 取第一句，用于要点里的一句话 */
function firstSentence(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const m = clean.match(/^[^。！？]*[。！？]/);
  const first = (m ? m[0] : clean).replace(/[。！？]$/, "").trim();
  return first.length > max ? `${first.slice(0, max)}…` : first;
}

/** 旧期兜底的话头：与 scripts/fetch/daily/compose.ts 的 composeBrief 同口径 */
function deriveBrief(modules: Digest["modules"]): DailySummary {
  const ZH: Record<string, string> = {
    model_release: "模型发布",
    product_launch: "产品发布",
    open_source: "开源项目",
    ai_agent: "智能体",
    ai_coding: "AI 编程",
    business: "商业化",
    monetize: "一人生意",
    other: "其他",
  };
  const zh = (key: string) => ZH[key] ?? key;

  const all = modules.flatMap((m) => m.items).filter((i) => i.status !== "discarded");
  const countOf = (key: ModuleKey): number =>
    modules.find((m) => m.key === key)?.items.filter((i) => i.status !== "discarded").length ?? 0;

  const tally = new Map<string, number>();
  for (const item of all) tally.set(item.category, (tally.get(item.category) ?? 0) + 1);
  const topCats = [...tally.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([key, n]) => `${zh(key)} ${n} 条`);

  const first = modules.find((m) => m.key === "headline")?.items.find((i) => i.status !== "discarded") ?? all[0];
  const opener = first
    ? `今天最值得先看的是 ${first.sources[0]?.label ?? "一条官方消息"} 的 ${zh(first.category)}消息`
    : "";

  const model = countOf("model");
  const github = countOf("github");
  // 旧期没有 model/github，只有 tools —— 话头照旧期的说法写，不出现「0 条模型发布」
  const tools = countOf("tools");
  const money = countOf("money");
  const monetize = countOf("monetize");
  const pick = countOf("pick");
  const parts: string[] = [];
  if (topCats.length > 0) parts.push(`${topCats.join("、")}，是变动最集中的方向`);
  if (model > 0) parts.push(`${model} 条模型发布或论文结论`);
  if (github > 0) parts.push(`${github} 个今天 Star 涨得最快的仓库`);
  if (tools > 0) parts.push(`${tools} 个能直接 clone 的开源项目`);
  if (money > 0) parts.push(`${money} 条商业或定价变化`);
  if (monetize > 0) parts.push(`${monetize} 条可以复制的新赚钱机会`);
  if (pick > 0) parts.push("1 个值得拆开的工具站");

  const lead =
    (opener ? `${opener}。` : "") +
    `整期 ${all.length} 条：${parts.join("；")}。每条都有一手出处，点开链接就能核对。`;

  const points = MODULE_ORDER
    .flatMap((key) => modules.find((m) => m.key === key)?.items ?? [])
    .filter((i) => i.status !== "discarded")
    .slice(0, 3)
    .map((item) => {
      const where = item.sources[0]?.label
        ? `${zh(item.category)} · ${item.sources[0].label}`
        : zh(item.category);
      const why = item.why as IntelWhy;
      return `${where}：${firstSentence(why.coreValue || why.opportunity || item.headline || item.title)}`;
    });

  return { lead, points };
}

/** 只留未废弃的条目，规整成新结构，保证每条都带得动话头 */
export function publishedDigest(digest: Digest): Digest {
  const modules = digest.modules
    .map((m) => ({
      ...m,
      items: m.items.filter((i) => i.status !== "discarded").map(normalizeItem),
    }))
    .filter((m) => m.items.length > 0);
  const count = modules.reduce((n, m) => n + m.items.length, 0);
  const verified = modules.reduce(
    (n, m) => n + m.items.filter((i) => i.evidence !== "rumor").length,
    0,
  );
  return {
    ...digest,
    modules,
    stats: { ...digest.stats, published: count, verified },
    brief: digest.brief ?? deriveBrief(modules),
  };
}

/** 日期倒序：最新一期在最前 */
export const digests: Digest[] = Object.entries(RAW)
  .map(([, mod]) => mod.default ?? (mod as unknown as Digest))
  .filter((d) => Boolean(d?.date) && Array.isArray(d.modules))
  .sort((a, b) => b.date.localeCompare(a.date))
  .map(publishedDigest);

export const latestDigest: Digest | null = digests[0] ?? null;

export function digestByDate(date: string): Digest | null {
  return digests.find((d) => d.date === date) ?? null;
}

/**
 * 栏目定义：名称、顺序、席位、读者，以及「这一栏到底收什么」。
 *
 * 读者看到栏目名时，光看名字猜不出边界（旧「立即行动」就因为语义太泛，
 * 把一条诉讼新闻收了进去），所以栏目说明必须是页面的一部分，而不是只写在
 * 首页的说明里。这里是唯一真源：详情页栏目头、首页模块区、首页「每天推什么」
 * 都读它，改一处三处同步。
 *
 * cap 与 scripts/fetch/daily/config.ts 的 digestQuota 对齐：headline 与 pick
 * 是固定席位（供给不足时用较低门槛补位），其余是三栏上限（凑不满只告警）。
 *
 * action 是历史栏目，新期不再产出，仅为渲染旧期保留（旧数据里存的是 action）。
 */
export const MODULE_META: Record<
  ModuleKey,
  { no: string; name: string; cap: string; audience: string; desc: string; legacy?: boolean }
> = {
  headline: {
    no: "01",
    name: "今日头条",
    cap: "固定 10 条",
    audience: "只要一手资讯的人",
    desc: "今天真正变的事：模型发布、产品更新、政策与事故。只收点名了公司或模型的事件，教程、观点、版本号公告不进；每条都能点回原始出处。",
  },
  model: {
    no: "02",
    name: "模型与论文",
    cap: "最多 3 条",
    audience: "关心模型能力与评测的人",
    desc: "只收三类：新发布的大模型（开源/闭源权重、API 新模型）、arXiv 与顶会论文、算法或架构突破。芯片与工作站属产业新闻（在头条），商业落地案例属应用新闻（在头条），CLI 与开发工具属开源内容（在技术/开源）。每条要带一个可核对的数字；当天没有符合条件的，这一栏就不出。",
  },
  github: {
    no: "03",
    name: "技术/开源",
    cap: "最多 5 条",
    audience: "想低成本做出东西的人",
    desc: "今天 Star 涨得最快的仓库，每条带 Star 总数与当日增量。看的是增量而不是总量，仓库连续几天在榜是常态，不算旧闻。",
  },
  money: {
    no: "04",
    name: "资本动向",
    cap: "最多 3 条",
    audience: "关注 AI 商业化的人",
    desc: "钱在公司层面怎么流：融资收购、估值、定价与营收变化，以及芯片算力供应链。看成本结构和谁在付钱，不收个人副业。",
  },
  monetize: {
    no: "05",
    name: "一人生意",
    cap: "最多 3 条",
    audience: "想用 AI 赚钱的人",
    desc: "个人怎么靠 AI 赚钱：工具站、小产品、副业与独立开发。判断标准是「这件事我一个人能不能照着做一遍」，不收公司级融资收购。",
  },
  pick: {
    no: "06",
    name: "今日推荐",
    cap: "每天 1 个",
    audience: "想看别人怎么把工具做成生意的人",
    desc: "每天拆一个真正跑起来的工具站：优先独立开发者和小团队，不收大厂产品。写清它做什么、月流量与收入信号，再拆它做对了什么、我们能不能照着做一遍。",
  },
  tools: {
    // 旧期存档仍会渲染这一栏，名称与说明保持它当年的样子，不写成「已停用」
    no: "02",
    name: "开源速递",
    cap: "最多 5 条",
    audience: "想低成本做出东西的人",
    legacy: true,
    desc: "今天能直接 clone 下来跑的东西：代码仓库、可自部署的工具、开源实现。看的是 Star 增量而不是总量，仓库连续几天在榜是常态，不算旧闻。",
  },
  action: {
    // 旧期存档仍会渲染这一栏，所以名称与说明保持它当年的样子，不写成「已停用」
    no: "05",
    name: "立即行动",
    cap: "最多 2 条",
    audience: "想立刻动手试的人",
    legacy: true,
    desc: "今天就能动手的一步：做什么、大概花多久、怎么算做成。读完全文找不到读者能执行的动作，这条就不发。",
  },
};

/** 采集侧的分类键是英文的，页面一律显示中文 */
export const CATEGORY_LABEL: Record<string, string> = {
  model_release: "模型发布",
  product_launch: "产品发布",
  open_source: "开源项目",
  ai_agent: "智能体",
  ai_coding: "AI 编程",
  business: "商业",
  monetize: "一人生意",
  tool_pick: "工具站",
  other: "其他",
};

export function categoryLabel(key: string): string {
  return CATEGORY_LABEL[key] ?? key;
}

/** 日期统一 YYYY-MM-DD（与 lib/format 同口径，不再拼接星期） */
export function formatDate(date: string): string {
  return formatYMD(date);
}

/** ISO → 05:12（北京时间） */
export function formatTime(iso: string | null): string {
  if (!iso) return "--:--";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

export function compactNumber(n: number): string {
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)} 千`;
  return String(n);
}

/**
 * 条目上的关键量，只显示原始材料里真实存在的。
 *
 * Star 增速只有一种口径：starToday（今天 00:00 到现在涨了多少，见 store.ts 的
 * todayStarDelta）。以前这里优先显示 starPerDay，但它是「累计 Star ÷ 存活天数」，
 * 老仓库的「+139/日」其实是历史平均，和「今日 +1847」并排出现就是三种口径打架。
 * 没有昨日基线时写「新进榜」，不用别的字段顶替。
 *
 * 今日推荐（pick）显示月访问与环比：这是判断「是不是真的有人在用」的唯一硬指标。
 */
/**
 * 今日推荐卡片上的「样本数据」一行：`2021 年 2 月上线，目前月访问 1.6 万，环比 +152.2%`。
 *
 * 这一栏读者要判断的是「这生意多大、还长不长」，所以三个数得连成一句话看，
 * 拆成徽标 + 胶囊反而要在两处来回对数字。
 *
 * 优先读 pick.ts 写入的 sample；早几期的 payload 没有这个字段（线上是直接读 D1 的，
 * 不能指望重跑），就从 keyData 里把三块拼回去 —— 那三种写法是 pick.ts 自己产的，
 * 格式稳定（「上线：2021 年 2 月」「月访问 1.6 万」「环比 +152.2%」），拼出来一字不差。
 */
export function sampleLine(item: DigestItem): string {
  if (item.sample) return item.sample;
  const kd = item.detail?.keyData ?? [];
  const launched = kd.find((s) => s.startsWith("上线："))?.replace("上线：", "").trim();
  const visits = kd.find((s) => s.startsWith("月访问"));
  const mom = kd.find((s) => s.startsWith("环比"));
  const parts: string[] = [];
  if (launched) parts.push(`${launched}上线`);
  if (visits) parts.push(`目前${visits}`);
  if (mom) parts.push(mom);
  // 只有月访问一条时没有信息量（几乎每条都有），至少两个数才值得占一行
  return parts.length >= 2 ? parts.join("，") : "";
}

/**
 * 今日推荐的站点域名：标题里要露出「这个站到底在哪」，读者能一眼看到地址。
 *
 * 优先取 id（`pick:<domain>`，pick.ts 写死的格式，历史期也一致）；
 * 旧期没有可用 id 时退回 sources 的 label / url 主机名。
 */
export function pickDomain(item: DigestItem): string {
  if (item.id?.startsWith("pick:")) {
    const d = item.id.slice(5).trim();
    if (d) return d;
  }
  const src = item.sources?.find((s) => s.label && /\./.test(s.label));
  if (src?.label) return src.label;
  const url = item.sources?.[0]?.url;
  if (url) {
    try {
      return new URL(url).host.replace(/^www\./, "");
    } catch {
      /* 非法 url 忽略，退回空串 */
    }
  }
  return "";
}

export function signalText(item: DigestItem): string[] {
  const out: string[] = [];
  if (item.signals.points !== undefined) out.push(`HN ${item.signals.points} 分`);
  if (item.signals.comments !== undefined) out.push(`${item.signals.comments} 条评论`);
  if (item.signals.stars !== undefined) out.push(`${compactNumber(item.signals.stars)} Star`);
  if (item.signals.starToday !== undefined) {
    if (item.signals.starToday > 0) out.push(`今日 +${compactNumber(item.signals.starToday)}`);
  } else if (item.signals.starDelta !== undefined && item.signals.starDelta > 0) {
    // 旧期没有 starToday 字段，退回采样增量并写「近期」，不冒充今日
    out.push(`近期 +${compactNumber(item.signals.starDelta)}`);
  } else if (item.signals.stars !== undefined) {
    out.push("新进榜");
  }
  if (item.signals.visits !== undefined) out.push(`月访问 ${compactNumber(item.signals.visits)}`);
  if (item.signals.mom !== undefined && item.signals.mom !== 0) {
    out.push(`环比 ${item.signals.mom > 0 ? "+" : ""}${item.signals.mom.toFixed(0)}%`);
  }
  return out;
}

export function digestCounts(d: Digest): number {
  return d.modules.reduce((n, m) => n + m.items.length, 0);
}

/**
 * 期号：某年第几期，格式如「2026第001期」。
 * 每年从第 1 期重新起算，不跨年累计。
 */
export function issueLabel(date: string): string {
  const year = String(date).slice(0, 4);
  const ofYear = digests
    .filter((d) => d.date.slice(0, 4) === year)
    .sort((a, b) => a.date.localeCompare(b.date));
  const idx = ofYear.findIndex((d) => d.date === date);
  if (idx < 0) return "—";
  return `${year}第${String(idx + 1).padStart(3, "0")}期`;
}
