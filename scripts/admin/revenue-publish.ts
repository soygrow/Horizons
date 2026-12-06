/**
 * 发布收入信号榜：把一个 draft 批次切成线上生效。
 *
 * 与工具榜发布（publish-tools.ts）的区别：这里**不推进全局版本指针**
 * （config.current_version 是所有榜共用的），只切收入榜自己的
 * config.revenue_batch。所以发布收入榜不会让 aitools / trends 空榜，
 * 也不需要重新构建静态站 —— 页面是按请求读库的。
 *
 * 逻辑很短，因为「发布」在这里只等于「换一个指针」：
 *   1. 选批次（默认最新 draft，可 --batch 指定）
 *   2. 校验（条数、两个榜都在、stats 完好）
 *   3. 旧 published → archived，新批次 → published，写指针
 *
 * 用法：
 *   pnpm exec tsx scripts/admin/revenue-publish.ts
 *   pnpm exec tsx scripts/admin/revenue-publish.ts --batch 2026-12-03T10:15:00
 */
import { createD1Client } from "../admin/d1-client";

interface BatchRow {
  id: string;
  status: string;
  stats: string;
}

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main() {
  const client = createD1Client();
  const wanted = arg("batch");

  const target = wanted
    ? await client.query<BatchRow>(
        "SELECT id, status, stats FROM revenue_batches WHERE id = ?",
        [wanted],
      )
    : await client.query<BatchRow>(
        "SELECT id, status, stats FROM revenue_batches WHERE status = 'draft' ORDER BY created_at DESC LIMIT 1",
      );

  const batch = target.results[0];
  if (!batch) {
    throw new Error(
      wanted ? `批次不存在：${wanted}` : "没有可发布的草稿（先跑一次重算）",
    );
  }
  if (batch.status === "published") {
    console.log(`[revenue] 批次 ${batch.id} 已经是线上版本，无需重复发布`);
    return;
  }
  if (batch.status !== "draft") {
    throw new Error(
      `批次 ${batch.id} 状态是 ${batch.status}，只有 draft 能发布`,
    );
  }

  // 发布前校验：空榜上线比不发更糟（读者会看到「正在加载」的封面）
  const counts = await client.query<{ board: string; n: number }>(
    "SELECT board, COUNT(*) AS n FROM revenue_items WHERE batch_id = ? GROUP BY board",
    [batch.id],
  );
  const scale = counts.results.find((r) => r.board === "scale")?.n ?? 0;
  const growth = counts.results.find((r) => r.board === "growth")?.n ?? 0;
  if (scale < 10) throw new Error(`规模榜只有 ${scale} 条，拒绝发布`);
  if (growth < 10) throw new Error(`增长榜只有 ${growth} 条，拒绝发布`);

  /*
   * 跨榜一致性：收入榜里的站必须还在 AI 工具榜当前版本上。
   *
   * 下榜（tool_exclusions）只改 board_listed，不会回头清理已经写好的
   * revenue_items —— 两套数据物理隔离，这是 0028 的设计选择。代价是：
   * 一旦工具榜清了一批站，收入榜会继续展示它们，直到有人重算。
   * 实测 2026-12-06：线上 525 条里有 174 个站早已下榜。
   *
   * 这里不自动改数据（发布不该偷偷改内容），只拦住「拿着过期批次上线」。
   */
  const stale = await client.query<{ n: number }>(
    `WITH cur AS (
       SELECT json_extract(card,'$.domain') AS d
       FROM board_listed
       WHERE board = 'tools' AND version = (SELECT val FROM app_config WHERE key = 'config.current_version')
     )
     SELECT COUNT(DISTINCT domain) AS n
     FROM revenue_items
     WHERE batch_id = ? AND domain NOT IN (SELECT d FROM cur)`,
    [batch.id],
  );
  const staleN = stale.results[0]?.n ?? 0;
  if (staleN > 0 && !hasFlag("allow-stale")) {
    throw new Error(
      `批次 ${batch.id} 里有 ${staleN} 个站已经不在 AI 工具榜当前版本上（下榜/拉黑）。\n` +
        `先重算再发布：pnpm exec tsx scripts/admin/revenue-recompute.ts\n` +
        `确实要发这一版（例如只修了展示字段）加 --allow-stale。`,
    );
  }
  if (staleN > 0)
    console.warn(`[revenue] 批次含 ${staleN} 个已下榜站，--allow-stale 放行`);

  const now = Date.now();
  await client.batch([
    {
      sql: "UPDATE revenue_batches SET status = 'archived' WHERE status = 'published'",
    },
    {
      sql: "UPDATE revenue_batches SET status = 'published', published_at = ? WHERE id = ?",
      params: [now, batch.id],
    },
    {
      sql: `INSERT INTO app_config (key, val, updated_at) VALUES ('revenue.current_batch', ?, ?)
            ON CONFLICT (key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
      params: [batch.id, now],
    },
  ]);

  const stats = JSON.parse(batch.stats) as { ri?: { p50?: number } };
  console.log(
    `[revenue] 已发布 ${batch.id} · 规模榜 ${scale} · 增长榜 ${growth} · 信号中位 ${stats.ri?.p50 ?? "-"}`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
