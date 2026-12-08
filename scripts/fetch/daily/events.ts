// 事件合并：把「多条信息」收敛成「一个事件」。
// 原则：宁可漏合并，不可错合并。靠标题相似度合并的标 mergedByTitle，留给人工复核。

import { canonicalUrl, sourceSignalScore } from "./normalize";
import type { Event, RawItem } from "./types";

/** 英文停用词：不参与相似度计算，否则 "the / a / new" 会把不相关标题拉到一起 */
const STOP = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "are", "was", "were",
  "has", "have", "had", "not", "you", "your", "its", "it's", "can", "will", "now",
  "new", "how", "what", "why", "who", "when", "out", "over", "after", "before",
  "about", "than", "then", "them", "they", "there", "here", "but", "all", "any",
  "our", "their", "his", "her", "one", "two", "just", "more", "most", "some",
]);

/** 标题 → 词集合；中文用二元组，避免整句无法匹配 */
export function titleTokens(title: string): Set<string> {
  const lowered = title.toLowerCase();
  const tokens = new Set<string>();

  for (const word of lowered.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, " ").split(" ")) {
    if (word.length > 2 && !STOP.has(word)) tokens.add(word);
    else if (word.length === 2) tokens.add(word);
  }

  const cjk = lowered.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const run of cjk) {
    for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 合并判定不能用纯词集 Jaccard：实测「同事件不同写法」得分 0.38、
 * 「不同事件」得分 0.40–0.44，指标完全无法区分。标题改写度高，
 * 词面重叠本来就低，必须靠实体、版本号、动作词三项做闸门。
 */
const ACTIONS: Record<string, string> = {
  release: "release", releases: "release", released: "release", releasing: "release",
  launch: "release", launches: "release", launched: "release", ships: "release", shipped: "release",
  open: "release", opens: "release", "open-sourced": "release",
  price: "price", prices: "price", pricing: "price", cheaper: "price", expensive: "price",
  raise: "funding", raises: "funding", raised: "funding", funding: "funding",
  valuation: "funding", invests: "funding", investment: "funding",
  acquire: "acquire", acquires: "acquire", acquisition: "acquire", buys: "acquire",
  leak: "leak", leaks: "leak", leaked: "leak",
  outage: "incident", down: "incident", breach: "incident",
  benchmark: "bench", benchmarks: "bench", tops: "bench",
};

const KEY_ORGS = [
  "openai", "anthropic", "google", "deepmind", "meta", "microsoft", "nvidia", "apple",
  "amazon", "mistral", "deepseek", "qwen", "alibaba", "bytedance", "xai", "cohere",
  "perplexity", "hugging", "github", "copilot", "claude", "gemini", "gpt", "llama",
  "kimi", "glm", "grok", "sora", "midjourney", "stability", "langchain",
];

/**
 * 云平台 / 底座产品名：出现在标题里只说明「这件事跑在哪」，不说明「是谁的事」。
 *
 * AWS 博客同一天会发一组「XX 客户用 Bedrock 做了什么」的案例 + 一篇教程，
 * 它们必然共享 Amazon/Bedrock/AgentCore。如果把这些当专名，
 * 教程稿就会被当成「和客户案例说的是同一个对象」而合并进去，
 * 让案例凭空多一个来源、抬高分数上榜。
 */
const PLATFORM_NAMES = new Set([
  "bedrock", "agentcore", "sagemaker", "azure", "gcp", "aws", "vertex", "foundry",
  "databricks", "snowflake", "cloudflare", "vercel", "supabase", "firebase", "netlify",
  "kubernetes", "docker", "pytorch", "tensorflow", "transformers", "llamaindex",
  "huggingface", "ollama", "langgraph", "n8n", "zapier",
]);

/** 真正的「主体名」：不是巨头机构，也不是平台/底座 */
function isEntityName(entity: string): boolean {
  return !KEY_ORGS.includes(entity) && !PLATFORM_NAMES.has(entity);
}

/**
 * 中文机构/地点名 → 英文规范名。同一事件的中文转述与英文原文词面几乎无交集，
 * 只有把「英伟达」和「Nvidia」「以色列」和「Israel」映射到同一 key，
 * 跨语言的两条标题才能对上同一主体。KEY_ORGS 只认英文，这里补齐中文译名。
 */
const CN_ORG_MAP: Record<string, string> = {
  "英伟达": "nvidia", "谷歌": "google", "微软": "microsoft", "苹果": "apple",
  "亚马逊": "amazon", "特斯拉": "tesla", "脸书": "meta", "阿里巴巴": "alibaba",
  "阿里": "alibaba", "字节跳动": "bytedance", "字节": "bytedance", "腾讯": "tencent",
  "百度": "baidu", "华为": "huawei", "商汤": "sensetime", "小米": "xiaomi",
  "美团": "meituan", "蚂蚁": "ant", "openai": "openai", "anthropic": "anthropic",
};

/** 常见地点的中文译名 → 英文，作为地点锚点参与跨语言去重 */
const CN_PLACE_MAP: Record<string, string> = {
  "以色列": "israel", "美国": "us", "英国": "uk", "日本": "japan", "中国": "china",
  "韩国": "korea", "德国": "germany", "法国": "france", "印度": "india",
  "加拿大": "canada", "欧洲": "europe", "中东": "middle east",
};

function actionsOf(title: string): Set<string> {
  const out = new Set<string>();
  for (const word of title.toLowerCase().split(/[^a-z-]+/)) {
    const canon = ACTIONS[word];
    if (canon) out.add(canon);
  }
  return out;
}

/**
 * 全大写但不是「名字」的缩写。
 *
 * `entitiesOf` 只按「大写开头」判专名，`AI`/`API`/`GPU` 这些也会被收进来。
 * 于是「阿里巴巴推出 AI 视频生成模型 HappyWan」与「视频生成模型 MAGI-2 API 上线」
 * 共享一个 `ai` 锚点，词重叠又高，被当成同一件事合并 —— 两条不同的模型发布
 * 只剩一条。这类缩写不是「主体」，不能当锚点。
 */
const NOT_NAMES = new Set([
  "ai", "ml", "llm", "api", "gpu", "cpu", "hn", "ceo", "cto", "ipo", "us", "uk", "eu",
  "app", "apps", "sdk", "cli", "ui", "ux", "db", "os", "it", "we", "our",
]);

/** 专有名词 + 已知机构名，作为「说的是不是同一个东西」的硬约束 */
function entitiesOf(title: string): Set<string> {
  const out = new Set<string>();
  const words = title.split(/\s+/);
  words.forEach((word, i) => {
    const cleaned = word.replace(/[^A-Za-z0-9.+-]/g, "");
    const lower = cleaned.toLowerCase();
    // 句首单词不算专有名词，否则 "Show HN:" 会让所有 Show HN 互相匹配
    if (
      i > 0 &&
      /^[A-Z][A-Za-z0-9.+-]{1,}$/.test(cleaned) &&
      !STOP.has(lower) &&
      !NOT_NAMES.has(lower)
    ) {
      out.add(lower);
    }
  });
  const lower = title.toLowerCase();
  for (const org of KEY_ORGS) {
    if (new RegExp(`\\b${org}\\b`).test(lower)) out.add(org);
  }
  return out;
}

/** 机构/产品名：只要两边都点名了不同机构，就直接判定不是同一事件 */
function orgsOf(title: string): Set<string> {
  const lower = title.toLowerCase();
  const out = new Set<string>();
  for (const org of KEY_ORGS) {
    if (new RegExp(`\\b${org}\\b`).test(lower)) out.add(org);
  }
  return out;
}

function numbersOf(title: string): Set<string> {
  return new Set(title.match(/\d+(?:\.\d+)?/g) ?? []);
}

/** 归一化机构/地点：英文机构名 + 中文译名统一到同一 key，跨语言才能对上主体 */
function normalizedOrgs(title: string): Set<string> {
  const out = orgsOf(title);
  const lower = title.toLowerCase();
  for (const [cn, en] of Object.entries(CN_ORG_MAP)) {
    if (lower.includes(cn) || lower.includes(en)) out.add(en);
  }
  for (const [cn, en] of Object.entries(CN_PLACE_MAP)) {
    if (lower.includes(cn)) out.add(en);
  }
  return out;
}

/**
 * 数字归一化：把「20 万」「200k」「200,000」统一成 200000，
 * 让中英两条标题共享同一个「量级」锚点。年份这类普通数字原样保留。
 */
function normalizedNumbers(title: string): Set<number> {
  const out = new Set<number>();
  const lower = title.toLowerCase();
  // 带单位：20万 / 2000万 / 2亿 / 200k / 2m / 5b
  for (const m of lower.matchAll(/(\d+(?:\.\d+)?)\s*(万|亿|w|k|m|b)/g)) {
    const v = parseFloat(m[1]);
    const u = m[2];
    out.add(
      u === "万" || u === "w" ? v * 1e4
        : u === "亿" ? v * 1e8
        : u === "k" ? v * 1e3
        : u === "m" ? v * 1e6
        : v * 1e9,
    );
  }
  // 千分位：200,000
  for (const m of lower.matchAll(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g)) {
    out.add(parseFloat(m[0].replace(/,/g, "")));
  }
  // 普通数字（年份、版本、数量、以及「20 万」拆出的「20」）
  for (const m of title.matchAll(/\d+(?:\.\d+)?/g)) {
    const n = parseFloat(m[0]);
    if (!Number.isNaN(n)) out.add(n);
  }
  return out;
}

function overlapRatio(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / Math.min(a.size, b.size);
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const t of a) if (b.has(t)) return true;
  return false;
}

