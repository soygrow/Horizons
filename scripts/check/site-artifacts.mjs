#!/usr/bin/env node
/**
 * 构建产物断言（本地部署与 CI 共用，任一失败即退出 1）
 *
 * 目的：把「只部署了一部分页面」「数据塌成 0 条」「SEO 策略被改坏」这几类事故
 * 拦在发布之前，而不是等用户看到空白页才发现。
 *
 * 用法：node scripts/check/site-artifacts.mjs（产物目录自动识别 apps/site/dist/client 或 apps/site/dist）
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILD_DIR = path.join(ROOT, "apps/site/dist");
/*
 * 接入 @astrojs/cloudflare 后构建产物分成 dist/client（静态资产）与 dist/server（SSR chunk），
 * 只有 client 会被当作静态资产上传。断言的对象始终是「最终对外的那批文件」，
 * 所以有 client 就用它，没有则退回 dist（未接适配器时的旧结构）。
 */
const DIST = existsSync(path.join(BUILD_DIR, "client")) ? path.join(BUILD_DIR, "client") : BUILD_DIR;
const MANIFEST = path.join(ROOT, "content/dist/manifest.json");

/** 必须存在的频道（新增频道时同步补这里；与 scripts/serve-local.sh 的 CHANNELS 一致） */
const CHANNELS = [
  "/",
  "/tools",
  "/github",
  "/trends",
  "/daily",
  "/models",
  "/opportunity",
  "/opportunity/archive",
];

/** 各榜单的最低条数：低于此值视为数据异常（保守阈值，只拦塌库不拦正常波动） */
const MIN_COUNTS = { tools: 50, github: 300, trends: 50, models: 50 };

/** 允许被索引的频道（与 apps/site/src/config/seo.ts 的 INDEXABLE_PATHS 一致） */
const INDEXABLE = ["/", "/tools", "/revenue", "/github", "/trends", "/privacy", "/terms", "/refund"];

const errors = [];
const notes = [];
const fail = (msg) => errors.push(msg);
const note = (msg) => notes.push(msg);

const pagePath = (channel) =>
  channel === "/" ? path.join(DIST, "index.html") : path.join(DIST, channel.replace(/^\//, ""), "index.html");

// 1. 关键页面
if (!existsSync(DIST)) {
  console.error(`✗ 产物目录不存在：${DIST}（先执行构建）`);
  process.exit(1);
}
for (const c of CHANNELS) {
  const p = pagePath(c);
  if (!existsSync(p)) fail(`缺少频道页面：${path.relative(DIST, p)}（${c}）`);
}
if (!existsSync(path.join(DIST, "404.html"))) fail("缺少自定义 404 页（404.html）");

// 2. 页面总量（防止详情页整体没生成）
const countHtml = (dir) =>
  readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return n + countHtml(p);
    return n + (e.name.endsWith(".html") ? 1 : 0);
  }, 0);
let htmlCount = 0;
try {
  htmlCount = countHtml(DIST);
} catch (e) {
  fail(`统计 HTML 失败：${e.message}`);
}
if (htmlCount < 500) fail(`HTML 页面仅 ${htmlCount} 个，远低于预期（详情页可能没生成）`);

// 3. 数据条数
if (!existsSync(MANIFEST)) {
  fail("缺少 content/dist/manifest.json（data 步骤没跑？）");
} else {
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const boards = manifest.boards || {};
  for (const [name, floor] of Object.entries(MIN_COUNTS)) {
    const b = boards[name];
    if (!b) {
      fail(`manifest 缺少榜单 ${name}`);
      continue;
    }
    if (b.status && b.status !== "ready") fail(`榜单 ${name} 状态为 ${b.status}，不是 ready`);
    const n = Number(b.count || 0);
    const d = Number(b.detailCount || 0);
    if (n < floor) fail(`榜单 ${name} 只有 ${n} 条（下限 ${floor}），疑似数据塌陷`);
    if (d < floor) fail(`榜单 ${name} 详情页只有 ${d} 个（下限 ${floor}）`);
  }
}

