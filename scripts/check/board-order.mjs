#!/usr/bin/env node
/**
 * 榜单渲染顺序断言（构建之后跑，任一页面乱序即退出 1）
 *
 * 为什么单独一个脚本：
 *   `site-artifacts.mjs` 验的是「落盘产物 rank 单调」，`paywall-audit.mjs` 验的是
 *   「公开版索引页顺序 = 名次序」。两者都拦不住「渲染层某条路径忘了排序」——
 *   2026-12 的线上乱序 bug 就是这样：产物有序、首页有序，但公开版五个列表页
 *   直接照抄了 featured.json 里的配置旧顺序，没有一条断言会红。
 *
 * 这里直接从 HTML 里读「用户实际看到的链接顺序」，与数据源的 rank 对照。
 * 覆盖：首页五榜、各榜索引页、全部 page/N、公开版（锁版）索引页。
 *
 * 成本：只读本地产物文件，不碰 D1/R2，全站 200 多个页面几百毫秒。
 *
 * 用法：node scripts/check/board-order.mjs
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILD_DIR = path.join(ROOT, "apps/site/dist");
const DIST = existsSync(path.join(BUILD_DIR, "client")) ? path.join(BUILD_DIR, "client") : BUILD_DIR;

/** 榜单 → 数据源、链接前缀、取 key 的字段。revenue 有两张子榜，单独处理 */
const BOARDS = {
  tools: { file: "content/dist/tools/index.json", field: "domain" },
  github: { file: "content/dist/github/index.json", field: "fullName" },
  models: { file: "content/dist/models/index.json", field: "slug" },
  trends: { file: "content/dist/trends/index.json", field: "slug" },
  revenue: { file: "content/dist/revenue/index.json", field: "domain" },
};

let failures = 0;
const detail = [];

function fail(target, message) {
  failures += 1;
  detail.push(`${target}：${message}`);
}

