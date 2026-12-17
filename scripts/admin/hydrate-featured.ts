/**
 * 从 D1 还原 `content/featured.json` —— 首页精选的构建期快照。
 *
 * 数据链路（单向，随时可重放）：
 *
 *   后台「首页精选」→ PUT /api/admin/featured → app_config.site.featured
 *        → 本脚本 → content/featured.json → apps/site/src/lib/featured.ts → 首页
 *
 * 三条与其他 hydrate 脚本不同的决定：
 *
 * 1. **失败不炸构建**。精选只是首页陈列，配置读不到时用仓库里的快照继续发版，
 *    总好过整站发不出去。其余榜单 hydrate 失败必须硬失败，是因为它们决定榜单内容。
 * 2. **不删除失效条目**。精选里的 key 若已下榜，本脚本原样保留并打 warning：
 *    后台要靠这份配置把「已下榜」标红提醒人来处理，脚本偷偷删掉等于瞒报。
 * 3. **只有内容变化才落盘**。避免每次构建都改 mtime、产生无意义的 git diff。
 *
 * 用法：
 *   pnpm tsx scripts/admin/hydrate-featured.ts              # 写 content/featured.json
 *   pnpm tsx scripts/admin/hydrate-featured.ts --dry        # 只读不写，打印统计
 *   pnpm tsx scripts/admin/hydrate-featured.ts --out /tmp/featured.json
 */
import fs from "node:fs";
import path from "node:path";
import {
  FEATURED_BOARDS,
  FEATURED_CONFIG_KEY,
  featuredCount,
  normalizeFeaturedConfig,
  type FeaturedConfig,
} from "@horizons/shared";
import { createD1Client, d1Configured, d1Transport } from "./d1-client";
import { raiseAlerts, type AlertInput } from "../lib/alerts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const FEATURED_PATH = path.join(ROOT, "content/featured.json");

interface Args {
  dry: boolean;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { dry: false, out: FEATURED_PATH };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry") args.dry = true;
    else if (a === "--out" && argv[i + 1]) args.out = path.resolve(argv[++i]);
  }
  return args;
}

/** 保持字段顺序稳定，避免无意义的 diff */
function serialize(cfg: FeaturedConfig): string {
  const boards: Record<string, { on: boolean; items: string[] }> = {};
  for (const board of FEATURED_BOARDS) {
    boards[board] = { on: cfg.boards[board].on, items: cfg.boards[board].items };
  }
  return `${JSON.stringify({ version: 1, boards }, null, 2)}\n`;
}

function summarize(cfg: FeaturedConfig): string {
  return FEATURED_BOARDS.map((b) => {
    const rule = cfg.boards[b];
    return `${b}=${rule.on ? rule.items.length : "off"}`;
  }).join(" ");
}

/**
 * 当前线上榜单的主键集合，用于「精选条目已下榜」的提醒。
 * 只做提示，不作为失败条件 —— 下榜是常态（每期重算都会变）。
 */
