/**
 * 收入榜检索的逻辑自检（阻塞式）。
 *
 * 为什么要有这个：改之前「匹配规则」只活在浏览器脚本里，服务端另写一份
 * 就会漂移。现在两边共用 `lib/revenue-search.ts`，这个脚本直接对产物跑它，
 * 保证下面几件事不会在后续改动里悄悄坏掉：
 *
 *   1. 无筛选 = 全量（首屏静态行与检索结果的总数必须一致）
 *   2. 关键词只匹配 name/domain/desc，与旧实现同口径
 *   3. 分页切片边界正确、越界页码被夹回
 *   4. 行 HTML 由 `revenueRowHtml` 现场渲染，条数与分页一致
 *   5. 两个榜单各用各的数据源
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  hasFilter,
  matchRevenueRow,
  readFilterState,
  searchRevenue,
  type RevenueSlim,
} from "../../apps/site/src/lib/revenue-search";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SLIM = path.join(ROOT, "content/dist/revenue/slim.json");

const data = JSON.parse(readFileSync(SLIM, "utf8")) as RevenueSlim;

const qs = (s: string) => readFilterState(new URLSearchParams(s));
let passed = 0;

function ok(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log(`收入榜检索自检（批次 ${data.batchId}，规模 ${data.scale.length} / 增长 ${data.growth.length}）`);

ok("精简数据不含预渲染 HTML", () => {
  for (const row of [...data.scale, ...data.growth]) {
    assert.equal("h" in row, false, `${row.domain} 仍带着 h`);
  }
});

ok("无筛选 = 全量，且不带筛选标记", () => {
  const s = qs("");
  assert.equal(hasFilter(s), false);
  const r = searchRevenue(data, s);
  assert.equal(r.total, data.scale.length);
  assert.equal(r.pages, Math.ceil(data.scale.length / 20));
  /* 每行渲染桌面版 + 移动版两份（同一套数据，CSS 二选一），所以是 20 × 2 */
  assert.equal([...r.rows.matchAll(/class="revenue-row/g)].length, 40, "首屏应铺满 20 行");
});

ok("增长榜读的是 growth 数据源", () => {
  const r = searchRevenue(data, qs("board=growth"));
  assert.equal(r.board, "growth");
  assert.equal(r.total, data.growth.length);
});

ok("关键词只匹配 name / domain / desc", () => {
  const s = qs("q=openai");
  assert.equal(hasFilter(s), true);
  const hits = data.scale.filter((row) => matchRevenueRow(row, s));
  for (const row of hits) {
    const hay = `${row.name} ${row.domain} ${row.desc}`.toLowerCase();
    assert.ok(hay.includes("openai"), `${row.domain} 不该命中`);
  }
  const r = searchRevenue(data, s);
  assert.equal(r.total, hits.length);
  assert.ok(r.total > 0, "样本里应当能搜到 openai");
});

ok("筛选器逐条生效（tier / pay / models）", () => {
  const tier = data.scale.find((row) => row.tier)?.tier;
  if (tier) {
    const r = searchRevenue(data, qs(`tier=${encodeURIComponent(tier)}`));
    assert.ok(r.total > 0);
    assert.equal(
      r.total,
      data.scale.filter((row) => row.tier === tier).length,
    );
  }

  const pay = searchRevenue(data, qs("pay=self-serve"));
  assert.equal(
    pay.total,
    data.scale.filter((row) => row.checkout === "self-serve").length,
  );

  const none = searchRevenue(data, qs("models=none"));
  assert.equal(
    none.total,
    data.scale.filter((row) => row.modelKeys.length === 0).length,
  );
});

ok("分页切片与全量顺序一致，越界页码夹回末页", () => {
  const full = data.scale;
  const p2 = searchRevenue(data, qs("page=2"));
  assert.equal(p2.page, 2);
  const expected = full.slice(20, 40).map((row) => row.domain).join(",");
  /* 桌面版 / 移动版各一份，去重后应与全量切片的顺序完全一致 */
  const got = [
    ...new Set(
      [...p2.rows.matchAll(/<a href="\/revenue\/([^"]+)" class="revenue-row/g)].map((m) => m[1]),
    ),
  ].join(",");
  assert.equal(got, expected);

  const over = searchRevenue(data, qs("page=999"));
  assert.equal(over.page, over.pages);
  assert.ok(over.total > 0);
});

ok("搜不到时返回空列表而不是报错", () => {
  const r = searchRevenue(data, qs("q=zzzz-not-a-real-tool-zzzz"));
  assert.equal(r.total, 0);
  assert.equal(r.rows, "");
  assert.equal(r.pages, 1);
});

console.log(`\n✓ 收入榜检索自检通过（${passed} 组）`);