function readJson(rel) {
  const file = path.join(ROOT, rel);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** 名次表：key -> rank */
function rankTable(board) {
  const cfg = BOARDS[board];
  const data = readJson(cfg.file);
  if (!data) return null;
  const rows = board === "revenue" ? data.scale : data;
  if (!Array.isArray(rows)) return null;
  return new Map(rows.map((r) => [r[cfg.field], r.rank]));
}

const RANKS = Object.fromEntries(Object.keys(BOARDS).map((b) => [b, rankTable(b)]));
const GROWTH = (() => {
  const data = readJson(BOARDS.revenue.file);
  if (!data || !Array.isArray(data.growth)) return null;
  return new Map(data.growth.map((r) => [r.domain, r.rank]));
})();

/**
 * 取一段 HTML 里某榜的链接顺序（去重，保持首次出现顺序）。
 * 详情页/推荐位不算：调用方只把「列表容器内部」的片段传进来。
 */
function linkOrder(segment, board) {
  const out = [];
  const re = new RegExp(`href="/${board}/([^"?#]+)"`, "g");
  for (const m of segment.matchAll(re)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** 从起点标记切到 </main>，得到列表容器片段 */
function sliceFrom(html, marker) {
  const start = marker ? html.indexOf(marker) : 0;
  if (start < 0) return null;
  const end = html.indexOf("</main>", start);
  return html.slice(start, end > start ? end : start + 400_000);
}

/** 断言一段链接序列的名次单调不减（并列合法），返回 {checked, inverted} */
function checkMonotonic(keys, ranks) {
  const seq = keys.map((k) => ranks.get(k)).filter((r) => typeof r === "number");
  let inverted = 0;
  let firstBreak = null;
  for (let i = 1; i < seq.length; i += 1) {
    if (seq[i] < seq[i - 1]) {
      inverted += 1;
      if (!firstBreak) firstBreak = { at: i + 1, prev: seq[i - 1], cur: seq[i] };
    }
  }
  return { checked: seq.length, inverted, firstBreak };
}

/** 检查一个页面（可指定容器标记与用哪张榜的名次表） */
function checkPage(rel, board, marker, ranks, label) {
  const file = path.join(DIST, rel);
  if (!existsSync(file)) return;
  const html = readFileSync(file, "utf8");
  const segment = sliceFrom(html, marker);
  if (!segment) return;
  const keys = linkOrder(segment, board);
  if (keys.length < 2) return;
  const { checked, inverted, firstBreak } = checkMonotonic(keys, ranks);
  if (checked < 2) return;
  if (inverted > 0) {
    fail(
      `${label ?? rel}`,
      `第 ${firstBreak.at} 条名次逆序（#${firstBreak.prev} → #${firstBreak.cur}），共 ${inverted} 处`,
    );
  }
}

// 1. 首页五榜：首页没有列表容器标记，用全页顺序（首页不含「今日速览」那种旁支链接）
const homeFile = path.join(DIST, "index.html");
if (existsSync(homeFile)) {
  const home = readFileSync(homeFile, "utf8");
  for (const board of Object.keys(BOARDS)) {
    const ranks = RANKS[board];
    if (!ranks) continue;
    const keys = linkOrder(home, board);
    if (keys.length < 2) continue;
    const { checked, inverted, firstBreak } = checkMonotonic(keys, ranks);
    if (checked >= 2 && inverted > 0) {
      fail("首页", `${board} 榜第 ${firstBreak.at} 条名次逆序（#${firstBreak.prev} → #${firstBreak.cur}）`);
    }
  }
}

// 2. 各榜索引页 + 全部 page/N + 公开版索引页
for (const board of Object.keys(BOARDS)) {
  const ranks = RANKS[board];
  if (!ranks) continue;
  // 收入榜页面里两张子榜共用一个前缀，必须按容器切开，否则 growth 的行会被
  // 用 scale 的名次表解读，产生一堆假逆序。
  if (board === "revenue") {
    const pages = ["revenue/index.html"].concat(
      listPageFiles("revenue").map((p) => path.relative(DIST, p)),
    );
    for (const rel of pages) {
      const file = path.join(DIST, rel);
      if (!existsSync(file)) continue;
      const html = readFileSync(file, "utf8");
      const scaleStart = html.indexOf('id="list-rows"');
      const growthStart = html.indexOf('id="list-rows-growth"');
      const mainEnd = html.indexOf("</main>", scaleStart > 0 ? scaleStart : 0);
      if (scaleStart >= 0) {
        const seg = html.slice(scaleStart, growthStart > scaleStart ? growthStart : mainEnd);
        const { checked, inverted } = checkMonotonic(linkOrder(seg, "revenue"), ranks);
        if (checked >= 2 && inverted > 0) fail(rel, `规模榜 ${inverted} 处名次逆序`);
      }
      if (growthStart >= 0 && GROWTH) {
        const { checked, inverted } = checkMonotonic(linkOrder(html.slice(growthStart, mainEnd), "revenue"), GROWTH);
        if (checked >= 2 && inverted > 0) fail(rel, `增长榜 ${inverted} 处名次逆序`);
      }
    }
  } else {
    checkPage(`${board}/index.html`, board, "data-static-rows", ranks);
    for (const p of listPageFiles(board)) {
      checkPage(path.relative(DIST, p), board, "data-static-rows", ranks);
    }
  }
  // 公开版（锁版）索引页：匿名用户看到的就是这一页
  checkPage(`pub/${board}/index.html`, board, null, ranks, `pub/${board}（公开版）`);
}

/** 某榜的 page/N/index.html 列表（数字序，便于失败时按页码排查） */
function listPageFiles(board) {
  const dir = path.join(DIST, board, "page");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^\d+$/.test(name) && existsSync(path.join(dir, name, "index.html")))
    .sort((a, b) => Number(a) - Number(b))
    .map((name) => path.join(dir, name, "index.html"));
}

if (failures > 0) {
  console.error(`✗ 榜单顺序断言失败（${failures} 处）：`);
  for (const line of detail.slice(0, 20)) console.error(`  ${line}`);
  if (detail.length > 20) console.error(`  …另有 ${detail.length - 20} 处`);
  process.exit(1);
}
console.log("✓ 榜单顺序断言通过：首页 / 各榜索引 / 全部分页 / 公开版 均按名次递增");
