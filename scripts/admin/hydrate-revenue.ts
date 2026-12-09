/**
 * 从 D1 还原 `content/revenue.json` —— 收入榜静态化的第一步。
 *
 * 与 `hydrate-tools.ts` 同一套约定：
 *   - 唯一真源是 D1 的当前发布批次（`app_config.revenue.current_batch`）；
 *   - 仓库里的 `content/revenue.json` 不入库（.gitignore），只是构建缓存；
 *   - 快照优先（`boards/revenue/<batchId>.json`），构建期读 R2 不读库；
 *   - 条数骤降、批次为空、两榜对不上，一律硬失败。
 *
 * 为什么不再用 `board_listed`：
 *   那张表挂全局 `config.current_version`，所有榜共用一个版本号，
 *   发布收入榜会推进版本号，导致其余榜在新版本下空掉。
 *
 * 为什么一次读完（不分页）：
 *   scale 351 + growth 231 行，一次查询 1 个往返。分页只是把一次线性扫描
 *   拆成多次重复扫描，Σoffset 会把 D1 每日行读取吃满 —— 这是工具榜踩过的坑。
 *
 * 用法：
 *   pnpm tsx scripts/admin/hydrate-revenue.ts               # 写 content/revenue.json
 *   pnpm tsx scripts/admin/hydrate-revenue.ts --dry         # 只读不写
 *   pnpm tsx scripts/admin/hydrate-revenue.ts --from <batchId>
 *   pnpm tsx scripts/admin/hydrate-revenue.ts --force       # 允许条数明显下降
 *   pnpm tsx scripts/admin/hydrate-revenue.ts --no-snapshot # 强制走 D1
 *   pnpm tsx scripts/admin/hydrate-revenue.ts --upload-snapshot
 */
import fs from "node:fs";
import path from "node:path";
import { createD1Client, d1Configured } from "./d1-client";
import { readSnapshot, snapshotEnabled, writeSnapshot } from "./snapshot";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OUT_PATH = path.join(ROOT, "content/revenue.json");
const BOARD = "revenue";

/** 条数骤降保护：典型踩坑是批次只重算了规模榜，增长榜还是空的 */
const MIN_RATIO = 0.9;

export interface HydratedRevenueItem {
  domain: string;
  name: string;
  category: string;
  rank: number;
  signal: number;
  tier: string;
  card: Record<string, unknown>;
}

export interface HydratedRevenue {
  batchId: string;
  publishedAt: number | null;
  status: string;
  stats: Record<string, unknown>;
  scale: HydratedRevenueItem[];
  growth: HydratedRevenueItem[];
}

interface BatchRow {
  id: string;
  status: string;
  stats: string | null;
  created_at: number;
  published_at: number | null;
}

interface ItemRow {
  domain: string;
  name: string;
  category: string | null;
  rank: number;
  signal: number;
  tier: string;
  card: string;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** 只读查询带重试：本机 wrangler 通道偶发网络抖动，不该让整个构建失败 */
function makeReader() {
  const client = createD1Client();
  return async <T>(sql: string, params: readonly unknown[]): Promise<{ results: T[] }> => {
    let last: unknown;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        return await client.query<T>(sql, params);
      } catch (e) {
        last = e;
        if (attempt < 4) await new Promise((r) => setTimeout(r, 1200 * attempt));
      }
    }
    throw last;
  };
}

async function resolveBatchId(
  read: <T>(sql: string, params: readonly unknown[]) => Promise<{ results: T[] }>,
): Promise<string> {
  const from = arg("from");
  if (from) return from;

  /* 指针优先；缺失时回落最新 published，避免「配置被清空 → 整页空」 */
  const cfg = await read<{ val: string }>(
    "SELECT val FROM app_config WHERE key = 'revenue.current_batch'",
    [],
  );
  const pointer = cfg.results[0]?.val;
  if (pointer) return pointer;

  const latest = await read<{ id: string }>(
    "SELECT id FROM revenue_batches WHERE status = 'published' ORDER BY published_at DESC LIMIT 1",
    [],
  );
  const id = latest.results[0]?.id;
  if (!id) throw new Error("没有 revenue.current_batch 指针，也没有已发布的批次");
  return id;
}

/** 一榜一次查询，按 rank 升序；card 是页面要的全部字段 */
async function readBoard(
  read: <T>(sql: string, params: readonly unknown[]) => Promise<{ results: T[] }>,
  batchId: string,
  board: "scale" | "growth",
): Promise<HydratedRevenueItem[]> {
  const res = await read<ItemRow>(
    `SELECT domain, name, category, rank, signal, tier, card
       FROM revenue_items
      WHERE batch_id = ? AND board = ?
      ORDER BY rank ASC`,
    [batchId, board],
  );

  const out: HydratedRevenueItem[] = [];
  for (const r of res.results) {
    let card: Record<string, unknown>;
    try {
      card = JSON.parse(r.card) as Record<string, unknown>;
    } catch {
      /* 单行坏卡不该让整榜失败，但必须出声：详情页会缺这个站 */
      console.warn(`::warning::[hydrate-revenue] ${r.domain} 的 card 不是合法 JSON，已跳过`);
      continue;
    }
    if (!card || typeof card !== "object") {
      console.warn(`::warning::[hydrate-revenue] ${r.domain} 的 card 为空，已跳过`);
      continue;
    }
    out.push({
      domain: r.domain,
      name: r.name,
      category: r.category ?? (card.category as string) ?? "Other",
      rank: r.rank,
      signal: r.signal,
      tier: r.tier,
      card,
    });
  }
  return out;
}

