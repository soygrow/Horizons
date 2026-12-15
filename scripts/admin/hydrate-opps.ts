/**
 * 从 D1 还原 `content/opportunities.json` —— 构建链路的第一步。
 *
 * 和 hydrate-tools / hydrate-trends 同一套：榜单唯一真源是 D1 的当前版本
 * （`board_listed` 名次 + `board_listed_details` 完整对象），仓库里的
 * `content/opportunities.json` 不再入库（.gitignore），只作为构建缓存存在。
 *
 * 为什么改成和别的榜一样：
 *   原来这份文件是「唯一真源」，构建期直接读它，于是线上内容取决于仓库里那次
 *   commit 的快照 —— 后台点了发布、D1 已经写进去了，只要 CI 提交那步失败，
 *   站点就还挂着上一期。六个榜用两套真源，排查时永远要先问「你看的是哪一份」。
 *
 * 三个字段不是榜单数据，留在脚本里而不是库里：
 *   - `version`：内容版本号（2.0），人工维护的策展约定；
 *   - `policyDoc`：指向仓库里的原则文档，站点只渲染这个路径；
 *   - `note`：给编辑看的说明，构建产物里不出现。
 *   它们跟「这一期有哪些机会」无关，跟着榜单版本走反而会被发布流程覆盖。
 *
 * 三种失败一律硬失败（构建不能悄悄用旧数据）：
 *   1. 没有 D1 通道且没有缓存；
 *   2. 当前版本一条都没有；
 *   3. 有条目缺 detail（详情页会缺页）。
 *
 * 用法：
 *   pnpm tsx scripts/admin/hydrate-opps.ts                  # 写 content/opportunities.json
 *   pnpm tsx scripts/admin/hydrate-opps.ts --dry            # 只读不写，打印统计
 *   pnpm tsx scripts/admin/hydrate-opps.ts --from 2026-12-04T15:57:38
 *   pnpm tsx scripts/admin/hydrate-opps.ts --out /tmp/opps.json
 *   pnpm tsx scripts/admin/hydrate-opps.ts --force          # 允许条数明显下降
 *   pnpm tsx scripts/admin/hydrate-opps.ts --no-snapshot    # 强制走 D1
 *   pnpm tsx scripts/admin/hydrate-opps.ts --upload-snapshot
 */
import fs from "node:fs";
import path from "node:path";
import { createD1Client, d1Configured } from "./d1-client";
import { currentBoardVersion, readSnapshot, snapshotEnabled, writeSnapshot } from "./snapshot";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OPPS_PATH = path.join(ROOT, "content/opportunities.json");
const BOARD = "opps";

/** 条数安全阀：新数据比现有缓存少这么多就拒绝覆盖（批次撤回/库迁移的手滑保护） */
const MIN_RATIO = 0.9;

/** 非榜单数据的三元数据，理由见文件头 */
const META = {
  version: "2.0",
  policyDoc: "docs/opportunity/README.md",
  note: "机会榜唯一真源是 D1。证据必须引用四个榜单的真实主键，构建期逐个回查，找不到即中断构建。",
} as const;

export interface OpportunityRecord {
  slug: string;
  batch: string;
  title: string;
  scores: Record<string, number>;
  [key: string]: unknown;
}

export interface OpportunityFile {
  version: string;
  updatedAt: string;
  policyDoc: string;
  note: string;
  opportunities: OpportunityRecord[];
}

export interface HydrateOppsResult {
  version: string;
  opportunities: OpportunityRecord[];
  /** 缺 detail 的 slug（非空时调用方应视为失败） */
  missing: string[];
}

interface ListedRow {
  item_key: string;
  rank: number;
  batch: string | null;
  detail: string | null;
}

/**
 * 读取指定版本（默认当前生效版本）的完整机会列表。
 *
 * 不写盘、不做条数校验，纯读 —— 发布脚本也要用它把「库里已有的历史批次」
 * 取回来合并，不能只有构建链路能用。
 */