export function sameEvent(titleA: string, titleB: string): boolean {
  const wordsA = titleTokens(titleA);
  const wordsB = titleTokens(titleB);

  const actionsA = actionsOf(titleA);
  const actionsB = actionsOf(titleB);
  // 发布会 vs 定价 / 融资 vs 收购，是不同事件，不能并
  if (actionsA.size > 0 && actionsB.size > 0 && !intersects(actionsA, actionsB)) return false;

  // 「DeepSeek 发布 X」和「Qwen 发布 X」共享版本号但主体不同，必须先拦掉
  const orgsA = orgsOf(titleA);
  const orgsB = orgsOf(titleB);
  if (orgsA.size > 0 && orgsB.size > 0 && !intersects(orgsA, orgsB)) return false;

  const entitiesA = entitiesOf(titleA);
  const entitiesB = entitiesOf(titleB);
  if (entitiesA.size > 0 && entitiesB.size > 0 && !intersects(entitiesA, entitiesB)) return false;

  const numbersA = numbersOf(titleA);
  const numbersB = numbersOf(titleB);
  // GPT-5 与 GPT-6、1.0 与 2.0 是两件事
  if (numbersA.size > 0 && numbersB.size > 0 && !intersects(numbersA, numbersB)) return false;

  const ratio = overlapRatio(wordsA, wordsB);
  const hasEntityAnchor = intersects(entitiesA, entitiesB);
  if (hasEntityAnchor ? ratio >= 0.6 : ratio >= 0.85) return true;

  // 跨语言同事件：中文转述 vs 英文原文词面几乎无交集（「20 万 GPU」 vs 「200k GPUs」），
  // 但机构/地点归一化后一致、且共享一个「非年份」的大数字（≥1000 且不是 2000–2100 的年份），
  // 即可判定为同一事件。这个强锚点（主体 + 量级）假阳率很低，用于解决「英伟达 20 万 GPU」这类重复。
  const normOrgsA = normalizedOrgs(titleA);
  const normOrgsB = normalizedOrgs(titleB);
  if (normOrgsA.size > 0 && normOrgsB.size > 0 && intersects(normOrgsA, normOrgsB)) {
    const numsNormA = normalizedNumbers(titleA);
    const numsNormB = normalizedNumbers(titleB);
    for (const n of numsNormA) {
      if (numsNormB.has(n) && n >= 1000 && (n < 2000 || n > 2100)) return true;
    }
  }
  return false;
}

