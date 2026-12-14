/**
 * 按 desc-rules 重写已入库工具的简介（存量修复）。
 *
 * 为什么需要它：写作规则活在 prompt 里，只对「此后新生成」的条目生效。
 * 规则改成「60-85 字、以工具名开头、写具体能力」之后：
 *   · 候选池里 215 条还是采集时的英文原文，14 条是 40 字老模板（「面向 X 的 Y 工具」）；
 *   · 线上榜单另有 118 条是上次 --redo-desc 判不合格后保留的旧值。
 * 这些都不会自己变好，只能回读、重写、回写。
 *
 * 用法：
 *   pnpm exec tsx scripts/admin/rewrite-descriptions.ts --scope pending --dry --limit 20
 *   pnpm exec tsx scripts/admin/rewrite-descriptions.ts --scope pending --write
 *   pnpm exec tsx scripts/admin/rewrite-descriptions.ts --scope listed --write
 *   pnpm exec tsx scripts/admin/rewrite-descriptions.ts --scope all --write
 *
 * 档位按材料自动选：
 *   有站内 intro（富化过的条目）→ 完整档，强制 60-85 字；
 *   只有一句 tagline（刚采集进来的）→ 宽松档，长度以原文信息量为准。
 *   后者硬凑 60 字只能靠编，编出来的功能比短简介更糟。
 */

import { DESC_RULES, DESC_RULES_BRIEF, descProblem } from "../fetch/desc-rules";
import { chatJSON, hasLLM, llmLabel } from "../fetch/sources/llm";
import { createD1Client, d1Transport, type D1Statement } from "./d1-client";

const BATCH = 8;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ZH = /[\u4e00-\u9fa5]/;

type Scope = "pending" | "listed" | "all";

interface Row {
  key: string;
  /** board_items.card / board_listed.card */
  card: Record<string, unknown>;
  /** board_listed_details.detail（仅线上榜单） */
  detail?: Record<string, unknown>;
}

interface Rewritten {
  key: string;
  before: string;
  after: string;
  /** 档位：rich = 有 intro，thin = 只有 tagline */
  mode: "rich" | "thin";
  problem: string | null;
}

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (name: string) => {
    const at = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (at < 0) return undefined;
    const hit = argv[at]!;
    if (hit.includes("=")) return hit.slice(hit.indexOf("=") + 1);
    // 空格写法（--limit 20）要取下一个 token；不取的话 Number(true) === 1，
    // 会把「抽 20 条」静默变成「只跑 1 条」
    const next = argv[at + 1];
    return next && !next.startsWith("--") ? next : true;
  };
  const scopeRaw = get("scope");
  const scope: Scope = scopeRaw === "listed" || scopeRaw === "all" ? scopeRaw : "pending";
  const limit = Number(get("limit") ?? 0) || 0;
  return {
    scope,
    limit,
    dry: Boolean(get("dry")) || !get("write"),
    /** 连已经合规的也重写：规则再变一次时用 */
    force: Boolean(get("force")),
  };
}

const s = (v: unknown): string => (typeof v === "string" ? v : "");

/** 站内已有中文介绍：够长才算「材料充足」 */
function introOf(row: Row): string {
  const fromDetail = s((row.detail?.aiInsight as { intro?: string } | undefined)?.intro);
  const fromCard = s((row.card.aiInsight as { intro?: string } | undefined)?.intro);
  const text = fromDetail || fromCard;
  return [...text].length >= 40 ? text.slice(0, 800) : "";
}

function hasRichMaterial(row: Row): boolean {
  return introOf(row) !== "" || (row.detail?.features as unknown[] | undefined)?.length ? true : false;
}

function descOf(row: Row): string {
  return s(row.card.description) || s(row.detail?.description);
}

function rulesFor(mode: "rich" | "thin"): { rules: string; min: number } {
  return mode === "rich" ? { rules: DESC_RULES, min: 55 } : { rules: DESC_RULES_BRIEF, min: 0 };
}

