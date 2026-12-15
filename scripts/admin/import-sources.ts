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
import type { FetchOptions, ImportedTool } from "../fetch/sources/imported";
import type { AITool } from "@horizons/shared";
import { autoDropReason, triageInPlace, VERDICT_LABEL, type TriageCheck } from "../fetch/ai-triage";
import { needsZh, translateInPlace } from "../fetch/translate";
import { probeSites, type SiteProbe } from "../fetch/site-probe";
import { hasApify } from "../fetch/sources/apify";
import { fetchVortexMode, type SimilarwebItem } from "../field-collect/apify";
import { assertStore, currentPeriod, getRawMany, saveRaw } from "../fetch/collect-store";
import { applyVortexAdmission, parseVortexBase, type VortexSnapshot } from "../fetch/apply-vortex";
import { judge } from "./verdict";

const BOARD = "tools";
/** 单次导入硬上限：D1 是行写配额计费的，一次几千条会把当天额度打穿 */
const MAX_COUNT = 1000;
const DEFAULT_COUNT = 300;

/**
 * 判定阶段最多给多少条买 vortex base_data。
 *
 * 单站 $0.002、单次 30~60s、并发 4 —— 60 条 ≈ 8 分钟 + $0.12，加上官网预抓
 * 与判定，整轮仍在 import-tools.yml 的 30 分钟预算内。超出的不丢弃：条目照样
 * 进候选池并打上 previewPending，后台「重跑判定」会把没买的补齐（见 retriage）。
 */
const MAX_PREVIEW_BUY = 60;
const VORTEX_CONCURRENCY = 4;
/** 参考单价，只用于日志估算 */
const VORTEX_BASE_USD = 0.002;

/**
 * 翻译兜底，与 PH 线（fetch-staging）同一套做法。
 *
 * triage 里那次翻译是「顺路」做的：模型只要有一条把 zh 写成「面向 X 的 Y 工具」
 * 或漏返，descProblem 就把它拒掉、留英文原文。英文原文是真信息，但候选池要
 * 人一条条读，英文等于把审核速度砍半。
 *
 * 这里只补翻「还没中文」的那几条，走独立的翻译 prompt（不问判定，输出更专注），
 * 成本是漏网那几条的钱。返回仍没中文的条数 —— 端点挂了时它等于待翻数，
 * 一眼就能看出是「翻不动」而不是「翻完了」。
 */
async function translateLeftovers(items: PickedTool[]): Promise<number> {
  const pending = items.filter(needsZh).length;
  if (!pending) return 0;
  await translateInPlace(items, (m) => console.log(m));
  const left = items.filter(needsZh).length;
  if (left) {
    console.log(
      `::warning::[zh] ${left} 条简介仍是英文（端点不可用或返回不合格），重跑判定会再试一次`,
    );
  } else {
    console.log(`[import] 简介补翻：${pending} 条英文简介已全部译成中文`);
  }
  return left;
}

async function runPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** 源模块统一签名：limit 是「本轮最多推进多少条新条目」，opts 让它把已导入的跳过 */
type SourceFetcher = (limit: number, opts?: FetchOptions) => Promise<ImportedTool[]>;

