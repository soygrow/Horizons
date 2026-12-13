/**
 * TrustMRR 采集源：接入 Stripe 真实收款的独立 AI 产品目录。
 *
 * 用法上的两个关键事实（实测 2026-12）：
 *  1. `/api/search` 是正规 JSON 接口，支持 `categories:["ai"]` 与分页，
 *     但**列表项里没有官网**（只有 slug），官网在详情页；
 *  2. 详情页有一个 `.md` 轻量版本（/startup/{slug}.md，约 12KB），
 *     里面 `- Website: [url](url)` 就是官网，比抓 HTML 便宜得多。
 *
 * 所以流程是：先按 MRR 降序翻列表拿到 N 条，再逐条抓 .md 补官网。
 * 拿不到官网的条目直接丢弃 —— 候选池的 item_key 是域名，没域名就没法落库，
 * 拿 slug 猜一个只会给审核页添噪音。
 *
 * 限流：接口 60 次/分钟（响应头 x-ratelimit-limit），md 页面并发 3 + 间隔，
 * 单次导入 300 条约 2–3 分钟。
 */
import { getText, postJson, type ImportedTool, normalizeDomain, sleep } from "./imported";

const API = "https://trustmrr.com/api/search";
const PAGE_SIZE = 100;
/** 兜底翻页上限：AI 分类当前约 5100 条 ≈ 51 页，留一成余量 */
const MAX_PAGES = 60;
/** 详情页并发：站方对突发很敏感，3 已经能跑满带宽 */
const DETAIL_CONCURRENCY = 3;

interface SearchRow {
  slug: string;
  name: string;
  description?: string;
  stealthMode?: boolean;
}

interface SearchPage {
  startups?: SearchRow[];
  pagination?: { total?: number; page?: number; pages?: number };
}

async function listStartups(limit: number): Promise<SearchRow[]> {
  const out: SearchRow[] = [];
  for (let page = 1; page <= MAX_PAGES && out.length < limit; page++) {
    // 末页只取还缺的条数：接口支持任意 limit，多拿的会被 slice 掉，
    // 但每条都要去抓详情页，白拿 95 条就是多 95 个请求
    const pageSize = Math.max(1, Math.min(PAGE_SIZE, limit - out.length));
    const data = await postJson<SearchPage>(API, {
      categories: ["ai"],
      limit: pageSize,
      sortBy: "mrr",
      page,
    });
    if (!data) {
      // 单页失败不整体放弃：已经拿到的条目仍然有价值
      console.warn(`[trustmrr] 第 ${page} 页失败，用已拿到的 ${out.length} 条继续`);
      break;
    }
    const rows = data.startups ?? [];
    if (rows.length === 0) break;
    out.push(...rows);
    const pages = data.pagination?.pages ?? page;
    console.log(
      `[trustmrr] 列表 ${page}/${pages}，累计 ${Math.min(out.length, limit)}/${limit}`,
    );
    if (page >= pages) break;
    await sleep(1100);
  }
  return out.slice(0, limit);
}

/** 从详情页 .md 里取官网；`- Website: [https://x.com/](https://x.com/)` */
function websiteOf(md: string): string | null {
  const m = /^- Website: \[([^\]]+)\]/m.exec(md);
  return m?.[1]?.trim() || null;
}

export async function fetchTrustMrr(limit: number): Promise<ImportedTool[]> {
  const rows = await listStartups(limit);
  if (rows.length === 0) return [];

  const out: ImportedTool[] = [];
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < rows.length) {
      const row = rows[cursor++];
      const md = await getText(`https://trustmrr.com/startup/${row.slug}.md`, {
        timeoutMs: 25_000,
        retries: 2,
      });
      if (!md) continue;
      const domain = normalizeDomain(websiteOf(md));
      if (!domain) continue;
      out.push({
        name: (row.name ?? row.slug).trim(),
        domain,
        description: (row.description ?? "").trim().slice(0, 200),
        sourceUrl: `https://trustmrr.com/startup/${row.slug}`,
      });
      await sleep(250);
    }
  }

  await Promise.all(Array.from({ length: DETAIL_CONCURRENCY }, () => worker()));
  console.log(`[trustmrr] ${rows.length} 条候选 → ${out.length} 条拿到官网`);
  return out;
}
