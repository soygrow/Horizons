/**
 * 一次性迁移：把机会榜的历史批次号从 `YYYY-Www` 改成 `YYYY-MM-DD`。
 *
 * 为什么迁：2026-12 起改每天一批，周编号无法区分同一周的两批。代码里已经留了
 * `batchKey` 兼容层（W 格式换算成周一日期），所以不迁也能正常排序和展示 ——
 * 迁移的目的是让归档页、后台下拉、D1 里的数据只有一种口径，排查时不用再换算。
 *
 * 迁移规则：`2026-W51` → 该周周一 `2026-12-14`。批次代表的仍然是「那一周发布」，
 * 换算成周一日期语义最接近。
 *
 * 冲突检测：如果映射后同一周有多批（历史上补过量），会撞成同一个日期。
 * 这种情况不猜，直接列出冲突并要求人工指定，避免静默合并两批内容。
 *
 * 用法：
 *   pnpm tsx scripts/admin/migrate-opps-batch-date.ts            # dry-run，只打印映射
 *   pnpm tsx scripts/admin/migrate-opps-batch-date.ts --apply    # 真正写库
 */
import { batchKey, WEEK_BATCH_RE } from "@horizons/shared/opportunity";
import { createD1Client } from "./d1-client";

const BOARD = "opps";
const APPLY = process.argv.includes("--apply");

interface BatchRow {
  batch: string | null;
  n: number;
}

/** 映射后的日期 → 来源批次（用于冲突检测） */
function plan(rows: BatchRow[]): Map<string, string> {
  const mapping = new Map<string, string>();
  const reverse = new Map<string, string[]>();

  for (const row of rows) {
    const batch = row.batch ?? "";
    if (!WEEK_BATCH_RE.test(batch)) continue;
    /* 同一批次在两张表里各有一行，合并后仍可能出现重复项，只记一次 */
    if (mapping.has(batch)) continue;
    const next = batchKey(batch);
    mapping.set(batch, next);
    const list = reverse.get(next) ?? [];
    list.push(batch);
    reverse.set(next, list);
  }

  const conflicts = [...reverse.entries()].filter(([, list]) => list.length > 1);
  if (conflicts.length > 0) {
    const detail = conflicts
      .map(([date, list]) => `  ${date} ← ${list.join("、")}`)
      .join("\n");
    throw new Error(
      `迁移后会出现重复日期，拒绝继续（同一周有多批历史数据）：\n${detail}\n` +
        "请先人工确认哪一批保留原日期、其余顺延到相邻日期，再改这里的映射规则。",
    );
  }

  return mapping;
}

async function main(): Promise<void> {
  const client = createD1Client();

  const listed = await client.query<BatchRow>(
    `SELECT batch, COUNT(*) AS n FROM board_listed
      WHERE board = ? AND batch LIKE '%-W%'
      GROUP BY batch ORDER BY batch`,
    [BOARD],
  );
  const items = await client.query<BatchRow>(
    `SELECT batch, COUNT(*) AS n FROM board_items
      WHERE board = ? AND batch LIKE '%-W%'
      GROUP BY batch ORDER BY batch`,
    [BOARD],
  );

  /* 两个表各自 GROUP BY，同一批次会各出现一次。先按批次合并行数再判冲突，
   * 否则每个批次都会被当成「同周多批」，永远走不到映射那一步。 */
  const merged = new Map<string, number>();
  for (const row of [...listed.results, ...items.results]) {
    if (!row.batch) continue;
    merged.set(row.batch, (merged.get(row.batch) ?? 0) + row.n);
  }
  const rows: BatchRow[] = [...merged.entries()].map(([batch, n]) => ({ batch, n }));
  if (rows.length === 0) {
    console.log("[migrate] 库里没有 W 格式的批次，无需迁移");
    return;
  }

  const mapping = plan(rows);

  console.log(`[migrate]${APPLY ? "" : " dry-run"} 待迁移 ${mapping.size} 个批次：`);
  for (const [from, to] of [...mapping.entries()].sort()) {
    const n = rows.filter((r) => r.batch === from).reduce((s, r) => s + r.n, 0);
    console.log(`  ${from} → ${to}   ${n} 行`);
  }

  if (!APPLY) {
    console.log("\n[migrate] 以上为预演，加 --apply 才会写库");
    return;
  }

  const stmts = [];
  for (const [from, to] of mapping) {
    /* 批次列直接改；卡片与详情里的 JSON 副本同步改，否则后台读出来还是周格式 */
    stmts.push(
      { sql: `UPDATE board_listed SET batch = ? WHERE board = ? AND batch = ?`, params: [to, BOARD, from] },
      {
        sql: `UPDATE board_listed_details SET detail = json_set(detail, '$.data.batch', ?)
               WHERE board = ? AND json_extract(detail, '$.data.batch') = ?`,
        params: [to, BOARD, from],
      },
      {
        sql: `UPDATE board_items SET batch = ?, card = json_set(card, '$.batch', ?)
               WHERE board = ? AND batch = ?`,
        params: [to, to, BOARD, from],
      },
    );
  }

  await client.batch(stmts);
  console.log(`[migrate] ✓ 已更新 ${mapping.size} 个批次`);

  /* 快照（R2 里的 boards/opps/<version>.json）不在这里改：
   * hydrate 读库时以 batch 列为准（`if (row.batch) opp.batch = row.batch`），
   * 旧快照里的周格式不会漏到线上。 */
  console.log("[migrate] 接下来跑一次 `pnpm tsx scripts/admin/hydrate-opps.ts` 刷新本地缓存");
}

main().catch((e: unknown) => {
  console.error("[migrate] 失败：", e);
  process.exitCode = 1;
});