const SOURCES = {
  trustmrr: fetchTrustMrr as SourceFetcher,
  iml: fetchIndieMakerList as SourceFetcher,
  aiidelist: fetchAiIdeList as SourceFetcher,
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
 * discarded 例外：它是 AI 自动排除（非 AI / 官网打不开）的状态，不是人下的结论，
 * 模型判错时要有机会翻案。所以只 Block 最近 30 天的 —— 再往前允许重新抓一次重判，
 * 既不让误杀永久生效，也不会每次导入都把历史上所有跳过项重抓一遍（白花抓取与 LLM 钱）。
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
  const recheckAfter = Date.now() - 30 * 24 * 3600 * 1000;
  for (let offset = 0; ; offset += PAGE) {
    const page = await client.query<{ item_key: string }>(
      `SELECT item_key FROM board_items
        WHERE board = ?
          AND (status <> 'discarded' OR updated_at > ?)
        LIMIT ? OFFSET ?`,
      [BOARD, recheckAfter, PAGE, offset],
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

/**
 * 某个目录源已经导过的条目地址。
 *
 * 为什么按 sourceUrl 而不是域名：目录源的列表阶段**只有 slug**，官网要抓详情页
 * 才拿得到，所以「这条导过没有」在列表阶段只能靠源站地址判断 —— 而 card.sourceUrl
 * 存的正好是它。有了这个集合，源模块就能在列表阶段滤掉老条目，
 * 把 1 req/s 的详情页配额全留给新的。
 *
 * 两端都去掉 `.md` 再比：详情页有两种形态（页面 / .md），只要源模块用的是同一个
 * 归一形态就一定能命中。
 */
async function loadImportedUrls(client: D1Client, source: SourceKey): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const { results } = await client.query<{ src: string | null }>(
      `SELECT json_extract(card, '$.sourceUrl') AS src
         FROM board_items
        WHERE board = ? AND source = ?`,
      [BOARD, source],
    );
    for (const r of results ?? []) {
      const url = r.src?.trim();
      if (url) out.add(url.replace(/\.md$/, ""));
    }
  } catch (e) {
    // 查不到就退化成「全部当成新的」：宁可贵一点，也别把整轮导入卡死
    console.warn(
      `[import] 读取 ${source} 已导入地址失败（按未导入处理）：${
        e instanceof Error ? e.message.slice(0, 160) : String(e)
      }`,
    );
  }
  return out;
}

/** 待落库的条目：triage 会在落库前补上 check 与中文简介 */
type PickedTool = ImportedTool & {
  source: SourceKey;
  check?: TriageCheck;
  descriptionSource?: string;
  /** 官网预抓结果：既给判定当证据，也用于「官网确定打不开」的直接排除 */
  probe?: SiteProbe;
};

/** 判定阶段的流量与档位：与 PH 线卡片同构，后台「月访问 / 判定」两列直接读得到 */
type PreviewedTool = PickedTool & {
  trafficMetrics?: AITool["trafficMetrics"];
  verdict?: AITool["verdict"];
  /** 本轮因购买上限没查到流量：落库标记，后台「重跑判定」会优先补 */
  previewPending?: boolean;
};

function cardOf(t: PreviewedTool, now: string): Record<string, unknown> {
  return {
    id: `tool-${t.domain.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`,
    name: t.name,
    domain: t.domain,
    url: `https://${t.domain}`,
    // 没 tagline 就留空：占位「XX 官网」会被当成有效简介一路保留到线上（见 card-rules.isPlaceholderDesc）
    description: t.description || "",
    // 译文来自模型时标 ai，否则是源站原文
    descriptionSource: t.descriptionSource ?? "source",
    /*
     * AI 判定跟着条目进候选池：这张卡是人工审核时唯一能看到「为什么建议收/跳过」的地方，
     * 按 queue 里的 reason 直接读即可，不必回 Actions 日志里翻。
     */
    aiCheck: t.check ?? null,
    /*
     * 流量与档位用和 PH 线完全相同的字段名：候选池的「月访问」列读 trafficMetrics、
     * 「判定」列读 verdict.tier，前端不需要为目录来源写分支。
     * 富化时 collectSite 会用同一份缓存覆盖，字段不会打架。
     */
    ...(t.verdict ? { verdict: t.verdict } : {}),
    ...(t.trafficMetrics ? { trafficMetrics: t.trafficMetrics } : {}),
    ...(t.previewPending ? { previewPending: true } : {}),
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
 * 判定阶段买一次 Similarweb base_data（$0.002/条），只给「可能要收」的条目。
 *
 * 为什么值得花这笔钱：没有流量时，AI 只能回答「像不像 AI 工具」，回答不了
 * 「值不值得花富化钱」—— 一条富化要爬站 + 3 段 LLM + 人工复核，成本是它的数倍，
 * 而且富化完大概率还是因为 <1000 访问进不了榜。先花 2 厘钱把这条筛掉更划算。
 *
 * 不会重复付费：collect_raw 按 (domain, source, period) 缓存，key 不含调用方，
 * 富化阶段同一个域名命中缓存是 $0（见 collect-store 的 cachedFetch）。
 *
 * 不跑 AI 闸门：导入阶段已经有带官网证据的 triage 结论，闸门只看得见名称与
 * 一句话简介，再拦一次反而会把 triage 判 collect 的站拦掉。
 *
 * 传进来的应该已经过 budgetOrder：它剔掉了「规则判非 AI」的条目（不给它们花钱），
 * 并把模型判 collect 的排在前面 —— 上限截断时先满足最可能收录的那批。
 */
async function previewTraffic(
  items: readonly PickedTool[],
  period: string,
): Promise<{
  snapshots: Map<string, VortexSnapshot>;
  spent: number;
  capped: number;
  /** 本轮因上限没买到的域名：落库时打 previewPending，下次「重跑判定」补 */
  pending: string[];
}> {
  const snapshots = new Map<string, VortexSnapshot>();
  const empty = { snapshots, spent: 0, capped: 0, pending: [] as string[] };
  if (!items.length) return empty;
  if (!hasApify()) {
    console.log("[import] 未配置 APIFY_TOKEN，跳过判定阶段的流量预估");
    return empty;
  }
  // 表缺了就会每轮重复买，付钱前先挡掉
  await assertStore();

  /* ① 查库：本月已经买过的直接复用（$0）。批量查，一条 SQL 顶几百次往返 */
  const cached = await getRawMany<SimilarwebItem>(
    items.map((t) => t.domain),
    "vortex_base",
    period,
  );
  const miss: PickedTool[] = [];
  for (const t of items) {
    const hit = cached.get(t.domain.toLowerCase());
    if (hit?.ok && hit.payload) {
      snapshots.set(t.domain, parseVortexBase(hit.payload, hit.period || period));
      continue;
    }
    miss.push(t);
  }
  if (snapshots.size) console.log(`[import] 流量命中缓存 ${snapshots.size} 个（$0 复用）`);

  const capped = miss.slice(0, MAX_PREVIEW_BUY);
  const pending = miss.slice(MAX_PREVIEW_BUY).map((t) => t.domain);
  if (pending.length) {
    console.log(
      `[import] 本轮最多买 ${MAX_PREVIEW_BUY} 个，${pending.length} 个留在下一轮（后台「重跑判定」会补）`,
    );
  }
  if (!capped.length) return { snapshots, spent: 0, capped: 0, pending };

  /* ② 并发购买：外部调用，不碰 D1 */
  const fetched = await runPool(capped, VORTEX_CONCURRENCY, async (t) => {
    const r = await fetchVortexMode(t.domain, "base_data");
    return { tool: t, item: r.item, error: r.error };
  });

  /* ③ 串行落库 + 收集快照 */
  let spent = 0;
  for (const f of fetched) {
    if (!f.item) {
      await saveRaw({
        domain: f.tool.domain,
        source: "vortex_base",
        period,
        ok: false,
        payload: null,
        error: f.error ?? "Actor 返回空数组",
        costUsd: 0,
        via: "import",
      });
      continue;
    }
    const snap = parseVortexBase(f.item, period);
    const has = snap.monthlyVisits !== undefined;
    await saveRaw({
      domain: f.tool.domain,
      source: "vortex_base",
      period,
      ok: has,
      payload: f.item,
      error: has ? null : "vortex 未返回月访问量",
      costUsd: has ? VORTEX_BASE_USD : 0,
      via: "import",
    });
    if (has) {
      snapshots.set(f.tool.domain, snap);
      spent += VORTEX_BASE_USD;
    }
  }

  /*
   * 整批失败基本只有一种原因：token 失效或配额用尽。这时不能静默 ——
   * 否则后台看到的是一池子「无流量·观察区」，会误以为是这些站真的没数据。
   */
  const authFailed = fetched.filter((f) => !f.item && /401|403|token|auth/i.test(f.error ?? ""));
  if (authFailed.length && authFailed.length === fetched.length) {
    console.log("[import] 流量预估全部失败：APIFY_TOKEN 可能无效或已过期，请先检查凭据再重跑");
  }

  console.log(
    `[import] 流量预估：${snapshots.size}/${items.length} 拿到月访问` +
      `${spent ? `，本轮花费 ≈$${spent.toFixed(3)}（富化时 $0 复用）` : ""}`,
  );
  return { snapshots, spent, capped: capped.length, pending };
}

/**
 * 规则兜底判「与 AI 无关」的条目。
 *
 * 这类结论只来自关键词规则（模型正常时用不上它），但恰恰因为它廉价且明确，
 * 不值得再花 2 厘钱买流量去验证「它确实没流量」。
 * 注意与 autoDropReason 的区别：那只负责「要不要丢」，这里只管「要不要花钱」——
 * 规则会误杀，所以条目照样留在候选池里给人工看一眼。
 */
function isRuleSkipped(t: PreviewedTool): boolean {
  return t.check?.by === "rule" && t.check.isAI === false;
}

/**
 * 这一批里谁值得买流量，以及按什么顺序买。
 *
 * 单轮只买 MAX_PREVIEW_BUY 个，所以顺序就是预算分配：
 * 模型判 collect 的先买，review 的其次，规则兜底的（没有模型结论）排最后。
 * 不排序的话就是源站返回顺序 —— 很可能预算花在拿不准的站上，
 * 最该看的几条反而排到下一轮。
 *
 * 返回的 buyable 是排好序的新数组，调用方的原始顺序不受影响（落库顺序靠它）。
 */
function budgetOrder(items: readonly PreviewedTool[]): {
  buyable: PreviewedTool[];
  ruleSkipped: number;
} {
  const worth: PreviewedTool[] = [];
  let ruleSkipped = 0;
  for (const t of items) {
    if (isRuleSkipped(t)) {
      ruleSkipped++;
      continue;
    }
    worth.push(t);
  }
  const rank = (t: PreviewedTool): number => {
    if (t.check?.by !== "llm") return 2;
    return t.check.verdict === "collect" ? 0 : 1;
  };
  const buyable = worth
    .map((t, i) => ({ t, i, r: rank(t) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.t);
  return { buyable, ruleSkipped };
}

/**
 * 用流量快照出一套与 PH 线同构的档位，写回条目（verdict）。
 *
 * 三条约定：
 *   · alive 只在「确定死」与「抓到了」之间取值 —— probe 超时、被 Cloudflare 拦下
 *     都不算站点不存在，不能因此判 A3；
 *   · 模型判「不像 AI」只降级不判死（a1Downgrade），与 PH 线的 suspect 同口径，
 *     交给人工看一眼，避免又一道自动闸门把真产品拦掉；
 *   · 没有 Similarweb 数据时走观察区，理由写明来源。目录站里多的是刚上线的新产品，
 *     查不到数据不等于没人用；真进不进榜由发布时的 tierOf 决定，门槛不在这一步守。
 */
function applyPreviewVerdicts(
  items: readonly PreviewedTool[],
  snapshots: Map<string, VortexSnapshot>,
): { core: number; watch: number; reject: number; noData: number } {
  let core = 0;
  let watch = 0;
  let reject = 0;
  let noData = 0;
  for (const t of items) {
    const snap = snapshots.get(t.domain);
    if (snap) applyVortexAdmission(t as unknown as AITool, snap);
    const hasTraffic = snap?.monthlyVisits !== undefined;
    if (!hasTraffic) noData++;

    const alive = t.probe ? (t.probe.dead ? false : t.probe.ok ? true : null) : null;
    const verdict = judge(t as unknown as AITool, alive, t.check?.isAI !== false, undefined, {
      a1Downgrade: t.check?.isAI === false,
      a1Reason: t.check?.reason,
      // 没买流量的两种情形写清出处：预算没轮到 vs 明知不像 AI 就不买
      bypassTraffic: hasTraffic
        ? undefined
        : isRuleSkipped(t)
          ? "规则判非 AI·未买流量"
          : "目录导入",
    });
    t.verdict = verdict;
    if (verdict.tier === "core") core++;
    else if (verdict.tier === "watch") watch++;
    else reject++;
  }
  return { core, watch, reject, noData };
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
             OR json_extract(card, '$.aiCheck.by') = 'rule'
             /* 已判 skip 的也重跑：旧判定只有 tagline，这次带官网证据，能翻案的翻案 */
             OR json_extract(card, '$.aiCheck.verdict') = 'skip'
             /* 上一轮因上限没买到流量的，重跑时优先补上（判定列才能给出档位） */
             OR json_extract(card, '$.previewPending') = 1
             /*
              * 判定成功但简介还是英文的，也必须能被捞到：
              * 以前的 SQL 只看判定字段，这条口子让「翻失败的英文简介」永久卡在
              * 候选池里 —— 判定 by=llm、verdict 非 skip、又不 pending，三条都不沾。
              * GLOB 的字符区间按码点匹配，*[一-龥]* 即「含一个汉字」。
              */
             OR (json_extract(card, '$.description') <> ''
                 AND json_extract(card, '$.description') NOT GLOB '*[\u4e00-\u9fa5]*'))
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

  /*
   * 回填同样补一次官网证据：这些条目当初只有 tagline，判定偏松。
   * 尤其「已判 skip」的那批（SQL 里特意捞出来重跑），带官网重判才有机会翻案成 review。
   */
  const probes = await probeSites(
    parsed.map((p) => p.tool.domain),
    5,
    (m) => console.log(m),
  );
  let filled = 0;
  for (const p of parsed) {
    p.tool.probe = probes.get(p.tool.domain);
    if (!p.tool.description && (p.tool.probe?.metaDescription || p.tool.probe?.title)) {
      p.tool.description = (p.tool.probe.metaDescription || p.tool.probe.title || "").slice(0, 300);
      p.tool.descriptionSource = "site";
      filled++;
    }
  }
  const alive = parsed.filter((p) => p.tool.probe?.ok).length;
  console.log(
    `[retriage] 官网预抓：可访问 ${alive}/${parsed.length}` +
      `${filled ? `｜${filled} 条源站没给简介，已用官网自述兜底` : ""}`,
  );

  const triage = await triageInPlace(
    parsed.map((p) => p.tool),
    (m) => console.log(m),
  );
  /* 重判后仍是非 AI / 官网打不开的，直接清出候选池（与新建导入同一口径） */
  const dropReasons = new Map<string, string>();
  for (const p of parsed) {
    const reason = autoDropReason(p.tool);
    if (reason) dropReasons.set(p.row.item_key, reason);
  }

  /* 与新建导入同一条兜底：判定成功但简介被校验拒成英文的，这里再翻一次（只翻留下的） */
  const descLeft = await translateLeftovers(
    parsed.filter((p) => !dropReasons.has(p.row.item_key)).map((p) => p.tool),
  );

  /*
   * 补一次流量：历史条目大多没买过，缺了它「判定」列只能退回 AI 建议，
   * 也没法按档位筛。已有流量的（富化过 / 上一轮买过）会命中 collect_raw，$0；
   * 没买到的按本轮上限截断，剩下的下次重跑会接着买。
   */
  const needTraffic = parsed
    .filter((p) => !dropReasons.has(p.row.item_key))
    .map((p) => p.tool as PreviewedTool);
  /* 与新建导入同一套预算规则：规则判非 AI 的不买，模型越确定越先买 */
  const { buyable, ruleSkipped } = budgetOrder(needTraffic);
  const traffic = await previewTraffic(buyable, currentPeriod());
  const preview = applyPreviewVerdicts(needTraffic, traffic.snapshots);
  /* 这轮又因上限没买到的，把标记继续挂着，下一轮「重跑判定」还会捞它 */
  const pendingSet = new Set(traffic.pending);

  const now = new Date().toISOString();
  const items: BoardItemInput[] = parsed.map(({ row, card, tool }) => {
    const pv = tool as PreviewedTool;
    const nextCard: Record<string, unknown> = {
      ...card,
      description: tool.description || card.description,
      descriptionSource: tool.descriptionSource ?? card.descriptionSource ?? "source",
      aiCheck: tool.check ?? null,
    };
    /*
     * 档位与流量用标准字段写回，后台两列直接读 —— 重判完这一批，
     * 候选池里就不再是「未判定」，而是和 PH 线一样的收录/观察/不收。
     */
    if (pv.verdict) nextCard.verdict = pv.verdict;
    if (pv.trafficMetrics) nextCard.trafficMetrics = pv.trafficMetrics;
    // 这一轮又尝试过补流量，标记清掉；真没买到的继续挂着，下一轮补买
    delete nextCard.previewPending;
    if (pendingSet.has(row.item_key)) nextCard.previewPending = true;

    return {
      itemKey: row.item_key,
      name: tool.name,
      url: typeof card.url === "string" ? card.url : `https://${row.item_key}`,
      cats: Array.isArray(card.categories) ? (card.categories as string[]) : ["Other"],
      // 状态原样带回，唯一的例外是重判后确认非 AI：那条要从候选池里清掉
      status: dropReasons.has(row.item_key)
        ? "discarded"
        : (row.status as BoardItemInput["status"]),
      kind: row.kind as BoardItemInput["kind"],
      source: row.source,
      judge: {
        reason:
          pv.verdict?.reason ??
          (tool.check
            ? `${VERDICT_LABEL[tool.check.verdict]}：${tool.check.reason}`
            : "外部目录导入"),
        at: now,
      },
      card: nextCard,
    };
  });

  const saved = await syncCandidates(BOARD, items);
  console.log(`[retriage] 已更新 ${saved} 条`);
  console.log(
    `[retriage] 判定：收录 ${triage.collect} / 待确认 ${triage.review} / 跳过 ${triage.skip}` +
      `｜中文简介 ${triage.translated} 条｜退回规则 ${triage.fallback + triage.failed} 条` +
      `｜清出候选池 ${dropReasons.size} 条` +
      `｜档位 收录 ${preview.core} / 观察 ${preview.watch} / 不收 ${preview.reject}` +
      `${descLeft ? `｜${descLeft} 条简介仍是英文（端点恢复后重跑可补）` : ""}` +
      `${ruleSkipped ? `｜${ruleSkipped} 条规则判非 AI，未买流量` : ""}` +
      `${pendingSet.size ? `｜${pendingSet.size} 条超本轮上限，留待下次补买` : ""}`,
  );

  const summ = process.env.GITHUB_STEP_SUMMARY;
  if (summ) {
    const fs = await import("node:fs");
    fs.appendFileSync(
      summ,
      [
        "### 目录导入回填（中文简介 + 判定）",
        `- 待回填：${rows.length}`,
        `- 官网预抓：${alive}/${parsed.length} 可访问`,
        `- 已更新：${saved}`,
        `- AI 判定：建议收录 ${triage.collect} / 待确认 ${triage.review} / 建议跳过 ${triage.skip}`,
        `- 流量预估：${traffic.snapshots.size}/${needTraffic.length} 拿到月访问` +
          `${traffic.spent ? `，花费 ≈$${traffic.spent.toFixed(3)}` : ""}`,
        `- 档位：收录 ${preview.core} / 观察 ${preview.watch} / 不收 ${preview.reject}`,
        ...(ruleSkipped ? [`- 规则判非 AI、未买流量：${ruleSkipped} 条（仍留候选池）`] : []),
        ...(pendingSet.size ? [`- 超本轮购买上限：${pendingSet.size} 条（下次重跑判定补买）`] : []),
        `- 清出候选池：${dropReasons.size} 条（非 AI / 官网打不开）`,
        `- 中文简介：${triage.translated} 条由模型翻译`,
        ...(descLeft ? [`- 简介仍是英文：${descLeft} 条（端点恢复后重跑判定可补）`] : []),
        `- 退回关键词规则：${triage.fallback + triage.failed}（这类不自动排除）`,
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
        probed: alive,
        /** 补翻之后仍是英文的条数：>0 说明端点没通，重跑会再试 */
        descLeft,
      },
      dropped: dropReasons.size,
      traffic: {
        got: traffic.snapshots.size,
        costUsd: Number(traffic.spent.toFixed(3)),
        core: preview.core,
        watch: preview.watch,
        reject: preview.reject,
        pending: pendingSet.size,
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

  /*
   * 采集前先读一次「这个源导过哪些」。不查的话每轮都会从 MRR 头部开始重抓，
   * 永远是同一批 120 个 slug，后面的条目一条也轮不到。
   * dry 也查（只读），这样本地就能看到跳过了多少。
   */
  const skipClient = d1Configured() ? createD1Client() : null;

  for (const source of sources) {
    const started = Date.now();
    try {
      let opts: FetchOptions = {};
      if (skipClient) {
        const urls = await loadImportedUrls(skipClient, source);
        if (urls.size) {
          opts = { skipUrls: urls };
          console.log(
            `[import] ${SOURCE_LABEL[source]}：候选池已有 ${urls.size} 条，列表阶段跳过它们`,
          );
        }
      }
      const tools = await SOURCES[source](wanted, opts);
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

  /* -------------------- 官网预抓：给判定补证据 -------------------- */
  /*
   * 目录站的 tagline 常常只有一句营销话，模型只看它分不清「AI 主机商」和
   * 「AI 写稿工具」，判 skip 很容易误杀。抓一次首页（纯 HTTP、免费、约 1~3 秒）
   * 能拿到 title / 小标题 / 正文 / 技术栈，比判错一条（占人工 + 后面白买一次
   * Apify）便宜得多。
   *
   * 顺带解决两件事：源站没给简介时用官网自述兜底（英文原文，照样交给 triage
   * 翻成中文）；官网确定打不开（DNS 没了 / 404 / 源站挂死）的直接排除。
   */
  const probes = await probeSites(
    picked.map((t) => t.domain),
    5,
    (m) => console.log(m),
  );
  let filledDesc = 0;
  for (const t of picked) {
    const p = probes.get(t.domain);
    if (!p) continue;
    t.probe = p;
    if (!t.description && (p.metaDescription || p.title)) {
      t.description = (p.metaDescription || p.title || "").slice(0, 300);
      t.descriptionSource = "site";
      filledDesc++;
    }
  }
  const alive = picked.filter((t) => t.probe?.ok).length;
  console.log(
    `[import] 官网预抓：可访问 ${alive}/${picked.length}` +
      `${filledDesc ? `｜${filledDesc} 条源站没给简介，已用官网自述兜底` : ""}`,
  );

  /* -------------------- 中文简介 + 是否 AI 工具 -------------------- */
  // 放在去重之后：去重前调用等于给「最后也不会入库」的条目白付一次 LLM 钱
  const triage = await triageInPlace(picked, (m) => console.log(m));

  /* ------------------------------ 落库 ------------------------------ */
  /*
   * 自动排除：人工审核的时间该花在「拿不准」上，而不是点掉一堆明显不是 AI 的工具。
   * 只排除确定性足够的两类（见 autoDropReason）：官网确定打不开、模型判 skip。
   *
   * 落库为 discarded —— 不进候选池列表、不参与发布；但记录保留，30 天后
   * loadKnown 会放行重判（判错还有救）。不写库的话下次导入会重新抓一遍、
   * 重新花一次 LLM 钱，反而更贵。
   */
  const dropped: { domain: string; reason: string }[] = [];
  for (const t of picked) {
    const reason = autoDropReason(t);
    if (reason) dropped.push({ domain: t.domain, reason });
  }
  const droppedSet = new Set(dropped.map((d) => d.domain));
  if (dropped.length) {
    console.log(`[import] 自动排除 ${dropped.length} 条（不进候选池）：`);
    for (const d of dropped.slice(0, 10)) console.log(`  · ${d.domain}：${d.reason}`);
    if (dropped.length > 10) console.log(`  · 其余 ${dropped.length - 10} 条略`);
  }

  /* 翻译只给留下的条目做：要丢弃的站不用再付一次翻译钱 */
  const candidates = picked.filter((t) => !droppedSet.has(t.domain)) as PreviewedTool[];
  const descLeft = await translateLeftovers(candidates);
  console.log(
    `[import] AI 判定：收录 ${triage.collect} / 待确认 ${triage.review} / 跳过 ${triage.skip}` +
      `｜中文简介 ${triage.translated} 条` +
      `｜退回规则 ${triage.fallback + triage.failed} 条` +
      `${descLeft ? `｜${descLeft} 条仍是英文` : ""}`,
  );

  /* -------------------- 判定阶段：买一次流量，出与 PH 线同构的档位 -------------------- */
  /*
   * 只给「还有机会收」的条目买（自动排除的不买）。review 也买：正因为它拿不准，
   * 才更需要一个客观数字 —— 月访问 12,000 的站值得人工看一眼，300 的基本可以放掉。
   * 规则判非 AI 的不买（见 budgetOrder）：它连模型结论都没有，花钱也换不出档位。
   *
   * 结果写进标准字段而不是自定义字段：候选池表格的「月访问」列直接读
   * trafficMetrics，判定列直接读 verdict.tier，前端不用为目录来源开特例。
   */
  const { buyable, ruleSkipped } = budgetOrder(candidates);
  const trafficNow = await previewTraffic(buyable, currentPeriod());
  const preview = applyPreviewVerdicts(candidates, trafficNow.snapshots);
  const pendingSet = new Set(trafficNow.pending);
  for (const t of candidates) {
    if (pendingSet.has(t.domain)) t.previewPending = true;
  }
  console.log(
    `[import] 判定：预计收录 ${preview.core} / 观察 ${preview.watch} / 不收 ${preview.reject}` +
      `（其中 ${preview.noData} 条没查到流量数据，进观察区）` +
      (ruleSkipped ? `｜${ruleSkipped} 条规则判非 AI，未买流量` : ""),
  );

  const now = new Date().toISOString();
  const items: BoardItemInput[] = picked.map((t) => ({
    itemKey: t.domain,
    name: t.name,
    url: `https://${t.domain}`,
    cats: ["Other"],
    status: droppedSet.has(t.domain) ? "discarded" : "candidate",
    kind: "new",
    source: t.source,
    /*
     * 理由优先用档位判定的结论（它已经综合了流量与 AI 证据）；
     * 没买到流量的条目也能给出「观察区·无流量数据」，比只写「建议收录」更有信息量。
     */
    judge: {
      reason:
        t.verdict?.reason ??
        (t.check
          ? `${VERDICT_LABEL[t.check.verdict]}：${t.check.reason}`
          : `外部目录导入：${SOURCE_LABEL[t.source]}`),
      at: now,
    },
    card: cardOf(t as PreviewedTool, now),
  }));

  const saved = await syncCandidates(BOARD, items);
  console.log(
    `[import] 已写入 ${saved} 条：候选池 ${picked.length - dropped.length}｜自动排除 ${dropped.length}`,
  );

  const summary = {
    sources: stats,
    fetched: allFetched.length,
    duplicatedInBatch,
    skippedKnown,
    added: picked.length,
    /** 自动排除（非 AI / 官网打不开）的条数与原因，后台可以直接展示 */
    dropped: dropped.length,
    droppedItems: dropped.slice(0, 50),
    saved,
    /** 本次的 AI 判定分布，后台据此提示「建议跳过 N 条」 */
    ai: {
      collect: triage.collect,
      review: triage.review,
      skip: triage.skip,
      translated: triage.translated,
      fallback: triage.fallback + triage.failed,
      probed: alive,
      /** 源站没给简介、由官网自述兜底的条数 */
      descFromSite: filledDesc,
      /** 补翻之后仍是英文的条数：>0 说明端点没通，重跑判定会再试 */
      descLeft,
    },
    /** 判定阶段的流量预估：花了多少、拿到多少、据此算出的档位分布 */
    traffic: {
      bought: trafficNow.capped,
      got: trafficNow.snapshots.size,
      costUsd: Number(trafficNow.spent.toFixed(3)),
      noData: preview.noData,
      core: preview.core,
      watch: preview.watch,
      reject: preview.reject,
      /** 规则判非 AI、刻意没买流量（仍留候选池）的条数 */
      ruleSkipped,
      pending: pendingSet.size,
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
      `- 官网预抓：${alive}/${picked.length} 可访问（判定已带首页证据）`,
      `- AI 判定：建议收录 ${triage.collect} / 待确认 ${triage.review} / 建议跳过 ${triage.skip}`,
      `- 流量预估：${trafficNow.snapshots.size}/${buyable.length} 拿到月访问` +
        `${trafficNow.spent ? `，花费 ≈$${trafficNow.spent.toFixed(3)}（富化时复用缓存，\$0）` : ""}` +
        `${preview.noData ? `，${preview.noData} 条无数据` : ""}`,
      `- 档位预估：收录 ${preview.core} / 观察 ${preview.watch} / 不收 ${preview.reject}`,
      ...(ruleSkipped ? [`- 规则判非 AI、未买流量：${ruleSkipped} 条（仍留候选池）`] : []),
      `- 自动排除：${dropped.length}（非 AI / 官网打不开，不进候选池）`,
      ...(dropped.length
        ? [`  - ${dropped.slice(0, 8).map((d) => `${d.domain}（${d.reason}）`).join("；")}`]
        : []),
      `- 写入候选池：${picked.length - dropped.length}`,
      ...(triage.fallback + triage.failed > 0
        ? [`- 退回关键词规则（LLM 不可用）：${triage.fallback + triage.failed}（这类不自动排除）`]
        : []),
      `- 中文简介：${triage.translated} 条由模型翻译${filledDesc ? `，${filledDesc} 条取自官网自述` : ""}`,
      ...(descLeft ? [`- 简介仍是英文：${descLeft} 条（端点恢复后重跑判定可补）`] : []),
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
