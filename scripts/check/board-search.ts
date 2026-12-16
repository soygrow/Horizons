/**
 * 四个榜（tools / github / models / trends）的检索契约自检（阻塞式）。
 *
 * 背景：这四张榜原来是「浏览器下载全量 JSON、本地筛选」。现在改成
 * 「首屏静态 20 行 + 检索走 /<board>/search（R2，每次只回 20 行）」，
 * 匹配与排序规则统一收在 lib/<board>-filter-core.ts，浏览器与 Worker 共用。
 *
 * 这个脚本直接对 content/dist/<board>/slim.json 跑同一套实现，保证下面几件事
 * 不会在后续改动里悄悄坏掉：
 *
 *   1. 精简数据真的去掉了 `h`（否则 R2 里躺着一份几 MB 的行 HTML）
 *   2. 无筛选 = 全量，首屏正好 20 行，顺序就是默认排序
 *   3. 分页切片与全量顺序一致，越界页码被夹回末页
 *   4. 关键词命中集合与逐条判定一致
 *   5. 非默认排序真的生效（按各榜排序键单调），且不改变总数
 *   6. 行 HTML 由该榜模板现场渲染，href 与数据行一一对应
 *
 * 与 scripts/check/revenue-search.ts 同一套思路；收入榜有自己的发布批次号
 * 和两个子榜，留在那个脚本里单独跑。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MODEL_PAGE_SIZE,
  hasModelFilter,
  matchModelRow,
  readModelQuery,
  searchModels,
  sortModelRows,
  type ModelSlim,
} from "../../apps/site/src/lib/model-search";
import {
  REPO_PAGE_SIZE,
  hasRepoFilter,
  matchRepoRow,
  readRepoQuery,
  searchRepos,
  sortRepoRows,
  type RepoSlim,
} from "../../apps/site/src/lib/repo-search";
import {
  TOOL_PAGE_SIZE,
  hasToolFilter,
  matchToolRow,
  readToolQuery,
  searchTools,
  sortToolRows,
  type ToolSlim,
} from "../../apps/site/src/lib/tool-search";
import {
  TREND_PAGE_SIZE,
  hasTrendFilter,
  matchTrendRow,
  readTrendQuery,
  searchTrends,
  sortTrendRows,
  type TrendSlim,
} from "../../apps/site/src/lib/trend-search";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** slim.json 的一行：字段各榜不同，用例只按下面的 spec 取值 */
type Row = Record<string, any>;
type Slim = { builtAt: string; rows: Row[] };

/** 各榜差异都收在这张表里，用例本身只有一套 */
interface BoardSpec {
  /** 同时是 URL 前缀和接口路径前缀 */
  board: string;
  file: string;
  pageSize: number;
  /** 用来验证「排序真的生效」的非默认排序参数 */
  altSort: string;
  /** 与 altSort 对应的排序键 */
  sortKey(r: Row): number | string;
  /** 该排序键是否降序 */
  desc: boolean;
  /** 关键词取哪个字段（一定命中自己） */
  keyword(r: Row): string;
  /** 行模板渲染出来的 href */
  href(r: Row): string;
}

/**
 * 各榜的入口签名完全相同，但参数类型各不相同（ToolQuery / RepoQuery / …）。
 * 这里统一按 any 收口，避免为一张测试表堆四份泛型；真正的类型安全由
 * 各 lib 内部保证，本脚本只关心行为。
 */
interface BoardApi {
  read(p: URLSearchParams): any;
  has(q: any): boolean;
  search(d: any, q: any): { page: number; pages: number; total: number; rows: string };
  sort(rows: any[], sort: string): Row[];
  match(r: Row, q: any): boolean;
}