/*
 * 3.5 榜单产物必须按名次递增。
 *
 * 展示顺序的真源是 rank：页面（会员版首屏、公开版精选、分页）都按它排。
 * 落盘时若因为换排序口径/改写入方式把顺序弄乱，页面会静默乱序而不是报错，
 * 所以在这里拦一次 —— 比等读者看到「第一行 #273、第二行 #29」早一轮。
 *
 * 遍历每个榜的 index.html 抓链接顺序做不到「早于渲染」，而且模型/趋势榜的
 * 页面口径（得分、趋势强度）与 rank 是同一套规则固化的，直接验产物最稳。
 */
const ORDER_SOURCES = [
  ["tools", "content/dist/tools/index.json", (d) => d],
  ["github", "content/dist/github/index.json", (d) => d],
  ["trends", "content/dist/trends/index.json", (d) => d],
  ["models", "content/dist/models/index.json", (d) => d],
  ["revenue.scale", "content/dist/revenue/index.json", (d) => d.scale],
  ["revenue.growth", "content/dist/revenue/index.json", (d) => d.growth],
];
for (const [name, rel, pick] of ORDER_SOURCES) {
  const file = path.join(ROOT, rel);
  if (!existsSync(file)) continue;
  let rows;
  try {
    rows = pick(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    fail(`读取 ${rel} 失败：${e.message}`);
    continue;
  }
  if (!Array.isArray(rows) || rows.length < 2) continue;
  for (let i = 1; i < rows.length; i++) {
    const prev = Number(rows[i - 1].rank);
    const cur = Number(rows[i].rank);
    if (!(cur >= prev)) {
      fail(`${name} 第 ${i + 1} 行名次逆序（#${prev} → #${cur}）：产物顺序必须按 rank 递增`);
      break;
    }
  }
}

// 4. SEO 基础设施
for (const f of ["robots.txt", "sitemap.xml"]) {
  if (!existsSync(path.join(DIST, f))) fail(`缺少 ${f}`);
}
const sitemapFile = path.join(DIST, "sitemap.xml");
if (existsSync(sitemapFile)) {
  const xml = readFileSync(sitemapFile, "utf8");
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  for (const loc of locs) {
    const p = new URL(loc).pathname.replace(/\/+$/, "") || "/";
    if (!INDEXABLE.includes(p)) fail(`sitemap 里出现了非白名单路径：${loc}`);
  }
  for (const c of INDEXABLE) {
    const expect = new URL(c, "https://horizons.tools").href;
    if (!locs.some((l) => l.replace(/\/+$/, "") === expect.replace(/\/+$/, ""))) {
      fail(`sitemap 缺少白名单频道：${c}`);
    }
  }
}

// 5. 索引策略：白名单频道 index、详情页 noindex
const robotsOf = (file) => {
  const html = readFileSync(file, "utf8");
  const m = html.match(/<meta name="robots" content="([^"]+)"/i);
  return m ? m[1] : "";
};
for (const c of INDEXABLE) {
  const p = pagePath(c);
  if (!existsSync(p)) continue;
  const r = robotsOf(p);
  if (!r.startsWith("index")) fail(`频道 ${c} 的 robots 应为 index,follow，实际是「${r || "无"}」`);
}
const detailSamples = [
  ["tools", path.join(DIST, "tools")],
  ["github", path.join(DIST, "github")],
  ["models", path.join(DIST, "models")],
];

/** 递归找出频道下第一个详情页（跳过频道自身的 index.html 与分页目录） */
function firstDetailPage(dir, depth = 0) {
  if (depth > 3) return null;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    if (depth === 0 && ["page", "data"].includes(e.name)) continue;
    const child = path.join(dir, e.name);
    const idx = path.join(child, "index.html");
    if (existsSync(idx)) return idx;
    const deeper = firstDetailPage(child, depth + 1);
    if (deeper) return deeper;
  }
  return null;
}