/** 合并中间态：一个事件桶，items[0] 为信号最强的主条目 */
interface Bucket {
  items: RawItem[];
  /** 靠标题相似度（而非同链接）并进来的，留给人工复核 */
  mergedByTitle: boolean;
}

export function mergeEvents(rawItems: RawItem[], date: string): Event[] {
  // 信号强的先入桶，作为「主条目」
  const sorted = [...rawItems].sort((a, b) => sourceSignalScore(b) - sourceSignalScore(a));
  const buckets: Bucket[] = [];

  for (const item of sorted) {
    let target: Bucket | undefined;

    for (const bucket of buckets) {
      const head = bucket.items[0];
      // 1) 同一链接：确定的同一条内容
      if (canonicalUrl(head.url) === canonicalUrl(item.url)) {
        target = bucket;
        break;
      }
      // 2) 仓库之间只认仓库名，不参与标题相似度
      if (item.source === "github" || head.source === "github") continue;
      // 3) 实体 + 版本 + 动作三重校验通过，才算同一事件；仍标记为边界样本
      if (sameEvent(head.title, item.title)) {
        target = bucket;
        target.mergedByTitle = true;
        break;
      }
    }

    if (target) target.items.push(item);
    else buckets.push({ items: [item], mergedByTitle: false });
  }

  const pad = (n: number) => String(n).padStart(2, "0");
  const events = buckets.map((bucket, i) => ({
    id: `evt_${date.replace(/-/g, "")}_${pad(i + 1)}`,
    items: bucket.items,
    sourceCount: new Set(bucket.items.map((it) => it.source)).size,
    mergedByTitle: bucket.mergedByTitle,
  }));

  // 二次收敛：上面的流式建桶只跟「桶头」比较，同一事件的不同写法一旦没跟桶头
  // 对上，就会各自成桶、在页面上重复占席。这里在结果之上再补一层合并 ——
  // 只增加合并、不拆散已有桶，所以事件数只减不增，不会回退现网能力。
  // 出问题时用 CLUSTER_CONVERGE=off 一行关掉。
  if (process.env.CLUSTER_CONVERGE === "off") return events;
  return convergeEvents(events);
}

