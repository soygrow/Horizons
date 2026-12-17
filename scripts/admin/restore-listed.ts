/**
 * 把某条「被静默下榜」的条目捞回当前版本 —— 一次性修复工具。
 *
 * 为什么需要它：
 *   publish 默认走**增量 patch**（在原 version 上原地改差异行），不像完整发布
 *   那样留一份旧版本可回滚。于是被 tierOf 拦下的条目是从 board_listed 里
 *   **DELETE** 掉的，version 也不推进 —— 那一行在库里彻底没了。
 *
 *   bonscape.com 就是这么消失的：本期 apify 没出数 → trafficMetrics 空 →
 *   月访问 0、PH 13 票 → tierOf 返回 null → 发布时被 filter 掉。
 *   日志里「下榜 0」照旧，因为那是人工 drops 的计数，跟这条闸门无关。
 *
 * 数据来源（按优先级）：
 *   1. board_listed 里该条目**其它版本**的行（版本快照可能还在）
 *   2. board_listed_details 里对应的 detail（缺了用 card 兜底）
 *   3. 本地 content/aitools.json（兜底的兜底，score 现算）
 *
 * 名次怎么定：
 *   不沿用旧 rank（旧名次已经过期），而是按 score 重新插进当前榜单
 *   —— 找到第一个 score 比它小的行，插在它前面，后面的整体后移一位。
 *   下一次正常发布会用 toRows 全量重排，这里的名次只是让页面先对上。
 *
 * 用法：
 *   pnpm tsx scripts/admin/restore-listed.ts --domain bonscape.com --dry
 *   pnpm tsx scripts/admin/restore-listed.ts --domain bonscape.com
 *   pnpm tsx scripts/admin/restore-listed.ts --domain a.com,b.com --board tools
 */
import fs from "node:fs";
import path from "node:path";
import { compareByToolScore, computeToolScore, tierOf } from "@horizons/shared";
import type { AITool } from "@horizons/shared";
import { createD1Client, d1Configured, type D1Client } from "./d1-client";
import { readSnapshot, writeSnapshot } from "./snapshot";

const ROOT = path.resolve(import.meta.dirname, "../..");
const TOOLS_PATH = path.join(ROOT, "content/aitools.json");
const CURRENT_KEY = "config.current_version";

/** board_listed 的业务列；其余列（stars/forks/batch…）只有别的榜在用，留 NULL */
const ROW_COLUMNS = [
  "item_key",
  "rank",
  "score",
  "tier",
  "name",
  "url",
  "cats",
  "card",
  "variant_of",
] as const;

interface ListedRow {
  version: string;
  board: string;
  item_key: string;
  rank: number;
  score: number;
  tier: string;
  name: string;
  url: string | null;
  cats: string | null;
  card: string | null;
  variant_of: string | null;
}

function arg(name: string): string | undefined {
  const eq = process.argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1) || undefined;
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : undefined;
}

