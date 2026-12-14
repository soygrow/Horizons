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
 * 限流：/api/search 的 60 次/分钟（响应头 x-ratelimit-limit）只是应用层配额，
 * 和 md 页面不是一套 —— md 走 CDN，阈值低得多、按 IP 计、命中有冷却期，
 * 且不返回可读的配额头。实测（2026-12）：
 *
 *   · 列表 1 req/s 串行 → 稳定通过；
 *   · 详情 3 并发 + sleep 250ms（等效 5–8 req/s、瞬时并发 3）→ 第一条起全 429，
 *     300 次请求全打在一个冷却窗口里，一条都没拿到。
 *
 * 所以详情页按「与列表同速」跑：串行 1 req/s + 抖动，单轮上限 120 条（≈2 分钟）。
 */
import {
  getText,
  postJson,
  RateLimitError,
  type ImportedTool,
  normalizeDomain,
  sleep,
} from "./imported";

const API = "https://trustmrr.com/api/search";
const PAGE_SIZE = 100;
/** 兜底翻页上限：AI 分类当前约 5100 条 ≈ 51 页，留一成余量 */
const MAX_PAGES = 60;
/**
 * 详情页节奏：1 req/s，串行。
 *
 * 并发在这里没有收益（桶就 1 req/s 宽），只会把瞬时突发放大成桶的三倍，
 * 正是 429 的直接原因。抖动是为了不呈现「精确 1000ms」的机器节奏。
 */
const DETAIL_GAP_MS = 1000;
const DETAIL_JITTER_MS = 200;
/**
 * 单轮详情上限：120 条 ≈ 2 分钟。
 *
 * 300 条详情页 + 300 条 triage + 60 条流量预购买，30 分钟的 workflow 会被顶满，
 * 而时间压力会反过来逼人提速 —— 提速就是 429。留预算给后面的阶段。
 */
const DETAIL_RUN_LIMIT = 120;
/** 连续这么多次被限流，就认定出口 IP 在惩罚期，整轮中止（不再空转） */
const MAX_429_STREAK = 2;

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
  /*
   * 列表只翻够详情阶段要用的条数：单轮只抓 DETAIL_RUN_LIMIT 条，
   * 却按 limit 翻满页的话，多翻的每页都是白给站方的请求 ——
   * 限流期里这类浪费最不划算。
   */
  const want = Math.min(limit, DETAIL_RUN_LIMIT);
  const rows = await listStartups(want);
  if (rows.length === 0) return [];
  if (limit > want) {
    console.log(
      `[trustmrr] 详情页单轮上限 ${DETAIL_RUN_LIMIT} 条（本次请求 ${limit}），本轮只处理前 ${want} 条`,
    );
  }

  const out: ImportedTool[] = [];
  /** 全局冷却截止时间：只要有一条被限流，整条流水线一起等，不各等各的 */
  let blockedUntil = 0;
  let streak = 0;

  for (const row of rows) {
    const url = `https://trustmrr.com/startup/${row.slug}.md`;
    let md: string | null = null;

    /*
     * 同一条最多试探 MAX_429_STREAK 次：
     * 第一次 429 → 暂停后重试（可能只是这一瞬间撞上了桶）；
     * 第二次还是 429 → 不是速度问题，是 IP 进了惩罚期，继续打只会更长。
     */
    for (let attempt = 0; attempt < MAX_429_STREAK; attempt++) {
      const pause = blockedUntil - Date.now();
      if (pause > 0) await sleep(pause);
      try {
        md = await getText(url, { timeoutMs: 25_000, retries: 2, throwOn429: true });
        streak = 0;
        break;
      } catch (e) {
        if (!(e instanceof RateLimitError)) throw e;
        streak++;
        // 冷却时间从限流那一刻算起：Retry-After 是相对值，不是「再等一等」的提示
        blockedUntil = Date.now() + e.waitMs;
        if (streak >= MAX_429_STREAK) {
          console.warn(
            `::warning::[trustmrr] 连续 ${streak} 次被限流（最近一条 ${row.slug}），` +
              `判定出口 IP 处于限流期，本轮中止；已拿到 ${out.length}/${rows.length} 条官网，` +
              `建议 ${Math.round(e.waitMs / 1000)}s 后再跑`,
          );
          console.log(`[trustmrr] ${rows.length} 条候选 → ${out.length} 条拿到官网（限流中止）`);
          return out;
        }
        console.warn(
          `[trustmrr] ${row.slug} 被限流，全局暂停 ${Math.round(e.waitMs / 1000)}s 后重试该条`,
        );
      }
    }

    if (!md) continue;
    const domain = normalizeDomain(websiteOf(md));
    if (!domain) continue;
    out.push({
      name: (row.name ?? row.slug).trim(),
      domain,
      description: (row.description ?? "").trim().slice(0, 200),
      sourceUrl: `https://trustmrr.com/startup/${row.slug}`,
    });
    // 抓成功了才计间隔：失败那一步由冷却控制，不需要再叠 1 秒
    await sleep(DETAIL_GAP_MS + Math.random() * DETAIL_JITTER_MS);
  }

  console.log(`[trustmrr] ${rows.length} 条候选 → ${out.length} 条拿到官网`);
  return out;
}