async function currentKeys(): Promise<Record<string, Set<string>> | null> {
  if (!d1Configured()) return null;
  try {
    const db = createD1Client();
    const version = await db.query<{ val: string }>(
      "SELECT val FROM app_config WHERE key = ?",
      ["config.current_version"],
    );
    const ver = version.results[0]?.val;
    if (!ver) return null;

    const out: Record<string, Set<string>> = {};
    const listed = await db.query<{ board: string; item_key: string }>(
      "SELECT board, item_key FROM board_listed WHERE version = ?",
      [ver],
    );
    for (const row of listed.results) {
      (out[row.board] ??= new Set<string>()).add(row.item_key);
    }

    // 收入榜不在 board_listed：它是独立批次，主键是 domain
    const batch = await db.query<{ val: string }>("SELECT val FROM app_config WHERE key = ?", [
      "revenue.current_batch",
    ]);
    const batchId = batch.results[0]?.val;
    if (batchId) {
      const items = await db.query<{ domain: string }>(
        "SELECT domain FROM revenue_items WHERE batch_id = ? AND board = 'scale'",
        [batchId],
      );
      out.revenue = new Set(items.results.map((r) => r.domain));
    }
    return out;
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  let cfg: FeaturedConfig | null = null;

  if (!d1Configured()) {
    console.warn(
      `::warning::[featured] 没有 D1 通道（transport=${d1Transport() ?? "none"}），` +
        `沿用现有 content/featured.json。首页精选不会更新。`,
    );
  } else {
    try {
      const db = createD1Client();
      const row = await db.query<{ val: string }>("SELECT val FROM app_config WHERE key = ?", [
        FEATURED_CONFIG_KEY,
      ]);
      const raw = row.results[0]?.val;
      if (!raw) {
        // 从未配置过：写默认（全空）→ 首页回落按名次取前 N
        cfg = normalizeFeaturedConfig(null);
        console.warn("[featured] D1 里还没有 site.featured，写入默认空配置（首页回落前 N 名）");
      } else {
        cfg = normalizeFeaturedConfig(JSON.parse(raw));
      }
    } catch (err) {
      console.warn(
        `::warning::[featured] 读取 site.featured 失败（${(err as Error).message}），沿用现有快照`,
      );
    }
  }

  if (!cfg) {
    if (!fs.existsSync(args.out)) {
      console.error(`[featured] 没有 D1 配置，且 ${args.out} 不存在 —— 先提交一份默认快照`);
      process.exitCode = 1;
    }
    console.log("[featured] 未更新");
    return;
  }

  // 下榜提醒：只提示，不删配置
  const featuredAlerts: AlertInput[] = [];
  const keys = await currentKeys();
  if (keys) {
    for (const board of FEATURED_BOARDS) {
      const items = cfg.boards[board].items;
      const live = keys[board];
      if (!live || items.length === 0) continue;
      const missing = items.filter((k) => !live.has(k));
      if (missing.length > 0) {
        console.warn(
          `::warning::[featured] ${board} 有 ${missing.length} 条精选已不在当前榜单（会被首页跳过）：` +
            `${missing.slice(0, 10).join(", ")}${missing.length > 10 ? " …" : ""}`,
        );
        /*
         * 只打 warning 等于没人知道：CI 日志没人翻，首页少一张卡也不会有人发现。
         * 逐条进待办，后台可以「保留」（等它回榜）或「下榜」（从精选里摘掉）。
         */
        featuredAlerts.push(
          ...missing.map((key) => ({
            board: "featured",
            itemKey: key,
            kind: "featured_gone" as const,
            level: "warn" as const,
            title: `${board} 的精选条目已不在当前榜单，首页会跳过它`,
            detail: { reason: `精选 ${board}` },
          })),
        );
      }
    }
  }

  // dry-run 不写告警：它只是「看看会改成什么」，不该在待办里留痕
  if (!args.dry && featuredAlerts.length) {
    const res = await raiseAlerts(featuredAlerts);
    console.log(`[featured] 告警写入 ${res.written} 条，推送 ${res.notified} 条`);
  }

  const next = serialize(cfg);
  const prev = fs.existsSync(args.out) ? fs.readFileSync(args.out, "utf8") : "";

  console.log(`[featured] ${summarize(cfg)}（合计 ${featuredCount(cfg)} 条）`);

  if (args.dry) {
    console.log(`[featured] --dry：不写 ${path.relative(ROOT, args.out)}`);
    return;
  }
  if (next === prev) {
    console.log(`[featured] 无变化，跳过写入 ${path.relative(ROOT, args.out)}`);
    return;
  }

  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, next, "utf8");
  console.log(`[featured] 已写入 ${path.relative(ROOT, args.out)}`);
}

main().catch((err) => {
  // 兜底：精选问题永远不该阻断发版
  console.warn(`::warning::[featured] 未预期错误 ${(err as Error).message}，沿用现有快照`);
});