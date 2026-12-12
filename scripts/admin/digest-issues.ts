/**
 * 每日情报落库 —— 情报的唯一真源。
 *
 * 整期 JSON 原样存进 `digest_issues.payload`：
 *   - 站点构建前由 `scripts/admin/hydrate-digest.ts` 还原成
 *     `content/digest/<date>.json`（静态路径 /daily/[date] 照旧按文件生成）；
 *   - 后台列往期、看全文、判断草稿/已发布、手改几句话都只读这张表。
 *
 * 一期 25 条时 payload 已经有 120KB 上下（中文一条 3 字节/字），超过 D1 单条语句
 * 100KB 的硬限制。CLI 通道（没有 CLOUDFLARE_API_TOKEN 时）要把值内联进 SQL，
 * 直接 `statement too long: SQLITE_TOOBIG` —— 12-10 那一期就是这么写失败的，
 * 站点继续显示旧版。所以这里按通道给出的字节上限分块：先占位空串，再逐块累加。
 *
 * REST 通道的值是绑定参数，本来一次就能写完，分块也只是多几条无副作用的 UPDATE，
 * 两条通道共用一套代码。
 *
 * 写入失败只告警：文件已经在 runner 上生成，不能因为后台副本失败而回滚，
 * 但「库里有几期，站点就有几期」靠的就是这里写成功 —— 所以失败不能静默。
 */
import { createD1Client, d1Configured, type D1Statement } from "./d1-client";
import fs from "node:fs";
import path from "node:path";

export interface DigestIssueLike {
  date: string;
  generatedAt?: string;
  [key: string]: unknown;
}

/** 往期已发布条目里，成稿阶段真正要用到的那几个字段 */
export interface RecentItem {
  module: string;
  headline: string;
  /** 原始标题（github 栏就是仓库全名） */
  title: string;
  stars?: number;
}

export interface RecentIssue {
  date: string;
  items: RecentItem[];
}

interface IssuePayload {
  modules?: Array<{
    key?: string;
    items?: Array<{
      headline?: string;
      title?: string;
      signals?: { stars?: number };
      sources?: Array<{ title?: string }>;
    }>;
  }>;
}

function itemsOf(payload: string): RecentItem[] {
  let parsed: IssuePayload;
  try {
    parsed = JSON.parse(payload) as IssuePayload;
  } catch {
    return [];
  }
  const out: RecentItem[] = [];
  for (const m of parsed.modules ?? []) {
    for (const it of m.items ?? []) {
      out.push({
        module: String(m.key ?? ""),
        headline: String(it.headline ?? ""),
        // github 栏的 title 是仓库全名（owner/repo），跨天认仓库要用它
        title: String(it.title ?? it.sources?.[0]?.title ?? ""),
        ...(typeof it.signals?.stars === "number" ? { stars: it.signals.stars } : {}),
      });
    }
  }
  return out;
}

/**
 * 近 N 期**已发布**的条目，按日期倒序。
 *
 * 用途有两个，都是「今天该不该再发一次」的判断：
 *   1. 跨天旧闻：10 号报过的发布，12 号被另一家媒体重写一遍还会进头条
 *      （Qwen-SVG 就是这么穿透的）—— 光看 URL 查重挡不住换源转载；
 *   2. 榜单口径：同一个仓库连续几天在飙升榜，标题不能天天写「新进榜」，
 *      要写「较 12-10 +5 千」或「连续 3 天在榜」。
 *
 * `before` 必填且是「严格早于」：重出旧期时不能把之后几期当成历史，
 * 否则重跑 12-10 会把 12-11、12-12 发过的东西当成「已经说过」而删掉。
 */
export async function loadRecentIssues(opts: { before: string; days?: number }): Promise<RecentIssue[]> {
  const days = opts.days ?? 7;

  if (d1Configured()) {
    try {
      const res = await createD1Client().query<{ date: string; payload: string }>(
        "SELECT date, payload FROM digest_issues WHERE date < ? ORDER BY date DESC LIMIT ?",
        [opts.before, days],
      );
      return res.results.map((row) => ({ date: row.date, items: itemsOf(row.payload) }));
    } catch (e) {
      console.warn(`[history] 读 D1 往期失败，改用本地期文件：${e instanceof Error ? e.message : e}`);
    }
  }

  // 本地/离线兜底：content/digest/<date>.json
  const dir = path.join(process.cwd(), "content", "digest");
  const out: RecentIssue[] = [];
  try {
    for (const name of fs.readdirSync(dir).sort().reverse()) {
      const date = name.replace(/\.json$/, "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date >= opts.before) continue;
      const raw = fs.readFileSync(path.join(dir, name), "utf-8");
      out.push({ date, items: itemsOf(raw) });
      if (out.length >= days) break;
    }
  } catch {
    /* 早期仓库没有 content/digest 目录：当作没有历史 */
  }
  return out;
}

const INSERT_SQL = `INSERT INTO digest_issues (date, payload, generated_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (date) DO UPDATE SET
         payload = excluded.payload,
         generated_at = excluded.generated_at,
         updated_at = excluded.updated_at`;

/** 每条语句除 payload 之外的固定开销（SQL 模板 + 转义），留足余量 */
const STATEMENT_OVERHEAD = 1024;

/**
 * 按 UTF-8 字节切串，不切断代理对（emoji / 生僻字）。
 *
 * 按字节而不是按字数：同样是 1000 字，中文 3KB、英文 1KB，D1 卡的是字节。
 */
function splitByUtf8Bytes(text: string, maxBytes: number): string[] {
  const out: string[] = [];
  let buf = "";
  let bytes = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > maxBytes && buf) {
      out.push(buf);
      buf = "";
      bytes = 0;
    }
    buf += ch;
    bytes += b;
  }
  if (buf) out.push(buf);
  return out;
}

export async function saveDigestIssue(issue: DigestIssueLike): Promise<boolean> {
  if (!d1Configured()) {
    console.warn(`[digest] 未配置 D1 通道，跳过 ${issue.date} 落库（文件已写）`);
    return false;
  }

  try {
    const client = createD1Client();
    const payload = JSON.stringify(issue);
    const generatedAt = issue.generatedAt ?? null;
    const now = Date.now();
    const budget = client.statementByteLimit - STATEMENT_OVERHEAD;

    if (Buffer.byteLength(payload) <= budget) {
      await client.query(INSERT_SQL, [issue.date, payload, generatedAt, now]);
      return true;
    }

    // 超过单条语句上限：占位空串 + 分块累加（chunk 只留一半，内联时引号会翻倍）
    const chunks = splitByUtf8Bytes(payload, Math.floor(budget / 2));
    const stmts: D1Statement[] = [
      {
        sql: `INSERT INTO digest_issues (date, payload, generated_at, updated_at)
       VALUES (?, '', ?, ?)
       ON CONFLICT (date) DO UPDATE SET
         payload = '',
         generated_at = excluded.generated_at,
         updated_at = excluded.updated_at`,
        params: [issue.date, generatedAt, now],
      },
      ...chunks.map((chunk) => ({
        sql: "UPDATE digest_issues SET payload = payload || ? WHERE date = ?",
        params: [chunk, issue.date],
      })),
    ];
    await client.batch(stmts);
    console.log(
      `[digest] ${issue.date} payload ${Math.round(Buffer.byteLength(payload) / 1024)}KB，按 ${chunks.length} 块写入`,
    );
    return true;
  } catch (e) {
    console.warn(`[digest] 写入 ${issue.date} 失败（不影响产物）：`, e);
    return false;
  }
}