/**
 * 后台「外部目录源导入」的执行体（由 .github/workflows/import-tools.yml 调用）。
 *
 * 与 fetch-staging 的关系：
 *   - fetch-staging 的 `--domains` 是「人工点名」：抓官网 meta 造卡片，
 *     后面接富化/判定/翻译/落库一整套；
 *   - 这条线是「从目录站发现域名」：只拿域名 + 名称 + 简介，**不买流量**；
 *     入库前统一做一次 LLM 处理，同时产出中文简介与「是不是 AI 工具」的结论
 *     （见 scripts/fetch/ai-triage.ts）。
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
import { triageInPlace, VERDICT_LABEL, type TriageCheck } from "../fetch/ai-triage";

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

/** 待落库的条目：triage 会在落库前补上 check 与中文简介 */
type PickedTool = ImportedTool & {
  source: SourceKey;
  check?: TriageCheck;
  descriptionSource?: string;
};

function cardOf(t: PickedTool, now: string): Record<string, unknown> {
  return {
    id: `tool-${t.domain.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`,
    name: t.name,
    domain: t.domain,
    url: `https://${t.domain}`,
    description: t.description || `${t.name} 官网`,
    // 译文来自模型时标 ai，否则是源站原文
    descriptionSource: t.descriptionSource ?? "source",
    /*
     * AI 判定跟着条目进候选池：这张卡是人工审核时唯一能看到「为什么建议收/跳过」的地方，
     * 按 queue 里的 reason 直接读即可，不必回 Actions 日志里翻。
     */
    aiCheck: t.check ?? null,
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
    importSource: t.source,
  };
}

/**
 * 回填：给「已经进候选池、但还没有 AI 判定」的条目重跑中文简介与判定。
 *
 * 为什么需要独立一条路径：判定与翻译都晚于导入上线，先跑过的那批卡片里只有英文简介，
 * 后台也就不会出现「AI 推荐 / 非 AI」。重跑导入没用 —— 去重会把它们全跳过。
 *
 * 只捞 candidate：已发布/已拒绝的条目再改简介没有意义，反而会动到线上快照。
 * by=rule 的也一起捞，那样 LLM key 补上之后重跑能把规则判定换成模型判定。
 */
async function retriage(client: D1Client, jobId: string): Promise<void> {
  const { results } = await client.query<{
    item_key: string;
    status: string;
    kind: string;
    source: string | null;
    card: string | null;
  }>(
    `SELECT item_key, status, kind, source, card
       FROM board_items
      WHERE board = ?
        AND source IS NOT NULL
        AND status = 'candidate'
        AND (json_extract(card, '$.aiCheck') IS NULL
             OR json_extract(card, '$.aiCheck.by') = 'rule')
      LIMIT 1000`,
    [BOARD],
  );

  const rows = (results ?? []).filter((r) => r.source && r.source in SOURCES);
  if (rows.length === 0) {
    console.log("[retriage] 没有待回填的条目");
    if (jobId) {
      await setJobResult(jobId, { mode: "retriage", added: 0, at: new Date().toISOString() });
    }
    return;
  }

  console.log(`[retriage] 待回填 ${rows.length} 条`);

  const parsed = rows.map((r) => {
    let card: Record<string, unknown> = {};
    try {
      card = JSON.parse(r.card ?? "{}") as Record<string, unknown>;
    } catch {
      card = {};
    }
    const tool: PickedTool = {
      name: typeof card.name === "string" && card.name ? card.name : r.item_key,
      domain: r.item_key,
      description: typeof card.description === "string" ? card.description : "",
      sourceUrl:
        typeof card.sourceUrl === "string" ? card.sourceUrl : `https://${r.item_key}`,
      source: r.source as SourceKey,
    };
    return { row: r, card, tool };
  });

  const triage = await triageInPlace(
    parsed.map((p) => p.tool),
    (m) => console.log(m),
  );

  const now = new Date().toISOString();
  const items: BoardItemInput[] = parsed.map(({ row, card, tool }) => ({
    itemKey: row.item_key,
    name: tool.name,
    url: typeof card.url === "string" ? card.url : `https://${row.item_key}`,
    cats: Array.isArray(card.categories) ? (card.categories as string[]) : ["Other"],
    // 状态原样带回：这里只补卡片内容，不改条目在队列里的位置
    status: row.status as BoardItemInput["status"],
    kind: row.kind as BoardItemInput["kind"],
    source: row.source,
    judge: {
      reason: tool.check
        ? `${VERDICT_LABEL[tool.check.verdict]}：${tool.check.reason}`
        : "外部目录导入",
      at: now,
    },
    card: {
      ...card,
      description: tool.description || card.description,
      descriptionSource: tool.descriptionSource ?? card.descriptionSource ?? "source",
      aiCheck: tool.check ?? null,
    },
  }));

  const saved = await syncCandidates(BOARD, items);
  console.log(`[retriage] 已更新 ${saved} 条`);
  console.log(
    `[retriage] 判定：收录 ${triage.collect} / 待确认 ${triage.review} / 跳过 ${triage.skip}` +
      `｜中文简介 ${triage.translated} 条｜退回规则 ${triage.fallback + triage.failed} 条`,
  );

  const summ = process.env.GITHUB_STEP_SUMMARY;
  if (summ) {
    const fs = await import("node:fs");
    fs.appendFileSync(
      summ,
      [
        "### 目录导入回填（中文简介 + AI 判定）",
        `- 待回填：${rows.length}`,
        `- 已更新：${saved}`,
        `- AI 判定：建议收录 ${triage.collect} / 待确认 ${triage.review} / 建议跳过 ${triage.skip}`,
        `- 中文简介：${triage.translated} 条由模型翻译`,
        `- 退回关键词规则：${triage.fallback + triage.failed}`,
        "",
      ].join("\n"),
    );
  }

  if (jobId) {
    await setJobResult(jobId, {
      mode: "retriage",
      added: saved,
      ai: {
        collect: triage.collect,
        review: triage.review,
        skip: triage.skip,
        translated: triage.translated,
        fallback: triage.fallback + triage.failed,
      },
      at: now,
    });
  }
}

