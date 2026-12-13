/**
 * IndieMakerList 采集源：独立开发者产品档案库。
 *
 * 已知限制（实测 2026-12）：
 *  - `/categories/ai/` 是「AI 开发者」榜（299 位 maker + 少量产品卡），
 *    拿不到该分类下的全部 312 个产品；
 *  - `/products/` 是全量产品列表，一次 SSR 直出约 2900 张卡片，
 *    每张卡片带**名称、官网域名、简介**，但**没有分类字段**，
 *    `?category=ai` 之类的查询串会被忽略。
 *
 * 所以本源的取数是：抓全量卡片 → 用仓库既有的规则判定（aiRelevanceOf，纯本地、
 * 零成本）筛出 AI 相关的 → 取前 N 条。宁可多筛一遍也不要把几千条非 AI 产品
 * 灌进候选池：那里是人工审核队列，噪音会直接变成人工成本。
 *
 * 页面实测 1.7–1.9MB / 30–47 秒，所以超时给到 180 秒，且**只能跑在 Actions 上**
 * （Worker 的请求时限扛不住，也犯不上为它加一层异步）。
 */
import { aiRelevanceOf } from "../ai-relevance";
import {
  decodeEntities,
  getText,
  type ImportedTool,
  nameFromDomain,
  normalizeDomain,
} from "./imported";

const PRODUCTS_URL = "https://indiemakerlist.com/products/";

const CARD = /<article[\s\S]*?<\/article>/g;
const NAME = /<h3[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/;
const HOST = /<p class="truncate text-\[12px\] text-zinc-500">([^<]+)<\/p>/;
const DESC = /<p class="mt-2\.5 line-clamp-2[^"]*">([\s\S]*?)<\/p>/;

export async function fetchIndieMakerList(limit: number): Promise<ImportedTool[]> {
  const html = await getText(PRODUCTS_URL, { timeoutMs: 180_000, retries: 1 });
  if (!html) return [];

  const cards = html.match(CARD) ?? [];
  console.log(`[iml] 列表页 ${cards.length} 张产品卡`);

  const out: ImportedTool[] = [];
  const seen = new Set<string>();

  for (const card of cards) {
    if (out.length >= limit) break;
    const name = decodeEntities(NAME.exec(card)?.[1] ?? "");
    const host = decodeEntities(HOST.exec(card)?.[1] ?? "");
    const description = decodeEntities(DESC.exec(card)?.[1] ?? "");
    const domain = normalizeDomain(host);
    if (!domain || seen.has(domain)) continue;
    // 没有简介的卡片没法判 AI，也无助于人工审核，直接跳过
    if (!name && !description) continue;

    const relevance = aiRelevanceOf({
      name: name || nameFromDomain(domain),
      description,
      domain,
    });
    if (relevance.kind !== "hit") continue;

    seen.add(domain);
    out.push({
      name: (name || nameFromDomain(domain)).slice(0, 80),
      domain,
      description: description.slice(0, 200),
      sourceUrl: PRODUCTS_URL,
    });
  }

  console.log(`[iml] ${cards.length} 张卡片 → AI 命中 ${out.length} 条（上限 ${limit}）`);
  return out;
}
