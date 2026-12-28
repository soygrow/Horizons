/**
 * 标题速览：把当期所有情报的大标题按模块顺序排成一段纯文本。
 *
 * 为什么单独做这一步：站点上是完整分析（详情 / 为什么重要 / 来源），但早上
 * 在手机上只需要先知道「今天有什么」，而且这段文字要能直接复制转发 ——
 * 所以正文只有序号 + 标题，不带 Markdown。
 *
 * 链接跟正文一起发，但不盲发：推送整体排在「触发站点构建」之后，脚本用
 * --wait 轮询 /daily/<date>，要求页面里出现**这一期的 generatedAt** 才带
 * 「详情：链接」，探不到就发不带链接的正文。只认 200 不够：重跑当天已经发过的
 * 一期时页面早就在线，消息会先飞出去，读者点开看到的是上一版（12-09 踩过）。
 * 永远一条消息 —— 拆两条读者看不清哪条是正文，而冷冰冰的
 * 「已上线」那条还容易踩群机器人的关键词规则。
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
 *   …--wait=1200  （推送前最多等 20 分钟页面就绪，等不到就不带链接）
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
import fs from "node:fs";
import path from "node:path";
// 详情链接的域名与站点 canonical 同源，别在这里写死字符串
import { SITE } from "../../../apps/site/src/config/seo";
import { createD1Client, d1Configured } from "../../admin/d1-client";
import { chatJSON, hasLLM, llmModel } from "../sources/llm";
import { postText } from "./notify";
import { waitForPage } from "./page-ready";
import type { Digest, DigestItem, ModuleKey } from "./types";

const ROOT = path.resolve(import.meta.dirname, "../../..");

/** 顺序即读者动作：知道 → 读懂技术 → 拿来用 → 算账 → 生钱 → 看别人怎么做 */
const MODULES: Array<{ key: ModuleKey; label: string }> = [
  { key: "headline", label: "今日头条" },
  { key: "model", label: "模型与论文" },
  { key: "github", label: "GitHub 飙升榜" },
  { key: "money", label: "资本动向" },
  { key: "monetize", label: "一人生意" },
  { key: "pick", label: "今日推荐" },
  // 旧期还存着 tools / action 栏，重修时按原名展示
  { key: "tools", label: "开源速递（旧）" },
  { key: "action", label: "立即行动（旧）" },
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
export function dateLabel(date: string): string {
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

/** 当期详情页的绝对地址：推送前用它探测「这一期是否已经能打开」 */
export function detailUrl(date: string): string {
  return `${SITE.replace(/\/+$/, "")}/daily/${date}`;
}

/**
 * 今日推荐的「样本数据」一行：`2021 年 2 月上线，目前月访问 1.6 万，环比 +152.2%`。
 *
 * 与站点 `apps/site/src/lib/digest.ts` 的 sampleLine 同口径：优先读 pick.ts
 * 写入的 sample；早几期的 payload 没有这个字段，就从 keyData 里拼回去。
 */
function pickSampleOf(item: DigestItem): string {
  if (item.sample) return item.sample;
  const kd = item.detail?.keyData ?? [];
  const launched = kd.find((s) => s.startsWith("上线："))?.replace("上线：", "").trim();
  const visits = kd.find((s) => s.startsWith("月访问"));
  const mom = kd.find((s) => s.startsWith("环比"));
  const parts: string[] = [];
  if (launched) parts.push(`${launched}上线`);
  if (visits) parts.push(`目前${visits}`);
  if (mom) parts.push(mom);
  // 只有月访问一条时没有信息量，至少两个数才值得占一行
  return parts.length >= 2 ? parts.join("，") : "";
}

/** 今日推荐的站点域名：与站点 pickDomain 同口径（id 优先，退回来源标签 / 主机名） */
function pickDomainOf(item: DigestItem): string {
  if (item.id?.startsWith("pick:")) {
    const d = item.id.slice(5).trim();
    if (d) return d;
  }
  const src = item.sources?.find((s) => s.label && /\./.test(s.label));
  if (src?.label) return src.label;
  const url = item.sources?.[0]?.url;
  if (url) {
    try {
      return new URL(url).host.replace(/^www\./, "");
    } catch {
      /* 非法 url 忽略，退回空串 */
    }
  }
  return "";
}

/**
 * 今日推荐一行的最终标题：与站点卡片 12-25 之后的最新格式一致 ——
 * `产品名（域名）：钩子 （上线时间，目前月访问，环比增长率）`。
 *
 * 标题拆成「产品名 + 钩子」是为了把域名前置（跟在产品名后），
 * 老期没有「：」时整句原样保留、域名退到句末，避免拼出半截句子。
 */
function pickTitleOf(item: DigestItem, headline: string): string {
  const domain = pickDomainOf(item);
  let name = headline;
  let hook = "";
  if (domain) {
    const i = headline.search(/[：:]/);
    if (i > 0) {
      name = headline.slice(0, i).trim();
      hook = headline.slice(i + 1).trim();
    }
  }
  let out = `${name}${domain ? `（${domain}）` : ""}${hook ? `：${hook}` : ""}`;
  const sample = pickSampleOf(item);
  if (sample) out += ` （${sample}）`;
  return out;
}

/**
 * 排版：日期 + 总数打头，模块分段，序号全程连续 ——
 * 转发出去后对方说「第 23 条」就能对上，不用再报模块名。
 *
 * `zh` 是「原文 → 中文」的映射，由 translateTitles 在推送前准备好；
 * 不传就按原样输出（本地预览不联网也能看排版）。
 *
 * `withLink` 只在页面确实能打开时才为 true（见 page-ready.ts）—— 链接点开
 * 有内容是硬要求，宁可这次不带链接，也不发一条 404 的。
 */
export function buildText(issue: Digest, zh?: Map<string, string>, withLink = false): string {
  const blocks: string[] = [];
  let n = 0;
  let total = 0;

  const sections = MODULES.map(({ key, label }) => {
    const items = (issue.modules.find((m) => m.key === key)?.items ?? [])
      .filter((it) => it.status !== "discarded")
      .map((item) => ({ item, text: headlineOf(item) }))
      .filter((x) => x.text);
    total += items.length;
    return { key, label, items };
  });

  for (const { key, label, items } of sections) {
    if (!items.length) continue;
    const lines = items.map(({ item, text }) => {
      const shown = zh?.get(text) ?? text;
      return `${++n}. ${key === "pick" ? pickTitleOf(item, shown) : shown}`;
    });
    blocks.push(`【${label}】${items.length} 条\n${lines.join("\n")}`);
  }

  const head = `📰 每日情报 · ${dateLabel(issue.date)}（共 ${total} 条）`;
  const body = [head, ...blocks].join("\n\n");
  // 裸 URL 单独一行：钉钉 / 飞书 / 企微都会识别成可点链接，长按也能复制
  return withLink ? `${body}\n\n详情：${detailUrl(issue.date)}` : body;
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

  const shouldPost = process.argv.includes("--post");

  // 只有真的要推送、且指定了等待时长才去探页面；本地连着 `--dry-run` 或只看排版
  // 时不联网、不等待
  const waitSec = Number(arg("wait") ?? 0);
  let withLink = false;
  if (shouldPost && waitSec > 0) {
    // 版本戳 = 这一期的 generatedAt：页面里出现它，才说明线上跑的是「这一版」，
    // 而不是当天早上发过的上一版（见 page-ready.ts）
    withLink = await waitForPage({
      url: detailUrl(date),
      date,
      rev: issue.generatedAt,
      timeoutMs: waitSec * 1000,
    });
    if (!withLink) {
      console.warn(`[heads] 页面在 ${waitSec}s 内未就绪：本次推送不带详情链接，正文照发`);
    }
  }

  const text = buildText(issue, zh, withLink);
  console.log(text);

  if (shouldPost) {
    const url = arg("webhook") ?? process.env.DIGEST_WEBHOOK;
    if (!url) {
      throw new Error("缺少 webhook：--webhook= 或环境变量 DIGEST_WEBHOOK");
    }
    await postText(url, text, arg("secret") ?? process.env.DIGEST_WEBHOOK_SECRET);
  }
}

// 同 notify.ts：buildText / detailUrl 是纯函数，别的脚本 import 它们时
// 不该顺带读 D1、翻译标题、往群里发一条消息。只有直接当入口跑才执行 main。
if (/heads\.tsx?$/.test(process.argv[1] ?? "")) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}