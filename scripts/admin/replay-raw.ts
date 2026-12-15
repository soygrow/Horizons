/**
 * 用 collect_raw 里**已经付过钱**的 vortex 回包，重新补写卡片字段。
 *
 * 为什么需要它：
 *
 *   准入阶段买的 `base_data` 一次就给全了渠道份额、国家分布、头部关键词、
 *   AI 引荐明细。但 `parseVortexBase` / `applyVortexAdmission` 只取了访问量、
 *   国家、三档排名，其余字段解析完就扔（原注释写「留给富化阶段」）。
 *   一旦富化阶段被 AI 闸门拦下（非 AI 站），这些字段就永久空着 ——
 *   钱已经花过，数据就躺在 collect_raw 里没人看。
 *
 * 这个脚本把那条支路接回来：读原始回包 → 走与正常采集完全相同的映射
 * （`applyVortexBase` + `applyFields`）→ 只覆盖 card，不动 status。
 *
 * 成本恒为 $0：不发任何外部请求。
 *
 * 用法：
 *   pnpm tsx scripts/admin/replay-raw.ts --dry              # 只报告将补哪些卡
 *   pnpm tsx scripts/admin/replay-raw.ts                    # 写回 D1
 *   pnpm tsx scripts/admin/replay-raw.ts --all              # 连已有渠道数据的卡也重算
 *   pnpm tsx scripts/admin/replay-raw.ts --domain a.com,b.so
 *   pnpm tsx scripts/admin/replay-raw.ts --board tools --limit 50
 */
import "../fetch/config"; // 加载 .env.local（D1 凭据）
import type { AITool } from "@horizons/shared";
import type { SimilarwebItem } from "../field-collect/apify";
import type { CollectPayload } from "../field-collect/index";
import { FieldBag, summarize } from "../field-collect/fields";
import { applyVortexBase } from "../field-collect/mapping";
import { applyFields } from "../fetch/apply-fields";
import { readTrafficMonths, type RawRecord } from "../fetch/collect-store";
import { createD1Client } from "./d1-client";
import { updateCards } from "./board-items";

const args = process.argv.slice(2);
const has = (f: string): boolean => args.includes(f);
const argOf = (f: string): string | undefined => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};

const BOARD = argOf("--board") ?? "tools";
const DRY = has("--dry");
const ALL = has("--all");
/** 只补关键词，且跳过已有的卡 —— 让分批续跑天然幂等：越跑越少，不会原地打转 */
const ONLY_KW = has("--only-keywords");
const LIMIT = Number(argOf("--limit") ?? 0) || Infinity;
const ONLY = new Set(
  (argOf("--domain") ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean),
);

/**
 * 批量取每个域名**最新一期**的 vortex 回包。
 *
 * `getRawMany()` 对月度源要求传具体 period，而这里的目标域名可能散落在
 * 不同月份（11 月买的、12 月刚买的都有），所以按域名取 period 最大的那条。
 */
async function latestBase(
  domains: readonly string[],
): Promise<Map<string, RawRecord<SimilarwebItem>>> {
  const client = createD1Client();
  const out = new Map<string, RawRecord<SimilarwebItem>>();
  const list = [...new Set(domains.map((d) => d.toLowerCase()).filter(Boolean))];
  const PER = 80; // D1 单语句绑定参数上限 100
  for (let i = 0; i < list.length; i += PER) {
    const chunk = list.slice(i, i + PER);
    const res = await client.query<{
      domain: string;
      period: string;
      ok: number;
      payload: string | null;
      via: string | null;
      fetched_at: number;
    }>(
      "SELECT domain, period, ok, payload, via, fetched_at FROM collect_raw " +
        `WHERE source='vortex_base' AND domain IN (${chunk.map(() => "?").join(",")}) ` +
        "ORDER BY domain, period DESC, fetched_at DESC",
      chunk,
    );
    for (const row of res.results ?? []) {
      const key = row.domain.toLowerCase();
      if (out.has(key)) continue; // 已取到最新一期
      if (row.ok !== 1 || !row.payload) continue;
      try {
        out.set(key, {
          domain: key,
          source: "vortex_base",
          period: row.period ?? "",
          ok: true,
          payload: JSON.parse(row.payload) as SimilarwebItem,
          error: null,
          costUsd: 0,
          via: row.via ?? "",
          fetchedAt: row.fetched_at,
        });
      } catch {
        /* 坏 JSON 当没有，下一期再说 */
      }
    }
  }
  return out;
}

/** 判断一张卡是不是「有渠道数据」，决定要不要补 */
function hasChannels(tool: AITool): boolean {
  return !!tool.channelShares && Object.keys(tool.channelShares).length > 0;
}

