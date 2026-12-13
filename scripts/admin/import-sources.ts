/**
 * 后台「外部目录源导入」的执行体（由 .github/workflows/import-tools.yml 调用）。
 *
 * 与 fetch-staging 的关系：
 *   - fetch-staging 的 `--domains` 是「人工点名」：抓官网 meta 造卡片，
 *     后面接富化/判定/翻译/落库一整套；
 *   - 这条线是「从目录站发现域名」：只拿域名 + 名称 + 简介，直接写候选池
 *     （status=candidate），**不买流量、不做判定、不翻译**。
 *
 * 两者的落库出口是同一个 syncCandidates，所以后台看到的新条目没有区别；
 * 区别只在 source 列（trustmrr / iml / aiidelist），人工审核时能看出这批从哪来。
 *
 * 用法：
 *   pnpm tsx scripts/admin/import-sources.ts --source all --count 300
 *   pnpm tsx scripts/admin/import-sources.ts --source trustmrr --count 100 --dry
 */
import { createD1Client, d1Configured, type D1Client } from "./d1-client";
import { syncCandidates, setJobResult, type BoardItemInput } from "./board-items";
import { fetchTrustMrr } from "../fetch/sources/trustmrr";
import { fetchIndieMakerList } from "../fetch/sources/indiemakerlist";
import { fetchAiIdeList } from "../fetch/sources/aiidelist";
import type { ImportedTool } from "../fetch/sources/imported";

const BOARD = "tools";
/** 单次导入硬上限：D1 是行写配额计费的，一次几千条会把当天额度打穿 */
const MAX_COUNT = 1000;
const DEFAULT_COUNT = 300;

const SOURCES = {
  trustmrr: fetchTrustMrr,
  iml: fetchIndieMakerList,
  aiidelist: fetchAiIdeList,
} as const;
type SourceKey = keyof typeof SOURCES;

const SOURCE_LABEL: Record<SourceKey, string> = {
  trustmrr: "TrustMRR",
  iml: "IndieMakerList",
  aiidelist: "AI IDE List",
};

function arg(flag: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${flag}=`));
  if (hit) return hit.slice(flag.length + 3);
  const i = process.argv.indexOf(`--${flag}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function parseSources(raw: string | undefined): SourceKey[] {
  if (!raw || raw === "all") return Object.keys(SOURCES) as SourceKey[];
  const picked = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is SourceKey => s in SOURCES);
  return picked.length ? picked : (Object.keys(SOURCES) as SourceKey[]);
}

/**
 * 库里已经见过的域名：线上已发榜 + 候选池 + 黑名单。
 *
 * 与后台 checkKnownDomains 同一口径，但这里**不**给 rejected 放行 ——
 * 人工点名时放行是明确意图，批量导入时把上千条被拒过的域名重新塞回池子
 * 只会让审核队列变脏。
 *
 * 只读 item_key，几千行也就几十 KB；分页是为了不吃单次查询的响应上限。
 */
async function loadKnown(client: D1Client): Promise<Set<string>> {
  const known = new Set<string>();

  const listed = await client.query<{ item_key: string }>(
    `SELECT item_key FROM board_listed
      WHERE version = (SELECT val FROM app_config WHERE key = 'config.current_version')
        AND board = ?`,
    [BOARD],
  );
  for (const r of listed.results ?? []) known.add(r.item_key);

  const PAGE = 500;
  for (let offset = 0; ; offset += PAGE) {
    const page = await client.query<{ item_key: string }>(
      `SELECT item_key FROM board_items WHERE board = ? LIMIT ? OFFSET ?`,
      [BOARD, PAGE, offset],
    );
    const rows = page.results ?? [];
    for (const r of rows) known.add(r.item_key);
    if (rows.length < PAGE) break;
  }

  const black = await client.query<{ item_key: string }>(
    `SELECT item_key FROM tool_exclusions WHERE board = ? AND kind = 'blacklisted'`,
    [BOARD],
  );
  for (const r of black.results ?? []) known.add(r.item_key);

  return known;
}

function cardOf(t: ImportedTool, source: SourceKey, now: string): Record<string, unknown> {
  return {
    id: `tool-${t.domain.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`,
    name: t.name,
    domain: t.domain,
    url: `https://${t.domain}`,
    description: t.description || `${t.name} 官网`,
    // 简介取自源站（不是 AI 生成，也不是官网 meta）
    descriptionSource: "source",
    categories: ["Other"],
    industry: "人工智能",
    heatScore: 0,
    phUpvotes: null,
    phComments: null,
    hnPoints: null,
    firstSeenAt: now,
    collectedAt: now,
    verified: "pending",
    sourceType: "directory",
    sourceUrl: t.sourceUrl,
    importSource: source,
  };
}

