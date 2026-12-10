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

export interface DigestIssueLike {
  date: string;
  generatedAt?: string;
  [key: string]: unknown;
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