const SYSTEM = (rules: string) => `你是 AI 工具目录的中文编辑。用户给出若干工具，每条含：
name（工具名）、domain（官网域名）、tagline（采集到的简介原文，可能是英文）、
intro（站内已有中文介绍，可能为空）、features（功能标签）、tags（品类标签）、segment（面向人群）。

${rules}
综合这些材料写一条中文简介：有 intro 时以它为准压缩改写，只有 tagline 时翻译并规范句式。
输出 JSON：{"items":[{"id":<原样返回的 id>,"zh":"<中文简介>"}]}，条数与输入一致，不要多余文本。`;

function payloadOf(rows: Row[]): string {
  return JSON.stringify(
    rows.map((row, id) => ({
      id,
      name: s(row.card.name) || row.key,
      domain: row.key,
      tagline: descOf(row).slice(0, 500),
      intro: introOf(row),
      features: ((row.detail?.features ?? row.card.featureTags) as unknown[] | undefined ?? [])
        .slice(0, 8)
        .map((f) => s(f))
        .join(" / "),
      tags: ((row.card.categoryTags ?? []) as unknown[]).slice(0, 6).map((t) => s(t)).join(" / "),
      segment: s(row.card.segmentLabel),
    })),
  );
}

/** 单批重写；返回 key → 结论，不合格也照样返回（由调用方决定是否重试） */
async function rewriteBatch(
  rows: Row[],
  mode: "rich" | "thin",
): Promise<Map<string, { zh: string; problem: string | null }>> {
  const { rules, min } = rulesFor(mode);
  const out = new Map<string, { zh: string; problem: string | null }>();
  const res = await chatJSON<{ items?: Array<{ id?: number; zh?: string }> }>(
    SYSTEM(rules),
    payloadOf(rows),
    2400,
    0.2,
  );
  for (const item of res.items ?? []) {
    const row = typeof item.id === "number" ? rows[item.id] : undefined;
    if (!row) continue;
    const zh = (item.zh ?? "").trim();
    out.set(row.key, { zh, problem: zh ? descProblem(row.card, zh, { min, max: 90 }) : "模型没给简介" });
  }
  return out;
}

/** 单条重试：只针对上一轮不合格的，把不合格原因回灌给模型 */
async function rewriteOne(row: Row, mode: "rich" | "thin", prev: string, problem: string): Promise<string> {
  const { rules } = rulesFor(mode);
  const res = await chatJSON<{ items?: Array<{ zh?: string }> }>(
    `${SYSTEM(rules)}
上一版简介「${prev}」不合格，原因：${problem}。这次只输出一条，务必满足写作要求。`,
    payloadOf([row]),
    // 思考型模型的 reasoning 会先吃掉预算，1180 那次就是 1200 token 全用在思考上、
    // 正文为空（finish_reason=length）。单条重试必须给足
    3000,
    0.2,
  );
  return (res.items?.[0]?.zh ?? "").trim();
}

async function loadRows(
  c: ReturnType<typeof createD1Client>,
  scope: Scope,
  version: string,
): Promise<{ pending: Row[]; listed: Row[] }> {
  const pending: Row[] = [];
  const listed: Row[] = [];

  if (scope === "pending" || scope === "all") {
    const r = await c.query<{ k: string; card: string }>(
      `SELECT item_key AS k, card FROM board_items
       WHERE board='tools' AND kind='new' AND card IS NOT NULL
       ORDER BY rowid DESC`,
      [],
    );
    for (const x of r.results) pending.push({ key: x.k, card: JSON.parse(x.card) as Record<string, unknown> });
  }

  if (scope === "listed" || scope === "all") {
    const r = await c.query<{ k: string; card: string | null; detail: string | null }>(
      `SELECT l.item_key AS k, l.card AS card, d.detail AS detail
       FROM board_listed l LEFT JOIN board_listed_details d
         ON d.board = l.board AND d.item_key = l.item_key AND d.version = l.version
       WHERE l.board='tools' AND l.version=?`,
      [version],
    );
    for (const x of r.results) {
      listed.push({
        key: x.k,
        card: x.card ? (JSON.parse(x.card) as Record<string, unknown>) : {},
        detail: x.detail ? (JSON.parse(x.detail) as Record<string, unknown>) : undefined,
      });
    }
  }

  return { pending, listed };
}