/* ------------------------- 二次收敛：同事件补合 ------------------------- */

/**
 * 行业泛词：任何一天都大量出现，不能当作「同一件事」的证据。
 *
 * 这里刻意不用「文档频率」做判据。实测 12-06 那期 `crypt` 的 df 是 10，
 * 全期最高 —— 因为那件事报道最多；按 df 过滤会把最该合并的事件先滤掉，
 * 方向正好相反。固定黑名单不会随事件热度变化。
 */
const GENERIC_TOPICS = new Set([
  "model", "models", "agent", "agents", "data", "lab", "labs", "system", "systems",
  "platform", "tool", "tools", "service", "services", "product", "products",
  "feature", "features", "company", "companies", "team", "teams", "user", "users",
  "app", "apps", "code", "coding", "prompt", "prompts", "warning", "warns",
  "human", "humans", "open", "image", "images", "tech", "release", "releases",
  "update", "updates", "version", "versions", "capability", "capabilities",
  "benchmark", "benchmarks", "workflow", "solution", "solutions", "inference",
  "training", "researcher", "researchers", "developer", "developers", "startup",
  "startups", "scene", "role", "plan", "step", "week", "month", "year", "today",
  "report", "reports", "announce", "announces", "announced", "launch", "launches",
]);

/**
 * 高频道动词 / 程度词。它们在任何两句标题里都可能同时出现，
 * 当主题词用会让「共享两个词」这条通道形同虚设：
 * 「…models find a theoretical weakness」与「…new tests find」
 * 就靠一个 find 被判成同一件事。
 */
const FILLER = new Set([
  "find", "finds", "found", "say", "says", "said", "tell", "tells", "told",
  "show", "shows", "shown", "make", "makes", "made", "take", "takes", "took",
  "give", "gives", "get", "gets", "got", "come", "comes", "came", "goes", "went",
  "put", "sets", "keep", "keeps", "help", "helps", "need", "needs", "want", "wants",
  "use", "uses", "used", "using", "add", "adds", "added", "bring", "brings",
  "call", "calls", "called", "become", "becomes", "lead", "leads", "join", "joins",
  "start", "starts", "started", "begin", "begins", "work", "works", "working",
  "think", "thinks", "know", "knows", "look", "looks", "seem", "seems", "appear",
  "appears", "according", "could", "would", "should", "might", "must", "may",
  "also", "even", "still", "only", "very", "much", "many", "less", "least",
  "far", "yet", "ever", "never", "always", "often", "again", "back", "down",
  "away", "off", "here", "there", "where", "when", "while", "because",
]);

