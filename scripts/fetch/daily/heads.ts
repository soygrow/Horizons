/**
 * 标题速览：把当期所有情报的大标题按模块顺序排成一段纯文本。
 *
 * 为什么单独做这一步：站点上是完整分析（详情 / 为什么重要 / 来源），但早上
 * 在手机上只需要先知道「今天有什么」，而且这段文字要能直接复制转发 ——
 * 所以这里不带链接、不带 Markdown，只有序号 + 标题。
 *
 * 推送通道用群机器人 webhook：飞书、企微、钉钉的文本消息体完全一致
 * （`{"msgtype":"text","text":{"content":"…"}}`），一个实现覆盖三家。
 * 差异只在两处：
 *   - 长度：企微 2048 字节，超了按行拆成几条；钉钉 20000、飞书 30000，一次发完。
 *   - 鉴权：钉钉若选了「加签」安全设置，URL 要带 timestamp + sign，
 *     由 DIGEST_WEBHOOK_SECRET 提供密钥；选「自定义关键词」时留空即可。
 *
 * 用法：
 *   pnpm exec tsx scripts/fetch/daily/heads.ts --date=2026-12-07
 *   pnpm exec tsx scripts/fetch/daily/heads.ts --date=2026-12-07 --post
 *   DIGEST_WEBHOOK=https://open.feishu.cn/open-apis/bot/v2/hook/xxxx
 *
 * 数据来源：本地有 `content/digest/<date>.json` 就读它，否则读 D1 的
 * digest_issues（CI 里期文件不入库，只有 D1 有）。
 */
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createD1Client, d1Configured } from "../../admin/d1-client";
import type { Digest, DigestItem, ModuleKey } from "./types";

const ROOT = path.resolve(import.meta.dirname, "../../..");

/** 顺序即读者动作：知道 → 拿来用 → 算账 → 生钱 → 动手 */
const MODULES: Array<{ key: ModuleKey; label: string }> = [
  { key: "headline", label: "今日头条" },
  { key: "tools", label: "即拿即用" },
  { key: "money", label: "钱与机会" },
  { key: "monetize", label: "生钱之道" },
  { key: "action", label: "立即行动" },
];

function arg(name: string): string | undefined {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

function localPath(date: string): string {
  return path.join(ROOT, "content/digest", `${date}.json`);
}

/** 本地期文件 → D1 兜底；两边都没有返回 null */
async function loadIssue(date: string): Promise<Digest | null> {
  const file = localPath(date);
  if (fs.existsSync(file)) {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as Digest;
  }
  if (!d1Configured()) return null;
  const res = await createD1Client().query<{ payload: string }>(
    "SELECT payload FROM digest_issues WHERE date = ?",
    [date],
  );
  const row = res.results[0];
  return row ? (JSON.parse(row.payload) as Digest) : null;
}

/** 「2026-12-07」→「12月7日」 */
function dateLabel(date: string): string {
  const [, m, d] = date.split("-");
  return `${Number(m)}月${Number(d)}日`;
}

function headlineOf(item: DigestItem): string {
  return (item.headline || item.title || "").trim();
}

/**
 * 排版：日期 + 总数打头，模块分段，序号全程连续 ——
 * 转发出去后对方说「第 23 条」就能对上，不用再报模块名。
 */
export function buildText(issue: Digest): string {
  const blocks: string[] = [];
  let n = 0;
  let total = 0;

  const sections = MODULES.map(({ key, label }) => {
    const items = (issue.modules.find((m) => m.key === key)?.items ?? [])
      .filter((it) => it.status !== "discarded")
      .map(headlineOf)
      .filter(Boolean);
    total += items.length;
    return { label, items };
  });

  for (const { label, items } of sections) {
    if (!items.length) continue;
    const lines = items.map((h) => `${++n}. ${h}`);
    blocks.push(`【${label}】${items.length} 条\n${lines.join("\n")}`);
  }

  const head = `📰 每日情报 · ${dateLabel(issue.date)}（共 ${total} 条）`;
  return [head, ...blocks].join("\n\n");
}

/** 按字节切分：企微单条 2048 字节，留出头部与余量 */
function chunk(text: string, limit: number): string[] {
  if (Buffer.byteLength(text, "utf-8") <= limit) return [text];
  const out: string[] = [];
  let cur: string[] = [];
  const size = (ls: string[]) => Buffer.byteLength(ls.join("\n"), "utf-8");
  for (const line of text.split("\n")) {
    if (cur.length && size([...cur, line]) > limit) {
      out.push(cur.join("\n"));
      cur = [];
    }
    cur.push(line);
  }
  if (cur.length) out.push(cur.join("\n"));
  return out;
}

/**
 * 钉钉加签：`timestamp + "\n" + secret` 做 HMAC-SHA256，base64 后拼到 URL。
 * 只对钉钉生效；飞书与企微的 webhook 本身带密钥，不需要这一步。
 */
function signDingTalk(url: string, secret: string): string {
  const timestamp = Date.now();
  const sign = createHmac("sha256", secret)
    .update(`${timestamp}\n${secret}`)
    .digest("base64");
  const u = new URL(url);
  u.searchParams.set("timestamp", String(timestamp));
  u.searchParams.set("sign", sign);
  return u.toString();
}

async function post(url: string, text: string, secret?: string): Promise<void> {
  const dingtalk = /oapi\.dingtalk\.com/.test(url);
  const wecom = /qyapi\.weixin\.qq\.com/.test(url);
  // 企微 2048、钉钉 20000、飞书 30000 字节；都留点余量
  const parts = chunk(text, wecom ? 1900 : dingtalk ? 18000 : 20000);
  const target = dingtalk && secret ? signDingTalk(url, secret) : url;
  for (const [i, part] of parts.entries()) {
    const body = JSON.stringify({ msgtype: "text", text: { content: part } });
    const res = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    const raw = await res.text();
    let errcode: number | undefined;
    try {
      const json = JSON.parse(raw) as { code?: number; errcode?: number };
      errcode = json.errcode ?? json.code;
    } catch {
      // 非 JSON 响应：交给下面的状态码判断
    }
    if (!res.ok || (errcode !== undefined && errcode !== 0)) {
      throw new Error(`webhook 返回失败（第 ${i + 1}/${parts.length} 段）：${res.status} ${raw.slice(0, 200)}`);
    }
  }
  console.log(`已推送 ${parts.length} 条消息`);
}

async function main(): Promise<void> {
  const date = arg("date") ?? new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const issue = await loadIssue(date);
  if (!issue) {
    throw new Error(`没有找到 ${date} 这一期：本地与 D1 都没有`);
  }

  const text = buildText(issue);
  console.log(text);

  if (process.argv.includes("--post")) {
    const url = arg("webhook") ?? process.env.DIGEST_WEBHOOK;
    if (!url) {
      throw new Error("缺少 webhook：--webhook= 或环境变量 DIGEST_WEBHOOK");
    }
    await post(url, text, arg("secret") ?? process.env.DIGEST_WEBHOOK_SECRET);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});