async function main(): Promise<void> {
  const sources = parseSources(arg("source"));
  const wanted = Math.max(
    1,
    Math.min(Number(arg("count") ?? DEFAULT_COUNT) || DEFAULT_COUNT, MAX_COUNT),
  );
  const jobId = arg("job-id") ?? "";
  const dry = process.argv.includes("--dry");

  console.log(
    `[import] 源=${sources.join(",")} 上限=${wanted} job=[${jobId}]${dry ? "（dry）" : ""}`,
  );

  if (!dry && !d1Configured()) {
    console.error("[import] 未配置 D1 通道（CLOUDFLARE_API_TOKEN / ACCOUNT_ID / D1_DATABASE_ID）");
    process.exitCode = 1;
    return;
  }

  /* ------------------------------ 采集 ------------------------------ */
  const collected: { source: SourceKey; tools: ImportedTool[] }[] = [];
  const failures: { source: SourceKey; reason: string }[] = [];

  for (const source of sources) {
    const started = Date.now();
    try {
      const tools = await SOURCES[source](wanted);
      collected.push({ source, tools });
      console.log(
        `[import] ${SOURCE_LABEL[source]}：${tools.length} 条（${Math.round((Date.now() - started) / 1000)}s）`,
      );
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      failures.push({ source, reason });
      console.warn(`[import] ${SOURCE_LABEL[source]} 失败：${reason}`);
    }
  }

  const allFetched = collected.flatMap(({ source, tools }) =>
    tools.map((t) => ({ ...t, source })),
  );

  if (allFetched.length === 0) {
    const reason = failures.map((f) => `${f.source}: ${f.reason}`).join("; ") || "所有源都返回 0 条";
    console.error(`[import] 没有拿到任何条目（${reason}）`);
    if (jobId) await setJobResult(jobId, { error: reason, at: new Date().toISOString() });
    process.exitCode = 1;
    return;
  }

  /* ------------------------------ 去重 ------------------------------ */
  const seen = new Set<string>();
  const deduped: (ImportedTool & { source: SourceKey })[] = [];
  let duplicatedInBatch = 0;
  for (const t of allFetched) {
    if (seen.has(t.domain)) {
      duplicatedInBatch++;
      continue;
    }
    seen.add(t.domain);
    deduped.push(t);
  }

  let known = new Set<string>();
  if (!dry) {
    const client = createD1Client();
    known = await loadKnown(client);
  }
  const fresh = deduped.filter((t) => !known.has(t.domain));
  const skippedKnown = deduped.length - fresh.length;

  // 多个源都命中时按「源顺序」先到先得，再按域名截断到上限
  const picked = fresh.slice(0, wanted);

  console.log(
    `[import] 抓取 ${allFetched.length} → 批内去重后 ${deduped.length}` +
      ` → 库内已有 ${skippedKnown} → 本轮新增 ${picked.length}`,
  );

  const stats = Object.fromEntries(
    collected.map(({ source, tools }) => [source, tools.length]),
  );

  if (dry) {
    for (const t of picked.slice(0, 20)) {
      console.log(`  [dry] ${t.source}\t${t.domain}\t${t.name}`);
    }
    return;
  }

  /* ------------------------------ 落库 ------------------------------ */
  const now = new Date().toISOString();
  const items: BoardItemInput[] = picked.map((t) => ({
    itemKey: t.domain,
    name: t.name,
    url: `https://${t.domain}`,
    cats: ["Other"],
    status: "candidate",
    kind: "new",
    source: t.source,
    // 只写理由，不写 tier：目录导入没有做判定，钉一个档位会让人以为这是结论
    judge: { reason: `外部目录导入：${SOURCE_LABEL[t.source]}`, at: now },
    card: cardOf(t, t.source, now),
  }));

  const saved = await syncCandidates(BOARD, items);
  console.log(`[import] 已写入候选池 ${saved} 条`);

  const summary = {
    sources: stats,
    fetched: allFetched.length,
    duplicatedInBatch,
    skippedKnown,
    added: picked.length,
    saved,
    failures,
    at: now,
  };

  if (jobId) {
    const ok = await setJobResult(jobId, {
      ...summary,
      imported: picked.map((t) => t.domain),
    });
    if (!ok) {
      console.warn(`::warning::[import] 任务结果没写回 tool_jobs（${jobId}）`);
    }
  }

  // Actions 里便于一步看到新增了什么
  const out = process.env.GITHUB_OUTPUT;
  if (out) {
    const fs = await import("node:fs");
    fs.appendFileSync(out, `added=${picked.length}\n`);
    fs.appendFileSync(out, `skipped=${skippedKnown + duplicatedInBatch}\n`);
  }
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummary) {
    const fs = await import("node:fs");
    const lines = [
      `### 外部目录导入`,
      ``,
      `| 源 | 抓取 |`,
      `|---|---|`,
      ...Object.entries(stats).map(([k, v]) => `| ${SOURCE_LABEL[k as SourceKey]} | ${v} |`),
      ``,
      `- 批内重复：${duplicatedInBatch}`,
      `- 库内已有：${skippedKnown}`,
      `- 写入候选池：${saved}`,
      ...(failures.length
        ? [``, `失败：${failures.map((f) => `${f.source}（${f.reason}）`).join("；")}`]
        : []),
    ];
    fs.appendFileSync(stepSummary, `${lines.join("\n")}\n`);
  }
}

main().catch((e) => {
  console.error("[import] 未捕获异常：", e);
  process.exitCode = 1;
});