/** 同一主题的不同写法归一到同一 key，否则「encryption」与「cryptography」永远对不上 */
const TOPIC_ALIASES: Array<[RegExp, string]> = [
  [/^(encrypt|crypt)/, "crypt"],
  [/^(vulnerab|weakness|weaken)/, "vuln"],
];

/** 标题 → 主题词（已剔除泛词、已归一同义词） */
function topicsOf(title: string): Set<string> {
  const out = new Set<string>();
  for (const word of titleTokens(title)) {
    if (word.length < 4) continue;
    const canonical = TOPIC_ALIASES.find(([re]) => re.test(word))?.[1] ?? word;
    // 机构名已经通过 orgsOf 单独计数，不能再算一个主题词 ——
    // 否则「Google 允许退出 AI 训练」与「Google 公布搜索流量报告」会因为
    // 共享 google + search 两个词被判成同一件事。
    if (
      GENERIC_TOPICS.has(canonical) ||
      KEY_ORGS.includes(canonical) ||
      PLATFORM_NAMES.has(canonical) ||
      FILLER.has(canonical)
    ) {
      continue;
    }
    out.add(canonical);
  }
  return out;
}

function sharedTopicCount(a: string, b: string): number {
  const ta = topicsOf(a);
  const tb = topicsOf(b);
  let n = 0;
  for (const t of ta) if (tb.has(t)) n++;
  return n;
}

/**
 * 两边各有对方没有的「非机构专名」→ 说的不是同一个对象。
 *
 * 这是拦「CNX 与 Dwight 合作」与「Nasuni 博客」的关键：两条都提到 Amazon/Bedrock，
 * 机构锚点非空，但主角是两家不同公司。entity 里的机构名要排除，
 * 只比客户名 / 产品名 / 人名。
 */
function exclusiveNames(a: string, b: string): boolean {
  return onlyIn(a, b) && onlyIn(b, a);
}

/** a 里有没有 b 没有的主体名（单向） */
function onlyIn(a: string, b: string): boolean {
  const eb = entitiesOf(b);
  for (const e of entitiesOf(a)) {
    if (eb.has(e) || !isEntityName(e) || NOT_NAMES.has(e) || e.length <= 2) continue;
    return true;
  }
  return false;
}

/**
 * 二次收敛判据：先过现网三道硬闸（动作 / 机构 / 数字），再过专名互斥，
 * 最后要求「机构双锚点 + 主题词」。
 *
 * 单靠词面相似度不行：12-06 实测同事件的词重叠从 0.29 到 1.00 都有，
 * 而不同事件也能到 0.44。用「机构 + 主题词」两级锚点，才能把
 * 「OpenAI 与 Anthropic 联合披露加密漏洞」和「OpenAI 否认某人说法」分开。
 */
export function convergeLink(a: string, b: string): boolean {
  // 发布会 vs 起诉、融资 vs 收购：动作不相交就不是同一件事
  const actionsA = actionsOf(a);
  const actionsB = actionsOf(b);
  if (actionsA.size > 0 && actionsB.size > 0 && !intersects(actionsA, actionsB)) return false;

  // GPT-5 与 GPT-6、1.0 与 2.0 是两件事
  const numbersA = numbersOf(a);
  const numbersB = numbersOf(b);
  if (numbersA.size > 0 && numbersB.size > 0 && !intersects(numbersA, numbersB)) return false;

  if (exclusiveNames(a, b)) return false;

  const orgsA = orgsOf(a);
  const orgsB = orgsOf(b);
  let sharedOrgs = 0;
  for (const o of orgsA) if (orgsB.has(o)) sharedOrgs++;
  if (sharedOrgs === 0) return false;

  const sharedTopics = sharedTopicCount(a, b);

  // 两家以上机构共同出现，只要一个主题词就够（机构本身已是强锚点）
  if (sharedOrgs >= 2) return sharedTopics >= 1 && !exclusiveNames(a, b);

  /**
   * 只有一家机构 + 两个主题词，这是最弱的一条通道，必须单向也查独占名。
   * 否则「OpenAI 与 AWS 扩大合作」和「OpenAI 与 Salesforce 扩大合作」
   * 会因为共享 openai + expand + partnership 被判成同一件事。
   */
  return sharedTopics >= 2 && !onlyIn(a, b) && !onlyIn(b, a);
}

