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
import { FALLBACK_HOME_ROWS, resolveMember } from "@horizons/shared";
import type { Env } from "../env";
import { featuredKeys } from "../lib/featured-keys";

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
   * 门禁口径必须与「收入榜公开版」一致，否则同一条数据会有两种说法：
   * 公开版列表页和它发布的那批详情页对所有人开放，那边能看到 12M 和曲线；
   * 这里若把匿名一律拒掉，工具详情页就会对着同一个站说「会员内容」。
   *
   * 具体放行哪一批要等查到名次才能定（见下面的 row 判定），
   * 所以身份先算出，名单先取到，不在这里直接返回。
   */
  const member = await resolveMember(c.req.header("cookie") ?? null, c.env);
  const gated = member.enforced && !member.member;

  /*
   * 放行集合 = 收入榜精选 ∪ 工具榜精选。
   *
   * 只按收入榜精选放行时漏掉一大块：工具榜精选的 18 个站，它们的
   * /tools/<domain> 详情页是公开的，页面上就有这张收入卡片。这些站多数
   * 不在收入榜精选里，于是公开页面上挂着一句「收款信号为会员内容」——
   * 读者只会觉得站坏了，而不会理解成「这站的收入数据要付费」。
   *
   * 两个名单各 18 条、交集为空，合并后 36 条，仍远小于规模榜的 566 条，
   * 付费墙该挡的照挡。
   *
   * null = 两个榜都没配精选，此时公开版按「名次前 FALLBACK_HOME_ROWS」兜底，
   * 这里也走同一条兜底（见下面的 row 判定）。
   */
  let allowed: Set<string> | null = null;
  if (gated) {
    const [rev, tools] = await Promise.all([
      featuredKeys(c.env.DB, "revenue"),
      featuredKeys(c.env.DB, "tools"),
    ]);
    if (rev || tools) allowed = new Set([...(rev ?? []), ...(tools ?? [])]);
  }

  /*
   * 响应内容按身份不同，绝不能进共享缓存（public 会让会员数据被匿名读到）。
   * private + 60 秒：浏览器自己重复访问同一域名时仍然省掉一次 D1 读。
   */
  c.header("Cache-Control", "private, max-age=60");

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

  /*
   * 非会员：放行「公开版也公开的那一批」，其余一律 members_only。
   *
   * 名单没配时公开版是「按名次前 FALLBACK_HOME_ROWS」，这里就必须放行同一批；
   * 名单配了才按名单判。
   *
   * 被挡下的站，哪怕根本不在榜上，也返回同样的 members_only ——
   * 让「在榜但收费」和「不在榜」共用一个响应，站外才没法拿这个接口
   * 反推会员区里有哪些域名。
   */
  if (gated) {
    const free =
      allowed && allowed.size > 0
        ? allowed.has(domain)
        : row !== null && row.rank <= FALLBACK_HOME_ROWS;
    if (!free) {
      c.header("Cache-Control", "private, no-store");
      return c.json({ domain, found: false, reason: "members_only" });
    }
  }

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