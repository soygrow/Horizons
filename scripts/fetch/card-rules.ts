/**
 * 整卡完整性校验：写库前判断「这块内容到底能不能上页面」。
 *
 * 背景（线上真实事故）：
 *   · quickcreator.io 的「流量总览」面板整块空白 —— `trafficDecrypt` 存的是
 *     `{overview:"", sections:[]}`，写库时只判了 `if (insight.trafficDecrypt)`，
 *     空骨架也照写，前端又只判 `td ?`，于是一个只有标题的空卡片就这么上了线。
 *   · zush.ai / mokker.ai / zanfia.com 的 overview 有字、sections 是空数组 ——
 *     三段分析全丢，页面少三块内容，比空卡片更难发现。
 *   · browserless.io 整张卡没有任何 AI 字段（未富化）就发布上线了。
 *
 * 一句话：**「模型返回了这个字段」不等于「这个字段有内容」**，必须按结构校验。
 */

export interface TrafficDecryptLike {
  overview?: string;
  sections?: Array<{ title?: string; insight?: string; takeaway?: string; highlights?: string[] }>;
}

export interface AiInsightLike {
  question?: string;
  intro?: string;
  before?: string;
  now?: string;
}

/** 流量总览至少要有这么多字才算「有结论」；低于 40 字基本是「未采集到」的敷衍 */
const OVERVIEW_MIN = 40;

/**
 * 校验 trafficDecrypt；返回 null 表示合格，否则返回可读的失败原因。
 *
 * 不吃「字段存在」这一套：overview 必须真的有字，sections 必须恰好 3 段，
 * 且每段的 title / insight / takeaway 都不能空 —— 页面上这三段是分开渲染的，
 * 少一段就少一块内容，用户看到的是「这里被吞了」。
 */
export function trafficDecryptProblem(td?: TrafficDecryptLike | null): string | null {
  if (!td) return "缺少 trafficDecrypt";
  const ov = String(td.overview ?? "").trim();
  const ovLen = [...ov].length;
  if (ovLen === 0) return "overview 为空";
  if (ovLen < OVERVIEW_MIN) return `overview 太短（${ovLen} 字）`;
  const secs = Array.isArray(td.sections) ? td.sections : [];
  if (secs.length !== 3) return `sections 只有 ${secs.length} 段（要求 3 段）`;
  for (const [i, s] of secs.entries()) {
    const missing = (["title", "insight", "takeaway"] as const).filter((k) => !String(s?.[k] ?? "").trim());
    if (missing.length) return `第 ${i + 1} 段缺 ${missing.join("/")}`;
  }
  return null;
}

/**
 * 校验 aiInsight。空 intro 的卡片在页面上是「AI 解读」标题下什么都没有，
 * 但 analyzedAt 已经被写成当前时间，后台看起来像「刚分析过」——必须拦住。
 */
export function aiInsightProblem(ai?: AiInsightLike | null): string | null {
  if (!ai) return "缺少 aiInsight";
  if (!String(ai.intro ?? "").trim()) return "aiInsight.intro 为空";
  if (!String(ai.question ?? "").trim()) return "aiInsight.question 为空";
  return null;
}

/**
 * 简介是不是占位符（「XX 官网」「XX 官方网站，月访问量 …」这类）。
 *
 * 这类文案是导入时的兜底：目录站没给 tagline 就写一句「XX 官网」。
 * 它**不是内容**，却在页面上占着简介的位置，还会被当成「已有简介」跳过重写 ——
 * jeanphilai.pro 和 adzooma.com 就是这么在线上挂了几个月的。
 */
export function isPlaceholderDesc(desc: string, name?: string, domain?: string): boolean {
  const d = String(desc ?? "").trim();
  if (!d) return true; // 空简介按占位处理：同样需要重写
  if (/^.{0,24}(官网|官方网站)[。.]?$/.test(d)) return true;
  if (/月访问量/.test(d) && /官网/.test(d)) return true;
  const n = String(name ?? "").trim().toLowerCase();
  const dom = String(domain ?? "").trim().toLowerCase();
  if (n && d.toLowerCase() === n) return true;
  if (dom && d.toLowerCase() === dom) return true;
  return false;
}