async function main(): Promise<void> {
  const sources = parseSources(arg("source"));
  const wanted = Math.max(
    1,
    Math.min(Number(arg("count") ?? DEFAULT_COUNT) || DEFAULT_COUNT, MAX_COUNT),
  );
  const jobId = arg("job-id") ?? "";
  const dry = process.argv.includes("--dry");

  // 回填模式不采集、不读源站，只走候选池；放在最前面免得白抓一遍
  if (process.argv.includes("--retriage")) {
    if (!d1Configured()) {
      console.error("[retriage] 未配置 D1 通道（CLOUDFLARE_API_TOKEN / ACCOUNT_ID / D1_DATABASE_ID）");
      process.exitCode = 1;
      return;
    }
    await retriage(createD1Client(), jobId);
    return;
  }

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
  const picked: PickedTool[] = fresh.slice(0, wanted);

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

  /* -------------------- 中文简介 + 是否 AI 工具 -------------------- */
  // 放在去重之后：去重前调用等于给「最后也不会入库」的条目白付一次 LLM 钱
  const triage = await triageInPlace(picked, (m) => console.log(m));
  console.log(
    `[import] AI 判定：收录 ${triage.collect} / 待确认 ${triage.review} / 跳过 ${triage.skip}` +
      `｜中文简介 ${triage.translated} 条` +
      `｜退回规则 ${triage.fallback + triage.failed} 条`,
  );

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
    /*
     * 理由带上前面的建议：候选池的「判定」列显示的就是这句，
     * 不写 tier —— 目录导入只有一行英文简介，钉档位会让人以为这是结论。
     */
    judge: {
      reason: t.check
        ? `${VERDICT_LABEL[t.check.verdict]}：${t.check.reason}`
        : `外部目录导入：${SOURCE_LABEL[t.source]}`,
      at: now,
    },
    card: cardOf(t, now),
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
    /** 本次的 AI 判定分布，后台据此提示「建议跳过 N 条」 */
    ai: {
      collect: triage.collect,
      review: triage.review,
      skip: triage.skip,
      translated: triage.translated,
      fallback: triage.fallback + triage.failed,
    },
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
      `- AI 判定：建议收录 ${triage.collect} / 待确认 ${triage.review} / 建议跳过 ${triage.skip}`,
      ...(triage.fallback + triage.failed > 0
        ? [`- 退回关键词规则（LLM 不可用）：${triage.fallback + triage.failed}`]
        : []),
      `- 中文简介：${triage.translated} 条由模型翻译`,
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