function readExisting(): HydratedRevenue | null {
  try {
    const raw = JSON.parse(fs.readFileSync(OUT_PATH, "utf-8")) as HydratedRevenue;
    return Array.isArray(raw?.scale) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * 条数安全阀。
 *
 * 两类事故都会在这里被挡住：
 *   1. 指针指到一个「只重算了规模榜」的批次 → growth 为 0，线上增长榜直接消失；
 *   2. 换库 / 迁移后读到空表 → 整个收入榜变空页。
 * 真正要砍榜时加 --force。
 */
function assertNotShrunk(
  next: HydratedRevenue,
  existing: HydratedRevenue | null,
  force: boolean,
): void {
  if (force || !existing) return;
  const pairs: Array<[string, number, number]> = [
    ["scale", next.scale.length, existing.scale.length],
    ["growth", next.growth.length, existing.growth.length],
  ];
  for (const [board, now, before] of pairs) {
    if (before === 0) continue;
    if (now >= before * MIN_RATIO) continue;
    throw new Error(
      `[hydrate-revenue] ${board} 还原出 ${now} 条，比现有文件的 ${before} 条少很多` +
        `（阈值 ${Math.round(MIN_RATIO * 100)}%）。\n` +
        "通常是批次只重算了一部分、或指针指到了别的库。确认无误后加 --force。",
    );
  }
}

function writeAtomic(file: string, payload: HydratedRevenue): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, file);
}

function summarize(payload: HydratedRevenue) {
  return {
    batchId: payload.batchId,
    status: payload.status,
    publishedAt: payload.publishedAt,
    scale: payload.scale.length,
    growth: payload.growth.length,
  };
}

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry");
  const force = process.argv.includes("--force");
  const uploadSnap = process.argv.includes("--upload-snapshot");
  const out = arg("out") ? path.resolve(ROOT, arg("out") as string) : OUT_PATH;

  /* 1) 快照优先：发布后导出一次，之后构建不再碰 revenue_items（省 D1 行读取） */
  if (snapshotEnabled() && d1Configured()) {
    const read = makeReader();
    const batchId = await resolveBatchId(read);
    const buf = await readSnapshot(BOARD, batchId);
    if (buf) {
      const payload = JSON.parse(buf.toString("utf8")) as HydratedRevenue;
      if (!Array.isArray(payload.scale) || payload.scale.length === 0) {
        throw new Error(`快照 ${batchId} 里没有规模榜数据，拒绝用它还原站点数据`);
      }
      assertNotShrunk(payload, readExisting(), force);
      if (!dry) writeAtomic(out, payload);
      console.log(
        `[hydrate-revenue]${dry ? " dry-run" : ""} 快照命中 boards/${BOARD}/${batchId}.json｜` +
          `${payload.scale.length}+${payload.growth.length} 条｜` +
          `${(buf.length / 1024).toFixed(0)}KB → ${path.relative(ROOT, out)}`,
      );
      console.log(JSON.stringify({ ...summarize(payload), source: "snapshot", dry }));
      return;
    }
  }

  /* 2) 没有 D1 通道时：已有文件 → 告警沿用；没有文件 → 硬失败 */
  if (!d1Configured()) {
    const existing = readExisting();
    if (!existing) {
      throw new Error(
        "[hydrate-revenue] 没有 D1 凭据、没有快照，也没有 content/revenue.json。\n" +
          "收入榜会构建成空页，因此直接失败。先 `pnpm wrangler login` 或跑一次 --upload-snapshot。",
      );
    }
    console.warn(
      `[hydrate-revenue] 没有 D1 通道，沿用已有文件（${existing.scale.length}+${existing.growth.length} 条）。` +
        "构建结果可能与线上不一致。",
    );
    console.log(JSON.stringify({ ...summarize(existing), source: "existing", dry }));
    return;
  }

  /* 3) 走 D1：批次信息 1 次 + 每榜 1 次，共 3 个往返 */
  const read = makeReader();
  const batchId = await resolveBatchId(read);

  const batch = await read<BatchRow>(
    "SELECT id, status, stats, created_at, published_at FROM revenue_batches WHERE id = ?",
    [batchId],
  );
  const row = batch.results[0];
  if (!row) throw new Error(`批次 ${batchId} 不存在`);

  let stats: Record<string, unknown> = {};
  try {
    stats = row.stats ? (JSON.parse(row.stats) as Record<string, unknown>) : {};
  } catch {
    console.warn(`::warning::[hydrate-revenue] 批次 ${batchId} 的 stats 不是合法 JSON`);
  }

  const [scale, growth] = await Promise.all([
    readBoard(read, batchId, "scale"),
    readBoard(read, batchId, "growth"),
  ]);

  if (scale.length === 0) {
    throw new Error(`批次 ${batchId} 的规模榜一条都没有，拒绝用它还原榜单文件`);
  }

  const payload: HydratedRevenue = {
    batchId,
    publishedAt: row.published_at,
    status: row.status,
    stats,
    scale,
    growth,
  };

  assertNotShrunk(payload, readExisting(), force);
  if (!dry) writeAtomic(out, payload);

  console.log(
    `[hydrate-revenue]${dry ? " dry-run" : ""} 批次 ${batchId}（${row.status}）｜` +
      `${scale.length}+${growth.length} 条 → ${path.relative(ROOT, out)}`,
  );

  /* 4) 导出快照：发布流程里必做，平时构建不传这个参数 */
  if (uploadSnap) {
    const hit = await writeSnapshot(BOARD, batchId, JSON.stringify(payload), true);
    if (hit) console.log(`[hydrate-revenue] 快照已上传 ${hit.key}（${(hit.bytes / 1024).toFixed(0)}KB）`);
  }

  console.log(
    JSON.stringify({
      ...summarize(payload),
      source: "d1",
      out: path.relative(ROOT, out),
      dry,
    }),
  );
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});