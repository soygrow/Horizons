/**
 * 「更新榜单」发布脚本（由 .github/workflows/publish-tools.yml 调用）。
 *
 * 只发布人工确认过、且已完成富化的候选：
 *   - stage = enriched  → 可发布
 *   - stage = approved  → 仅 --include-approved 时发布（跳过富化）
 *   - stage = candidate / rejected → 一律不发
 *
 * 已拒绝（rejected）域名不发布；已存在的域名跳过（不覆盖线上已富化数据）。
 * 注意「拒绝条目会被复活重查」只影响采集侧（fetch-staging 的 reviveRejected），
 * 这里没有时间概念：发布只认 status，rejected 永远不发。
 * 发布后只从队列里移除本次发出去的条目，其余候选保留继续审核。
 *
 * --drops：同时执行存量重判给出的下榜清单（content/tools-audit.json）。
 * 只认 24 小时内生成的审计结果，避免拿过期清单误删在榜条目。
 *
 * 用法：
 *   pnpm tsx scripts/admin/publish-tools.ts --dry
 *   pnpm tsx scripts/admin/publish-tools.ts --domains a.com,b.com
 *   pnpm tsx scripts/admin/publish-tools.ts --include-approved
 *   pnpm tsx scripts/admin/publish-tools.ts --drops
 */
import fs from "node:fs";
import path from "node:path";
import { compareByToolScore, computeToolScore, tierOf } from "@horizons/shared";
import type { AITool } from "@horizons/shared";
import { syncBoardToD1 } from "./board-sync";
import {
  deleteCandidates,
  markPublished,
  readWorkspace,
  releasePublishing,
  syncCandidates,
  type ItemStatus,
} from "./board-items";
import { isPlaceholderDesc, trafficDecryptProblem } from "../fetch/card-rules";
import { createD1Client, d1Configured } from "./d1-client";
import { readListedTools } from "./hydrate-tools";
import { raiseAlerts } from "../lib/alerts";
import type { PublishRow } from "./publish-board";
import { statsLine, writeToolStats } from "./tool-stats";
import type { StagingFile, StagingItem } from "./verdict";

const ROOT = path.resolve(import.meta.dirname, "../..");
const TOOLS_PATH = path.join(ROOT, "content/aitools.json");
const AUDIT_PATH = path.join(ROOT, "content/tools-audit.json");
/** 审计结果的保鲜期：超过就不认，防止用几天前的清单误删 */
const AUDIT_TTL_MS = 24 * 3600_000;

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

/** 原子写：写临时文件再 rename，构建/提交中途失败也不会留下半截 JSON */
function writeJson(file: string, data: unknown): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, file);
}