async function main() {
  const { scope, limit, dry, force } = parseArgs();

  if (!hasLLM()) {
    console.error("[desc] 未配置 LLM_API_KEY / DASHSCOPE_API_KEY，无法重写");
    process.exit(1);
  }
  const c = createD1Client();
  const transport = d1Transport();
  if (!transport) {
    console.error("[desc] 没有可用的 D1 通道：配 CLOUDFLARE_API_TOKEN 或先 wrangler login");
    process.exit(1);
  }

  const version = (await c.query<{ val: string }>("SELECT val FROM app_config WHERE key='config.current_version'", []))
    .results[0]?.val;
  if (!version) {
    console.error("[desc] 读不到 config.current_version");
    process.exit(1);
  }

  const { pending, listed } = await loadRows(c, scope, version);

  /* 只挑「不合规」的：合规的重写一遍纯属浪费 token，也会把已经校准的句子洗掉 */
  const todo = (rows: Row[], label: string) => {
    const picked = rows.filter((row) => {
      if (!descOf(row)) return false; // 没材料，重写只能靠编
      if (force) return true;
      const zh = descOf(row).trim();
      if (!ZH.test(zh)) return true;
      /*
       * 判定档位必须和重写档位一致。
       *
       * 之前一律按完整档（min 55）判：只有一句 tagline 的条目由宽松档写出 40~54 字的简介，
       * 写进去之后每一轮都被判「太短」，于是被反复重写 —— 既烧 token，又把已经定稿的
       * 句子洗来洗去。材料不够的条目按宽松档（min 0）判，短是合理的。
       */
      return descProblem(row.card, zh, { min: hasRichMaterial(row) ? 55 : 0 }) !== null;
    });
    const en = picked.filter((r) => !ZH.test(descOf(r))).length;
    console.log(
      `[desc] ${label}：共 ${rows.length} 条，待重写 ${picked.length}（英文原文 ${en} / 老规则 ${picked.length - en}）`,
    );
    return picked;
  };

  const pendingTodo = scope === "listed" ? [] : todo(pending, "候选池");
  const listedTodo = scope === "pending" ? [] : todo(listed, "线上榜单");
  let jobs: Array<{ row: Row; source: "pending" | "listed" }> = [
    ...pendingTodo.map((row) => ({ row, source: "pending" as const })),
    ...listedTodo.map((row) => ({ row, source: "listed" as const })),
  ];
  if (limit > 0) jobs = jobs.slice(0, limit);
  if (jobs.length === 0) {
    console.log("[desc] 没有需要重写的条目");
    return;
  }

  console.log(`[desc] 端点 ${llmLabel()}｜D1 通道 ${transport}｜共处理 ${jobs.length} 条${dry ? "（dry-run，不写库）" : ""}`);

  const results: Rewritten[] = [];
  const buckets: Record<"rich" | "thin", Array<{ row: Row; source: "pending" | "listed" }>> = { rich: [], thin: [] };
  for (const job of jobs) buckets[hasRichMaterial(job.row) ? "rich" : "thin"].push(job);

  for (const mode of ["rich", "thin"] as const) {
    const group = buckets[mode];
    if (group.length === 0) continue;
    console.log(`[desc] ${mode === "rich" ? "完整档（有站内介绍）" : "宽松档（只有 tagline）"}：${group.length} 条`);

    for (let i = 0; i < group.length; i += BATCH) {
      const chunk = group.slice(i, i + BATCH);
      let got: Map<string, { zh: string; problem: string | null }>;
      try {
        got = await rewriteBatch(
          chunk.map((j) => j.row),
          mode,
        );
      } catch (e) {
        console.warn(`[desc] 第 ${i / BATCH + 1} 批失败：${e instanceof Error ? e.message : String(e)}`);
        await sleep(2000);
        continue;
      }

      for (const job of chunk) {
        const hit = got.get(job.row.key);
        if (!hit) continue;
        results.push({
          key: job.row.key,
          before: descOf(job.row).trim(),
          after: hit.zh,
          mode,
          problem: hit.problem,
        });
      }
      const done = Math.min(i + BATCH, group.length);
      if (done % 40 < BATCH) console.log(`[desc] ${done}/${group.length}`);
      await sleep(200);
    }
  }

  /* 不合格的给一次单条重试：批处理时模型容易为了「对齐 id」牺牲句式 */
  const bad = results.filter((r) => r.problem !== null);
  if (bad.length > 0) {
    console.log(`[desc] 首轮不合格 ${bad.length} 条，逐条重试`);
    for (const item of bad) {
      const job = jobs.find((j) => j.row.key === item.key && j.source !== undefined);
      if (!job) continue;
      try {
        const zh = await rewriteOne(job.row, item.mode, item.after, item.problem ?? "不合格");
        const { min } = rulesFor(item.mode);
        const problem = zh ? descProblem(job.row.card, zh, { min, max: 90 }) : "模型没给简介";
        if (zh && problem === null) {
          item.after = zh;
          item.problem = null;
        }
      } catch (e) {
        console.warn(`[desc] ${item.key} 重试失败：${e instanceof Error ? e.message : String(e)}`);
      }
      await sleep(200);
    }
  }

  const ok = results.filter((r) => r.problem === null);
  console.log(`[desc] 重写完成：通过 ${ok.length}｜仍不合格 ${results.length - ok.length}`);

  /* 对照样例：人工抽查用，前 12 条 */
  for (const r of results.slice(0, 12)) {
    console.log(`  · ${r.key} ${r.problem ? `（不合格：${r.problem}）` : ""}`);
    console.log(`    旧：${r.before.slice(0, 90)}`);
    console.log(`    新：${r.after.slice(0, 90)}`);
  }

  if (dry) {
    console.log("[desc] dry-run 结束，未写库。确认无误后加 --write");
    return;
  }

  const stmts: D1Statement[] = [];
  for (const r of ok) {
    const source = pendingTodo.some((p) => p.key === r.key) ? "pending" : "listed";
    if (source === "pending") {
      stmts.push({
        sql: `UPDATE board_items SET card = json_set(card, '$.description', ?, '$.descriptionSource', 'ai') WHERE board='tools' AND item_key=?`,
        params: [r.after, r.key],
      });
    } else {
      // 榜单卡片、冗余列、详情三处必须一起改：前台列表读 card，详情页读 detail，
      // description 列是后期加的冗余，漏改会出现「列表新、详情旧」
      stmts.push({
        sql: `UPDATE board_listed SET card = json_set(card, '$.description', ?, '$.descriptionSource', 'ai'), description = ? WHERE board='tools' AND version=? AND item_key=?`,
        params: [r.after, r.after, version, r.key],
      });
      stmts.push({
        sql: `UPDATE board_listed_details SET detail = json_set(detail, '$.description', ?, '$.descriptionSource', 'ai') WHERE board='tools' AND version=? AND item_key=?`,
        params: [r.after, version, r.key],
      });
    }
  }

  for (let i = 0; i < stmts.length; i += 20) {
    await c.batch(stmts.slice(i, i + 20));
  }
  console.log(`[desc] 已写回 ${ok.length} 条（${stmts.length} 条语句）`);
}

void main();
