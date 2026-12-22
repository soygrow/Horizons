/**
 * 后台「获取新工具」入口（由 .github/workflows/fetch-tools.yml 调用）。
 *
 * 结果**只写 D1 的 board_items**（候选池），不落任何仓库文件：
 * 后台读的就是它，审核通过后由 publish-tools.ts 合并进 content/aitools.json。
 *
 * 抓取源与本地一致，流量富化复用 backfill-traffic 的批次口径，
 * 因此后台点一次按钮 = 本地跑一次 pnpm fetch + backfill-traffic。
 *
 * 用法：
 *   pnpm tsx scripts/admin/fetch-staging.ts --count 60 --order newest --enrich
 *   pnpm tsx scripts/admin/fetch-staging.ts --count 20 --dry
 *   pnpm tsx scripts/admin/fetch-staging.ts --domains "picvo.ai,gamma.app" --enrich
 *
 * `--topic` 必须是 Product Hunt 真实存在的 slug（artificial-intelligence、
 * developer-tools、productivity…）：PH 对不存在的 slug 返回 200 + 空数组，
 * 写成 agent 会静默产出 0 条。传错时脚本会回退默认 topic 并在日志里说明。
 *
 * `--domains` 是「指定网站」模式：不跑 Product Hunt/HN/Futurepedia，
 * 直接把给定域名做成候选条目，后面的富化/判定/翻译/落库完全同一套逻辑。
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { getDomain } from "tldts";
import type { AITool } from "@horizons/shared";
import { config } from "../fetch/config"; // 顺带加载 .env.local
import {
  fetchProductHuntTools,
  closePHBrowser,
} from "../fetch/sources/productHunt";
import { fetchHackerNewsTools } from "../fetch/sources/hackerNews";
import { fetchFuturepediaTools } from "../fetch/sources/futurepedia";
import { loadExisting } from "../fetch/dedupe";
import { hasApify } from "../fetch/sources/apify";
import { fetchVortexMode, type SimilarwebItem } from "../field-collect/apify";
import {
  assertStore,
  currentPeriod,
  getRaw,
  saveRaw,
  saveTrafficMonths,
} from "../fetch/collect-store";
import {
  applyVortexAdmission,
  applyVortexPaidFields,
  parseVortexBase,
  snapshotDateOf,
  type VortexSnapshot,
} from "../fetch/apply-vortex";
import { probeAll, fetchSiteMeta } from "./probe";
import { aiRelevanceOf, type AiRelevance } from "../fetch/ai-relevance";
import { gateByRules } from "../fetch/ai-gate";
import {
  assessRelevanceBatch,
  relevanceReasonOf,
  type RelevanceVerdict,
} from "../fetch/relevance-llm";
import { translateInPlace } from "../fetch/translate";
import { createD1Client, d1Configured } from "./d1-client";
import { readListedTools } from "./hydrate-tools";
import {
  listCandidates,
  syncCandidates,
  stampRejected,
  setJobResult,
  type ItemStatus,
} from "./board-items";
import {
  judge,
  isExcludedHost,
  visitsOf,
  MIN_VISITS_WATCH,
  WATCH_PH_UPVOTES,
  type StagingItem,
} from "./verdict";

/**
 * 单轮准入最多为多少个站购买 vortex base_data。
 *
 * 闸门位置：免费粗筛之后、付费调用之前。超出的**不丢弃**，只是留给下一轮
 * （它们的 card 已经落库，下一轮会重新进入候选池排队）。
 *
 * 为什么需要：Product Hunt 单日爆量时粗筛后可能剩上百个站，
 * 全买 vortex 就是 $0.2+/轮，且 Actions 45 分钟预算也跑不完。
 * 30 是按「单站串行 90s × 并发 3」估算的稳妥值。
 */
const MAX_VORTEX_BUY = 30;

/**
 * vortex 并发数。
 *
 * 单站一次独立 Actor run（$0.002），3 并发既能把 30 站压到 ~10 分钟，
 * 又不会因为同时开太多 run 撞 Apify 的账号并发上限。
 */
const VORTEX_CONCURRENCY = 3;

/** vortex base_data 参考单价，仅用于日志估算 */
const VORTEX_BASE_USD = 0.002;
/** 单次最多抓 200 个：再多 Actions 容易超时，且后台一次审核不过来 */
const MAX_COUNT = 200;
/**
 * 时间窗上限（天），十年 = 实际不限。
 *
 * 之前 days 和 count 共用一个 clamp，`--days 365` 会被静默压成 200，
 * 想翻更老的数据永远翻不到，日志里那句「近 N 天」还是压完的值，很难察觉。
 */
const MAX_DAYS = 3650;
/**
 * 指定网站单次上限。
 * 每站要探活（最坏 12s 超时）+ 流量富化 + 翻译，50 个在 45 分钟的 job 预算内仍然安全。
 */
const MAX_MANUAL = 50;
/** 指定网站的元信息抓取并发：同一个域名的首页，一次 6 个足够，再高容易被 WAF 拦 */
const META_CONCURRENCY = 6;

/**
 * 复活重查：每轮从「已拒绝」里挑几个，只重查流量，够线就放回待确认。
 *
 * 拒绝名单不该是黑名单，尤其是流量那批。当初判死的理由里，可信度最低的恰恰是
 * 「无流量」—— vortex 查询失败（网络抖动、超配额、Actor 抽风）和 Similarweb
 * 真没收录，在数据上是同一个样子：monthlyVisits 为空。一批好站就这么被误拒了，
 * 之后再也回不来。
 *
 * 而这些站不会从 PH/HN 的近期列表里重新冒出来（列表只收新发布），源站抓不到，
 * 只能从候选池里主动捞。所以每轮取 updated_at 最久的 10 个重查：
 *
 *   - 查到流量且过线 → 放回待确认（status 变回 candidate）；
 *   - 还是没有 → 刷新 updated_at 排到队尾，下一圈再看。
 *
 * 每轮成本 ≈$0.02（10 站 × $0.002），命中 collect_raw 缓存时 $0。
 * 只捞「因流量被拒」的：A1 不像 AI 产品、A2 大厂域名、A3 打不开，
 * 这三种跟流量无关，重查多少次结论都一样。
 */
const REVIVE_BATCH = 10;

/**
 * 人工重查单次上限。
 *
 * 快速重查只买 vortex（一个站 1–5 秒），50 个在 45 分钟的 job 预算内绰绰有余。
 * 这里卡的是「一次点多少」，不是「写库多少」——写库按 REVIVE_CHUNK 分块。
 */
const MAX_REVIVE = 50;

/**
 * 写库分块大小。
 *
 * 以前是「整批查完 → 一次性写」，10 个没问题，放开到 50 就是隐患：中途抛异常
 * 或 job 被掐，前面的查询结果全丢，钱花了状态还停在 rejected。按 10 个一块
 * 提交后，跑到第 3 块挂掉，前两块的结论已经落库。
 */
const REVIVE_CHUNK = 10;

/**
 * 这条拒绝理由是不是「流量不够」造成的？
 *
 * A4 的两条文案（无流量 / 月访问 < 1,000）都落在这里；A1/A2/A3 与流量无关。
 * 判定只认文案，judge 改文案这里要同步改 —— 更好的做法是让 verdict 带枚举码。
 */
function isTrafficReason(reason: string): boolean {
  return reason.includes("无流量") || reason.includes("月访问");
}

/**
 * A1 不通过时的后台理由。
 *
 * 必须把「命中了什么」写出来：后台只显示一句话，写「不像 AI 产品」而
 * 不写「主营为 web hosting」，审核员还得自己点开站点核一遍才知道该不该恢复。
 */
function a1ReasonOf(rel: AiRelevance): string {
  if (rel.kind === "suspect") {
    return `A1 疑似非 AI 产品（主营 ${rel.offtopic}，仅命中弱 AI 词 ${rel.signal}）`;
  }
  return rel.offtopic
    ? `A1 非 AI 产品（主营 ${rel.offtopic}）`
    : "A1 不像 AI 产品（名称/简介无 AI 相关词）";
}

/**
 * 重判/重查路径的 A1 结论。
 *
 * 拒绝池里的卡片是历史数据：name 可能还是域名、description 为空。
 * 这类 no-data 不能判 A1 不通过 —— 采集失败和「不是 AI 产品」是两件事，
 * 混为一谈会让重查永远修不好一条站。
 *
 * 判定结果一律降级不拒绝：条目已经在池子里，重判的目的是把理由写准，
 * 而不是再判死一次（判死会把它推到「A1 拒绝」，从此不进复活队列）。
 */
function a1Of(t: AITool): { a1: boolean; reason?: string; downgrade: boolean } {
  const rel = aiRelevanceOf(t);
  /*
   * 只认「有明确品类证据」的判定。
   *
   * 池里 1400 多条拒绝记录的卡片是历史数据，description 常常为空或残缺，
   * 光凭「没读到 AI 词」判死，会把 Brand（品牌名）+ 一句泛泛的英文 tagline
   * 的真产品永久锁在拒绝池里 —— 那种卡片本来就判不出 A1。
   * 所以重判只在命中品类负向词（hosting/domain/vpn…）时否掉，
   * 其余交给流量结论。
   */
  const blocked = rel.kind !== "hit" && Boolean(rel.offtopic);
  return {
    a1: !blocked,
    reason: blocked ? a1ReasonOf(rel) : undefined,
    downgrade: blocked,
  };
}

/**
 * 判定理由：优先读 `judge` 列，再回退卡片里的 verdict。
 *
 * 必须先读 judge —— 后台「因流量被拒」的计数就是拿它算的（json_extract(judge)），
 * 两边口径不一致时就会出现「面板说几百条，脚本挑出 0 条」。而且早期写入的 card
 * 里未必带 verdict，只认 card 等于把老数据整批排除在外。
 */