function has(name: string): boolean {
  return process.argv.includes(name);
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

async function currentVersion(client: D1Client): Promise<string> {
  const res = await client.query<{ val: string }>(
    "SELECT val FROM app_config WHERE key = ?",
    [CURRENT_KEY],
  );
  const version = res.results[0]?.val;
  if (!version) throw new Error("读不到 config.current_version，先确认库里已经发布过一轮");
  return version;
}

/** 从历史版本找这一行；找不到返回 null */
async function findHistoricalRow(
  client: D1Client,
  board: string,
  domain: string,
  current: string,
  fromVersion?: string,
): Promise<ListedRow | null> {
  if (fromVersion) {
    const res = await client.query<ListedRow>(
      "SELECT * FROM board_listed WHERE version = ? AND board = ? AND item_key = ?",
      [fromVersion, board, domain],
    );
    return res.results[0] ?? null;
  }
  const res = await client.query<ListedRow>(
    `SELECT * FROM board_listed
      WHERE board = ? AND item_key = ? AND version <> ?
      ORDER BY version DESC LIMIT 1`,
    [board, domain, current],
  );
  return res.results[0] ?? null;
}

/** 快照里没有 detail 时退回 card；两者都没有就是空 */
async function findDetail(
  client: D1Client,
  board: string,
  domain: string,
  version: string,
  row: ListedRow | null,
): Promise<string | null> {
  const res = await client.query<{ detail: string }>(
    "SELECT detail FROM board_listed_details WHERE version = ? AND board = ? AND item_key = ?",
    [version, board, domain],
  );
  return res.results[0]?.detail ?? row?.card ?? null;
}

/** 本地快照兜底：D1 里连历史行都没了时用（例如版本已被 prune） */
function fromLocalSnapshot(domain: string): { tool: AITool; score: number } | null {
  const tools = readJson<AITool[]>(TOOLS_PATH, []);
  const tool = tools.find((t) => t.domain.toLowerCase() === domain);
  if (!tool) return null;
  return { tool, score: computeToolScore(tool).score };
}

/** 按 score 定位插入名次：第一个比它弱的行的名次 */
async function rankFor(
  client: D1Client,
  board: string,
  version: string,
  score: number,
): Promise<number> {
  const res = await client.query<{ rank: number | null }>(
    "SELECT MIN(rank) AS rank FROM board_listed WHERE version = ? AND board = ? AND score < ?",
    [version, board, score],
  );
  const rank = res.results[0]?.rank;
  if (typeof rank === "number") return rank;

  const max = await client.query<{ rank: number | null }>(
    "SELECT MAX(rank) AS rank FROM board_listed WHERE version = ? AND board = ?",
    [version, board],
  );
  return (max.results[0]?.rank ?? 0) + 1;
}

/**
 * 应急通道：只改 R2 快照，不碰 D1。
 *
 * 之所以需要它：D1 免费版每天 10 万行写入，采集 + 发布 + 富化一天点几轮就用光了。
 * 配额耗尽时连一条 INSERT 都写不进去（7500），而站点构建读的是 R2 快照
 * （`boards/<board>/<version>.json`），跟 D1 写入是两套配额。
 *
 * 代价：快照与 D1 短暂不一致。配额恢复后必须再跑一次 D1 模式补齐，
 * 否则下一轮 publish 从 D1 基线重算，这条又会被筛掉。
 */
async function patchSnapshot(
  board: string,
  version: string,
  tool: AITool,
  dry: boolean,
): Promise<boolean> {
  const buf = await readSnapshot(board, version);
  if (!buf) {
    console.error(`  读不到快照 boards/${board}/${version}.json，无法走应急通道`);
    return false;
  }

  const tools = JSON.parse(buf.toString("utf8")) as AITool[];
  const before = tools.length;
  const rest = tools.filter((t) => (t.domain ?? "").toLowerCase() !== tool.domain.toLowerCase());
  const merged = [...rest, tool].sort(compareByToolScore);
  const rank = merged.findIndex((t) => t.domain.toLowerCase() === tool.domain.toLowerCase()) + 1;

  console.log(`  快照 ${before} 条 → ${merged.length} 条，名次 #${rank}`);
  if (dry) {
    console.log("  dry-run：不写 R2");
    return true;
  }

  const body = JSON.stringify(merged, null, 2) + "\n";
  const hit = await writeSnapshot(board, version, body, true);
  if (!hit) return false;
  console.log(`  ✓ 已覆盖快照 ${hit.key}｜${(hit.bytes / 1024 / 1024).toFixed(1)}MB`);
  return true;
}

async function restoreOne(
  client: D1Client,
  opts: {
    board: string;
    domain: string;
    current: string;
    fromVersion?: string;
    dry: boolean;
    force: boolean;
    target: "d1" | "snapshot";
  },
): Promise<boolean> {
  const { board, domain, current, dry } = opts;

  const existing = await client.query<{ rank: number }>(
    "SELECT rank FROM board_listed WHERE version = ? AND board = ? AND item_key = ?",
    [current, board, domain],
  );
  if (existing.results.length > 0 && !opts.force) {
    console.log(`· ${domain}：已在当前版本（#${existing.results[0].rank}），跳过`);
    return false;
  }

  const row = await findHistoricalRow(client, board, domain, current, opts.fromVersion);
  let detail: string | null = null;
  let payload: Omit<ListedRow, "version" | "board" | "rank"> & { rank?: number } | null = null;

  if (row) {
    detail = await findDetail(client, board, domain, row.version, row);
    payload = row;
    console.log(`· ${domain}：源版本 ${row.version}（旧名次 #${row.rank}，score ${row.score}）`);
  } else {
    const local = fromLocalSnapshot(domain);
    if (!local) {
      console.warn(`· ${domain}：历史版本和本地快照里都没有，无法恢复`);
      return false;
    }
    const score = local.score;
    payload = {
      item_key: domain,
      score,
      tier: tierOf(local.tool) ?? "core",
      name: local.tool.name,
      url: local.tool.url ?? `https://${domain}`,
      cats: local.tool.categories?.length ? JSON.stringify(local.tool.categories) : null,
      card: JSON.stringify({ ...local.tool, rank: 0 }),
      variant_of: null,
    };
    detail = JSON.stringify(local.tool);
    console.log(`· ${domain}：D1 无历史行，改用本地快照（score ${score}）`);
  }

  if (!payload) return false;

  const rank = await rankFor(client, board, current, payload.score);
  console.log(`  插入名次 #${rank}（当前版本共 ${await countListed(client, board, current)} 条）`);

  if (opts.target === "snapshot") {
    const raw = detail ?? payload.card;
    if (!raw) {
      console.warn("  既无 detail 也无 card，无法写入快照");
      return false;
    }
    const tool = JSON.parse(raw) as AITool;
    tool.domain = domain;
    return patchSnapshot(board, current, tool, dry);
  }

  if (dry) {
    const detailKb = detail ? `${Math.round(Buffer.byteLength(detail) / 1024)}KB` : "缺失（用 card 兜底）";
    console.log(`  dry-run：不写库｜detail ${detailKb}`);
    return true;
  }

  const card = payload.card;
  if (!card) {
    console.warn("  card 为空，无法恢复（列表查询读的就是它）");
    return false;
  }

  /* 卡片里的 rank 与 board_listed.rank 要一致，否则列表页名次会和排序打架 */
  let cardJson = card;
  try {
    cardJson = JSON.stringify({ ...(JSON.parse(card) as Record<string, unknown>), rank });
  } catch {
    // 卡片本身不是合法 JSON 时原样写入，发布时 toRows 会重建
  }

  await client.batch([
    // 后面的整体后移一位，给捞回来这条腾位置
    {
      sql: "UPDATE board_listed SET rank = rank + 1 WHERE version = ? AND board = ? AND rank >= ?",
      params: [current, board, rank],
    },
    {
      sql: `INSERT OR REPLACE INTO board_listed
              (version, board, item_key, rank, score, tier, name, url, cats, card, variant_of)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        current,
        board,
        domain,
        rank,
        payload.score,
        payload.tier,
        payload.name,
        payload.url,
        payload.cats,
        cardJson,
        payload.variant_of,
      ],
    },
    ...(detail
      ? [
          {
            sql: "INSERT OR REPLACE INTO board_listed_details (version, board, item_key, detail) VALUES (?, ?, ?, ?)",
            params: [current, board, domain, detail],
          },
        ]
      : []),
  ]);

  // 审计：board_changes 是「谁在什么时候动了哪条」的唯一记录，失败不影响数据本身
  try {
    await client.query(
      `INSERT INTO board_changes (version, board, item_key, action, diff, applied, actor, created_at)
       VALUES (?, ?, ?, 'restore', ?, 1, ?, ?)`,
      [
        current,
        board,
        domain,
        JSON.stringify({ reason: "manual restore (silent delist)", rank }),
        process.env.GITHUB_ACTOR ?? "manual",
        Date.now(),
      ],
    );
  } catch (e) {
    console.warn(`  写入 board_changes 失败（不影响恢复）：${String(e).slice(0, 120)}`);
  }

  console.log(`  ✓ 已写回 ${current}`);
  return true;
}

async function countListed(client: D1Client, board: string, version: string): Promise<number> {
  const res = await client.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM board_listed WHERE version = ? AND board = ?",
    [version, board],
  );
  return res.results[0]?.n ?? 0;
}

async function main(): Promise<void> {
  const board = arg("--board") ?? "tools";
  const raw = arg("--domain");
  const domains = (raw ?? "")
    .toLowerCase()
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  const dry = has("--dry");
  const force = has("--force");
  /* D1 写配额耗尽时的应急通道：只覆盖 R2 快照，构建照样能读到 */
  const target: "d1" | "snapshot" = has("--snapshot-only") ? "snapshot" : "d1";

  if (!domains.length) {
    console.error(
      "用法：--domain bonscape.com[,b.com] [--board tools] [--from-version V] [--dry] [--force] [--snapshot-only]",
    );
    process.exit(1);
  }
  if (!d1Configured()) {
    console.error("D1 不可用：需要 CLOUDFLARE_API_TOKEN + ACCOUNT_ID，或本机 wrangler login");
    process.exit(1);
  }

  const client = createD1Client();
  const current = await currentVersion(client);
  console.log(
    `[restore] 榜 ${board}｜当前版本 ${current}｜共 ${await countListed(client, board, current)} 条` +
      `｜目标 ${domains.join(", ")}｜落点 ${target}${dry ? "｜dry-run" : ""}`,
  );

  let restored = 0;
  for (const domain of domains) {
    const ok = await restoreOne(client, {
      board,
      domain,
      current,
      fromVersion: arg("--from-version"),
      dry,
      force,
      target,
    });
    if (ok) restored++;
  }

  console.log(`[restore] 完成：${restored}/${domains.length} 条${dry ? "（dry-run 未落库）" : "已落库"}`);
  if (restored > 0 && !dry && target === "snapshot") {
    console.log(
      "[restore] 快照已覆盖，但 D1 里还没有这条：配额恢复后必须再跑一次（不带 --snapshot-only）," +
        "否则下一轮 publish 从 D1 基线重算会再次剔除。之后重新触发 deploy-site 即可上线。",
    );
  }
  if (restored > 0 && !dry && target === "d1") {
    console.log(
      "[restore] 下一步：重新触发 deploy-site（构建读 R2 快照，patch 发布会删快照后从 D1 读）；" +
        "同时建议先修 publish 的「在榜豁免」，否则下轮发布又会把它筛掉",
    );
  }
}

main().catch((e: unknown) => {
  console.error("[restore] 失败：", e);
  process.exitCode = 1;
});
