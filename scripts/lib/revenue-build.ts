/**
 * 收入信号榜重算：D1 工具数据 → 信号 → 新批次（draft）。
 *
 * 这里只做「读 → 调库 → 写库」，计算全部复用 apps/site/src/lib/revenue(-board).ts，
 * 与 scripts/eval/revenue-eval.ts 是同一份实现 —— 评估测的就是这里产出的。
 *
 * 抽成 lib 的原因：重算不再只是「后台点一下」。工具榜发布后、以及每周的
 * 增量巡查都会调它（见 scripts/admin/revenue-auto.ts）。三个入口共用同一份
 * 计算与差异判定，才不会出现「后台重算的结果」和「自动补录的结果」不一致。
 *
 * 产出不落任何文件：结果直接写 revenue_items / revenue_batches。
 * 页面按批次读库，所以「重算 → 预览 → 发布」不需要站点重新构建。
 *
 * 关键约束：
 *   1. card 里**没有美元收入字段**。RI 是「越大收入越大」的单调信号，不是金额。
 *      套餐价格（官网公开定价）照常展示，那是产品定价事实，不是收入估计。
 *   2. 重算永远产 draft，不碰已发布批次。发布是 lib/revenue-publish.ts 的事。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import type { AITool } from "@horizons/shared";

import { buildCalibration } from "../../apps/site/src/lib/revenue";
import {
  buildRevenueBoard,
  type BoardRow,
} from "../../apps/site/src/lib/revenue-board";
import { createD1Client } from "../admin/d1-client";
import { fetchToolsFromD1, loadToolsSync } from "./d1-tools";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** 线上批次指针。放在 app_config 里，切一行就等于发布 */
export const LIVE_KEY = "revenue.current_batch";

export type Client = ReturnType<typeof createD1Client>;

interface PaymentRow {
  domain: string;
  providers: string;
  checkout: string;
}

interface AnchorFile {
  asOf: string;
  anchors: { domain: string; low: number; high: number }[];
  exclusions: { domain: string; reason: string }[];
}

/* ------------------------------ 批次差异 ------------------------------ */

/**
 * 本期与上一期的差异。
 *
 * 「增量」只用在**判断要不要动**上：真正写库永远是整批重算（rank / percentile /
 * 分位统计都是批次内相对量，只改一行会让后面的名次全部失真）。所以这里算差异
 * 不是为了让计算变增量，而是为了让自动发布有一个可审计的闸门：
 *   - 纯新增（新工具上榜）→ 可以自动发；
 *   - 有站消失、或在榜站信号变了 → 必须人工看一眼。
 */
export interface BatchDiff {
  /** 对比基线（null = 第一次发布，没有基线） */
  base: string | null;
  added: string[];
  addedCount: number;
  dropped: string[];
  droppedCount: number;
  /** 信号变化超过 0.5% 的在榜站数量。日常的流量刷新就会让这个数很大，仅供参考 */
  changedCount: number;
  changedSample: string[];
  /** 信号翻倍或腰斩的站：采集/定价解析出错的典型特征，必须人工看 */
  spikeCount: number;
  spikeSample: string[];
  p50: { from: number; to: number; delta: number };
}

export interface GateVerdict {
  /** 是否需要发布（有变化才发；没变化是正常的空跑，不是失败） */
  publish: boolean;
  /** 是否允许自动发布 */
  ok: boolean;
  reasons: string[];
}

/** 信号变化超过这个比例才算「变了」：低于它多半是浮点/取整噪声 */
const CHANGED_RATIO = 0.005;

/** 中位数漂移超过这个比例就拦下来：说明锚点或模型被改过 */
const P50_DRIFT = 0.2;

/**
 * 中位数只比「两期都在的站」。
 *
 * 用整批 p50 会让「新增 168 个站」本身把中位数推高 24%，看着像锚点被改，
 * 其实是分布变了。同口径对比才回答得了闸门真正要问的问题：
 * 已有的站是不是被重新标定过。
 */