/** --domains a.com,b.com：不传则发布全部已富化条目 */
function parseDomains(): Set<string> | null {
  const i = process.argv.indexOf("--domains");
  if (i < 0 || !process.argv[i + 1]) return null;
  return new Set(
    process.argv[i + 1]
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * --report <path>：把本次发布结果写成 JSON。
 *
 * 第二期起 `content/aitools.json` 不入库，git diff 不再是「有没有变更」的信号，
 * CI 只能靠这个报告决定要不要触发站点重建 —— 没有变更时白跑 20 分钟构建。
 */
function parseReportPath(): string | null {
  const i = process.argv.indexOf("--report");
  return i >= 0 && process.argv[i + 1] ? path.resolve(ROOT, process.argv[i + 1]) : null;
}

const REPORT_PATH = parseReportPath();

function emitReport(data: Record<string, unknown>): void {
  if (!REPORT_PATH) return;
  const tmp = `${REPORT_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, REPORT_PATH);
}

/**
 * --kind new|refresh：一次只发一个来源。
 *
 * 不分来源的话，在「线上榜单」点发布会把「数据抓取」里还没审核的新条目
 * 一起带到线上（反之亦然）。后台两个 tab 互不交叉，发布口也必须分开。
 */
function parseKind(): "new" | "refresh" | null {
  const i = process.argv.indexOf("--kind");
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v === "new" || v === "refresh" ? v : null;
}

/** 工作区书签字段，只在我们自己的队列里有意义，写进 aitools.json 就是脏数据 */
const BOOKKEEPING = ["stage", "kind", "refreshFrom", "fieldGaps", "enrichedAt"] as const;

function toCleanTool(item: StagingItem): AITool {
  const clean: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) };
  for (const k of BOOKKEEPING) delete clean[k];
  return clean as AITool;
}

function kindOf(item: StagingItem): "new" | "refresh" {
  return (item as StagingItem & { kind?: string }).kind === "refresh" ? "refresh" : "new";
}

interface AuditFile {
  generatedAt?: string;
  dropped?: Array<{ domain: string; reason?: string }>;
}

/** 读取存量重判的下榜清单；过期的审计结果一律不认 */
function loadDrops(tools: AITool[]): { domains: Set<string>; stale: boolean; pending: number } {
  const audit = readJson<AuditFile | null>(AUDIT_PATH, null);
  const dropped = audit?.dropped ?? [];
  if (dropped.length === 0) return { domains: new Set(), stale: false, pending: 0 };

  const at = audit?.generatedAt ? Date.parse(audit.generatedAt) : NaN;
  const stale = !Number.isFinite(at) || Date.now() - at > AUDIT_TTL_MS;
  if (stale) return { domains: new Set(), stale: true, pending: dropped.length };

  const onList = new Set(tools.map((t) => t.domain));
  const domains = new Set(dropped.map((d) => d.domain).filter((d) => onList.has(d)));
  return { domains, stale: false, pending: domains.size };
}

/* ------------------------------ D1 同步 ------------------------------ */

/**
 * 卡片 = 工具去掉 pageStructure。
 * pageStructure 单条约 11KB（占单条 25KB 的四成多），是付费墙后的深度情报，
 * 不该出现在列表查询里。其余字段合计约 3KB，可以整条带走。
 */
function toCard(tool: AITool): Record<string, unknown> {
  const card: Record<string, unknown> = { ...tool };
  delete card.pageStructure;
  return card;
}

/**
 * 榜单行。
 *
 * tools 榜是「增量追加 + 存量下榜」，JSON 里的顺序是追加顺序，
 * 真正的名次必须按 compareByToolScore 重排 —— 与站点页面用的是同一个比较器。
 *
 * `onList` 是**当前版本已经在榜**的域名集合。它把两件事拆开了：
 *   - 新条目：必须过 tierOf 门槛才收录（没流量又不热的不许进榜）
 *   - 在榜条目：本期数据缺失只是「数据陈旧」，不是下榜理由
 *
 * 原来只有一条 `.filter(t => tierOf(t) !== null)`，两个语义混在一起，
 * 于是「这期 apify 没出数」被静默翻译成「下榜」—— bonscape.com 就这么消失的，
 * 而日志里「下榜 0」照旧（那是人工 drops 的计数）。
 * 下榜只能在后台人工点，自动化不许替人做这个决定。
 */
/**
 * 采集类字段：本期没采到时不许覆盖上期值。
 *
 * 刷新链路会给在榜条目重新富化一遍，采不到流量的站点交回来的是空对象或
 * `monthlyVisits: null`。直接 `{ ...old, ...fresh }` 就把上月那 5746 的访问量抹了，
 * 接着 toRows 的 tierOf 判定看到「无流量」，条目被当成不达标 —— 数据丢失
 * 一层层传导成了下榜。这里的合并只覆盖「真的有值」的字段。
 */
const COLLECTED_FIELDS = ["trafficMetrics", "metrics", "channelShares", "geoDistribution"] as const;

function hasData(v: unknown): boolean {
  if (v == null) return false;
  if (typeof v !== "object") return true;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return false;
  return keys.some((k) => obj[k] != null);
}

function mergeCollected(
  prev: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  // 本期一个字段都没采到 → 原封不动保留上期
  if (!hasData(next)) return prev ?? next;
  if (!prev) return next;

  // 数组型字段（geoDistribution）：整体替换，绝不 `{ ...prev }` 逐 key 合并。
  // 后者会把数组展开成 {0:…,1:…} 对象，历史上因此污染了 122 条地域分布数据，
  // 让收入榜的 geoFactor(x).reduce 直接崩溃。
  if (Array.isArray(prev) || Array.isArray(next)) {
    return Array.isArray(next) ? next : prev;
  }

  const out: Record<string, unknown> = { ...prev };
  for (const [k, v] of Object.entries(next)) {
    // 逐个字段兜底：新值是 null 而旧值有货，就留旧值
    if (v == null && out[k] != null) continue;
    out[k] = v;
  }
  return out;
}

function toRows(next: readonly AITool[], onList: ReadonlySet<string> = new Set()): PublishRow[] {
  const low = (t: AITool) => (t.domain ?? "").toLowerCase();
  const kept = next.filter((t) => onList.has(low(t)) || tierOf(t) !== null);

  const stale = next.filter((t) => onList.has(low(t)) && tierOf(t) === null);
  if (stale.length) {
    console.warn(
      `[publish] ${stale.length} 条在榜条目本期数据不足，保留在榜（不下榜）：` +
        `${stale.slice(0, 10).map(low).join(", ")}${stale.length > 10 ? " …" : ""}`,
    );
  }

  const ordered = [...kept].sort(compareByToolScore);

  return ordered.map((tool, i) => {
    const rank = i + 1;
    return {
      key: tool.domain,
      rank,
      score: computeToolScore(tool).score,
      tier: tierOf(tool) ?? "core",
      name: tool.name,
      url: tool.url ?? `https://${tool.domain}`,
      cats: tool.categories?.length ? tool.categories : null,
      card: { rank, ...toCard(tool) },
      detail: tool,
    };
  });
}