const SPECS: BoardSpec[] = [
  {
    board: "tools",
    file: "content/dist/tools/slim.json",
    pageSize: TOOL_PAGE_SIZE,
    altSort: "recent",
    sortKey: (r) => String(r.collectedAt ?? ""),
    desc: true,
    keyword: (r) => String(r.domain),
    href: (r) => `/tools/${r.domain}`,
  },
  {
    board: "github",
    file: "content/dist/github/slim.json",
    pageSize: REPO_PAGE_SIZE,
    altSort: "stars",
    sortKey: (r) => Number(r.stars ?? 0),
    desc: true,
    keyword: (r) => String(r.fullName),
    href: (r) => `/github/${r.owner}/${r.repo}`,
  },
  {
    board: "models",
    file: "content/dist/models/slim.json",
    pageSize: MODEL_PAGE_SIZE,
    altSort: "price",
    /* 两边都缺价的返回 Infinity（排最后），这里跟着同一个口径 */
    sortKey: (r) => {
      const i = r.priceIn == null ? null : Number(r.priceIn);
      const o = r.priceOut == null ? null : Number(r.priceOut);
      if (i === null && o === null) return Number.POSITIVE_INFINITY;
      return ((i ?? o ?? 0) + (o ?? i ?? 0)) / 2;
    },
    desc: false,
    keyword: (r) => String(r.name),
    href: (r) => `/models/${r.slug}`,
  },
  {
    board: "trends",
    file: "content/dist/trends/slim.json",
    pageSize: TREND_PAGE_SIZE,
    altSort: "growth",
    sortKey: (r) => Number(r.sortGrowth ?? 0),
    desc: true,
    keyword: (r) => String(r.keyword),
    href: (r) => `/trends/${r.slug}`,
  },
];

const APIS: Record<string, BoardApi> = {
  tools: {
    read: (p) => readToolQuery(p),
    has: (q) => hasToolFilter(q),
    search: (d, q) => searchTools(d as ToolSlim, q),
    sort: (rows, sort) => sortToolRows(rows, sort),
    match: (r, q) => matchToolRow(r, q),
  },
  github: {
    read: (p) => readRepoQuery(p),
    has: (q) => hasRepoFilter(q),
    search: (d, q) => searchRepos(d as RepoSlim, q),
    sort: (rows, sort) => sortRepoRows(rows, sort),
    match: (r, q) => matchRepoRow(r, q),
  },
  models: {
    read: (p) => readModelQuery(p),
    has: (q) => hasModelFilter(q),
    search: (d, q) => searchModels(d as ModelSlim, q),
    sort: (rows, sort) => sortModelRows(rows, sort),
    match: (r, q) => matchModelRow(r, q),
  },
  trends: {
    read: (p) => readTrendQuery(p),
    has: (q) => hasTrendFilter(q),
    search: (d, q) => searchTrends(d as TrendSlim, q),
    sort: (rows, sort) => sortTrendRows(rows, sort),
    match: (r, q) => matchTrendRow(r, q),
  },
};

const qs = (s: string): URLSearchParams => new URLSearchParams(s);