export function computeDiff(
  draft: { domain: string; signal: number }[],
  live: { domain: string; signal: number }[],
  baseId: string | null,
): BatchDiff {
  const draftMap = new Map(draft.map((r) => [r.domain, r.signal]));
  const liveMap = new Map(live.map((r) => [r.domain, r.signal]));

  const added: string[] = [];
  for (const d of draftMap.keys()) if (!liveMap.has(d)) added.push(d);

  const dropped: string[] = [];
  for (const d of liveMap.keys()) if (!draftMap.has(d)) dropped.push(d);

  const changed: string[] = [];
  const spiked: string[] = [];
  const beforeCommon: number[] = [];
  const afterCommon: number[] = [];
  for (const [d, sig] of draftMap) {
    const before = liveMap.get(d);
    if (before === undefined) continue;
    beforeCommon.push(before);
    afterCommon.push(sig);
    const rel = Math.abs(sig - before) / Math.max(1, Math.abs(before));
    if (rel > CHANGED_RATIO) changed.push(d);
    // 翻倍/腰斩：正常流量波动到不了这个量级，多半是定价解析或采集口径变了
    if (rel > 1 && Math.max(sig, before) > 1000) spiked.push(d);
  }

  const median = (xs: number[]) => {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)] ?? 0;
  };
  const from = median(beforeCommon);
  const to = median(afterCommon);
  const delta = from > 0 ? (to - from) / from : 0;
  const sort = (a: string[]) => a.sort((x, y) => x.localeCompare(y));

  return {
    base: baseId,
    added: sort(added).slice(0, 50),
    addedCount: added.length,
    dropped: sort(dropped).slice(0, 50),
    droppedCount: dropped.length,
    changedCount: changed.length,
    changedSample: sort(changed).slice(0, 20),
    spikeCount: spiked.length,
    spikeSample: sort(spiked).slice(0, 20),
    p50: { from, to, delta: Number(delta.toFixed(4)) },
  };
}

export function gateDiff(diff: BatchDiff): GateVerdict {
  const reasons: string[] = [];
  const publish =
    diff.addedCount > 0 || diff.droppedCount > 0 || diff.changedCount > 0;

  if (!publish) {
    return { publish: false, ok: false, reasons: ["与线上批次没有差异，无需发布"] };
  }
  if (diff.droppedCount > 0) {
    reasons.push(
      `${diff.droppedCount} 个在榜站从本期消失（下榜/拉黑或采集失败）：` +
        diff.dropped.slice(0, 5).join("、"),
    );
  }
  /*
   * 「信号变了」本身不拦。
   *
   * 日常巡检重算时，几百个站的流量/定价都刷新过，changed 动辄 200+（实测 6 天
   * 221 个），把这一项当门槛等于自动发布永远不触发。真正危险的是量级突变：
   * 翻倍或腰斩说明解析口径变了、或者采到了别的页面。
   */
  if (diff.spikeCount > 0) {
    reasons.push(
      `${diff.spikeCount} 个站的信号翻倍/腰斩（采集口径或定价解析可能出错）：` +
        diff.spikeSample.slice(0, 5).join("、"),
    );
  }
  if (Math.abs(diff.p50.delta) > P50_DRIFT) {
    reasons.push(
      `信号中位数漂移 ${(diff.p50.delta * 100).toFixed(1)}%（${diff.p50.from} → ${diff.p50.to}），` +
        `超过 ${P50_DRIFT * 100}% 阈值，可能是锚点/模型被改动`,
    );
  }

  return { publish, ok: reasons.length === 0, reasons };
}

/* ------------------------------ 工具函数 ------------------------------ */

function batchId(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 19);
}

/** 官网公开定价：原样保留（价格是产品事实，不是收入估计） */
function priceTiers(tool: AITool): { plan: string; price: string }[] {
  return (tool.pricing ?? [])
    .filter((p) => !!p?.price)
    .map((p) => ({
      plan: String(p.plan ?? "").slice(0, 40),
      price: String(p.price).slice(0, 24),
    }))
    .slice(0, 6);
}

/**
 * 收费方式：从定价解析结果推导，不猜。
 * subscription 有公开付费计划 / usage 有额度包或按量计费 / enterprise 有「联系销售」档
 * 三者都为空 = 公开信息里看不到变现路径（monetized=false，信号恒为 0）
 */
function modelsOf(row: BoardRow): string[] {
  const out: string[] = [];
  if (!row.inputs.paidPlan) return out;
  out.push("subscription");
  if (row.inputs.usagePacks) out.push("usage");
  if (row.inputs.enterprise) out.push("enterprise");
  return out;
}

/** 流量结构：直接 / 搜索 / 推荐 / 社交，详情页用来说明收入地基 */
function trafficOf(tool: AITool): Record<string, number> {
  const shares = tool.channelShares ?? {};
  const pick = (keys: string[]) =>
    Math.round(
      keys.reduce((s, k) => s + (shares[k as keyof typeof shares] ?? 0), 0),
    );
  return {
    direct: pick(["direct"]),
    search: pick(["organic", "search", "organicSearch"]),
    referral: pick(["referral", "referrals"]),
    social: pick(["social"]),
  };
}

