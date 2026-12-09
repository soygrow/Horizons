/**
 * 官方博客结构探针。
 *
 * `sources/official.ts` 里的正则都是照各家 HTML 手写的 —— 站点一改版，
 * 正则就静默失效：不报错、不告警，只是那个源从此一条也采不到。
 * 加新站或怀疑漏采时先跑这个，看清结构再写正则。
 *
 *   tsx scripts/fetch/daily/official-probe.ts
 *     体检现有全部站点：命中几条、丢了几条无日期的、前 3 条长什么样
 *
 *   tsx scripts/fetch/daily/official-probe.ts --url=<页面地址>
 *     探测一个候选站：列出页面上疑似文章链接、日期样本、首个链接附近的 HTML
 */

import { getText } from "./http";
import { SITES, nearbyDate } from "./sources/official";

/** 从任意页面里挑出「看起来像文章」的链接，用于起草新站正则 */
const LINK_RE = /href="(\/[^"]*?(?:news|blog|post|article|research)[^"]*)"/gi;

function sample(html: string, url: string, limit = 3): void {
  const raw = html.slice(0, 12_000).replace(/\s+/g, " ");
  console.log(`  页面 ${Math.round(html.length / 1024)}KB`);
  console.log(`  日期样本：${dateSamples(html).join(" / ") || "（未找到）"}`);
  console.log(`  链接样本：`);
  const seen = new Set<string>();
  for (const m of html.matchAll(LINK_RE)) {
    const p = m[1];
    if (seen.has(p)) continue;
    seen.add(p);
    console.log(`    ${p}`);
    if (seen.size >= limit) break;
  }
  const first = html.match(LINK_RE);
  if (first) {
    const at = first.index ?? 0;
    console.log(`  首个链接前后文（${url}）：`);
    console.log(`    ${raw.slice(Math.max(0, Math.round(at * 0.9)), Math.round(at * 0.9) + 400)}`);
  }
}

function dateSamples(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/\b(20\d{2}-\d{2}-\d{2})[T ]?\d{0,2}:?\d{0,2}/g)) out.add(m[1]);
  for (const m of html.matchAll(/\b([A-Z][a-z]{2})[a-z]* \d{1,2}, (20\d{2})\b/g)) out.add(`${m[1]} ${m[2]}`);
  return [...out].slice(0, 6);
}

async function probeOne(url: string): Promise<void> {
  console.log(`\n${url}`);
  let html: string;
  try {
    html = await getText(url, { timeoutMs: 20_000, retries: 1 });
  } catch (e) {
    console.log(`  抓取失败：${(e as Error).message}`);
    return;
  }
  if (!/<html|<body|<!doctype/i.test(html.slice(0, 2000))) {
    console.log(`  不是 HTML（可能是 feed 或错误页），前 80 字节：${html.slice(0, 80)}`);
    return;
  }
  sample(html, url);
}

async function checkSites(): Promise<void> {
  for (const site of SITES) {
    console.log(`\n=== ${site.key}（${site.label}）`);
    console.log(`  ${site.listUrl}`);
    let html: string;
    try {
      html = await getText(site.listUrl, { timeoutMs: 20_000, retries: 1 });
    } catch (e) {
      console.log(`  抓取失败：${(e as Error).message}`);
      continue;
    }
    const re = new RegExp(
      site.itemRe.source,
      site.itemRe.flags.includes("g") ? site.itemRe.flags : `${site.itemRe.flags}g`,
    );
    const hits = [...html.matchAll(re)];
    let undated = 0;
    console.log(`  ${Math.round(html.length / 1024)}KB，itemRe 命中 ${hits.length} 条`);
    if (hits.length === 0) {
      console.log("  ⚠ 正则失效，结构已变 —— 用 --url 看新结构");
      sample(html, site.listUrl);
      continue;
    }
    for (const [i, m] of hits.slice(0, 3).entries()) {
      const href = m[1];
      const title = (m[2] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 50);
      const publishedAt =
        (site.dateFromPath ? site.dateFromPath(href) : null) ?? nearbyDate(html, m.index ?? 0);
      if (!publishedAt) undated++;
      console.log(`    ${i + 1}. ${title} | ${publishedAt ?? "无日期"}`);
    }
    if (undated > 0) console.log(`  ⚠ 前 3 条里 ${undated} 条解析不出日期`);
  }
}

async function main(): Promise<void> {
  const urlArg = process.argv.find((a) => a.startsWith("--url="));
  if (urlArg) {
    await probeOne(urlArg.slice("--url=".length));
    return;
  }
  if (process.argv.includes("--help")) {
    console.log("用法：official-probe.ts [--url=<页面地址>]");
    return;
  }
  await checkSites();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});