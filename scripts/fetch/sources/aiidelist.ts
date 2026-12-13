/**
 * AI IDE List 采集源：AI IDE / 编码代理 / App Builder 目录。
 *
 * 这个站对采集最友好，原生提供 markdown 版本：
 *  - `/index.md` 直接列出全部工具（约 80 条），每行是
 *    `- [名称](https://aiidelist.com/ide/xxx.md): 一句话简介`；
 *  - 每个工具页的 `.md` 里带 `- [Official website](https://...)`。
 *
 * 限制：规模小（80 条）且偏「AI IDE / 编码工具」，定位是补充源，
 * 不能当主力 —— 想靠它把候选池做厚是不现实的。
 *
 * 另外 `index.md` 本身没有官网域名，必须逐条抓工具页才有；
 * 80 个页面、每个 10–20KB，并发 4 大约 30 秒。
 */
import { getText, type ImportedTool, nameFromDomain, normalizeDomain, sleep } from "./imported";

const INDEX_URL = "https://aiidelist.com/index.md";
const DETAIL_CONCURRENCY = 4;

const ROW = /^- \[([^\]]+)\]\((https:\/\/aiidelist\.com\/ide\/[^)\s]+\.md)\):\s*(.+)$/gm;
/** 官方站链接：优先显式标注，其次落到该工具页里的第一个外链 */
const OFFICIAL = /\[(?:Official website|Official Website|Website|Homepage)\]\((https?:\/\/[^)\s]+)\)/;
const ANY_LINK = /\]\((https?:\/\/(?!aiidelist\.com)[^)\s]+)\)/;

interface Row {
  name: string;
  mdUrl: string;
  description: string;
}

function parseIndex(md: string): Row[] {
  const rows: Row[] = [];
  for (const m of md.matchAll(ROW)) {
    rows.push({
      name: m[1].trim(),
      mdUrl: m[2],
      description: m[3].trim(),
    });
  }
  return rows;
}

export async function fetchAiIdeList(limit: number): Promise<ImportedTool[]> {
  const index = await getText(INDEX_URL, { timeoutMs: 30_000 });
  if (!index) return [];
  const rows = parseIndex(index);
  if (rows.length === 0) return [];
  console.log(`[aiidelist] index.md 列出 ${rows.length} 个工具`);
  // 有些条目拿不到官网，多抓一些再截断
  const targets = rows.slice(0, Math.min(rows.length, limit * 2));

  const out: ImportedTool[] = [];
  const seen = new Set<string>();
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < targets.length && out.length < limit) {
      const row = targets[cursor++];
      const md = await getText(row.mdUrl, { timeoutMs: 30_000, retries: 1 });
      if (!md) continue;
      const website = (OFFICIAL.exec(md)?.[1] ?? ANY_LINK.exec(md)?.[1] ?? "").trim();
      const domain = normalizeDomain(website);
      if (!domain || seen.has(domain)) continue;
      seen.add(domain);
      out.push({
        name: (row.name || nameFromDomain(domain)).slice(0, 80),
        domain,
        description: row.description.slice(0, 200),
        sourceUrl: row.mdUrl.replace(/\.md$/, ""),
      });
      await sleep(120);
    }
  }

  await Promise.all(Array.from({ length: DETAIL_CONCURRENCY }, () => worker()));
  console.log(`[aiidelist] ${targets.length} 个详情页 → ${out.length} 条拿到官网`);
  return out;
}