function reasonOf(judge: unknown, card: unknown): string {
  const fromJudge = (judge as { reason?: unknown } | null | undefined)?.reason;
  if (typeof fromJudge === "string" && fromJudge) return fromJudge;
  const fromCard = (card as StagingItem | null | undefined)?.verdict?.reason;
  return typeof fromCard === "string" ? fromCard : "";
}

/** 当初是因为流量被判死的？A1/A2/A3 的拒绝不进自动复活队列 */
function isTrafficReject(judge: unknown, card: unknown): boolean {
  return isTrafficReason(reasonOf(judge, card));
}

/* ------------------------------- 在榜基线 ------------------------------- */

/**
 * 「已在榜」的条目，用于跳过重复抓取。
 *
 * 不能只信 content/aitools.json：这个文件从第二期起就不入库（.gitignore），
 * 榜单唯一真源是 D1。CI 里 checkout 出来根本没有它，`loadExisting()` 恒为 []，
 * 于是「已在榜跳过」完全失效 —— 抓回来的都是线上已有的工具，白花探活与
 * Apify 的钱，发布时再统一被判「重复」。11-27 那次 53 条里 40 条重复、
 * 255 条只增 13 条，就是这么来的。
 */
async function loadListedForDedupe(): Promise<AITool[]> {
  const local = loadExisting();
  if (!d1Configured()) return local;
  try {
    const { version, tools } = await readListedTools();
    console.log(
      `[staging] 在榜基线：D1 版本 ${version} 共 ${tools.length} 条（用于跳过重复）`,
    );
    return tools;
  } catch (e) {
    // 读库失败不该让采集整体失败，但必须喊出来：回退到本地文件后重复会明显变多
    console.warn(
      `[staging] 读 D1 榜单失败（${e instanceof Error ? e.message : e}），` +
        `回退本地 ${local.length} 条 —— 本地文件可能过期，本次重复条目会偏多`,
    );
    return local;
  }
}

/**
 * 后台拉黑的域名。
 *
 * 这是采集侧的第一优先级判断：黑名单里的域名连域名解析、探活、Apify 流量
 * 都不做，直接跳过。它优先于「拒绝池可复活」—— 拒绝是「采过但不合格」，
 * 黑名单是「根本不该采」。
 *
 * 读库失败降级为空集并告警：名单不该成为采集的单点故障，最坏情况是这轮
 * 多采几个（publish 侧还有一道排除）。
 */
let BLACKLIST = new Set<string>();

async function loadBlacklist(): Promise<Set<string>> {
  if (!d1Configured()) return new Set();
  try {
    const { results } = await createD1Client().query<{ item_key: string }>(
      "SELECT item_key FROM tool_exclusions WHERE board = 'tools' AND kind = 'blacklisted'",
    );
    const set = new Set(results.map((r) => r.item_key.toLowerCase()));
    if (set.size > 0)
      console.log(`[staging] 黑名单 ${set.size} 个域名，采集直接跳过`);
    return set;
  } catch (e) {
    console.warn(
      `[staging] 读取黑名单失败，本次不跳过：${String(e).slice(0, 160)}`,
    );
    return new Set();
  }
}

/* ------------------------------- 参数解析 ------------------------------- */

function has(flag: string): boolean {
  return process.argv.includes(`--${flag}`);
}

function arg(name: string): string | undefined {
  // 同时认 `--count 4` 和 `--count=4`：只认前者时，本地带等号会静默跑成默认值
  const inline = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function intArg(name: string, fallback: number, max = MAX_COUNT): number {
  const raw = Number(arg(name));
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(Math.floor(raw), max);
}

/**
 * 解析「指定网站」列表。
 *
 * 后台一个输入框里粘贴的东西很杂：完整 URL、带 www、逗号/顿号/换行/空格分隔，
 * 这里统一归一成注册域（与 Product Hunt/HN/Futurepedia 三个源同一个 tldts 口径），
 * 免得不带协议、带路径的写法被当成不同域名重复入池。
 */
function parseDomains(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const piece of raw.split(/[\s,，、;；]+/)) {
    const s = piece.trim();
    if (!s) continue;
    let host: string;
    try {
      host = new URL(s.includes("://") ? s : `https://${s}`).hostname;
    } catch {
      continue;
    }
    const domain = (getDomain(host) || host).toLowerCase();
    if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(domain)) continue;
    if (!out.includes(domain)) out.push(domain);
  }
  return out.slice(0, MAX_MANUAL);
}

/* ------------------------------- 落库辅助 ------------------------------- */

/** Actions 靠它判断要不要提交快照；本地跑没有这个文件，直接忽略 */
function setGithubOutput(pairs: Record<string, string | number>): void {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  fs.appendFileSync(
    file,
    Object.entries(pairs)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n",
  );
}

/** 候选池只有 D1 一处，写不进去就等于白跑，宁可失败也不要静默成功 */
function assertD1(): void {
  if (d1Configured()) return;
  throw new Error(
    "未配置 D1 通道（CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID / D1_DATABASE_ID），候选池无处可写",
  );
}

/* ------------------------------- 站点存活探测 ------------------------------- */
/* probeAlive / probeAll 在 ./probe.ts，与 audit-existing.ts 共用同一份规则 */

/* ------------------------------- 准入采集 ------------------------------- */

