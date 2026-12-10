/**
 * 付费墙路径判定的用例。
 *
 * 这些用例存在的理由：静态托管把 /tools、/tools/、/tools/index.html、//TOOLS//index.html
 * 都当成同一个文件，而门禁只认字符串。少写一条大小写/斜杠/编码的等价形式，
 * 就等于留了一条「把 URL 换个写法就拿到全量」的后门。
 *
 * 运行：npx tsx scripts/check/gate-cases.ts
 */
import { classify, normalizePath } from "../../apps/site/src/lib/gate";

interface Case {
  url: string;
  kind: "pub" | "data" | "board" | "locked" | "other";
  root?: string;
  list?: boolean;
  publicData?: boolean;
}

/**
 * 用 new URL 走一遍，确保 query / 编码的处理与真实请求一致。
 * 注意 `//x` 开头会被解析成 protocol-relative（host 变成 x），
 * 所以折叠斜杠的用例必须给完整 URL，否则测的就不是 pathname 了。
 */
function verdictOf(raw: string) {
  const full = raw.startsWith("//") ? `https://horizons.tools${raw}` : raw;
  return classify(new URL(full, "https://horizons.tools").pathname);
}

const CASES: Case[] = [
  // 五张榜：所有等价写法都必须落进 board
  { url: "/tools", kind: "board", root: "/tools", list: true },
  { url: "/tools/", kind: "board", root: "/tools", list: true },
  { url: "/tools/index.html", kind: "board", root: "/tools", list: true },
  { url: "//tools//index.html", kind: "board", root: "/tools", list: true },
  { url: "/TOOLS", kind: "board", root: "/tools", list: true },
  { url: "/Tools/Index.HTML", kind: "board", root: "/tools", list: true },
  { url: "/tools?q=abc&sort=visits", kind: "board", root: "/tools", list: true },
  { url: "/tools/page/2", kind: "board", root: "/tools", list: true },
  { url: "/tools/page/17/index.html", kind: "board", root: "/tools", list: true },
  { url: "/tools/cursor.com", kind: "board", root: "/tools", list: false },
  { url: "/tools/Cursor.COM/", kind: "board", root: "/tools", list: false },
  { url: "/tools%2Fcursor.com", kind: "board", root: "/tools", list: false },
  { url: "/revenue", kind: "board", root: "/revenue", list: true },
  { url: "/revenue/suno.com", kind: "board", root: "/revenue", list: false },
  { url: "/github", kind: "board", root: "/github", list: true },
  { url: "/github/owner/repo", kind: "board", root: "/github", list: false },
  { url: "/trends", kind: "board", root: "/trends", list: true },
  { url: "/trends/mcp-proxy", kind: "board", root: "/trends", list: false },
  { url: "/models", kind: "board", root: "/models", list: true },
  { url: "/models/gpt-6-1-sol-pro", kind: "board", root: "/models", list: false },

  // 全量 JSON：整张榜的数据源，除白名单外一律锁
  { url: "/data/tools.json", kind: "data", publicData: false },
  { url: "/DATA/Tools.JSON", kind: "data", publicData: false },
  { url: "/data/revenue.json", kind: "data", publicData: false },
  { url: "/data/field-health.json", kind: "data", publicData: true },

  // 整类会员内容
  { url: "/opportunity", kind: "locked", root: "/opportunity" },
  { url: "/opportunity/2026-w12", kind: "locked", root: "/opportunity" },
  { url: "/daily", kind: "locked", root: "/daily" },
  { url: "/daily/2026-12-10", kind: "locked", root: "/daily" },

  // 公开版投递目录：不能被直接访问
  { url: "/pub", kind: "pub" },
  { url: "/pub/tools", kind: "pub" },
  { url: "/pub/tools/index.html", kind: "pub" },
  { url: "/PUB/Tools/", kind: "pub" },

  // 不能误伤：前缀相近的路径必须原样放行
  { url: "/", kind: "other" },
  { url: "/pricing", kind: "other" },
  { url: "/membership", kind: "other" },
  { url: "/tools-cn", kind: "other" },
  { url: "/revenuefoo", kind: "other" },
  { url: "/daily-digest", kind: "other" },
  { url: "/data", kind: "other" },
  { url: "/screenshots/tools.png", kind: "other" },
  // protocol-relative 写法：host 被当成 tools，pathname 只剩 //index.html
  { url: "//index.html", kind: "other" },
];

let failed = 0;

for (const c of CASES) {
  const got = verdictOf(c.url);
  const problems: string[] = [];
  if (got.kind !== c.kind) problems.push(`kind=${got.kind} 期望 ${c.kind}`);
  if (c.root !== undefined && got.root !== c.root) problems.push(`root=${got.root} 期望 ${c.root}`);
  if (c.list !== undefined && got.list !== c.list) problems.push(`list=${got.list} 期望 ${c.list}`);
  if (c.publicData !== undefined && got.publicData !== c.publicData) {
    problems.push(`publicData=${got.publicData} 期望 ${c.publicData}`);
  }
  if (problems.length) {
    failed += 1;
    console.error(`✗ ${c.url}\n    ${problems.join("; ")}`);
  }
}

// normalizePath 的畸形输入不能抛异常（抛了就变成 500，等于绕过锁页）
for (const bad of ["/%E0%A4%A", "/tools/%zz", "////", ""]) {
  try {
    normalizePath(bad);
  } catch (err) {
    failed += 1;
    console.error(`✗ normalizePath(${JSON.stringify(bad)}) 抛出异常：${String(err)}`);
  }
}

if (failed > 0) {
  console.error(`\n路径判定 ${failed} 条不通过`);
  process.exit(1);
}
console.info(`✓ 路径判定 ${CASES.length} 条 + 畸形输入 4 条全部通过`);