/**
 * 收入榜的排除名单 = 工具榜的 tool_exclusions（下榜 + 拉黑）。
 *
 * 正常路径下 loadToolsSync 读的就是当前榜单版本，本身已不含下榜站。但它是
 * 带缓存的（content/cache/d1/latest.json），本地跑重算很容易命中几天前的
 * 快照 —— 2026-12-03 那一期记的数据源还是 11-21 的 537 条，而线上已经 382 条，
 * 525 条收入榜里 174 个站早已下榜，页面还在展示。
 *
 * 所以再挡一层：收入榜准入 = 工具榜当前在榜 且 不在排除表。查询无参数、
 * 190 行以内，成本可以忽略，换来的是「下榜」在两个榜上语义一致。
 */
async function loadExcludedDomains(client: Client): Promise<Set<string>> {
  const rows = await client.query<{ item_key: string }>(
    "SELECT item_key FROM tool_exclusions WHERE board = 'tools'",
  );
  return new Set(rows.results.map((r) => r.item_key));
}

/** 线上批次 id（没有就返回 null，第一次发布时属于正常情况） */
export async function liveBatchId(client: Client): Promise<string | null> {
  const row = await client.query<{ val: string }>(
    "SELECT val FROM app_config WHERE key = ?",
    [LIVE_KEY],
  );
  return row.results[0]?.val ?? null;
}

/** 某个批次里规模榜的 (domain, signal)，用于算差异 */
export async function batchSignals(
  client: Client,
  batchIdValue: string,
): Promise<{ domain: string; signal: number }[]> {
  const rows = await client.query<{ domain: string; signal: number }>(
    "SELECT domain, signal FROM revenue_items WHERE batch_id = ? AND board = 'scale'",
    [batchIdValue],
  );
  return rows.results;
}

/* ------------------------------ 主流程 ------------------------------ */

export interface RecomputeOptions {
  note?: string | null;
  /** 忽略 content/cache/d1/latest.json，强制从 D1 拉当前榜单 */
  refresh?: boolean;
  /** 复用外部 client（自动流程里要多查几次，避免重复建连接） */
  client?: Client;
}

export interface RecomputeResult {
  id: string;
  stats: Record<string, unknown>;
  scale: number;
  growth: number;
  tools: number;
  version: string;
  diff: BatchDiff;
  /** 收款检测覆盖数，日志用 */
  payments: number;
}