/**
 * 发布基线：D1 当前版本优先，本地文件只是缓存。
 *
 * 第二期起唯一真源是 D1，`content/aitools.json` 只在构建时由 hydrate 生成。
 * 若这里继续以文件为基线，本地一个过期的文件就会把线上榜单「回退」到旧状态
 * —— 而发布是全量快照，退一步就是整榜倒退。
 *
 * 回退顺序：
 *   1. --from-file 显式指定 → 只读文件（离线验算用）；
 *   2. 有 D1 通道 → 读当前版本（文件内容不作数）；
 *   3. 没有 D1 通道 → 文件兜底，没有文件就报错。
 */
async function loadCurrentTools(): Promise<AITool[]> {
  const fileTools = readJson<AITool[]>(TOOLS_PATH, []);

  if (process.argv.includes("--from-file")) {
    console.log(`[publish] --from-file：基线取本地文件 ${fileTools.length} 条`);
    return fileTools;
  }

  if (!d1Configured()) {
    if (fileTools.length === 0) {
      throw new Error(
        "没有 D1 通道，本地也没有 content/aitools.json。\n" +
          "先配置 CLOUDFLARE_API_TOKEN / 执行 wrangler login，或跑一次 scripts/admin/hydrate-tools.ts。",
      );
    }
    console.warn(
      `[publish] 无 D1 通道，基线取本地文件 ${fileTools.length} 条 —— ` +
        "文件可能已过期，正式发布请走 D1",
    );
    return fileTools;
  }

  const { version, tools } = await readListedTools();
  console.log(`[publish] 基线取 D1 版本 ${version}：${tools.length} 条`);
  return tools;
}

/**
 * 黑名单 / 下榜名单（board='tools'），两种 kind 语义不同，必须分开用。
 *
 *   下榜（delisted）—— 只是「这一版不要它」。人工重新采集 → 富化 → 发布这条路
 *                      必须保持通畅，否则下榜就成了无法回滚的删除。
 *   黑名单（blacklisted）—— 根本不该出现在这个站里。采集侧直接跳过（省探活 /
 *                      翻译 / Apify 流量钱），发布侧也不给复活机会。
 *
 * 表可能还没迁移（老环境），读失败就降级为空名单并告警 —— 不能因为一份
 * 辅助名单把整个发布卡死，最坏情况是这轮漏排除、下轮补上。
 */
interface Exclusions {
  /** 基线继承时要剔除的：黑名单 + 下榜，两者都不能从上一版被写回来 */
  inherited: Set<string>;
  /** 队列消费时要剔除的：只有黑名单 */
  blacklisted: Set<string>;
}