/**
 * 连通分量内的星型拆组。
 *
 * 泛教程稿（「Build an agent with Amazon Bedrock」）没有专名，能把两个不同客户的
 * 案例桥接成一个分量。有专名的成员按「互不互斥」分簇，无专名的成员并入
 * 主题词交集最多的那一簇 —— 既不拆散真正的同事件，也不让一篇教程把两件事粘住。
 */
function splitByNames(members: Array<{ ev: Event; title: string }>): Array<Array<{ ev: Event; title: string }>> {
  const hasNameOf = (title: string): boolean =>
    [...entitiesOf(title)].some((e) => isEntityName(e) && !NOT_NAMES.has(e));
  const clusters: Array<Array<{ ev: Event; title: string }>> = [];

  for (const member of members) {
    const hasName = hasNameOf(member.title);
    let placed = false;

    if (!hasName) {
      // 两边都没有专名：不存在「主体不是同一个」的问题，共享一个主题词就够。
      // 12-06 的加密事件就是这种 —— 六条标题全是「OpenAI 与 Anthropic …」，
      // 专名只有机构，光靠主题词 crypt 连起来。
      const nameless = clusters.find(
        (cluster) => cluster.every((x) => !hasNameOf(x.title)) && convergeLink(member.title, cluster[0].title),
      );
      if (nameless) {
        nameless.push(member);
        placed = true;
      }
    } else {
      for (const cluster of clusters) {
        if (!cluster.every((x) => !exclusiveNames(member.title, x.title))) continue;
        // 簇里有没有专名的成员：它只是个泛标题（教程 / 综述），不能因为「没有冲突」
        // 就把有专名的案例并进去 —— 也不该反过来被并进去。
        const nameless = cluster.filter((x) => !hasNameOf(x.title));
        if (nameless.length > 0) {
          const shared = Math.max(...nameless.map((x) => sharedTopicCount(member.title, x.title)));
          if (shared < 2) continue;
        }
        cluster.push(member);
        placed = true;
        break;
      }
    }

    if (!placed && !hasName) {
      /**
       * 剩下唯一的路：并入「有专名」的簇。这里要求共享两个主题词 ——
       * 只共享一个词的多半是同一天发的一组博客里的泛教程稿，并进客户案例会让它
       * 凭空多一个来源、抬高分数上榜（12-07/08 的 AWS 系列稿就是这样）。
       */
      let best = -1;
      let bestShared = 0;
      clusters.forEach((cluster, i) => {
        if (cluster.every((x) => !hasNameOf(x.title))) return;
        const shared = Math.max(0, ...cluster.map((x) => sharedTopicCount(member.title, x.title)));
        if (shared > bestShared) {
          bestShared = shared;
          best = i;
        }
      });
      if (best >= 0 && bestShared >= 2) {
        clusters[best].push(member);
        placed = true;
      }
    }

    if (!placed) clusters.push([member]);
  }
  return clusters;
}

export function convergeEvents(events: Event[]): Event[] {
  const n = events.length;
  if (n < 2) return events;

  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) {
      const next = parent[x];
      parent[x] = r;
      x = next;
    }
    return r;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  // 仓库不参与：Star 数能刷，仓库之间只认同名
  for (let i = 0; i < n; i++) {
    if (events[i].items[0].source === "github") continue;
    for (let j = i + 1; j < n; j++) {
      if (events[j].items[0].source === "github") continue;
      if (convergeLink(events[i].items[0].title, events[j].items[0].title)) union(i, j);
    }
  }

  const groups = new Map<number, Array<{ ev: Event; title: string }>>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = groups.get(root) ?? [];
    list.push({ ev: events[i], title: events[i].items[0].title });
    groups.set(root, list);
  }

  const out: Event[] = [];
  for (const members of groups.values()) {
    if (members.length === 1) {
      out.push(members[0].ev);
      continue;
    }
    for (const cluster of splitByNames(members)) {
      if (cluster.length === 1) {
        out.push(cluster[0].ev);
        continue;
      }
      const items = cluster
        .flatMap((m) => m.ev.items)
        .sort((a, b) => sourceSignalScore(b) - sourceSignalScore(a));
      out.push({
        id: cluster[0].ev.id,
        items,
        sourceCount: new Set(items.map((it) => it.source)).size,
        mergedByTitle: true,
      });
    }
  }
  return out;
}