export async function readListedOpps(version?: string): Promise<HydrateOppsResult> {
  const client = createD1Client();

  /* 本机 wrangler 通道偶发网络抖动，只读查询重试几次，避免一次抖动让构建失败 */
  const read = async <T>(sql: string, params: readonly unknown[]): Promise<{ results: T[] }> => {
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

  let ver = version;
  if (!ver) {
    const cur = await read<{ val: string }>(
      "SELECT val FROM app_config WHERE key = 'config.current_version'",
      [],
    );
    ver = cur.results[0]?.val;
  }

  if (!ver) {
    throw new Error("库里没有 config.current_version，说明这个库还没发布过榜单");
  }

  const countRow = await read<{ n: number }>(
    "SELECT COUNT(*) AS n FROM board_listed WHERE version = ? AND board = ?",
    [ver, BOARD],
  );
  const total = countRow.results[0]?.n ?? 0;
  if (total === 0) {
    throw new Error(`版本 ${ver} 里没有 opps 榜数据，拒绝用它还原榜单文件`);
  }

  /* 排序：批次升序（历史→最新），批内按 rank —— 与文件原来的书写顺序一致 */
  const page = await read<ListedRow>(
    `SELECT l.item_key, l.rank, l.batch, d.detail
       FROM board_listed l
       LEFT JOIN board_listed_details d
         ON d.version = l.version AND d.board = l.board AND d.item_key = l.item_key
       WHERE l.version = ? AND l.board = ?
       ORDER BY l.batch, l.rank, l.item_key`,
    [ver, BOARD],
  );

  const opportunities: OpportunityRecord[] = [];
  const missing: string[] = [];

  for (const row of page.results) {
    if (!row.detail) {
      missing.push(row.item_key);
      continue;
    }
    const parsed = JSON.parse(row.detail) as { data?: OpportunityRecord } | OpportunityRecord;
    /* 发布时写的是 { data, derived }，老版本可能直接写对象 */
    const opp = ("data" in parsed && parsed.data ? parsed.data : parsed) as OpportunityRecord;

    /*
     * slug 必须与 item_key 一致：详情页路由是 /opportunity/<slug>，
     * 证据回查也按它匹配。以库里的 key 为准并告警，不让错数据静默上线。
     */
    if (opp.slug !== row.item_key) {
      console.warn(
        `::warning::[hydrate] ${row.item_key} 的 detail.slug=${opp.slug ?? "(空)"}，已按库里的 key 纠正`,
      );
      opp.slug = row.item_key;
    }
    // batch 以列为准：老数据里 card.batch 可能是空值
    if (row.batch) opp.batch = row.batch;

    opportunities.push(opp);
  }

  if (opportunities.length !== total - missing.length) {
    throw new Error(`读到的条数与计数不一致：${opportunities.length} ≠ ${total} - ${missing.length}`);
  }

  return { version: ver, opportunities, missing };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function readExisting(): OpportunityRecord[] | null {
  try {
    const raw = JSON.parse(fs.readFileSync(OPPS_PATH, "utf-8")) as
      | OpportunityFile
      | OpportunityRecord[];
    if (Array.isArray(raw)) return raw;
    return Array.isArray(raw.opportunities) ? raw.opportunities : null;
  } catch {
    return null;
  }
}

/** 条数骤降保护：构建宁可失败，也不要把线上榜换成残缺版 */
function assertNotShrunk(count: number, force: boolean, existing: OpportunityRecord[] | null): void {
  if (force || !existing?.length) return;
  if (count >= existing.length * MIN_RATIO) return;
  throw new Error(
    `还原出 ${count} 条，比现有缓存的 ${existing.length} 条少很多`
      + `（阈值 ${Math.round(MIN_RATIO * 100)}%）。\n`
      + "常见原因：这一版只发布了部分批次，或库里被回滚到了更早的版本。\n"
      + "确认无误后加 --force 强制覆盖。",
  );
}

/** 原子写：写临时文件再 rename，构建中途失败也不会留下半截 JSON */
function writeAtomic(file: string, payload: OpportunityFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, file);
}

function buildPayload(version: string, opportunities: OpportunityRecord[]): OpportunityFile {
  return {
    ...META,
    // 版本号是 UTC 秒级，补成 ISO 便于站点展示「数据截止」
    updatedAt: `${version.replace(" ", "T")}Z`,
    opportunities,
  };
}

/**
 * 只做一件事：把 D1 当前版本写成缓存文件。
 *
 * 给发布脚本用 —— CI 上 checkout 出来的仓库里没有这份文件（.gitignore 排除了），
 * 而发布新批次要先合并历史批次，不能因为「文件不存在」就失败。
 */
export async function hydrateOppsToFile(out: string = OPPS_PATH): Promise<number> {
  const { version, opportunities, missing } = await readListedOpps();
  if (missing.length > 0) {
    throw new Error(
      `版本 ${version} 里有 ${missing.length} 条缺 detail：${missing.slice(0, 12).join("、")}`,
    );
  }
  writeAtomic(out, buildPayload(version, opportunities));
  return opportunities.length;
}

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry");
  const force = process.argv.includes("--force");
  const uploadSnap = process.argv.includes("--upload-snapshot");
  const out = arg("out") ? path.resolve(ROOT, arg("out") as string) : OPPS_PATH;

  /* 快照优先：发布后导出一次，之后构建不再碰 board_listed_details */
  if (snapshotEnabled() && d1Configured()) {
    const ver = arg("from") ?? (await currentBoardVersion());
    const buf = ver ? await readSnapshot(BOARD, ver) : null;
    if (buf) {
      const payload = JSON.parse(buf.toString("utf8")) as OpportunityFile;
      const opportunities = Array.isArray(payload.opportunities) ? payload.opportunities : [];
      if (opportunities.length === 0) {
        throw new Error(`快照 ${ver} 里没有机会条目，拒绝用它还原站点数据`);
      }
      assertNotShrunk(opportunities.length, force, readExisting());
      const full = { ...payload, ...META, opportunities };
      if (!dry) writeAtomic(out, full);
      console.log(
        `[hydrate]${dry ? " dry-run" : ""} 快照命中 boards/${BOARD}/${ver}.json｜${opportunities.length} 条`
          + `｜${(buf.length / 1024).toFixed(0)}KB → ${path.relative(ROOT, out)}`,
      );
      console.log(
        JSON.stringify({
          version: ver,
          count: opportunities.length,
          bytes: buf.length,
          source: "snapshot",
          out: path.relative(ROOT, out),
          dry,
        }),
      );
      return;
    }
  }

  /*
   * 没有 D1 通道时：
   *   - 已有可用缓存 → 告警后沿用（本地 astro dev / 没登录 wrangler 的场景）；
   *   - 没有缓存 → 硬失败，因为构建出来会是一条都没有的空榜。
   */
  if (!d1Configured()) {
    const existing = readExisting();
    if (existing?.length) {
      console.log(`[hydrate] 无 D1 通道（CLOUDFLARE_API_TOKEN 或 wrangler 登录态），沿用现有缓存 ${existing.length} 条`);
      return;
    }
    throw new Error(
      "无法还原机会榜：既没有 D1 凭据，本地也没有 content/opportunities.json。\n"
        + "配置 CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID，或执行 `pnpm wrangler login`。",
    );
  }

  const { version, opportunities, missing } = await readListedOpps(arg("from"));

  if (missing.length > 0) {
    throw new Error(
      `版本 ${version} 里有 ${missing.length} 条缺 detail，详情页会缺页：`
        + `${missing.slice(0, 12).join("、")}${missing.length > 12 ? " …" : ""}\n`
        + "先重新发布这些条目（发布时会补写 detail），或确认快照是否完整。",
    );
  }

  assertNotShrunk(opportunities.length, force, readExisting());

  const payload = buildPayload(version, opportunities);
  const bytes = Buffer.byteLength(JSON.stringify(payload, null, 2));
  if (!dry) writeAtomic(out, payload);

  if (uploadSnap && !dry) {
    const hit = await writeSnapshot(BOARD, version, `${JSON.stringify(payload, null, 2)}\n`, true);
    if (hit) console.log(`[snapshot] ${hit.key}｜${(hit.bytes / 1024).toFixed(0)}KB`);
  }

  console.log(
    `[hydrate]${dry ? " dry-run" : ""} 版本 ${version}｜${opportunities.length} 条`
      + `｜${(bytes / 1024).toFixed(1)}KB → ${path.relative(ROOT, out)}`,
  );
  console.log(
    JSON.stringify({
      version,
      count: opportunities.length,
      bytes,
      source: "d1",
      out: path.relative(ROOT, out),
      dry,
    }),
  );
}

/* 被其他脚本 import 时不能触发落盘 */
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((e: unknown) => {
    console.error("[hydrate] 失败：", e);
    process.exitCode = 1;
  });
}