async function loadExclusions(): Promise<Exclusions> {
  const empty: Exclusions = { inherited: new Set(), blacklisted: new Set() };
  if (!d1Configured()) return empty;
  try {
    const { results } = await createD1Client().query<{ item_key: string; kind: string }>(
      "SELECT item_key, kind FROM tool_exclusions WHERE board = 'tools'",
    );
    for (const r of results) {
      const key = r.item_key.toLowerCase();
      empty.inherited.add(key);
      if (r.kind === "blacklisted") empty.blacklisted.add(key);
    }
    return empty;
  } catch (e) {
    console.warn(`[publish] 读取黑名单/下榜名单失败，本轮不排除：${String(e).slice(0, 160)}`);
    return empty;
  }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry");
  const includeApproved = process.argv.includes("--include-approved");
  const applyDrops = process.argv.includes("--drops");
  /** 只重灌 D1，不动 JSON 与队列：换库、修数据、验证链路时用 */
  const resync = process.argv.includes("--resync");
  const only = parseDomains();
  /** 只发某一来源：后台「数据抓取」发新条目、「线上榜单」发更新 */
  const kindFilter = parseKind();

  /*
   * 基线继承：黑名单 + 下榜都要剔除。
   *
   * 只删 board_listed 的当前版本没用 —— 这里是从基线重建，名单里的条目
   * 会被原样写回来。所以排除要发生在「读基线之后、写新版本之前」。
   *
   * 注意这一步只作用于「继承上一版」，队列里的条目走下面 blacklisted 那一套：
   * 重新采集进来的下榜域名本来就该作为新条目发布出去。
   */
  const { inherited: excluded, blacklisted } = await loadExclusions();
  const allTools = await loadCurrentTools();
  const excludedOnList = new Set(
    allTools.map((t) => t.domain.toLowerCase()).filter((d) => excluded.has(d)),
  );
  const tools = allTools.filter((t) => !excludedOnList.has(t.domain.toLowerCase()));
  if (excludedOnList.size > 0) {
    console.log(`[publish] 排除黑名单/下榜 ${excludedOnList.size} 条：${[...excludedOnList].slice(0, 8).join("、")}`);
  }

  /*
   * 候选池只读 D1（没有文件兜底了）。
   *
   * status 列才是真相：后台的「确认收录 / 拒绝」直接写 board_items，
   * 卡片里的 stage 是采集当时的旧值，由 readWorkspace 覆盖。
   */
  const { items: queued, rejected: rejectedKeys } = await readWorkspace<StagingItem>("tools");
  const staging: StagingFile = {
    updatedAt: new Date().toISOString(),
    items: queued,
    rejected: rejectedKeys,
  };

  /*
   * --resync：把现有 JSON 原样重灌进 D1。
   *
   * 平时的发布路径只在有 accepted/drops 时才同步，所以一个已经稳定的榜
   * 永远进不了库（新库、误删、切换数据源时都需要这次「补灌」）。
   * 明确不碰 JSON 与队列，避免为了修库反而改了源数据。
   */
  if (resync) {
    // resync 是「把现有榜单原样重灌」，源里的每一条都算在榜，不重新做收录判定
    const rows = toRows(
      tools,
      new Set(tools.map((t) => t.domain.toLowerCase())),
    );
    console.log(`[publish] resync：按现有 ${rows.length} 条重灌 D1（不改 JSON / 队列）`);
    // dry 必须真的不写：resync 是新版本全量重灌，误发一次就是整榜换版本
    if (dryRun) {
      console.log("[publish] dry-run，跳过写入");
      emitReport({ mode: "resync", added: 0, updated: 0, dropped: 0, changed: false });
      return;
    }
    await syncBoardToD1({
      board: "tools",
      rows,
      actor: process.env.GITHUB_ACTOR ?? "manual",
    });
    emitReport({ mode: "resync", added: 0, updated: 0, dropped: 0, changed: false });
    return;
  }

  const drops = applyDrops
    ? loadDrops(tools)
    : { domains: new Set<string>(), stale: false, pending: 0 };
  if (drops.stale) {
    console.warn(
      `[publish] 下榜清单已过期（超过 24 小时），本次不执行下榜。请重新跑「重判存量」。` +
        `待下榜 ${drops.pending} 条仍在文件里。`,
    );
  }

  const rejected = new Set(staging.rejected);
  const existing = new Set(tools.map((t) => t.domain));

  const accepted: StagingItem[] = [];
  const duplicates: string[] = [];
  const rejectedHit: string[] = [];
  const notReady: string[] = [];
  const notSelected: string[] = [];
  /** 标了 refresh 但线上没有同域名条目：数据不一致，不能当更新发 */
  const notListed: string[] = [];
  /**
   * 被后台占位成 publishing、但本次注定发不出去的行（命中拒绝名单 / 更新目标线上
   * 不存在）。空发布时必须释放，否则后台永远显示「发布中」，只能等 60 分钟超时。
   */
  const stuck: string[] = [];

  for (const item of staging.items) {
    if (!item?.domain) continue;
    /*
     * 只有黑名单在这里拦住。
     *
     * 下榜（delisted）的域名如果被人工重新采集进来，就该正常发出去 —— 下榜的
     * 定义是「这一版不要」，不是「永久封禁」。用并集拦在这里会让「重新采集」
     * 变成一个没有出口的动作：采了、富化了、发布时静默跳过，人只会以为发布坏了。
     */
    if (blacklisted.has(item.domain.toLowerCase())) continue;
    if (rejected.has(item.domain)) {
      rejectedHit.push(item.domain);
      if (item.stage === "publishing") stuck.push(item.domain);
      continue;
    }
    if (only && !only.has(item.domain)) {
      notSelected.push(item.domain);
      continue;
    }
    // 另一个来源 tab 的行：不属于本次发布范围，不能算「未选中」
    if (kindFilter && kindOf(item) !== kindFilter) continue;
    const refresh = kindOf(item) === "refresh";
    // 新条目：已收录就跳过，避免重复收录（原有行为）
    if (existing.has(item.domain) && !refresh) {
      duplicates.push(item.domain);
      continue;
    }
    // 更新条目：必须本来就在线上，否则「更新」无从谈起
    if (!existing.has(item.domain) && refresh) {
      notListed.push(item.domain);
      if (item.stage === "publishing") stuck.push(item.domain);
      continue;
    }
    // publishing 是后台派发时写入的占位状态，本质就是「已富化、正在发」，必须照发，
// 否则后台一点发布就把自己的条目挡在门外
    const ready =
      item.stage === "enriched" ||
      item.stage === "publishing" ||
      (includeApproved && item.stage === "approved");
    if (!ready) {
      notReady.push(`${item.domain}(${item.stage ?? "无状态"})`);
      continue;
    }
    existing.add(item.domain);
    accepted.push(item);
  }

  const refreshItems = accepted.filter((i) => kindOf(i) === "refresh");
  const newItems = accepted.filter((i) => kindOf(i) !== "refresh");

  // 热度高的先插入，榜单 diff 更集中，也便于人工核对
  accepted.sort((a, b) => (b.heatScore ?? 0) - (a.heatScore ?? 0));

  /*
   * 队列条数按本次来源统计：工作区里两个 tab 的行混在一起，
   * 直接报 staging.items.length 会让人误以为 refresh 队列里有 13 条
   * （其实是另一个 tab 的）。
   */
  const kindQueue = kindFilter ? staging.items.filter((i) => kindOf(i) === kindFilter) : staging.items;

  console.log(
    `[publish]${kindFilter ? ` 来源 ${kindFilter}` : ""} 队列 ${kindQueue.length}` +
      `｜可发布 ${accepted.length}（新增 ${newItems.length} / 更新 ${refreshItems.length}）` +
      `｜未富化 ${notReady.length}｜重复 ${duplicates.length}｜已拒绝 ${rejectedHit.length}` +
      `｜未选中 ${notSelected.length}${notListed.length ? `｜不在线上 ${notListed.length}` : ""}` +
      `｜下榜 ${drops.domains.size}`,
  );
  if (notReady.length) {
    console.log(`[publish] 跳过（先确认收录并富化）：${notReady.slice(0, 12).join("、")}`);
  }
  if (notListed.length) {
    console.log(`[publish] 跳过（标了更新但线上没有）：${notListed.slice(0, 12).join("、")}`);
  }
  if (drops.domains.size) {
    console.log(`[publish] 本次将下榜 ${drops.domains.size} 条：${[...drops.domains].slice(0, 12).join("、")}`);
  }

  /*
   * 名单里还有线上条目时必须继续走：即使没有可发布的新条目，
   * 也要生成一个「少了这几条」的新版本，否则后台点下榜/拉黑后线上纹丝不动。
   */
  if (accepted.length === 0 && drops.domains.size === 0 && excludedOnList.size === 0) {
    /*
     * 空发布也必须收尾占位，否则被 /publish 标成 publishing 的行会永远停在
     * 「发布中」（2026-11-24 两条条目就是这样卡的：点了发布 → 域名其实已在线上
     * → 脚本判重复跳过 → 直接 return，谁都没把占位还回去）。
     *   - 重复：域名本来就在线上，物理上就是「已发布」，标 published 让后台能收尾；
     *   - 其余被占位却没发出的（命中拒绝名单 / 更新目标不在线上）：退回 enriched。
     */
    if (duplicates.length) await markPublished("tools", duplicates);
    const released = stuck.length ? await releasePublishing("tools", stuck) : 0;

    console.log("[publish] 没有可发布的条目，源数据未改动");
    if (duplicates.length) {
      console.log(
        `[publish] 已在线上（判重复），直接标为已发布 ${duplicates.length} 条：${duplicates.slice(0, 12).join("、")}`,
      );
    }
    if (released) console.log(`[publish] 释放发布占位 ${released} 条，已退回待发`);
    console.log(
      JSON.stringify({
        added: 0,
        updated: 0,
        dropped: 0,
        notReady: notReady.length,
        duplicates: duplicates.length,
        notListed: notListed.length,
        rejected: rejectedHit.length,
      }),
    );
    emitReport({ added: 0, updated: 0, dropped: 0, changed: false });
    return;
  }

  if (dryRun) {
    console.log(`[publish] dry-run，将新增 ${newItems.length} 条：`);
    for (const t of newItems) {
      console.log(
        `  + ${t.domain.padEnd(28)} ${t.name}｜${t.verdict?.tier ?? "?"}｜缺失维度 ${t.fieldGaps?.length ?? 0}`,
      );
    }
    console.log(`[publish] dry-run，将更新 ${refreshItems.length} 条：`);
    for (const t of refreshItems) {
      console.log(`  ~ ${t.domain.padEnd(28)} ${t.name}`);
    }
    if (drops.domains.size) {
      console.log("[publish] dry-run，将下榜：");
      for (const d of drops.domains) console.log(`  - ${d}`);
    }
    console.log(
      JSON.stringify({
        added: newItems.length,
        updated: refreshItems.length,
        dropped: drops.domains.size,
        dry: true,
      }),
    );
    emitReport({ added: newItems.length, updated: refreshItems.length, dropped: drops.domains.size, dry: true, changed: false });
    return;
  }

  // 更新条目按域名覆盖线上同一条；新条目追加到末尾（排名由 score 统一重排）
  const refreshMap = new Map(refreshItems.map((i) => [i.domain.toLowerCase(), toCleanTool(i)]));
  /*
   * 基线的域名集合 = 「当前在榜」。发布时用它给在榜条目开豁免，
   * 必须取合并之前的基线，不能取 nextTools（那里面已经有新条目了）。
   */
  const listedKeys = new Set(tools.map((t) => t.domain.toLowerCase()));
  const kept = tools
    .filter((t) => !drops.domains.has(t.domain))
    .map((t) => {
      const fresh = refreshMap.get(t.domain.toLowerCase());
      // 旧对象兜底：本次没重采的字段（pageStructure 等）保持线上现值，不会被抹掉
      if (!fresh) return t;

      const merged = { ...t, ...fresh, firstSeenAt: fresh.firstSeenAt ?? t.firstSeenAt };
      // 采集字段单独合并：本期空值不覆盖上期，见 mergeCollected
      for (const field of COLLECTED_FIELDS) {
        const prev = (t as unknown as Record<string, unknown>)[field] as
          | Record<string, unknown>
          | undefined;
        const next = (fresh as unknown as Record<string, unknown>)[field] as
          | Record<string, unknown>
          | undefined;
        (merged as unknown as Record<string, unknown>)[field] = mergeCollected(prev, next);
      }
      return merged;
    });
  const nextTools = [...kept, ...newItems.map(toCleanTool)];
  /*
   * 写本地文件只是顺手更新构建缓存（已被 .gitignore 忽略）。
   * 真源是下面 syncBoardToD1 写进去的 D1 新版本 —— 构建时会从那里还原。
   */
  writeJson(TOOLS_PATH, nextTools);

  // 只移除本次发出去的条目；未富化/未确认的继续留在队列里
  const published = new Set(newItems.map((t) => t.domain));
  const handled = new Set(accepted.map((t) => t.domain.toLowerCase()));
  /*
   * 判重复的也要算「已处理」。
   *
   * 它们的域名本来就在线上，本轮不可能发出去；留在这里会被下面的队列重建
   * 原样写回，而 stage 还是后台派发时写的 publishing —— 结果就是
   * 永远停在「发布中」，既不能重发也不会消失。2026-11-27 那次 53 条里 40 条重复，
   * 全部这样卡住了。
   */
  for (const d of duplicates) handled.add(d.toLowerCase());
  // 只清黑名单：下榜但没发出去的条目要继续留在队列里等下一轮，删了等于丢数据
  const remaining = staging.items.filter(
    (i) => !handled.has(i.domain.toLowerCase()) && !blacklisted.has(i.domain.toLowerCase()),
  );

  // 先标「已发榜」再重建队列，顺序不能反：deleteCandidates 只删非 published 的行。
  // 这些行留在库里，后台才能显示「发布成功」，等人工点「处理完成」再清掉。
  // 更新条目故意不标 published：它已经在线上，发完就该从队列消失，
  // 否则每轮更新都会在库里堆 200 多行僵尸数据。
  if (published.size) {
    const marked = await markPublished("tools", [...published]);
    /*
     * 标上的条数必须和发出去的条数对上。
     *
     * 这一步以前不看返回值，于是「152 条已标记发布成功」写进日志、库里只标了 52 条
     * （批量 UPDATE 撞了 D1 的 100 参数上限整批失败），条目随后被清出队列 ——
     * 后台面板显示 52，人只能怀疑是显示错了。数字对不上就说明有半截没落地，
     * 必须让它吵出来，不能让下一次仍然没人发现。
     */
    if (marked < published.size) {
      console.error(
        `[publish] 严重：${published.size} 条已发榜，但只有 ${marked} 条标记成功` +
          `（差 ${published.size - marked} 条），后台「待发布」会少显示这些条目`,
      );
      process.exitCode = 1;
    }
  }

  /*
   * 重建 D1 工作区：只剩「没发出去的条目 + 拒绝名单」，后台看到的就是真实剩余量。
   *
   * 这里是「只删掉真的不在了的 key，其余原地不动」，不是「清空再全量写回」。
   * 原来的写法每轮发布要 DELETE 整个池子再 INSERT 回来一遍（池子里一千多条
   * 「已拒绝」根本不会消失），D1 的删除同样计入行写入、还要连带维护索引，
   * 一次发布就是上万行配额，12-07 那天直接把免费额度用尽。
   */
  if (staging.items.length > 0 || staging.rejected.length > 0) {
    const desired = [
      ...remaining.map((i) => ({
        itemKey: i.domain.toLowerCase(),
        name: i.name,
        url: i.url ?? `https://${i.domain}`,
        // publishing 是后台派发时写的占位，本轮既然没发出去就必须退回待发，
        // 否则这条会带着「发布中」被写回队列，永远等不到人来处理
        status: (i.stage === "publishing" ? "enriched" : (i.stage ?? "candidate")) as ItemStatus,
        // 剩余的更新条目必须保住 refresh，否则重建队列后就被当成新条目
        kind: kindOf(i),
        judge: i.verdict,
        card: i,
      })),
      ...staging.rejected
        .filter((d) => !blacklisted.has(d.toLowerCase()))
        .map((d) => ({
          itemKey: d.toLowerCase(),
          name: d,
          status: "rejected" as const,
        })),
    ];

    // 发出去(markPublished)、判重复(handled)、进黑名单的条目：本轮之前都在池子里，
    // 现在不该再留 —— 它们就是「这一轮消失的 key」。
    const keep = new Set(desired.map((r) => r.itemKey));
    const gone = [
      ...staging.items.map((i) => i.domain.toLowerCase()),
      ...staging.rejected.map((d) => d.toLowerCase()),
    ].filter((k) => !keep.has(k));
    if (gone.length) await deleteCandidates("tools", gone);

    await syncCandidates("tools", desired);
  }

  /*
   * 发布前对账：**任何在榜条目都不许静默消失**。
   *
   * 这是最后一道闸门。上面 toRows 的「在榜豁免」只保证「本期数据不足」不被剔除；
   * 万一哪次改动把豁免改坏、或者上游把某个字段改名导致 tierOf 整体失效，
   * 条目会直接从 rows 里蒸发，而页面上只是少了一条 —— 肉眼永远发现不了
   * （1180 → 1179 那次就是这样，日志里「下榜 0」照旧）。
   *
   * 只把「既没出现在新版本、也没人点过下榜」的算作异常：人工下榜是合法消失。
   * 发现异常不阻断发布（榜单本体是好的，阻断只会让页面停在上一次），
   * 但退出码置 1 让 CI 变红，同时推一条 critical 告警。
   */
  const rows = toRows(nextTools, listedKeys);
  const prevRows = toRows(tools, listedKeys);
  const presentKeys = new Set(rows.map((r) => r.key.toLowerCase()));
  const declaredDrops = new Set([...drops.domains].map((d) => d.toLowerCase()));
  const vanished = [...listedKeys].filter((k) => !presentKeys.has(k) && !declaredDrops.has(k));
  const alerts: Parameters<typeof raiseAlerts>[0] = [];

  if (vanished.length) {
    console.error(
      `[publish] 严重：${vanished.length} 条在榜条目从本期消失且未申报下榜：` +
        `${vanished.slice(0, 12).join(", ")}${vanished.length > 12 ? " …" : ""}`,
    );
    alerts.push({
      board: "tools",
      itemKey: vanished[0]!,
      kind: "drop_request",
      level: "critical",
      title:
        `${vanished.length} 条在榜条目从本期消失（无需人工下榜记录）：` +
        `${vanished.slice(0, 6).join("、")}${vanished.length > 6 ? " 等" : ""}`,
      detail: { count: vanished.length, reason: "发布侧对账发现，已保留在上一版本" },
    });
    process.exitCode = 1;
  }

  /*
   * 条数环比骤降：阈值放在 2%，正常波动（新增/人工下榜）远低于它。
   * 只在下榜之外还剩明显缺口时告警，避免把「大扫除」误报成事故。
   */
  const expected = prevRows.length - declaredDrops.size;
  if (expected > 0 && rows.length < Math.floor(expected * 0.98)) {
    const drop = expected - rows.length;
    console.error(`[publish] 严重：榜单条数 ${prevRows.length} → ${rows.length}（比预期少 ${drop} 条）`);
    alerts.push({
      board: "tools",
      itemKey: String(new Date().toISOString().slice(0, 10)),
      kind: "board_shrink",
      level: "critical",
      title: `榜单条数从 ${expected} 降到 ${rows.length}，比预期少 ${drop} 条`,
      detail: { count: drop, reason: `上一版 ${prevRows.length} 条，人工下榜 ${declaredDrops.size} 条` },
    });
    process.exitCode = 1;
  }

  /* 本期没采到数据、靠豁免保住的条目：逐条记 warn，不打扰当下（每日汇总里出现） */
  const rankOf = new Map(prevRows.map((r) => [r.key.toLowerCase(), r.rank]));
  const staleRows = [...listedKeys]
    .filter((k) => !declaredDrops.has(k))
    .map((k) => nextTools.find((t) => t.domain.toLowerCase() === k))
    .filter((t): t is AITool => Boolean(t) && tierOf(t) === null);
  for (const t of staleRows) {
    const tm = t.trafficMetrics as { monthlyVisits?: number; snapshotMonth?: string } | undefined;
    alerts.push({
      board: "tools",
      itemKey: t.domain,
      kind: "data_missing",
      level: "warn",
      title: "本期未采集到流量，已沿用上期数据保留在榜（不是下榜）",
      detail: {
        lastVisits: tm?.monthlyVisits,
        lastDataAt: tm?.snapshotMonth,
        lastRank: rankOf.get(t.domain.toLowerCase()),
      },
    });
  }

  if (alerts.length) {
    const res = await raiseAlerts(alerts);
    console.log(`[publish] 告警写入 ${res.written} 条，推送 ${res.notified} 条`);
  }

  /* 同步 D1：灰度期是冷备，失败不影响 JSON 发布 */
  await syncBoardToD1({
    board: "tools",
    rows,
    actor: process.env.GITHUB_ACTOR ?? "manual",
  });

  /*
   * 发布前把「内容不完整」的条目点出来，但不拦发布。
   *
   * 线上 browserless.io 就是带着一张没有任何 AI 字段的裸卡上线的：流量总览走 Pending、
   * 页面大段留白，而发布日志里一个字都没提。这里只做告警统计（拦下来会让页面 404，
   * 更糟），真正的修在 scripts/admin/repair-card.ts。
   */
  const contentIssues = toRows(nextTools, listedKeys)
    .map((r) => {
      const card = r.card as Record<string, unknown>;
      const tdIssue = trafficDecryptProblem(
        card.trafficDecrypt as Parameters<typeof trafficDecryptProblem>[0],
      );
      const desc = String(card.description ?? "");
      const descIssue = isPlaceholderDesc(desc, String(card.name ?? ""), r.key)
        ? desc
          ? "占位简介"
          : "没有简介"
        : null;
      return tdIssue || descIssue ? `${r.key}（${[tdIssue, descIssue].filter(Boolean).join(" / ")}）` : null;
    })
    .filter((x): x is string => Boolean(x));
  if (contentIssues.length) {
    console.warn(
      `[publish] 提醒：${contentIssues.length} 条内容不完整（不影响发布，修复用 scripts/admin/repair-card.ts）`,
    );
    for (const s of contentIssues.slice(0, 10)) console.warn(`  ${s}`);
    if (contentIssues.length > 10) console.warn(`  …其余 ${contentIssues.length - 10} 条略`);
  }

  const stats = await writeToolStats();
  const droppedTotal = drops.domains.size + excludedOnList.size;
  console.log(
    `[publish] 已写入 D1 与本地缓存（${allTools.length} → ${nextTools.length} 条，` +
      `新增 ${newItems.length} / 更新 ${refreshItems.length}` +
      `${droppedTotal ? ` / 下榜 ${droppedTotal}` : ""}）`,
  );
  console.log(`[publish] 队列剩余 ${remaining.length} 个待处理`);
  if (newItems.length) {
    console.log(
      `[publish] ${newItems.length} 条新条目已标记「发布成功」，等后台点「处理完成」才真正移出队列`,
    );
  }
  console.log(`[publish] ${statsLine(stats)}`);
  console.log(
    JSON.stringify({
      added: newItems.length,
      updated: refreshItems.length,
      dropped: droppedTotal,
      remaining: remaining.length,
      notReady: notReady.length,
      duplicates: duplicates.length,
      notListed: notListed.length,
      candidates: stats.candidates,
    }),
  );
  emitReport({
    added: newItems.length,
    updated: refreshItems.length,
    dropped: droppedTotal,
    remaining: remaining.length,
    notReady: notReady.length,
    duplicates: duplicates.length,
    notListed: notListed.length,
    candidates: stats.candidates,
    // CI 只看这个：本次是否真的改了线上榜单
    changed: newItems.length + refreshItems.length + droppedTotal > 0,
  });
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});