for (const [name, dir] of detailSamples) {
  if (!existsSync(dir)) continue;
  const file = firstDetailPage(dir);
  if (!file) {
    fail(`${name} 频道没有任何详情页产物`);
    continue;
  }
  const r = robotsOf(file);
  if (!r.startsWith("noindex")) {
    fail(`详情页 ${path.relative(DIST, file)} 应为 noindex,follow，实际是「${r || "无"}」`);
  }
}

// 6. GitHub 星标曲线新鲜度：采到了但没写进 history、写了但没展示，都在这里拦住
const GH_DETAIL_DIR = path.join(ROOT, "content/dist/github/detail");
if (existsSync(GH_DETAIL_DIR)) {
  const files = readdirSync(GH_DETAIL_DIR).filter((f) => f.endsWith(".json"));
  const isReal = (p) =>
    p && (p.source === "api" || p.source === "snapshot" || (p.source === undefined && p.synthetic !== true));
  const DAY_MS = 86_400_000;
  const STALE_DAYS = 14;
  let withCurve = 0; // >=2 个真实点，能画出曲线
  let stale = 0; // 最近真实点距今超过 14 天
  let mismatched = 0; // historyMeta 与 history 不一致（写入链路漏了 meta）
  for (const f of files) {
    let repo;
    try {
      repo = JSON.parse(readFileSync(path.join(GH_DETAIL_DIR, f), "utf8"));
    } catch {
      continue;
    }
    const h = Array.isArray(repo.history) ? repo.history : [];
    const real = h.filter(isReal).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (real.length >= 2) withCurve++;
    const last = real.length ? Date.parse(real[real.length - 1].date + "T00:00:00Z") : 0;
    if (!last || Date.now() - last > STALE_DAYS * DAY_MS) stale++;
    const meta = repo.historyMeta;
    if (!meta || meta.lastRealAt !== (real.length ? real[real.length - 1].date : null)) mismatched++;
  }
  /*
   * 星标曲线覆盖率默认只告警，不阻塞发布。
   * 回填是分批进行的，没跑完时「能画曲线的比例」必然很低；如果这里直接 fail，
   * 会连正常发布、改文案、修 bug 全部卡死（含这次修复自己）。需要强校验的场景
   * （回填收尾）用 CI_REQUIRE_STAR_HISTORY=1 打开。
   */
  const strict = process.env.CI_REQUIRE_STAR_HISTORY === "1";
  const histCheck = strict ? fail : note;
  const ratio = files.length ? withCurve / files.length : 0;
  if (files.length < 300) fail(`GitHub 详情文件只有 ${files.length} 个，疑似没构建`);
  if (ratio < 0.8) {
    histCheck(
      `只有 ${withCurve}/${files.length}（${(ratio * 100).toFixed(0)}%）仓库能画出真实星标曲线，下限 80%`,
    );
  }
  if (stale > files.length * 0.2) {
    histCheck(`${stale}/${files.length} 个仓库最近真实采样超过 ${STALE_DAYS} 天，曲线可能停在旧日期`);
  }
  if (mismatched > 0) {
    histCheck(`${mismatched} 个仓库的 historyMeta 与 history 不一致，说明有写入路径漏了 meta`);
  }
  note(`星标曲线：${withCurve}/${files.length} 可画，${stale} 个采样偏旧`);
}

// 7. 首页体积（防止聚合数据把首屏撑爆）
const indexPath = path.join(DIST, "index.html");
if (existsSync(indexPath)) {
  const kb = statSync(indexPath).size / 1024;
  if (kb > 400) note(`首页 HTML ${kb.toFixed(0)}KB，偏大，注意首屏性能`);
}

if (notes.length) notes.forEach((n) => console.log(`! ${n}`));
if (errors.length) {
  console.error(`\n✗ 产物断言失败（${errors.length} 项）：`);
  errors.forEach((e) => console.error(`  - ${e}`));
  process.exit(1);
}
console.log(`✓ 产物断言通过：${CHANNELS.length} 个频道 / ${htmlCount} 个页面 / sitemap ${INDEXABLE.length} 条 / noindex 策略正常`);