/** 报告用：比出这次补上了哪些块，方便人工确认没有写坏 */
function diffBlocks(before: AITool, after: AITool): string[] {
  const out: string[] = [];
  const changed = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  if (changed(before.channelShares, after.channelShares)) out.push("渠道");
  if (changed(before.geoDistribution, after.geoDistribution)) out.push("地域");
  if (changed(before.keywords, after.keywords)) out.push("关键词");
  if (changed(before.engagement, after.engagement)) out.push("互动");
  if (changed(before.trafficMetrics, after.trafficMetrics)) out.push("流量指标");
  if (changed(before.trend, after.trend)) out.push("趋势");
  return out;
}

async function main(): Promise<void> {
  const client = createD1Client();
  const res = await client.query<{ item_key: string; card: string | null; status: string }>(
    "SELECT item_key, card, status FROM board_items WHERE board=? AND card IS NOT NULL",
    [BOARD],
  );

  type Target = { domain: string; tool: AITool; status: string };
  const targets: Target[] = [];
  let noCard = 0;
  for (const row of res.results ?? []) {
    const domain = row.item_key.toLowerCase();
    if (ONLY.size && !ONLY.has(domain)) continue;
    let tool: AITool;
    try {
      tool = JSON.parse(row.card ?? "{}") as AITool;
    } catch {
      noCard++;
      continue;
    }
    if (!ALL && hasChannels(tool)) continue;
    if (ONLY_KW && Array.isArray(tool.keywords) && tool.keywords.length) continue;
    targets.push({ domain, tool, status: row.status });
  }

  console.log(
    `[replay] ${BOARD} 候选 ${res.results?.length ?? 0} 条｜待补 ${targets.length} 条` +
      `${noCard ? `｜卡片损坏 ${noCard} 条` : ""}｜模式 ${DRY ? "dry-run" : "写回"}`,
  );
  if (!targets.length) return;

  // 一次批量取回包：逐条查等于几百次 D1 往返
  const raws = await latestBase(targets.map((t) => t.domain));
  console.log(`[replay] 命中已付费快照 ${raws.size} 条（发 0 次外部请求，成本 $0）`);

  const updates: { itemKey: string; card: unknown }[] = [];
  const missing: string[] = [];
  const perDomain: string[] = [];
  let processed = 0;

  for (const t of targets) {
    if (processed >= LIMIT) break;
    const raw = raws.get(t.domain) as RawRecord<SimilarwebItem> | undefined;
    if (!raw?.ok || !raw.payload) {
      missing.push(t.domain);
      continue;
    }
    /*
     * 只补关键词时，回包本身就带 `topKeywords` 才值得跑。
     * 低流量站的回包里这一项常常是空数组 —— 不排掉，分批续跑每次都会
     * 重新处理同一批「永远补不出关键词」的卡，进度原地不动。
     */
    if (ONLY_KW && !(Array.isArray(raw.payload.topKeywords) && raw.payload.topKeywords.length)) {
      missing.push(t.domain);
      continue;
    }
    processed++;

    const bag = new FieldBag();
    applyVortexBase(bag, raw.payload, "Similarweb base_data（vortex，回放 collect_raw）");
    const fields = bag.toResults();

    const collectedAt = new Date(raw.fetchedAt).toISOString();
    const payload: CollectPayload = {
      url: t.tool.url ?? `https://${t.domain}`,
      domain: t.domain,
      requestedAt: collectedAt,
      collectedAt,
      durationMs: 0,
      fields,
      coverage: summarize(fields),
      screenshots: { desktop: null, mobile: null },
      sources: [{ name: `collect_raw/${raw.source}（回放，$0）`, ok: true, ms: 0 }],
      raw: { similarwebBase: raw.payload },
      cost: { total: 0, items: [], cached: true },
    };

    const tool = JSON.parse(JSON.stringify(t.tool)) as AITool;
    const history = await readTrafficMonths(t.domain, { months: 6 });
    const r = applyFields(tool, payload, { period: raw.period || undefined, history });

    const blocks = diffBlocks(t.tool, tool);
    perDomain.push(
      `  ${t.domain.padEnd(28)} ${(blocks.join("/") || "无变化").padEnd(18)} 写入 ${r.written.length} 项`,
    );
    if (blocks.length) updates.push({ itemKey: t.domain, card: tool });
  }

  console.log(perDomain.join("\n"));
  if (missing.length) {
    console.log(
      `[replay] 无可回放数据（无快照或不含需要的字段，跳过 ${missing.length} 条）：${missing.slice(0, 8).join(", ")}`,
    );
  }
  console.log(`[replay] 可补 ${updates.length} 条`);

  if (DRY) {
    console.log("[replay] dry-run，未写入");
    return;
  }
  const done = await updateCards(BOARD, updates, (m) => console.log(m));
  console.log(`[replay] 已写回 ${done}/${updates.length} 条（只改 card，status 不变）`);
}

main().catch((e: unknown) => {
  console.error("[replay] 失败：", e);
  process.exit(1);
});
