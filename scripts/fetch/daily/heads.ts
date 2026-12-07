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
 *
 * 手机上看的东西要能直接转发，所以这里做两道清洗：
 *   - 去掉模型分类前缀（「模型发布｜」「商业动态｜」），那段标签对读者没信息量
 *   - 仍是英文的标题过一遍 LLM 翻成中文（降级模板稿会留下英文原标题）；
 *     没配 LLM 或调用失败就保留原文，不影响推送
 */
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createD1Client, d1Configured } from "../../admin/d1-client";
import { chatJSON, hasLLM, llmModel } from "../sources/llm";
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

/**
 * 降级模板稿的标题形如「模型发布｜OpenAI …」：前半截是模型自己打的分类，
 * 模块标题已经把归属讲清楚了，转发时这段标签只是噪音。
 *
 * 只削已知的分类标签，或形如「XX 动态 / XX 发布」的短前缀 ——
 * 标题里正常用的全角竖线（如「实测｜三个开源工具」）不动。
 */
const CATEGORY_LABELS = [
  "模型发布",
  "商业动态",
  "生钱之道",
  "AI 智能体",
  "产品上线",
  "开源项目",
  "AI 编程工具",
  "AI 动态",
];

function stripLabel(headline: string): string {
  const m = /^(.{1,10})｜\s*(.+)$/.exec(headline);
  if (!m) return headline;
  const [, prefix, rest] = m;
  const known = CATEGORY_LABELS.includes(prefix) || /动态|发布|上线|开源|工具|智能体|之道|机会/.test(prefix);
  return known && rest.trim().length >= 6 ? rest.trim() : headline;
}

function headlineOf(item: DigestItem): string {
  return stripLabel((item.headline || item.title || "").trim());
}

/** 一个标题是否仍是英文（中文字太少、拉丁字母够多） */
function needsZh(title: string): boolean {
  const cjk = (title.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  const latin = (title.match(/[A-Za-z]/g) ?? []).length;
  return cjk < 6 && latin >= 12;
}

/**
 * 批量翻译：一条请求翻完所有英文标题，按顺序返回。
 *
 * 标题之间没有上下文依赖，逐条请求既慢又费钱；失败就原样返回，
 * 宁可看到英文，也不要因为翻译挂了就整条推送失败。
 */
async function translateTitles(titles: string[]): Promise<string[]> {
  if (!titles.length || !hasLLM()) return titles;
  try {
    const out = await chatJSON<unknown>(
      "你是科技媒体的中文编辑。把用户给的英文标题逐条译成简洁的简体中文标题：" +
        "保留公司名、产品名、模型名、人名的原文（如 OpenAI、Gemini 4、geohot），" +
        "不要加引号、不要补充原文没有的信息、不要按自己的判断改写事实。" +
        '只输出 {"titles":["…"]} 形式的 JSON，数组长度与顺序和输入完全一致，不要任何解释。',
      JSON.stringify(titles),
      Math.min(4000, 300 + titles.length * 200),
      0.2,
    );
    const arr = Array.isArray(out)
      ? out
      : Array.isArray((out as { titles?: unknown })?.titles)
        ? ((out as { titles: unknown[] }).titles as unknown[])
        : null;
    if (!arr || arr.length !== titles.length) {
      console.warn(`[heads] 翻译返回条数不对（${arr?.length ?? 0}/${titles.length}），保留原文`);
      return titles;
    }
    return titles.map((t, i) => {
      const zh = typeof arr[i] === "string" ? (arr[i] as string).trim() : "";
      return zh || t;
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`[heads] 翻译失败，保留原文：${msg}`);
    return titles;
  }
}

/**
 * 排版：日期 + 总数打头，模块分段，序号全程连续 ——
 * 转发出去后对方说「第 23 条」就能对上，不用再报模块名。
 *
 * `zh` 是「原文 → 中文」的映射，由 translateTitles 在推送前准备好；
 * 不传就按原样输出（本地预览不联网也能看排版）。
 */
export function buildText(issue: Digest, zh?: Map<string, string>): string {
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
    const lines = items.map((h) => `${++n}. ${(zh?.get(h) ?? h)}`);
    blocks.push(`【${label}】${items.length} 条\n${lines.join("\n")}`);
  }

  const head = `📰 每日情报 · ${dateLabel(issue.date)}（共 ${total} 条）`;
  return [head, ...blocks].join("\n\n");
}

/** 当前会进正文的全部标题（已去前缀、已去重），翻译只针对这一批 */
export function titlesOf(issue: Digest): string[] {
  const out = new Set<string>();
  for (const { key } of MODULES) {
    for (const it of issue.modules.find((m) => m.key === key)?.items ?? []) {
      if (it.status === "discarded") continue;
      const h = headlineOf(it);
      if (h) out.add(h);
    }
  }
  return [...out];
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

  // 只翻仍带大量英文的那些；已经是中文的标题一个 token 都不花
  const english = titlesOf(issue).filter(needsZh);
  const zh = new Map<string, string>();
  if (english.length) {
    if (!hasLLM()) {
      console.warn(`[heads] ${english.length} 条英文标题未翻译（没配 LLM_API_KEY）`);
    } else {
      const translated = await translateTitles(english);
      english.forEach((t, i) => {
        if (translated[i] && translated[i] !== t) zh.set(t, translated[i]);
      });
      // 只报真的换掉了多少条：翻译整体失败时 translateTitles 原样返回，
      // 这里若报「已译」就会掩盖问题
      if (zh.size) console.log(`[heads] ${zh.size}/${english.length} 条英文标题已译为中文（${llmModel()}）`);
      if (zh.size < english.length) {
        console.warn(`[heads] 其余 ${english.length - zh.size} 条保留英文原文`);
      }
    }
  }

  const text = buildText(issue, zh);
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