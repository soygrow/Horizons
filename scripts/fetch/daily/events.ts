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

/** 专有名词 + 已知机构名，作为「说的是不是同一个东西」的硬约束 */
function entitiesOf(title: string): Set<string> {
  const out = new Set<string>();
  const words = title.split(/\s+/);
  words.forEach((word, i) => {
    const cleaned = word.replace(/[^A-Za-z0-9.+-]/g, "");
    // 句首单词不算专有名词，否则 "Show HN:" 会让所有 Show HN 互相匹配
    if (i > 0 && /^[A-Z][A-Za-z0-9.+-]{1,}$/.test(cleaned) && !STOP.has(cleaned.toLowerCase())) {
      out.add(cleaned.toLowerCase());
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
  return buckets.map((bucket, i) => ({
    id: `evt_${date.replace(/-/g, "")}_${pad(i + 1)}`,
    items: bucket.items,
    sourceCount: new Set(bucket.items.map((it) => it.source)).size,
    mergedByTitle: bucket.mergedByTitle,
  }));
}