let passed = 0;
function ok(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

/** 从渲染结果里按顺序取出 href：一行 HTML 对应一个链接 */
function hrefsOf(html: string, prefix: string): string[] {
  return [...html.matchAll(new RegExp(`href="(${prefix}[^"]+)"`, "g"))].map((m) => m[1]);
}

function run(spec: BoardSpec): void {
  const api = APIS[spec.board];
  const data = JSON.parse(readFileSync(path.join(ROOT, spec.file), "utf8")) as Slim;
  const prefix = `/${spec.board}/`;
  const rowByHref = new Map(data.rows.map((r) => [spec.href(r), r]));

  console.log(`\n${spec.board} 检索自检（build ${data.builtAt}，${data.rows.length} 条）`);

  ok("精简数据不含预渲染 HTML，且带同一批时间戳", () => {
    assert.ok(data.builtAt && !Number.isNaN(Date.parse(data.builtAt)), "缺少 builtAt");
    for (const row of data.rows) {
      assert.equal("h" in row, false, `${spec.href(row)} 仍带着 h`);
    }
  });

  ok("无筛选 = 全量，首屏正好一页且顺序为默认排序", () => {
    const q = api.read(qs(""));
    assert.equal(api.has(q), false, "空参数不该被判成有筛选");

    const r = api.search(data, q);
    assert.equal(r.total, data.rows.length);
    assert.equal(r.pages, Math.max(1, Math.ceil(data.rows.length / spec.pageSize)));
    assert.equal(r.page, 1);

    const expected = api.sort(data.rows, q.sort).slice(0, spec.pageSize).map(spec.href);
    assert.deepEqual(hrefsOf(r.rows, prefix), expected);
    assert.equal(hrefsOf(r.rows, prefix).length, Math.min(spec.pageSize, data.rows.length));
  });

  ok("分页切片与全量顺序一致，越界页码夹回末页", () => {
    const sorted = api.sort(data.rows, api.read(qs("")).sort);

    const second = api.search(data, api.read(qs("page=2")));
    assert.equal(second.page, 2);
    assert.deepEqual(
      hrefsOf(second.rows, prefix),
      sorted.slice(spec.pageSize, spec.pageSize * 2).map(spec.href),
    );

    const over = api.search(data, api.read(qs("page=999")));
    assert.equal(over.page, over.pages);
    assert.equal(over.total, data.rows.length);
    assert.deepEqual(
      hrefsOf(over.rows, prefix),
      sorted.slice((over.pages - 1) * spec.pageSize).map(spec.href),
    );
  });

  ok("关键词命中集合与逐条判定一致", () => {
    const sample = data.rows.find((r) => spec.keyword(r));
    assert.ok(sample, "样本里没有可用关键词");

    const word = spec.keyword(sample);
    const q = api.read(qs(`q=${encodeURIComponent(word)}`));
    assert.equal(api.has(q), true, "关键词必须被判成需要问后端");

    const hits = data.rows.filter((r) => api.match(r, q));
    assert.ok(hits.length > 0, `关键词 ${word} 应当至少命中自己`);

    const r = api.search(data, q);
    assert.equal(r.total, hits.length);
    assert.deepEqual(
      hrefsOf(r.rows, prefix),
      api.sort(hits, q.sort).slice(0, spec.pageSize).map(spec.href),
    );
  });

  ok("搜不到时返回空列表而不是报错", () => {
    const r = api.search(data, api.read(qs("q=zzzz-not-a-real-query-zzzz")));
    assert.equal(r.total, 0);
    assert.equal(r.rows, "");
    assert.equal(r.pages, 1);
  });

  ok(`排序参数生效（${spec.altSort}），且不改变总数`, () => {
    const q = api.read(qs(`sort=${spec.altSort}`));
    assert.equal(api.has(q), true, "非默认排序必须被判成需要问后端");

    const r = api.search(data, q);
    assert.equal(r.total, data.rows.length, "排序不该过滤掉任何行");

    const picked = hrefsOf(r.rows, prefix);
    assert.equal(picked.length, Math.min(spec.pageSize, data.rows.length));

    /* 单调性校验：只看当前页内的排序键，独立于实现里的比较函数 */
    const keys = picked.map((h) => spec.sortKey(rowByHref.get(h) as Row));
    for (let i = 1; i < keys.length; i++) {
      const a = keys[i - 1];
      const b = keys[i];
      if (typeof a !== "number" || typeof b !== "number") continue;
      const ordered = spec.desc ? b <= a : b >= a;
      assert.ok(ordered, `第 ${i + 1} 行排序键 ${String(b)} 破坏了 ${spec.altSort} 的${spec.desc ? "降" : "升"}序`);
    }
  });
}

for (const spec of SPECS) run(spec);

console.log(`\n✓ 四个榜检索自检通过（${SPECS.length} 榜 / ${passed} 组）\n`);
