/**
 * 修复历史上被污染成对象的 geoDistribution。
 *
 * 根因：publish-tools.ts 的 mergeCollected 对数组字段用了 `{ ...prev }` 展开，
 * 把 geoDistribution 数组写成了 {0:…,1:…} 对象（存量 122 条）。收入榜的
 * geoFactor 对它做 .reduce 直接崩溃，导致每周巡查自动补录任务报错。
 *
 * 本脚本把对象按 Object.values 还原成数组（key 顺序即数组索引顺序，无损），
 * 只修榜单卡 board_listed（收入榜任务的直接数据源）。候选池 board_items 里的旧
 * 脏数据不必刷：mergeCollected 修复后，下次发布会用新采到的数组整体覆盖，且不
 * 动候选池的 updated_at、不干扰其排序。
 *
 * 用法：
 *   pnpm tsx scripts/admin/repair-geo-distribution.ts                    # dry-run
 *   pnpm tsx scripts/admin/repair-geo-distribution.ts --write            # 落库
 *   pnpm tsx scripts/admin/repair-geo-distribution.ts --write --domain groq.com
 */
import "../fetch/config";
import { createD1Client } from "./d1-client";

interface GeoItem {
  country: string;
  share: number;
}

/** 返回 null 表示不需要修（本来就是数组 / 缺失）；否则返回还原后的数组 */
function normalizeGeo(v: unknown): GeoItem[] | null {
  if (v === undefined || v === null) return null;
  if (Array.isArray(v)) return null;
  if (typeof v !== "object") return null;
  const items = Object.values(v as Record<string, unknown>).filter(
    (x): x is GeoItem =>
      typeof x === "object" &&
      x !== null &&
      typeof (x as GeoItem).country === "string" &&
      Number.isFinite((x as GeoItem).share),
  );
  return items.length ? items : null;
}

async function main() {
  const client = createD1Client();
  const write = process.argv.includes("--write");
  const onlyIdx = process.argv.indexOf("--domain");
  const only = onlyIdx >= 0 ? process.argv[onlyIdx + 1] : undefined;

  // 与 scripts/lib/d1-tools.ts 的 fetchToolsFromD1 同一口径：收入榜任务读的就是
  // board_listed 里 version 最大的那个快照，修它才有效（不依赖 board_releases 状态）
  const ver = (
    await client.query<{ version: string }>(
      "SELECT version FROM board_listed WHERE board='tools' ORDER BY version DESC LIMIT 1",
      [],
    )
  ).results[0]?.version;
  if (!ver) throw new Error("board_listed 里没有 tools 记录");

  const listed = await client.query<{ item_key: string; card: string | null }>(
    "SELECT item_key, card FROM board_listed WHERE board='tools' AND version=?",
    [ver],
  );

  let fixed = 0;
  for (const row of listed.results) {
    if (only && row.item_key !== only) continue;
    if (!row.card) continue;
    let card: Record<string, any>;
    try {
      card = JSON.parse(row.card);
    } catch {
      continue;
    }
    const restored = normalizeGeo(card.geoDistribution);
    if (!restored) continue;

    console.log(
      `[repair] ${row.item_key} geoDistribution 对象(${
        Object.keys(card.geoDistribution).length
      } 条) → 数组(${restored.length} 条)`,
    );
    fixed++;
    if (!write) continue;

    card.geoDistribution = restored;
    await client.query(
      "UPDATE board_listed SET card=? WHERE board='tools' AND version=? AND item_key=?",
      [JSON.stringify(card), ver, row.item_key],
    );
  }

  console.log(
    `\n[repair] ${
      write ? `已修复 ${fixed} 条` : `dry-run 结束，检测到 ${fixed} 条待修复（加 --write 落库）`
    }`,
  );
}

void main();