/** 固定并发的 worker pool：n 个 worker 从同一个游标取下标，不预先分片 */
async function runPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (;;) {
        const i = cursor++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** 准入采集的返回结构：快照 + 「查过没有」的标记（见函数注释） */
interface AdmissionResult {
  snapshots: Map<string, VortexSnapshot>;
  /** 本轮确实向 vortex 问过的域名，含查询失败 */
  checked: Set<string>;
  /** checked 里真拿到月访问量的条数 */
  ok: number;
  /** 被 AI 闸门挡下、本轮没买流量的域名（明显非 AI 相关） */
  gated: string[];
}

/**
 * 准入采集：一次调用拿到判定与后续展示所需的全部流量数据。
 *
 * 为什么是 vortex `base_data` 而不是批量 lergassy：
 *
 *   - 它是「月访问量 + 渠道 + 关键词 + AI 引荐 + 互动指标」的唯一来源，
 *     准入买过之后富化阶段只读 `collect_raw`，同一个域名全生命周期只付一次钱；
 *   - 月度序列可以顺带写进 `traffic_history`，趋势图按月累积、缺月补 0。
 *
 * 三阶段执行，且**只有买数据是并发的**：
 *
 *   1. 串行查库 —— 命中直接 0 成本，D1 单次查询很快；
 *   2. 并发买未命中的 —— vortex 单站 40~90s，3 并发把 30 站压到 ~10 分钟；
 *   3. 串行落库 —— d1-client 顺序执行的设计不变，避免并发写互相等锁。
 *
 * 返回 domain → 快照，供 `judge()` 读取可信度信号（dataCoverage / isSmall）。
 *
 * 除快照外还回两个「查过没有」的标记，用来区分「没流量」和「没查过」：
 *
 *   - `checked`：本轮确实向 vortex 问过的域名（含失败），只有这些站
 *     才能因「无流量」被挡在待确认之外；
 *   - `ok`：其中真拿到月访问量的条数。全为 0 说明是 vortex 整体故障
 *     （超配额、Actor 挂了），不能把整批都判成没流量。
 *
 * 超出 MAX_VORTEX_BUY 的站不在 checked 里 —— 它们没查，不该被误杀。
 */
async function collectAdmission(
  items: AITool[],
  opts: { force?: boolean } = {},
): Promise<AdmissionResult> {
  const out = new Map<string, VortexSnapshot>();
  const checked = new Set<string>();
  if (items.length === 0) return { snapshots: out, checked, ok: 0, gated: [] };
  if (!hasApify()) {
    console.warn("[staging] 未配置 APIFY_TOKEN，跳过准入流量采集");
    return { snapshots: out, checked, ok: 0, gated: [] };
  }
  // 表缺了就会每轮重复买 vortex，付钱前先挡掉
  await assertStore();

  // 闸门：超出的站不买，card 已落库，下一轮会重新排队
  const budget = items.slice(0, MAX_VORTEX_BUY);
  const deferred = items.length - budget.length;
  if (deferred > 0) {
    console.log(
      `[staging] 准入上限 ${MAX_VORTEX_BUY} 站/轮，${deferred} 个留待下一轮（不丢弃）`,
    );
  }

  const period = currentPeriod();

  /* ① 查库：本快照月份已经买过就直接用（force 跳过，强制重买） */
  const pending: AITool[] = [];
  for (const tool of budget) {
    if (!opts.force) {
      const hit = await getRaw<SimilarwebItem>(
        tool.domain,
        "vortex_base",
        period,
      );
      if (hit?.ok && hit.payload) {
        const snap = parseVortexBase(hit.payload, hit.period || period);
        applyVortexAdmission(tool, snap);
        // 同一份回包里还有渠道/地域/关键词/AI 引荐：命中缓存时也一并写掉，$0
        applyVortexPaidFields(tool, hit.payload, { period: hit.period || period });
        out.set(tool.domain.toLowerCase(), snap);
        checked.add(tool.domain.toLowerCase());
        continue;
      }
    }
    pending.push(tool);
  }
  if (budget.length > pending.length) {
    console.log(
      `[staging] vortex 命中缓存 ${budget.length - pending.length} 个（$0 复用），待购买 ${pending.length} 个`,
    );
  }

  /*
   * ①.5 AI 闸门：明显非 AI 的站不买流量。
   *
   * 位置很关键 —— 这是整条采集链路里最大的一笔支出（每站 $0.008，一轮上限 30 站），
   * 而候选池里混着后台手工提交的通用 SaaS、目录站抓来的建站/招聘工具。
   * 只判明确非 AI 的（gateByRules 的 not_ai），unsure 一律照买，宁可漏拦不误杀。
   * 被拦的站不进 checked，所以不会因为「没流量」被误判成 rejected 之外的状态。
   */
  const gated: string[] = [];
  const buyable: AITool[] = [];
  for (const tool of pending) {
    const gate = gateByRules({
      name: tool.name,
      description: tool.description,
      category: (tool.categories ?? []).join(" "),
      features: [...(tool.featureTags ?? []), ...(tool.categoryTags ?? [])].join("；"),
    });
    if (gate.verdict === "not_ai") {
      console.log(`[staging] AI 闸门：${tool.domain} 判为非 AI 相关（${gate.offtopic ?? "无 AI 信号"}），不买 vortex`);
      gated.push(tool.domain);
      continue;
    }
    buyable.push(tool);
  }
  if (gated.length > 0) {
    console.log(`[staging] AI 闸门拦下 ${gated.length} 个，本轮节省 ≈$${(gated.length * VORTEX_BASE_USD).toFixed(4)}`);
  }
  pending.length = 0;
  pending.push(...buyable);

  if (pending.length === 0) return { snapshots: out, checked, ok: out.size, gated };

  /* ② 并发购买：外部调用并发，不碰 D1 */
  type Fetched = {
    tool: AITool;
    item: SimilarwebItem | null;
    snap: VortexSnapshot | null;
    error?: string;
  };
  const fetched = await runPool<AITool, Fetched>(
    pending,
    VORTEX_CONCURRENCY,
    async (tool) => {
      const r = await fetchVortexMode(tool.domain, "base_data");
      if (!r.item)
        return {
          tool,
          item: null,
          snap: null,
          error: r.error ?? "Actor 返回空数组",
        };
      const snap = parseVortexBase(r.item, period);
      if (snap.monthlyVisits === undefined) {
        return {
          tool,
          item: r.item,
          snap: null,
          error: "vortex 未返回月访问量",
        };
      }
      return { tool, item: r.item, snap };
    },
  );

  /* ③ 串行落库 + 写回 AITool */
  let spent = 0;
  let ok = 0;
  for (const f of fetched) {
    const domain = f.tool.domain.toLowerCase();
    // 失败也算「问过了」：正是这类站会被判成无流量、挡在待确认之外
    checked.add(domain);
    if (!f.snap || !f.item) {
      // 失败也记一行：后台能看出「这个站试过了、失败了」，账目记 0
      await saveRaw({
        domain,
        source: "vortex_base",
        period,
        ok: false,
        payload: null,
        error: f.error ?? "无数据",
        costUsd: 0,
        via: "admission",
      });
      // 注意：这个站仍会落进候选池，之后的采集会因「已见过」而跳过。
      // 要补数据得在后台点「重判」，或把它放进 --domains 手动重抓。
      console.warn(
        `[staging] vortex 无数据：${domain}（${f.error ?? "未知"}）`,
      );
      continue;
    }

    await saveRaw({
      domain,
      source: "vortex_base",
      period,
      ok: true,
      payload: f.item,
      error: null,
      costUsd: VORTEX_BASE_USD,
      via: "admission",
    });
    // 一次写入返回的全部月份：vortex 每次给 3 个月，采两次就能填满 6 格趋势图
    await saveTrafficMonths(domain, f.snap.months, {
      snapshotDate: snapshotDateOf(),
    });

    applyVortexAdmission(f.tool, f.snap);
    // 已经付过钱的回包，能补的字段一次补完：免得闸门拦下富化后这批数据直接丢掉
    applyVortexPaidFields(f.tool, f.item, { period });
    f.tool.collectedAt = new Date().toISOString();
    out.set(domain, f.snap);
    spent += VORTEX_BASE_USD;
    ok++;
  }

  console.log(
    `[staging] 准入采集完成 ${ok}/${pending.length} 个｜本次花费 ≈$${spent.toFixed(4)}` +
      `（命中缓存 ${budget.length - pending.length} 个未计费）`,
  );
  return { snapshots: out, checked, ok: out.size, gated };
}

/* ------------------------------- 复活重查 ------------------------------- */

/** 重查结果。broken = 流量源异常、本轮没判定的条数（状态一律不动） */
interface ReviveResult {
  revived: number;
  still: number;
  broken: number;
  /** 被 AI 闸门挡下、本轮没买流量的条数（非 AI 相关，不是故障） */
  gated: number;
  /**
   * 逐条落点，任务结束时写回 tool_jobs.result。
   *
   * 只有计数回答不了后台那个问题 ——「我勾的这 20 个各自怎么了」。用户要看的是
   * 自己提交的那几行有没有变色，而不是顶部一个总数。
   */
  revivedKeys: string[];
  stillKeys: string[];
  brokenKeys: string[];
  gatedKeys: string[];
}

/** 三种落点，全部为空（早退用），避免几处 `return` 各写一遍 */
const emptyRevive = (): ReviveResult => ({
  revived: 0,
  still: 0,
  broken: 0,
  gated: 0,
  revivedKeys: [],
  stillKeys: [],
  brokenKeys: [],
  gatedKeys: [],
});

interface ReviveOptions {
  dryRun: boolean;
  enrich: boolean;
  /**
   * 当新站重采（界面上的「强制采集」）：重抓站点信息、探活、补翻译，
   * 并跳过当月 collect_raw 缓存重新购买流量。
   */
  force?: boolean;
  /** 人工点名：不按 isTrafficReject 过滤，非流量原因的拒绝也放回待确认 */
  manual?: boolean;
  /** 自动轮转时取几个，缺省 REVIVE_BATCH */
  count?: number;
}

/** 单条重查的落点，也是卡片上「上次结果」的来源 */
type ReviveOutcome = "revived" | "still" | "broken";

/** 卡片上的重查痕迹，界面拿来显示「已重查 N 次 · 仍不合格」 */
interface ReviveStamp {
  at: string;
  count: number;
  by: "auto" | "manual";
  forced: boolean;
  /**
   * 这一轮的落点。
   *
   * 为什么必须落库而不是只靠 job.result：job 只保留最近一条，下一轮重查或任务
   * 过期之后，行上的「上次怎么了」就没了 —— 而「查了 5 次还是不合格」恰恰是
   * 人工判断该不该继续花这笔钱的关键信息。
   */
  outcome?: ReviveOutcome;
}

type RevivePick = {
  itemKey: string;
  kind?: string;
  card: StagingItem;
  /** 卡片是现造的占位卡（池里只有 item_key）——这类必须当新站重采 */
  placeholder?: boolean;
};

/**
 * 只有占位行的拒绝条目，造一张最小卡片顶上。
 *
 * 后台提交的候选域名在池里就是这种行：name 等于域名、url/judge/card 全空 ——
 * 它从来没被采集过，只是「提交过」。这类恰恰最该重采，不能因为缺卡片跳过。
 *
 * 字段取最保守的值：description 空、heatScore 0、sourceType=submitted。
 * 强制重采会重抓 meta、探活、翻译、买流量，缺的东西都会补回来。
 */
function placeholderCard(domain: string, seenAt?: number): StagingItem {
  const now = new Date().toISOString();
  /*
   * firstSeenAt 用这一行的 updated_at，而不是「现在」。
   *
   * 首页「新星」按 firstSeenAt 排序：写成今天，这些一两年没采成的老站会集体
   * 冒充新品挤进新星榜。占位行没被重查过，updated_at 就是它当初提交的时间，
   * 是最接近真实的「第一次见到它」。
   */
  const firstSeenAt = seenAt ? new Date(seenAt).toISOString() : now;
  return {
    id: domain,
    name: domain,
    domain,
    url: `https://${domain}`,
    description: "",
    // 与 buildManualTools 一致：分类先挂 Other，富化时再由 LLM 细分
    categories: ["Other"] as StagingItem["categories"],
    heatScore: 0,
    firstSeenAt,
    collectedAt: now,
    verified: "pending",
    sourceType: "submitted",
    sourceUrl: "",
  } as StagingItem;
}

/**
 * 把重查痕迹写进卡片。
 *
 * 不新增列：board_items 的 card 是 JSON，加字段不用迁移，也不会打乱镜像结构。
 */
function withReviveStamp(
  card: StagingItem,
  by: "auto" | "manual",
  forced: boolean,
  outcome: ReviveOutcome,
): StagingItem {
  const prev = (card as { revive?: { count?: number } }).revive;
  const stamp: ReviveStamp = {
    at: new Date().toISOString(),
    count: (prev?.count ?? 0) + 1,
    by,
    forced,
    outcome,
  };
  return { ...card, revive: stamp } as StagingItem;
}

/**
 * 强制采集 = 把这一条当新站重采一遍。
 *
 * 拒绝池里相当一部分不是「流量不够」，是当初根本没采成：首页 title 空着（名字退化
 * 成域名）、描述是英文甚至为空、探活超时、vortex 那次查询失败。这类条目只补一个流量
 * 数字，判完仍是「无流量 + 无热度」，于是年复一年躺在池子里打转。
 *
 * 这一层能补三样：站点 meta、存活状态、中文描述。PH/HN 票数补不了 —— 两个源都是按
 * topic 拉整页列表，没有按域名回查的接口；而热度字段恰恰是 A4 的兜底依据，清空它们
 * 会把「靠票数进观察区」这条路一起堵死，所以原样保留。
 *
 * 站点这次也抓不到东西时不覆盖原字段：用空值盖掉一份可能还完整的卡片，比不补更糟。
 */
async function recollectAsNew(
  tools: AITool[],
): Promise<{ tools: AITool[]; alive: Map<string, boolean | null> }> {
  const metas = await Promise.all(
    tools.map((t) => fetchSiteMeta(t.url || `https://${t.domain}`)),
  );

  let refreshed = 0;
  const rebuilt: AITool[] = tools.map((t, i) => {
    const meta = metas[i] ?? {};
    const name = nameFromTitle(meta.title);
    const desc = (meta.description ?? "").trim();
    if (!name && !desc) return t;
    refreshed += 1;
    return {
      ...t,
      name: name ? name.slice(0, 80) : t.name,
      description: desc ? desc.slice(0, 160) : t.description,
      descriptionSource: desc ? "source" : t.descriptionSource,
      collectedAt: new Date().toISOString(),
    };
  });

  /*
   * 探活。A3 只有在这一步才有真值：平时重查的 alive 传 null（不探活），
   * 一个已经打不开的站也能靠旧流量数字回到待确认，白让审核员点一次。
   */
  const alive = await probeAll(rebuilt);

  // 英文描述翻中文：审核页展示的就是这一栏，和主流程同一条兜底
  const zh = await translateInPlace(rebuilt);
  console.log(
    `[staging] 强制重采：站点信息更新 ${refreshed}/${rebuilt.length} 个｜探活 ${alive.size} 个｜` +
      `中文描述 翻译 ${zh.translated}｜失败 ${zh.failed}｜已是中文 ${zh.skipped}`,
  );
  return { tools: rebuilt, alive };
}

/**
 * 对一批已选中的拒绝条目「只查流量」重判，按 REVIVE_CHUNK 分块提交。
 *
 * 与主流程的区别：不抓源站、不解析域名、不翻译、不探活。那几件事对新条目是必需的，
 * 对池里的存量则是纯浪费 —— 名字、描述、票数都在卡片里存着，缺的只是一个流量数字。
 *
 * 例外是 `--force`（后台的「强制采集」）：那时按新站重采一遍，见 recollectAsNew()。
 *
 * 判定口径复用 judge()，alive 传 null（没探活）：流量够的条目进待确认后由人工审核，
 * 那时再探活也不迟。
 */
async function reviveBatch(
  picks: RevivePick[],
  opts: ReviveOptions,
): Promise<ReviveResult> {
  const total: ReviveResult = emptyRevive();
  // --no-enrich 是「别花钱」的开关，复活这条线同样不能买流量
  if (!opts.enrich || picks.length === 0) return total;

  /*
   * 占位行一律按强制采集处理。
   *
   * 只有 item_key 的条目没有卡片可复用：只买一个流量数字回来，名字还是域名、
   * 描述还是空，判完留在池子里仍是个空壳 —— 下次点重查还是白花钱。
   * 这类必须当新站重抓一遍 meta、探活、翻译，卡片才算真的建起来。
   * 混批里有一条占位就整批强制：多抓的只是免费端点，流量该买的一次不少。
   */
  const placeholderCount = picks.filter((p) => p.placeholder).length;
  const force = opts.force || placeholderCount > 0;
  if (placeholderCount > 0 && !opts.force) {
    console.log(
      `[staging] 本批含 ${placeholderCount} 个只有占位行的条目，自动按「强制采集」处理`,
    );
  }

  for (let i = 0; i < picks.length; i += REVIVE_CHUNK) {
    const chunk = picks.slice(i, i + REVIVE_CHUNK);
    console.log(
      `[staging] 重查第 ${i / REVIVE_CHUNK + 1} 块（${chunk.length} 个${force ? "｜强制重采" : ""}）：` +
        chunk.map((p) => p.itemKey).join("、"),
    );

    // 卡片就是当初的 AITool，只多带 verdict/stage 两个字段，judge 和 collectAdmission 不读它们
    const cards = chunk.map((p) => ({ ...p.card }));
    // 强制采集走「当新站重采」：先补站点信息、探活、翻译，再去买流量
    const { tools, alive } = force
      ? await recollectAsNew(cards)
      : { tools: cards, alive: new Map<string, boolean | null>() };
    const { snapshots, ok: fetched, gated } = await collectAdmission(tools, { force });

    /*
     * 整块都被 AI 闸门拦下：一条都没买，fetched 自然是 0。
     * 这不是 vortex 故障，不能记 broken，也不该动它们的状态 ——
     * 它们是「非 AI 相关」，留给人来看，下次人工点名仍可强制采集。
     */
    if (fetched === 0 && gated.length === tools.length) {
      console.log(
        `[staging] 第 ${i / REVIVE_CHUNK + 1} 块全部被 AI 闸门拦下（非 AI 相关），不买流量、不判定`,
      );
      for (const p of chunk) console.log(`[staging]   · ${p.itemKey} 非 AI 相关`);
      total.gated += chunk.length;
      total.gatedKeys.push(...chunk.map((p) => p.itemKey));
      continue;
    }

    /*
     * 这一块一条都没拿到 = vortex 故障（超配额、Actor 挂、token 失效），
     * 这时判「仍然没流量」是错的，连 updated_at 都不能动：
     * 动了就把它们排到队尾，等于让故障惩罚它们一轮。只跳过这一块，其余继续。
     */
    if (fetched === 0) {
      console.warn(
        `[staging] 本块 ${chunk.length} 个一条访问量都没拿到（vortex 疑似故障），不判定、不改状态`,
      );
      total.broken += chunk.length;
      // 故障也要逐条记账：界面上这几行要显示「采集异常，可重试」，而不是停在「重查中」
      total.brokenKeys.push(...chunk.map((p) => p.itemKey));
      continue;
    }

    const back: Array<{ key: string; kind?: string; card: StagingItem }> = [];
    const stillCards: Array<{ key: string; kind?: string; card: StagingItem }> =
      [];

    tools.forEach((t, idx) => {
      const key = chunk[idx].itemKey;
      /*
       * 只认「这次真拿到了流量」。
       *
       * visits 为空说明 vortex 这次又没查成、或 Similarweb 仍然没收录。此时 judge
       * 会按 PH 票兜进观察区（watch）—— 那正是这次要解决的问题：没流量数字的站
       * 不展示。所以这里必须自己再挡一道，不能只靠 judge。
       */
      if (visitsOf(t) === undefined) {
        /*
         * 没拿到流量就仍留在拒绝池：没有数字的站放回待确认，等于拿一堆空白行
         * 灌满审核队列。但理由要刷成这次重判的 —— 强制采集换掉了描述、探过活，
         * 旧 reason 可能还写着「A1 不像 AI 产品」，留给后台只会误导人。
         * 非强制采集时原样保留：这一轮只补流量，没有新证据支持改判。
         */
        const refreshed = force
          ? (() => {
              const a1 = a1Of(t);
              return judge(
                t,
                alive.get(t.domain) ?? null,
                a1.a1,
                snapshots.get(t.domain.toLowerCase()),
                { a1Downgrade: true, a1Reason: a1.reason },
              );
            })()
          : (t as StagingItem).verdict;
        stillCards.push({
          key,
          kind: chunk[idx].kind,
          card: withReviveStamp(
            { ...(t as StagingItem), verdict: refreshed },
            opts.manual ? "manual" : "auto",
            !!force,
            "still",
          ),
        });
        return;
      }
      /*
       * A1 不能再传 true：当初能进到流量这一步只说明它过了「有没有 AI 词」
       * 那道白名单，simply.com 这类主机商正是靠蹭一句 AI 混过粗筛的。
       * 这里用当前卡片重新判一次，不过也只降级不拒绝（条目已在池里，
       * 重判的目的是把理由写准，不是再判死一次）。
       *
       * alive 只有强制重采时才有值 —— 那一轮真的探过活，已经打不开的站就该判 A3，
       * 不能因为历史上曾有过流量数字就把它放回待确认让审核员白点一次。
       */
      const a1 = a1Of(t);
      /*
       * A1 不过的条目即使这次拿回了流量，也不该进待确认。
       *
       * 它不是「流量够了、待复核」，而是「根本不是 AI 产品」—— 放进待确认
       * 只会让审核队列重新长出一批主机商和 VPN。写在拒绝池里、理由写清楚，
       * 后台按 A1 筛一遍就能批量处理。
       *
       * 人工点名除外：审核员明确要看这一条，就放回待确认让他自己决定。
       */
      if (!a1.a1 && !opts.manual) {
        const rejected = judge(
          t,
          alive.get(t.domain) ?? null,
          false,
          snapshots.get(t.domain.toLowerCase()),
          {
            a1Reason: a1.reason,
          },
        );
        stillCards.push({
          key,
          kind: chunk[idx].kind,
          card: withReviveStamp(
            { ...(t as StagingItem), verdict: rejected },
            "auto",
            !!force,
            "still",
          ),
        });
        return;
      }
      const verdict = judge(
        t,
        alive.get(t.domain) ?? null,
        a1.a1,
        snapshots.get(t.domain.toLowerCase()),
        { a1Downgrade: a1.downgrade, a1Reason: a1.reason },
      );
      if (verdict.tier === "reject") {
        /*
         * 人工点名的场景下，A1/A2/A3 这类「与流量无关」的拒绝要放回待确认：
         * 流量明明拿到了，说明当初判死的理由已经不成立了，该让人看一眼。
         *
         * 但流量原因（A4：无流量 / 月访问 < 1,000）仍留在拒绝池 —— 否则几百个
         * 三五百访问的站会一次灌满待确认，人工审核直接瘫痪。
         */
        const trafficReason = isTrafficReason(verdict.reason);
        if (!opts.manual || trafficReason) {
          // 同上：把这次判出来的理由写进卡片，judge 列才不会停在旧结论上
          stillCards.push({
            key,
            kind: chunk[idx].kind,
            card: withReviveStamp(
              { ...(t as StagingItem), verdict },
              opts.manual ? "manual" : "auto",
              !!force,
              "still",
            ),
          });
          return;
        }
        console.log(
          `[staging] ${key} 流量已拿到，但判定仍为「${verdict.reason}」→ 交人工确认`,
        );
      }
      back.push({
        key,
        kind: chunk[idx].kind,
        card: {
          ...withReviveStamp(
            t,
            opts.manual ? "manual" : "auto",
            !!force,
            "revived",
          ),
          verdict,
          stage: "candidate",
        },
      });
    });

    console.log(
      `[staging] 本块结果：放回待确认 ${back.length} 条｜仍不合格 ${stillCards.length} 条` +
        (back.length > 0
          ? `（${back
              .slice(0, 5)
              .map(
                (b) =>
                  `${b.card.name} 月访问 ${visitsOf(b.card)?.toLocaleString() ?? "无"}`,
              )
              .join("、")}）`
          : ""),
    );

    total.revived += back.length;
    total.still += stillCards.length;
    total.revivedKeys.push(...back.map((b) => b.key));
    total.stillKeys.push(...stillCards.map((s) => s.key));

    if (opts.dryRun) {
      console.log("[staging] dry-run，本块结果不写库");
      continue;
    }

    if (back.length > 0) {
      const saved = await syncCandidates(
        "tools",
        back.map((b) => ({
          itemKey: b.key,
          name: b.card.name,
          url: b.card.url ?? null,
          cats: b.card.categories ?? null,
          status: "candidate" as ItemStatus,
          // 不带 kind 会把「线上更新」条目打回 new，两个 tab 就串了
          kind: b.kind === "refresh" ? ("refresh" as const) : ("new" as const),
          judge: b.card.verdict,
          card: b.card,
        })),
      );
      if (saved !== back.length) {
        throw new Error(`复活写入不完整：${saved}/${back.length}`);
      }
    }

    // 仍旧不合格的刷新时间排到队尾，同时把「已重查 N 次」写回卡片
    if (stillCards.length > 0) {
      await stampRejected(
        "tools",
        // 带上 name：强制重采可能刚把「只有域名」的名字换成真实标题，列表要跟着变
        stillCards.map((s) => ({
          itemKey: s.key,
          judge: s.card.verdict,
          card: s.card,
          name: force ? s.card.name : undefined,
        })),
      );
    }
  }

  return total;
}

/**
 * 自动轮转：每轮从「因流量被拒」里取 updated_at 最久的几个重查。
 *
 * 拒绝名单不该是黑名单，尤其是流量那批。当初判死的理由里，可信度最低的恰恰是
 * 「无流量」—— vortex 查询失败（网络抖动、超配额、Actor 抽风）和 Similarweb
 * 真没收录，在数据上是同一个样子：monthlyVisits 为空。一批好站就这么被误拒了，
 * 之后再也回不来。
 */
async function reviveRejected(
  pool: Array<{
    itemKey: string;
    kind?: string;
    status: string;
    updatedAt: number;
    judge?: unknown;
    card: StagingItem | null;
  }>,
  opts: ReviveOptions,
): Promise<ReviveResult> {
  if (!opts.enrich) return emptyRevive();
  const limit = Math.min(opts.count ?? REVIVE_BATCH, MAX_REVIVE);
  const picks = pool
    /*
     * 没有卡片的也算「因流量被拒」：占位行意味着这条从来没采成过，
     * 谈不上别的拒绝理由，重新买一次流量是唯一能推进的动作。
     * 重采后卡片会被写回去（still 分支也会写），所以不会每轮重复捞同一条。
     */
    .filter(
      (d) =>
        // 黑名单优先：即便它在拒绝池里，也不再自动重查
        !BLACKLIST.has(d.itemKey.toLowerCase()) &&
        d.status === "rejected" &&
        (!d.card || isTrafficReject(d.judge, d.card)),
    )
    // 最久没查的优先：被反复重查过的自然排到队尾，形成轮转
    .sort((a, b) => a.updatedAt - b.updatedAt)
    .slice(0, limit);
  if (picks.length === 0) {
    /*
     * 一条都挑不出来时必须说话。
     *
     * 之前这里静默 return，日志只剩「放回 0 / 仍不合格 0」，看不出是池子空了、
     * 卡片没了、还是理由对不上 —— 排查一次要翻库。这三个数分开报，下次一眼定位。
     */
    const rejected = pool.filter((d) => d.status === "rejected");
    const withCard = rejected.filter((d) => d.card).length;
    const withReason = rejected.filter(
      (d) => reasonOf(d.judge, d.card) !== "",
    ).length;
    console.warn(
      `[staging] 自动重查挑不出条目：拒绝池 ${rejected.length} 条｜有卡片 ${withCard} 条｜` +
        `带判定理由 ${withReason} 条｜因流量被拒 0 条。` +
        (withReason === 0
          ? "（理由全为空：judge 列与 card.verdict 都没有 reason；用后台面板手动勾选重查，那条路不按理由筛）"
          : "（有理由但都不是「无流量 / 月访问」，说明这批是 A1/A2/A3 或人工拒绝；同样改用手动勾选）"),
    );
    return emptyRevive();
  }

  console.log(
    `[staging] 自动重查 ${picks.length} 个（池里共 ${pool.filter((d) => d.status === "rejected").length} 条拒绝）`,
  );

  return reviveBatch(
    picks.map((p) => ({
      itemKey: p.itemKey,
      kind: p.kind,
      card: p.card ?? placeholderCard(p.itemKey, p.updatedAt),
      placeholder: !p.card,
    })),
    opts,
  );
}

/**
 * 人工点名：审核员在拒绝池面板里勾了哪几个，就只查哪几个。
 *
 * 与自动轮转的差别只有两处：不按 isTrafficReason 过滤（A1/A2/A3 的拒绝也能点），
 * 以及非流量原因的拒绝在拿到流量后放回待确认（见 reviveBatch 里的说明）。
 */
async function reviveTargets(
  domains: string[],
  pool: Array<{
    itemKey: string;
    kind?: string;
    status: string;
    updatedAt: number;
    judge?: unknown;
    card: StagingItem | null;
  }>,
  opts: ReviveOptions,
): Promise<ReviveResult> {
  if (!opts.enrich) return emptyRevive();
  const byKey = new Map<string, (typeof pool)[number]>();
  for (const p of pool) {
    const k = p.itemKey.toLowerCase();
    byKey.set(k, p);
    /*
     * 主域与带 www 的写法都认。
     *
     * 后台传过来的是列表里的 item_key，本来就对得上；但历史行里两种写法都出现过，
     * 而 parseDomains 会把 www. 去掉 —— 两边差一个前缀就会整批“不在候选池”。
     */
    const bare = k.replace(/^www\./, "");
    if (!byKey.has(bare)) byKey.set(bare, p);
  }
  const picks: RevivePick[] = [];
  const skipped: string[] = [];
  const placeholder: string[] = [];
  for (const d of domains) {
    // 黑名单优先于一切：后台已经判定「不是 AI 工具站」，勾选重查也不该放行
    if (BLACKLIST.has(d)) {
      skipped.push(`${d}（黑名单，不采集）`);
      continue;
    }
    const row = byKey.get(d);
    // 只认「当前确实在拒绝池里」的：中途被审核、被发布、被丢弃的都不该被这次覆盖
    if (!row || row.status !== "rejected") {
      skipped.push(`${d}（${row ? `状态 ${row.status}` : "不在候选池"}）`);
      continue;
    }
    /*
     * 缺卡片不等于不能重采。
     *
     * 池里 1555 条拒绝有 1548 条是占位行（name=域名、url/judge/card 全空），
     * 原本这里一刀切掉，表现就是「勾了 50 个，日志说状态 rejected，然后一条都没采」。
     * 占位行其实是「提交过但从未采过」，比有卡的更该重采。
     */
    const card = row.card ?? placeholderCard(row.itemKey, row.updatedAt);
    if (!row.card) placeholder.push(row.itemKey);
    picks.push({
      itemKey: row.itemKey,
      kind: row.kind,
      card,
      placeholder: !row.card,
    });
  }
  if (placeholder.length > 0) {
    console.log(
      `[staging] 其中 ${placeholder.length} 个只有占位行（从未采集过），按新站重采：` +
        placeholder.slice(0, 8).join("、") +
        (placeholder.length > 8 ? " 等" : ""),
    );
  }
  if (skipped.length > 0) {
    console.log(
      `[staging] 跳过 ${skipped.length} 个指定域名：\n  - ${skipped.join("\n  - ")}`,
    );
  }
  if (picks.length === 0) return emptyRevive();

  console.log(
    `[staging] 人工重查 ${picks.length} 个：${picks.map((p) => p.itemKey).join("、")}`,
  );
  return reviveBatch(picks, { ...opts, manual: true });
}

/* ------------------------------- 多源合并抓取 ------------------------------- */

/**
 * 多源合并，Product Hunt 是主源。
 *
 * PH 的产品质量明显高于另两个源（真实上线、有票数背书、AI 分类过滤生效），
 * 所以由它先吃满预算；HN 和 Futurepedia 只补 PH 剩下的缺口。
 *
 * PH 的 `/r/` 短链被 Cloudflare 挑战覆盖，域名靠「名字 + slug 推断 + 探活校验」，
 * 拿不准的直接丢弃（实测准确率 100%、覆盖约六成），所以不必担心主源会灌水。
 *
 * 三个源共用同一份 `existingNames` / `seen`，先到先得，天然去重。
 * 任一源抛错只降级不中断，避免一个源挂掉拖垮整轮采集。
 */
async function fetchAllSources(
  count: number,
  order: "VOTES" | "NEWEST",
  topic: string,
  existingNames: Set<string>,
  seen: Set<string>,
  days: number,
): Promise<AITool[]> {
  const out: AITool[] = [];

  // 主源：Product Hunt
  if (out.length < count) {
    try {
      const ph = await fetchProductHuntTools(
        count - out.length,
        order,
        topic,
        existingNames,
        seen,
        undefined,
        days,
      );
      out.push(...ph);
    } catch (e) {
      console.warn(
        `[staging] Product Hunt 抓取失败：${e instanceof Error ? e.message : e}`,
      );
    } finally {
      await closePHBrowser();
    }
  }

  // 补位：HN 走公开 API、直接给真实域名，最稳
  if (out.length < count) {
    try {
      // 时间窗跟 PH 保持一致：以前 HN 写死 14 天，--days 调大它也不跟
      const hn = await fetchHackerNewsTools(
        count - out.length,
        existingNames,
        seen,
        undefined,
        // days=0 在 PH 那边表示「不限」，HN 没有这个语义（0 天 = 今天以后，必然空），
        // 落到十年窗，等价于不限
        days > 0 ? days : 3650,
      );
      out.push(...hn.items);
    } catch (e) {
      console.warn(
        `[staging] HN 抓取失败：${e instanceof Error ? e.message : e}`,
      );
    }
  }

  // 补位：Futurepedia 一个请求就能拿完
  if (out.length < count) {
    try {
      const fp = await fetchFuturepediaTools(
        count - out.length,
        existingNames,
        seen,
      );
      out.push(...fp.items);
    } catch (e) {
      console.warn(
        `[staging] Futurepedia 抓取失败：${e instanceof Error ? e.message : e}`,
      );
    }
  }

  console.log(`[staging] 多源合并完成：${out.length}/${count}`);
  return out;
}

/* ----------------------------- 指定网站（人工名单） ----------------------------- */

/**
 * 从首页 title 里取产品名。
 * 常见写法是「Picvo — AI 修图」「Picvo | Home」「Picvo - AI photo editor」，
 * 第一段才是名字；整句当名字会让候选池里一列全是描述句。
 */
function nameFromTitle(title: string | undefined): string | undefined {
  if (!title) return undefined;
  const first = title.split(/\s+[|·—–]\s+|\s+-\s+/)[0]?.trim() ?? "";
  const name = first || title.trim();
  if (name.length < 2 || name.length > 40) return undefined;
  return name;
}

/** 名字的最终兜底：域名主体（picvo.ai → Picvo）；至少短且唯一 */
function nameFromDomain(domain: string): string {
  const sld = domain.split(".")[0] ?? domain;
  return (
    sld
      .split(/[-_]/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ") || domain
  );
}

/**
 * 把人工指定的域名做成候选条目。
 *
 * 这三个源之外没有「名字 + 简介」可用，所以抓一次首页取 title/description；
 * 抓不到（SPA、纯 JS 渲染、被拦截）就退回域名主体，不至于让审核页出现空白名字。
 * heatScore 记 0：指定网站本来就没有 PH/HN 热度信号，编一个数只会污染排序。
 *
 * 票数这里一律写 null，看着像「清零」，其实不会 —— 写库走 syncCandidates，
 * 它会先把旧卡片读回来合并（见 board-items 的 keepHeat），旧值更大的原样保留。
 * 别在这里改成读库取旧值：这条函数只该管「从站点抓到什么」，合并交落库那一层。
 */
async function buildManualTools(domains: string[]): Promise<AITool[]> {
  const now = new Date().toISOString();
  const out: AITool[] = [];

  for (let i = 0; i < domains.length; i += META_CONCURRENCY) {
    const chunk = domains.slice(i, i + META_CONCURRENCY);
    const metas = await Promise.all(
      chunk.map((d) => fetchSiteMeta(`https://${d}`)),
    );
    chunk.forEach((domain, idx) => {
      const meta = metas[idx];
      const name = nameFromTitle(meta?.title) ?? nameFromDomain(domain);
      const url = `https://${domain}`;
      out.push({
        id: `tool-manual-${domain.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`,
        name: name.slice(0, 80),
        domain,
        url,
        /*
         * 没 meta 就留空，不写「XX 官网」。
         *
         * 那句占位会一路活到线上：cardOf 写进去 → 含中文、过得了 ZH_RE →
         * 富化时被当成「已有简介」保留 → 页面上永远是一句「Jeanphilai 官网」，
         * 底下 AI 解读却写了几百字。空字符串才会被 descProblem 判成「没有中文简介」，
         * 逼富化去写真的简介。
         */
        description: (meta?.description ?? "").slice(0, 160),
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
        sourceType: "manual",
        sourceUrl: url,
      });
    });
    console.log(
      `[staging] 站点信息 ${Math.min(i + META_CONCURRENCY, domains.length)}/${domains.length}`,
    );
  }

  return out;
}

/* --------------------------------- 主流程 --------------------------------- */

async function main(): Promise<void> {
  const dryRun = has("dry");
  const enrich = !has("no-enrich");
  const count = intArg("count", config.maxPerRun);
  const order =
    arg("order") === "newest" ? ("NEWEST" as const) : ("VOTES" as const);
  const topic = arg("topic") ?? config.productHunt.topicSlugs[0];
  /** 时间窗（天，PH 与 HN 共用）。0 表示不限，一般没必要——见 fetchProductHuntTools 的注释 */
  const days = intArg("days", 30, MAX_DAYS);
  /** 非空 = 指定网站模式，count/order/topic/days 全部忽略 */
  const manualDomains = parseDomains(arg("domains"));
  /** 只跑拒绝池重查：不抓源、不判定新条目 */
  const reviveOnly = has("revive");
  /** 单次重查多少个（自动轮转缺省 10，人工点名由域名个数决定） */
  const reviveCount = intArg("revive-count", REVIVE_BATCH, MAX_REVIVE);
  /**
   * 强制采集（后台的「强制采集」）。
   *
   * 重查通道里它的含义是「当新站重采」：重抓站点 meta、探活、补中文翻译，
   * 再跳过当月 collect_raw 缓存重买一次 vortex。只跳过缓存是不够的 ——
   * 拒绝池里大量条目当初就栽在采集上（标题空、描述英文、探活超时），
   * 光换一个流量数字，判完还是同样的结论。
   */
  const force = has("force");
  /**
   * 后台任务 ID（workflow 用 inputs.job_id 传进来）。
   *
   * 有它才能把逐条结果写回 tool_jobs.result —— 后台「拒绝池」面板靠这一列
   * 把「排队中 / 已放回 / 仍不合格 / 采集异常」落到具体行上。没有它就只剩计数，
   * 用户提交完 20 个仍然看不见自己勾的那几行怎么了。
   */
  const jobId = arg("job-id") ?? "";

  if (!dryRun) assertD1();

  /*
   * 候选池只从 D1 读，全量都算「见过」——包括已拒绝的。
   *
   * 拒绝过的站不走源站抓取这条线：PH/HN 只收近期新发布，它们根本不会再出现，
   * 放行只会白跑一趟域名解析。回头的路是 reviveRejected()：从池里捞出来重查流量，
   * 跟这边是两条独立通道。
   */
  const pool = await listCandidates<StagingItem>("tools");

  /*
   * 黑名单在这里加载：后面所有入口（指定网站、自动源、拒绝池重查）都要用。
   * 空集也要赋回去 —— 上一轮（同进程复用）的名单不能残留。
   */
  BLACKLIST = await loadBlacklist();

  /*
   * 拒绝池重查专用通道。
   *
   * `--revive` 一旦出现，整轮只做这一件事：不抓 PH/HN、不做 A1 粗筛、不翻译、不落新条目。
   * 后台「拒绝池」面板点重查走的就是这里（workflow 传 `--revive [--domains ...]`）。
   *
   * 为什么单独一条通道：主流程的 --domains 会用 buildManualTools 造一张简化的
   * card（只有首页 title/description），把富化结果和审核进度一起冲掉。重查只需要
   * 一个流量数字，用原卡片去查就够了。
   */
  if (reviveOnly) {
    const res = manualDomains.length
      ? await reviveTargets(manualDomains, pool, { dryRun, enrich, force })
      : await reviveRejected(pool, {
          dryRun,
          enrich,
          force,
          count: reviveCount,
        });
    const rejectedBefore = pool.filter((d) => d.status === "rejected").length;
    console.log(
      `[staging] 重查结束：放回待确认 ${res.revived}｜仍不合格 ${res.still}｜流量源异常未判定 ${res.broken}` +
        (res.gated > 0 ? `｜非 AI 相关跳过 ${res.gated}` : "") +
        `｜拒绝池 ${rejectedBefore} → ${dryRun ? rejectedBefore : rejectedBefore - res.revived} 条`,
    );
    console.log(
      JSON.stringify({
        added: 0,
        revived: res.revived,
        still: res.still,
        broken: res.broken,
        gated: res.gated,
        total: pool.length,
      }),
    );
    setGithubOutput({ added: 0, judged: res.revived, total: pool.length });

    /*
     * 逐条结果回写。位置在最后、失败只告警：
     * 钱已经花了、库已经改了，不能让一个展示字段回写失败毁掉整轮任务
     * （0026 迁移没跑时这里必然失败）。
     */
    if (jobId && !dryRun) {
      const written = await setJobResult(jobId, {
        revived: res.revivedKeys,
        still: res.stillKeys,
        broken: res.brokenKeys,
        // 非 AI 相关、没买流量的条目：后台单独列出来，提示人工看，而不是混进「异常」
        gated: res.gatedKeys,
        at: new Date().toISOString(),
      });
      if (!written) {
        console.warn(
          `[staging] 任务结果没写回 tool_jobs（${jobId}），后台只能看到计数；` +
            `首次上线请确认 0026 迁移已执行`,
        );
      }
    }
    return;
  }

  const existing = await loadListedForDedupe();

  // 已发布 + 候选池，两类都算「见过」，避免重复抓取占额度
  const seen = new Set<string>([
    ...existing.map((t) => t.domain),
    ...pool.map((d) => d.itemKey),
  ]);
  const existingNames = new Set([
    ...existing.map((t) => t.name.toLowerCase()),
    ...pool.map((d) => d.name.toLowerCase()),
  ]);

  if (manualDomains.length) {
    console.log(
      `[staging] 指定网站 ${manualDomains.length} 个｜来源 人工名单` +
        `｜富化 ${enrich ? "开" : "关"}${dryRun ? "｜dry-run" : ""}`,
    );
  } else {
    console.log(
      `[staging] 目标 ${count} 个｜来源 Product Hunt(主, ${order}/近${days}天/${topic}) + HN + Futurepedia` +
        `｜富化 ${enrich ? "开" : "关"}${dryRun ? "｜dry-run" : ""}`,
    );
  }

  let fresh: AITool[];
  if (manualDomains.length) {
    /*
     * 指定网站的取舍：
     *   - 已发布的跳过：它已经在线上榜单里，要刷新数据应该走「重判」，再入候选池等于制造重复条目；
     *   - 候选池里「已拒绝」的允许重抓：手动点名就是明确的重新评估意图，UPSERT 会把状态改回来；
     *   - 候选池里其他状态（待审核/已确认/已富化）跳过：那已经有人审过了，重抓会用简化的
     *     card 覆盖掉富化结果与审核进度。
     */
    const published = new Set(existing.map((t) => t.domain.toLowerCase()));
    const poolStatus = new Map(
      pool.map((p) => [p.itemKey.toLowerCase(), p.status]),
    );
    const blocked: string[] = [];
    const todo: string[] = [];
    for (const d of manualDomains) {
      /*
       * 黑名单最先判断：名单里的站不管在线上还是池里，都不再采。
       *
       * isExcludedHost 查的是代码里的共享黑名单（大厂主站 + 主机/域名/建站品类），
       * BLACKLIST 查的是库里的 tool_exclusions。两者都要挡在前面 —— 挡在
       * buildManualTools 之前才省钱：那一步之后就是探活、翻译和 vortex 流量，
       * simply.com 当初就是这么白买了一次 166 万访问量的查询。
       */
      if (BLACKLIST.has(d) || isExcludedHost(d)) {
        blocked.push(`${d}（黑名单，不采集）`);
        continue;
      }
      if (published.has(d)) {
        blocked.push(`${d}（已在线上榜单，刷新请用「重判」）`);
        continue;
      }
      const st = poolStatus.get(d);
      if (st && st !== "rejected") {
        blocked.push(`${d}（已在候选池，状态 ${st}）`);
        continue;
      }
      todo.push(d);
    }
    if (blocked.length) {
      console.log(
        `[staging] 跳过 ${blocked.length} 个：\n  - ${blocked.join("\n  - ")}`,
      );
    }
    fresh = await buildManualTools(todo);
    console.log(
      `[staging] 指定网站 ${manualDomains.length} 个 → 待处理 ${fresh.length} 个`,
    );
  } else {
    fresh = await fetchAllSources(
      count,
      order,
      topic,
      existingNames,
      seen,
      days,
    );
    console.log(
      `[staging] 新增候选 ${fresh.length}/${count} 个（跳过原因见上方 [fetch] 日志）`,
    );
  }

  /*
   * 落库前最后一道闸：已经在线上、或已在候选池里的域名，一条都不该再进来。
   *
   * 各源内部已经按 seen 挡过一次，这里再挡一次是因为「漏一个就是白花钱」：
   * 探活、翻译、Apify 流量都发生在这一行之后，一旦写进队列，后台还要人肉审一遍，
   * 发布时再被判重复 —— 11-27 那次 53 条里 40 条重复就是这么绕了一圈。
   *
   * 候选池按全量算（listCandidates 不带 status）：待确认、待富化、待发布、
   * 已发布待确认、已拒绝，都算「见过」—— 拒绝过的回头走 reviveRejected()，
   * 那条通道只查流量，不做域名解析和翻译。
   *
   * 唯一例外是指定网站模式：审核员点名重看一个已拒绝的站，就是明确的重抓意图。
   */
  const knownDomains = new Set<string>([
    ...existing.map((t) => t.domain.toLowerCase()),
    ...pool
      .filter((d) => d.status !== "rejected" || manualDomains.length === 0)
      .map((d) => d.itemKey.toLowerCase()),
    // 黑名单就算不在线上、不在池里，也一律当「见过」剔除
    ...BLACKLIST,
  ]);
  const beforeFilter = fresh.length;
  fresh = fresh.filter((t) => !knownDomains.has(t.domain.toLowerCase()));
  if (fresh.length < beforeFilter) {
    console.log(
      `[staging] 重复过滤：剔除 ${beforeFilter - fresh.length} 个已在线上/候选池的域名`,
    );
  }

  if (fresh.length === 0) {
    console.log("[staging] 无新增，候选池未变动");
    // 没有新条目也照样跑复活：这条路本来就是给池里的存量用的。
    // 指定网站模式除外 —— 审核员这一轮只想看名单里的站。
    const revive =
      manualDomains.length > 0
        ? { revived: 0, still: 0 }
        : await reviveRejected(pool, { dryRun, enrich });
    console.log(
      JSON.stringify({
        added: 0,
        enriched: 0,
        revived: revive.revived,
        total: pool.length,
      }),
    );
    setGithubOutput({ added: 0, judged: revive.revived, total: pool.length });
    return;
  }

  /*
   * A1 粗筛：HN 和 Futurepedia 也会混进非 AI 的东西（硬件、通用 SaaS）。
   * 先按名称+简介过滤，省掉这些条目的流量查询与探活开销。
   *
   * 指定网站不再整体跳过 —— simply.com 就是这么进来的：后台贴了一个主机商
   * 域名，A1 被跳过之后判定的唯一输入只剩月访问量，1,665,773 直接判主榜，
   * 后台看到的理由就是「月访问 1,665,773 ≥ 10,000」，完全看不出它不是 AI 产品。
   *
   * 现在人工指定只跳过「剔除」，不跳过「判定」：A1 不过的照样进池、照样采集，
   * 但降到观察区并在理由里写明命中了什么，审核员一眼能看见问题。
   */
  const manual = manualDomains.length > 0;
  const relevance = new Map(
    fresh.map((t) => [t.domain.toLowerCase(), aiRelevanceOf(t)] as const),
  );
  const relevant = manual
    ? fresh
    : fresh.filter(
        (t) => relevance.get(t.domain.toLowerCase())!.kind !== "miss",
      );
  const offTopic = fresh.length - relevant.length;
  if (offTopic > 0) {
    const samples = fresh
      .filter((t) => relevance.get(t.domain.toLowerCase())!.kind === "miss")
      .slice(0, 5)
      .map(
        (t) =>
          `${t.domain}（${relevance.get(t.domain.toLowerCase())!.offtopic ?? "无 AI 词"}）`,
      );
    console.log(
      `[staging] A1 粗筛剔除 ${offTopic} 个（名称/简介无 AI 相关词）：${samples.join("、")}`,
    );
  }

  // 准入即采集：vortex base_data 是全链路唯一付费的流量来源。
  // 富化阶段直接读 collect_raw，同一个域名不会再买第二次。
  const admission = enrich ? await collectAdmission(relevant) : null;
  const snapshots = admission?.snapshots ?? new Map<string, VortexSnapshot>();
  if (enrich) {
    console.log(
      `[staging] 流量判定字段就绪 ${snapshots.size}/${relevant.length}`,
    );
  }

  // 第二阶段之前的「判定」：只靠 A1–A4 必需字段定 tier，
  // 不做 DFS 关键词/外链/AI 解读——那部分要等人工确认收录后再手动触发。
  // 探活短路：流量和 PH 票都不够的条目，A4 已经能判死，再发一次 GET 纯属浪费
  const needProbe = has("no-probe")
    ? []
    : relevant.filter((t) => {
        // 指定网站一律探活：它们没有 PH/HN 热度可依，判定只剩流量 + 站点是否活着，
        // 少探这一次会把「没法判断」写成「无流量无热度」。
        if (manual) return true;
        const v = visitsOf(t);
        if (v !== undefined) return v >= MIN_VISITS_WATCH;
        return (t.phUpvotes ?? 0) >= WATCH_PH_UPVOTES;
      });
  const skippedProbe = relevant.length - needProbe.length;
  if (skippedProbe > 0) {
    console.log(
      `[staging] 跳过探活 ${skippedProbe} 个（流量与 PH 票均不足，A4 已可判定）`,
    );
  }
  const aliveMap: Map<string, boolean | null> = needProbe.length
    ? await probeAll(needProbe)
    : new Map<string, boolean | null>();
  console.log(`[staging] 存活探测 ${needProbe.length} 个`);

  /*
   * 「问过流量、但一个数都没有」的站不进待确认。
   *
   * 这类站是 Similarweb 还没收录的新站：vortex 回了空数组，或回了但缺月访问量。
   * 判定端它们靠 PH 票兜进观察区（watch），但页面上没有任何流量数字 ——
   * 既不好看，也撑不起收录原则里的「规模达标」，展示出来只会被当成凑数。
   *
   * 三个条件同时满足才挡，宁漏勿错：
   *   1. 非指定网站模式（审核员点名的站要看真实情况，不能替他决定）；
   *   2. 本轮确实问过 vortex（admission.checked）：超准入上限没买的、
   *      没开富化的，保持原有 PH 兜底逻辑，否则等于把「没查」当「没流量」；
   *   3. 本轮 vortex 是好的（ok > 0）：全 0 是超配额 / Actor 故障，
   *      这时把整批判成无流量会一次干掉一整轮。
   *
   * 落库时仍按 rejected 写（不进待确认）。之后由 reviveRejected() 每轮捞几个
   * 重查流量，真长起来了还能回来 —— 正好是「先不收，以后再说」。
   */
  const trafficLookupBroken =
    admission !== null && admission.ok === 0 && admission.checked.size > 0;
  if (trafficLookupBroken) {
    console.warn(
      "[staging] vortex 本轮一条访问量都没拿到，按「未查流量」处理，不筛无流量条目",
    );
  }
  /*
   * L3 语义复核：关键词判不准的那批，再问一次模型。
   *
   * 只跑两类：
   *   - manual：人工点名的站 A1 一律不判通过，但审核员需要一条像样的理由；
   *   - suspect：蹭了弱 AI 词却命中品类负向词（"AI-powered hosting"），
   *     关键词只能把它降到观察区，语义层才能确认它到底是不是 AI 产品。
   * hit 已是强信号、miss 已被剔除，都不必再花钱。
   *
   * 模型不可用 / 超时就跳过，判定退回关键词结论 —— 这一层是增强，不是阻塞。
   * 每轮上限默认 30 条，防止某天源站批量产出 suspect 时把预算打穿。
   */
  const llmTargets = fresh.filter((t) => {
    const rel = relevance.get(t.domain.toLowerCase());
    return manual || rel?.kind === "suspect";
  });
  let llmVerdicts = new Map<string, RelevanceVerdict>();
  if (!has("no-llm") && llmTargets.length > 0) {
    const rawLimit = Number(arg("--llm-limit") ?? "");
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 30;
    llmVerdicts = await assessRelevanceBatch(llmTargets, { limit });
    console.log(
      `[staging] L3 语义复核 ${llmVerdicts.size}/${llmTargets.length} 条` +
        `（上限 ${limit}，--no-llm 可关闭）`,
    );
  }

  const noTraffic: string[] = [];
  const items: StagingItem[] = fresh.map((t) => {
    const rel = relevance.get(t.domain.toLowerCase()) ?? {
      kind: "no-data" as const,
    };
    /*
     * 只有 hit 才算 A1 通过；no-data（占位卡，没采到名称/简介）不否决 ——
     * 采集失败不等于不是 AI 产品，那种情况该由流量结论说话。
     */
    const a1 = rel.kind === "hit" || rel.kind === "no-data";
    // 第 4 个参数带 Similarweb 可信度：样本不足的站即使数够主榜也进观察区。
    // 超出准入上限、本轮没采到的站没有快照，judge 走原有的 PH 票兜底逻辑。
    let verdict = judge(
      t,
      aliveMap.get(t.domain) ?? null,
      a1,
      snapshots.get(t.domain.toLowerCase()),
      // 人工指定与 suspect 只降级不拒绝：池子里的条目宁可由人看一眼，也不静默丢弃
      {
        a1Downgrade: manual || rel.kind === "suspect",
        a1Reason: a1 ? undefined : a1ReasonOf(rel),
        /*
         * 人工指定但 Similarweb 没这个站：审核员点名要看，不能因为「查不到流量」
         * 就判 A4 进拒绝池（那样候选池里根本看不到它）。放观察区，理由写明。
         */
        bypassTraffic: manual ? "人工指定" : undefined,
      },
    );
    /*
     * 语义层判死时以它为准：关键词只能证明「像不像」，模型看的是
     * 「抽掉 AI 之后核心流程还成不成立」。
     *
     * 置信度门槛 0.7：模型自己拿不准时宁可放行到观察区，也不替审核员判死。
     * 人工指定的站仍只降级不拒绝 —— 那是审核员明确要看的一条。
     */
    const gated = llmVerdicts.get(t.domain.toLowerCase());
    if (gated && !gated.isAi && gated.confidence >= 0.7) {
      const reason = relevanceReasonOf(gated);
      verdict = manual
        ? {
            tier: "watch",
            reason: `${reason}（人工指定，待确认）`,
            checks: { ...verdict.checks, a1: false },
          }
        : { tier: "reject", reason, checks: { ...verdict.checks, a1: false } };
    }
    const askedTraffic =
      admission?.checked.has(t.domain.toLowerCase()) ?? false;
    if (
      !manual &&
      !trafficLookupBroken &&
      askedTraffic &&
      visitsOf(t) === undefined &&
      verdict.tier !== "reject"
    ) {
      noTraffic.push(t.name);
      verdict = {
        ...verdict,
        tier: "reject",
        reason: `无流量数据（Similarweb 未收录），暂不收录 · PH ${t.phUpvotes ?? 0} 票`,
      };
    }
    return {
      ...t,
      verdict,
      stage: verdict.tier === "reject" ? "rejected" : "candidate",
    };
  });
  if (noTraffic.length > 0) {
    console.log(
      `[staging] 无流量暂不收录 ${noTraffic.length} 个（不进待确认，后续由复活重查再捞）：` +
        `${noTraffic.slice(0, 8).join("、")}${noTraffic.length > 8 ? " 等" : ""}`,
    );
  }
  const tally = { core: 0, watch: 0, reject: 0 };
  for (const it of items) tally[it.verdict!.tier]++;
  console.log(
    `[staging] 判定结果：主榜 ${tally.core}｜观察区 ${tally.watch}｜不收录 ${tally.reject}` +
      `（其中无流量 ${noTraffic.length}）`,
  );

  // 判定之后、落库之前翻译：判定只看流量与票数，跟语言无关；
  // 而 A1 粗筛（looksLikeAiProduct）是按英文关键词匹配的，翻译必须放在它后面，
  // 否则中文描述会把 AI 相关词抹掉，条目会被误判成非 AI 产品剔掉。
  const zh = await translateInPlace(items);
  console.log(
    `[staging] 中文描述：本次翻译 ${zh.translated} 条｜失败 ${zh.failed} 条｜已是中文 ${zh.skipped} 条`,
  );

  if (dryRun) {
    console.log("[staging] dry-run，以下为将写入的条目：");
    console.log(JSON.stringify(items, null, 2));
    // 复活同样预演一遍：不写库，但能看清这轮会捞谁、够不够线
    if (!manual) await reviveRejected(pool, { dryRun: true, enrich });
    return;
  }

  // 只写候选池（D1）。不做「读旧队列 → 合并 → 全量回写」：
  // 那是文件时代的产物，UPSERT 天然只影响本次涉及的域名，也避免覆盖后台刚改的状态。
  const saved = await syncCandidates(
    "tools",
    items.map((t) => ({
      itemKey: t.domain,
      name: t.name,
      url: t.url ?? null,
      cats: t.categories ?? null,
      status: (t.stage === "rejected" ? "rejected" : "candidate") as ItemStatus,
      judge: t.verdict,
      card: t,
    })),
  );

  // 没有文件兜底了：写不全就是后台缺数据，必须让这一步红掉
  if (saved !== items.length) {
    throw new Error(
      `候选池写入不完整：${saved}/${items.length}，已中止以免后台缺条目`,
    );
  }

  /*
   * 复活重查放在写库之后：新条目已经占了本轮水位，再拿剩下的预算去捞存量的拒绝。
   * 指定网站模式下不跑 —— 审核员这一轮只想看名单里的那几个站。
   */
  const revive = manual
    ? { revived: 0, still: 0 }
    : await reviveRejected(pool, { dryRun, enrich });

  const total = new Set([
    ...pool.map((d) => d.itemKey),
    ...items.map((t) => t.domain),
  ]).size;
  console.log(
    `[staging] 已写入 D1 候选池｜本次 ${saved} 条（新增 ${fresh.length}），队列 ${total} 条` +
      (revive.revived > 0 ? `｜复活 ${revive.revived} 条` : ""),
  );

  setGithubOutput({ added: fresh.length, judged: items.length, total });
  // 指定网站模式下「请求数」是名单条数，不是 --count（那里可能是默认 60，写进日志会误导）
  const requested = manual ? manualDomains.length : count;
  // Actions 日志里以单行 JSON 结尾，方便人工与脚本解析
  console.log(
    JSON.stringify({
      added: fresh.length,
      judged: items.length,
      core: tally.core,
      watch: tally.watch,
      reject: tally.reject,
      /** 本轮从已拒绝里复活回待确认的条数 */
      revived: revive.revived,
      total,
      // 富化已拆到 enrich-staging，本脚本不再统计富化条数；
      // 键名保留是为了不打断已有日志解析（同上方无新增分支）。
      enriched: 0,
      requested,
      skipped: Math.max(0, requested - fresh.length),
    }),
  );
}

/*
 * 只有被当作入口直接执行时才跑 main()。
 *
 * 少了这层判断，任何 `import "./fetch-staging"` 都会把整轮抓取真的跑起来：
 * 开 Chromium 抓 Product Hunt、逐个探活、再按站买 vortex —— 每一样都是真金白银
 * 和几分钟起步的耗时。只想过一遍语法检查的人不该付出这个代价。
 */
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((e) => {
    console.error("[staging] 失败：", e);
    process.exit(1);
  });
}
