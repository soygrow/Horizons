/**
 * 收入信号的公开只读接口。
 *
 * 给 AI 工具详情页的「收款信号」卡片用：那个页面是静态预渲染的
 * （`getStaticPaths` 读 content/dist），构建时拿不到 D1 里的收入数据，
 * 所以卡片先出骨架，再由浏览器补一次这个接口。
 *
 * 只读、只给「当前已发布批次」的一条：
 *   - 历史批次是后台做新旧比对用的，不对读者开放（与 /api/boards 同口径）；
 *   - 按 domain 精确取，不接受任何排序/分页参数，没有可注入的面。
 */
import { Hono } from "hono";
import type { Env } from "../env";

const revenue = new Hono<{ Bindings: Env }>();

/**
 * 卡片上只画近 3 个月。
 *
 * 卡片宽度不到 360px，点数再多就挤成一团；收入数据本身也是按月采的，
 * 超过 3 个月的形态在工具详情页上不承担任何判断，属于白白增加请求体积。
 */
const HISTORY_MONTHS = 3;

interface HistoryPoint {
  asOf: string;
  signal: number;
}

interface CardShape {
  tierRange?: string;
  percentile?: number | null;
  growthSignal?: number | null;
  mom?: number | null;
  history?: HistoryPoint[];
}

function parseCard(raw: string | null): CardShape {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as CardShape;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

revenue.get("/signal", async (c) => {
  const domain = (c.req.query("domain") ?? "").trim().toLowerCase().slice(0, 120);
  if (!domain) return c.json({ error: "missing_domain" }, 400);

  /*
   * 短缓存：收入榜是发布批次驱动的，一期数据几分钟内不会变；
   * 300 秒足够把详情页的重复访问挡在 D1 之外，也不会让人看到过期一天的数。
   */
  c.header("Cache-Control", "public, max-age=300");

  const batch = await c.env.DB.prepare(
    "SELECT id, published_at FROM revenue_batches WHERE status = 'published' ORDER BY published_at DESC LIMIT 1",
  ).first<{ id: string; published_at: number | null }>();
  if (!batch) return c.json({ domain, found: false, reason: "no_batch" });

  /*
   * 只认规模榜（board='scale'）：增长榜按增速排序，同一批站里信号值一样，
   * 但名次是另一套口径，混在一张卡上会让人以为信号名次对不上。
   */
  const row = await c.env.DB.prepare(
    `SELECT domain, name, category, rank, signal, tier, card
       FROM revenue_items
      WHERE batch_id = ? AND board = 'scale' AND domain = ?`,
  )
    .bind(batch.id, domain)
    .first<{
      domain: string;
      name: string;
      category: string | null;
      rank: number;
      signal: number;
      tier: string;
      card: string | null;
    }>();

  if (!row) {
    return c.json({ domain, found: false, reason: "not_listed", batchId: batch.id });
  }

  const card = parseCard(row.card);
  const history = (card.history ?? [])
    .filter(
      (h): h is HistoryPoint =>
        !!h && typeof h.asOf === "string" && Number.isFinite(h.signal),
    )
    .slice(-HISTORY_MONTHS)
    .map((h) => ({ asOf: h.asOf, signal: h.signal }));

  return c.json({
    domain: row.domain,
    found: true,
    batchId: batch.id,
    publishedAt: batch.published_at,
    name: row.name,
    category: row.category,
    rank: row.rank,
    signal: row.signal,
    tier: row.tier,
    tierRange: card.tierRange ?? null,
    percentile: Number.isFinite(card.percentile as number) ? card.percentile : null,
    growthSignal: Number.isFinite(card.growthSignal as number) ? card.growthSignal : null,
    mom: Number.isFinite(card.mom as number) ? card.mom : null,
    history,
    /** 历史末点月份即这条信号的统计口径，卡片上必须标出来 */
    asOf: history.length > 0 ? history[history.length - 1].asOf : null,
  });
});

export { revenue as revenueSignal };