export async function runRevenueRecompute(
  opts: RecomputeOptions = {},
): Promise<RecomputeResult> {
  const client = opts.client ?? createD1Client();
  const note = opts.note ?? null;

  // ── 1. 数据源：只认 D1。快照兜底会让榜单少 100+ 个站，宁可报错也不静默降级
  let source = loadToolsSync({ refresh: opts.refresh ?? false });
  if (source.origin !== "d1" || !source.version) {
    throw new Error(
      "数据源不是 D1（快照兜底）。收入榜必须以 D1 的 board_listed 为准，请先修好 D1 连接",
    );
  }

  /*
   * 缓存按 version 命中，但 version 并不是不可变的：发布工具榜时新站会追加到
   * 当前版本里，而不是新开一版。于是本地缓存（2026-12-04 那版 382 个站）会和
   * D1（同一版本 523 个站）长期不一致 —— 2026-12-09 实测就少了 141 个站，
   * 重算产出的批次会把这 141 个站静默漏掉，而后台的缺口数又是按 523 算的，
   * 两边永远对不上。
   *
   * 一次 COUNT 就能识别（约 10ms），代价可以忽略；发现数量不符就重拉，
   * 不信任缓存。
   */
  const liveCount = await client.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM board_listed WHERE board = 'tools' AND version = ?",
    [source.version],
  );
  const expected = liveCount.results[0]?.n ?? 0;
  if (expected !== source.tools.length) {
    console.warn(
      `[revenue] 缓存与 D1 不一致（缓存 ${source.tools.length} 个 / D1 ${expected} 个，` +
        `version ${source.version} 被追加过），重拉工具数据`,
    );
    source = await fetchToolsFromD1();
  }
  let { tools, version, origin } = source;

  const cfg = JSON.parse(
    readFileSync(path.join(ROOT, "content/revenue-anchors.json"), "utf8"),
  ) as AnchorFile;
  const excludedDomains = await loadExcludedDomains(client);
  const kept = tools.filter((t) => !excludedDomains.has(t.domain));
  const offBoard = tools.length - kept.length;
  if (offBoard > 0) {
    console.log(
      `[revenue] 剔除 ${offBoard} 个已下榜/拉黑的站（tool_exclusions）：` +
        `${tools
          .filter((t) => excludedDomains.has(t.domain))
          .slice(0, 8)
          .map((t) => t.domain)
          .join(", ")}…`,
    );
  }
  tools = kept;
  const byDomain = new Map(tools.map((t) => [t.domain, t]));
  const calibration = buildCalibration(cfg.anchors, (d) => byDomain.get(d));

  const missingAnchors = cfg.anchors
    .filter((a) => !byDomain.has(a.domain))
    .map((a) => a.domain);
  if (missingAnchors.length) {
    console.warn(
      `[revenue] ${missingAnchors.length} 个锚点不在当前数据源里，校准跳过：${missingAnchors.join(", ")}`,
    );
  }

  const board = buildRevenueBoard(tools, calibration, {
    asOf: cfg.asOf,
    excluded: new Set(cfg.exclusions.map((e) => e.domain)),
  });

  // ── 2. 收款渠道（可能缺失：抓取失败或还没跑检测）
  const payRows = await client.query<PaymentRow>(
    "SELECT domain, providers, checkout FROM tool_payments",
  );
  const payments = new Map<string, { providers: string[]; checkout: string }>();
  for (const r of payRows.results) {
    let providers: string[] = [];
    try {
      const parsed = JSON.parse(r.providers);
      if (Array.isArray(parsed))
        providers = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      /* 坏行当没有 */
    }
    payments.set(r.domain, { providers, checkout: r.checkout });
  }

  // ── 3. 同赛道分布：详情页要「这个站在同类里排哪、同行怎么收钱」
  const byCategory = new Map<string, BoardRow[]>();
  for (const r of board.scale) {
    const list = byCategory.get(r.category) ?? [];
    list.push(r);
    byCategory.set(r.category, list);
  }
  const categoryStats: Record<
    string,
    {
      count: number;
      median: number;
      max: number;
      payment: Record<string, number>;
    }
  > = {};
  for (const [cat, rows] of byCategory) {
    const signals = rows.map((r) => r.ri).sort((a, b) => a - b);
    const payment: Record<string, number> = {};
    for (const r of rows) {
      const p = payments.get(r.domain);
      if (!p) continue;
      for (const x of p.providers) payment[x] = (payment[x] ?? 0) + 1;
      if (p.providers.length === 0 && p.checkout === "sales-led")
        payment["销售成单"] = (payment["销售成单"] ?? 0) + 1;
    }
    categoryStats[cat] = {
      count: rows.length,
      median: signals[Math.floor(signals.length / 2)] ?? 0,
      max: signals[signals.length - 1] ?? 0,
      payment,
    };
  }

  // ── 4. 组装 card：列表与详情共用一份，避免两处字段漂移
  const cardOf = (r: BoardRow): Record<string, unknown> => {
    const tool = byDomain.get(r.domain);
    const pay = payments.get(r.domain);
    const tiers = tool ? priceTiers(tool) : [];

    // 探针只能看到公开页面。SPA 站点多是进了应用才注入收银台，所以「没抓到支付脚本」
    // 不等于没有自助购买；官网把套餐明码标价，本身就是自助结账的事实证据。
    //
    // 但推断要分级，不能一刀切：
    //   ① 抓到支付 SDK      → 确证，一定是自助结账（否则不会加载 SDK）
    //   ② 有收入 + 明码标价 → 合理推断
    //   ③ 其余（零信号站）  → 留空。它们连可验证的收入都没有，
    //      首页那句 "get started" 只是注册按钮，判成自助结账会把整列变成噪声。
    const probeCheckout = pay?.checkout ?? "unknown";
    const checkout =
      probeCheckout === "sales-led"
        ? "sales-led"
        : (pay?.providers.length ?? 0) > 0 || (r.ri > 0 && tiers.length > 0)
          ? "self-serve"
          : "unknown";

    return {
      domain: r.domain,
      name: r.name,
      category: r.category,
      url: tool?.url ?? `https://${r.domain}`,
      description: tool?.description ?? "",
      // 详情页首屏要和 AI 工具详情页同构：截图、细分赛道、标签都来自同一份工具数据
      shots: {
        desktop: tool?.screenshotDesktopUrl ?? null,
        mobile: tool?.screenshotMobileUrl ?? null,
      },
      segmentLabel: tool?.segmentLabel ?? "",
      featureTags: tool?.featureTags ?? [],
      categoryTags: tool?.categoryTags ?? [],

      // 信号 = 估算月收入量级（USD/月，3 位有效数字），保留在 ri 字段里兼容历史批次
      signal: r.ri,
      tier: r.tier,
      tierRange: r.tierRange,
      rank: r.rank,
      percentile: r.percentile,
      monetized: r.monetized,
      models: modelsOf(r),

      growthSignal: r.growthSignal,
      mom: r.mom,
      growthRank: r.growthRank,

      // 变现事实（官网公开信息，可展示）。
      // 只给官网原文套餐，不给内部换算的单价——那个是模型中间量，对外没有意义
      priceTiers: tiers,
      payment: pay?.providers ?? [],
      checkout,

      // 流量地基
      visits: r.inputs.visits,
      visitsGrowth: tool?.trafficMetrics?.monthlyVisitsGrowth ?? null,
      channels: tool ? trafficOf(tool) : null,

      // 走势：只给信号值与当期流量，不给算法
      history: r.history.map((h) => ({
        asOf: h.asOf,
        signal: h.ri,
        visits: h.visits,
      })),

      coverage: r.coverage,
    };
  };

  // ── 5. 与上一期比对：给自动发布闸门留证据，也让后台一眼看出变了什么
  const liveId = await liveBatchId(client);
  const liveSignals = liveId ? await batchSignals(client, liveId) : [];
  const diff = computeDiff(
    board.scale.map((r) => ({ domain: r.domain, signal: r.ri })),
    liveSignals,
    liveId,
  );

  // ── 6. 写库：先写行，再写批次，最后把更早的草稿标记废弃
  const id = batchId();
  const now = Date.now();

  const rows: { board: string; row: BoardRow }[] = [
    ...board.scale.map((r) => ({ board: "scale", row: r })),
    ...board.growth.map((r) => ({ board: "growth", row: r })),
  ];

  const stmts = rows.map(({ board: b, row }) => ({
    sql: `INSERT INTO revenue_items (batch_id, board, domain, rank, signal, tier, name, category, card)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (batch_id, board, domain) DO UPDATE SET
            rank = excluded.rank, signal = excluded.signal, tier = excluded.tier,
            name = excluded.name, category = excluded.category, card = excluded.card`,
    params: [
      id,
      b,
      row.domain,
      b === "scale" ? row.rank : row.growthRank,
      row.ri,
      row.tier,
      row.name,
      row.category,
      JSON.stringify(cardOf(row)),
    ] as const,
  }));

  const stats = {
    ...board.stats,
    // excluded 记下这次因下榜/拉黑剔掉了多少站，批次详情里能直接看出漂移程度
    source: { origin, version, tools: tools.length, excluded: offBoard },
    payments: {
      checked: payments.size,
      withProvider: [...payments.values()].filter((p) => p.providers.length > 0)
        .length,
    },
    byCategory: categoryStats,
    diff,
  };

  stmts.push({
    sql: `INSERT INTO revenue_batches (id, status, stats, note, actor, created_at)
          VALUES (?, 'draft', ?, ?, 'recompute', ?)
          ON CONFLICT (id) DO UPDATE SET stats = excluded.stats, note = excluded.note`,
    params: [id, JSON.stringify(stats), note, now] as const,
  });

  await client.batch(stmts);

  // 草稿只留最近 3 个：每次重算都新建批次，旧草稿是纯垃圾
  await client.batch([
    {
      sql: `UPDATE revenue_batches SET status = 'archived'
             WHERE status = 'draft' AND id NOT IN (
               SELECT id FROM revenue_batches WHERE status = 'draft' ORDER BY created_at DESC LIMIT 3
             )`,
    },
  ]);

  console.log(
    `[revenue] 批次 ${id} 已写入 · 源 ${version} · 工具 ${tools.length} · ` +
      `规模榜 ${board.scale.length} · 增长榜 ${board.growth.length} · ` +
      `信号 p10/50/90 = ${board.stats.ri.p10}/${board.stats.ri.p50}/${board.stats.ri.p90} · ` +
      `收款已检测 ${payments.size}`,
  );
  console.log(
    `[revenue] 与上一期（${liveId ?? "无"}）相比：新增 ${diff.addedCount} · ` +
      `下架 ${diff.droppedCount} · 信号变动 ${diff.changedCount} · ` +
      `中位漂移 ${(diff.p50.delta * 100).toFixed(2)}%`,
  );

  return {
    id,
    stats,
    scale: board.scale.length,
    growth: board.growth.length,
    tools: tools.length,
    version,
    diff,
    payments: payments.size,
  };
}