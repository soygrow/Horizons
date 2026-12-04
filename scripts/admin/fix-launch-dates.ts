/**
 * 按「时间线自洽」重算上线时间，只读库内已有证据，不调任何外部 API。
 *
 * 为什么需要这一步：launchedAt 历史上换过三次口径 —— Product Hunt 的 post
 * createdAt、GitHub 建仓、Wayback 首快照 —— 每个都只是「这个站被我们或爬虫
 * 第一次看见的时间」，不是产品上线时间。最典型的两类错：
 *
 *   1. 首快照晚于真实上线。Wayback 对长尾站点抓取稀疏，openbot.run 8 月就注册、
 *      9 月已有 12 万访问量，首快照却是 10-03，于是页面写着「10 月上线」，
 *      与自家流量图自相矛盾。
 *   2. 采集当天写进来的「首次发现」。2026-11 那批 77 条，日期全落在 PH/HN
 *      抓取批次对应的 08:00 UTC，跟上线毫无关系。
 *
 * 现在的约束来自三条互相独立的事实：
 *   下界 —— 域名注册时间（先有域名才可能有站）
 *   上界 —— 最早有流量的那个月（有访问量说明站点当月在运行）
 *   上界 —— Wayback 首个 200 快照（早于它的 301 只代表域名解析）
 *
 * 用法：
 *   pnpm tsx scripts/admin/fix-launch-dates.ts            # 只修本地缓存文件
 *   pnpm tsx scripts/admin/fix-launch-dates.ts --dry      # 只试算
 *   pnpm tsx scripts/admin/fix-launch-dates.ts --db       # 写回 D1（工作区 + 当前发布版本）
 *
 * 为什么要动 D1：content/aitools.json 不入库，每次构建都由 hydrate-tools.ts
 * 从 D1 还原，只改本地文件会在下一次构建被覆盖回去。
 */
import fs from "node:fs";
import path from "node:path";
import { createD1Client } from "./d1-client";

// 构建链由 apps/site 的 data 脚本调用，cwd 不是仓库根，必须按脚本位置定位
const FILE = path.resolve(import.meta.dirname, "../../content/aitools.json");
const DRY = process.argv.includes("--dry");
const TO_DB = process.argv.includes("--db");

interface TrendPoint {
  date: string;
  total: number;
  collected?: boolean;
}

interface Row {
  domain: string;
  launchedAt?: string;
  launchedAtBasis?: "wayback" | "registered" | "traffic";
  launchedAtEstimated?: boolean;
  /** 展示精度：按月推算出来的值没有具体某天，别伪装成精确日期 */
  launchPrecision?: "day" | "month";
  launchConfidence?: string;
  launchNote?: string;
  trend?: TrendPoint[];
  metrics?: { registeredAt?: string; registeredAtSuspect?: boolean; [k: string]: unknown };
  [k: string]: unknown;
}

/** "2026-09-30" / "2026-09" → "2026-09" */
const monthOf = (d?: string): string | undefined => {
  const m = /^(\d{4})-(\d{2})/.exec(d ?? "");
  return m ? `${m[1]}-${m[2]}` : undefined;
};

/** 某月最后一天，用来判断「这条上线时间是否已经晚于该月」 */
function endOfMonth(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** 最早一个「确实采到且不为 0」的流量月份 */
function firstTrafficMonth(points?: TrendPoint[]): string | undefined {
  const hit = (points ?? []).find((p) => p.collected && p.total > 0);
  return hit ? monthOf(hit.date) : undefined;
}

interface FixResult {
  changed: boolean;
  from?: string;
  to?: string;
  why?: string;
}

/**
 * 单条修正。纯函数，本地文件与 D1 走同一套规则，避免两边算出不同结果。
 */
function fixRow(t: Row): FixResult {
  const firstMonth = firstTrafficMonth(t.trend);
  const reg = t.metrics?.registeredAtSuspect ? undefined : t.metrics?.registeredAt;
  const launchMonth = monthOf(t.launchedAt);

  /*
   * 有流量却「还没上线」：以首个有量的月份为上限。
   *
   * 不写月末那天：raw 数据只有月份粒度，写成 09-30 会让读者以为是 9 月 30 日
   * 上线。存 "2026-09" + launchPrecision=month，展示层输出「2026 年 9 月」。
   */
  if (firstMonth && (!launchMonth || launchMonth > firstMonth)) {
    const from = t.launchedAt;
    t.launchedAt = firstMonth;
    t.launchedAtBasis = "traffic";
    t.launchedAtEstimated = true;
    t.launchPrecision = "month";
    // 原值被判为「晚于实际」，说明它本来就不精确，可信度不能继续挂「高」
    if (t.launchConfidence === "高") t.launchConfidence = "中";
    t.launchNote = `按最早有流量的月份（${firstMonth}）推定：该月已有访问量，站点最晚此时已上线`;
    return { changed: true, from, to: firstMonth, why: "首流量月" };
  }

  /*
   * 早于域名注册：域名的当前持有者晚于这条存档，说明此前那条存档属于
   * 前身站点（停放页、旧项目、转手前的老板）。注册日是当前产品的硬下界，
   * 但「注册当天就上线」没有依据，所以同样只给到月份。
   */
  if (reg && launchMonth && launchMonth < monthOf(reg)!) {
    const from = t.launchedAt;
    const regMonth = monthOf(reg)!;
    t.launchedAt = regMonth;
    t.launchedAtBasis = "registered";
    t.launchedAtEstimated = true;
    t.launchPrecision = "month";
    t.launchNote = `原值（${from.slice(0, 10)}）早于当前域名的注册日 ${reg.slice(0, 10)}，按注册月份修正：产品不可能早于域名注册上线`;
    return { changed: true, from, to: regMonth, why: "域名注册下界" };
  }

  return { changed: false };
}

function report(rows: { name: string; res: FixResult }[]): void {
  const hits = rows.filter((r) => r.res.changed);
  const byWhy = hits.reduce<Record<string, number>>((a, r) => {
    const k = r.res.why ?? "其他";
    a[k] = (a[k] ?? 0) + 1;
    return a;
  }, {});
  console.log(
    `上线时间重算：修正 ${hits.length} 条${Object.entries(byWhy)
      .map(([k, v]) => `，${k} ${v}`)
      .join("")}`,
  );
  for (const h of hits.slice(0, 12)) {
    console.log(`  ${h.name}：${h.res.from ?? "空"} → ${h.res.to}（${h.res.why}）`);
  }
  if (hits.length > 12) console.log(`  …另有 ${hits.length - 12} 条`);
}

async function runFile(): Promise<void> {
  const all = JSON.parse(fs.readFileSync(FILE, "utf8")) as Row[];
  const rows = all.map((t) => ({ name: t.domain, res: fixRow(t) }));
  report(rows);
  if (DRY) {
    console.log("\n（dry：未写回）");
    return;
  }
  fs.writeFileSync(FILE, `${JSON.stringify(all, null, 2)}\n`);
  console.log(`\n写回 ${FILE}`);
}

/**
 * 写回 D1。
 *
 * 三张表都要改：
 *   board_item_details    工作区，下次发布会以它为准重建
 *   board_listed_details  当前线上版本，工具榜构建直接从这里还原
 *   board_listed.card     发布快照，收入榜详情直接读它
 * 只改前两张，收入榜就会长期停在发布那天的旧值上（工具榜写 9 月、
 * 收入榜写 10 月），这也是两处口径看起来不统一的真正来源。
 */
async function runDb(): Promise<void> {
  const client = createD1Client();
  const ver = (
    await client.query<{ val: string }>(
      "SELECT val FROM app_config WHERE key = 'config.current_version'",
      [],
    )
  ).results[0]?.val;
  if (!ver) throw new Error("库里没有 config.current_version，无法确定当前发布版本");

  const PAGES = 20;
  const hits: { name: string; res: FixResult }[] = [];
  let updated = 0;

  /**
   * 三张表都要跑。
   *
   * board_listed_details 是当前线上版本，工具榜构建（hydrate-tools）直接读它；
   * board_item_details 是工作区，发布时会以它为准重建；board_listed.card 是
   * 发布时的快照副本，收入榜详情直接读它 —— 漏掉它，收入榜就会一直显示发布
   * 那天的旧值，和工具榜对不上。
   * 分页读：单条 detail 10~40KB，一次拉满会撞 D1 的返回体积上限。
   */
  const targets: {
    table: string;
    col: "detail" | "card";
    where: string;
    params: unknown[];
    keyWhere: string;
    keyParams: (key: string) => unknown[];
  }[] = [
    {
      table: "board_listed_details",
      col: "detail",
      where: "board = 'tools' AND version = ?",
      params: [ver],
      keyWhere: "board = 'tools' AND version = ? AND item_key = ?",
      keyParams: (k) => [ver, k],
    },
    {
      table: "board_item_details",
      col: "detail",
      where: "board = 'tools'",
      params: [],
      keyWhere: "board = 'tools' AND item_key = ?",
      keyParams: (k) => [k],
    },
    {
      table: "board_listed",
      col: "card",
      where: "board = 'tools' AND version = ?",
      params: [ver],
      keyWhere: "board = 'tools' AND version = ? AND item_key = ?",
      keyParams: (k) => [ver, k],
    },
  ];

  /* 网络抖动时只想补跑某一层：--only=board_listed 之类 */
  const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
  const scoped = only ? targets.filter((t) => t.table === only) : targets;

  for (const target of scoped) {
    let scopeChanged = 0;
    for (let offset = 0; ; offset += PAGES) {
      const batch = await client.query<Record<string, string>>(
        `SELECT item_key, ${target.col} AS payload FROM ${target.table} WHERE ${target.where} ORDER BY item_key LIMIT ? OFFSET ?`,
        [...target.params, PAGES, offset],
      );
      if (!batch.results.length) break;

      for (const row of batch.results) {
        if (!row.payload) continue;
        let t: Row;
        try {
          t = JSON.parse(row.payload) as Row;
        } catch {
          continue;
        }
        const res = fixRow(t);
        if (!res.changed) continue;
        hits.push({ name: row.item_key, res });
        scopeChanged++;
        if (DRY) continue;

        const text = JSON.stringify(t);
        await client.query(`UPDATE ${target.table} SET ${target.col} = ? WHERE ${target.keyWhere}`, [
          text,
          ...target.keyParams(row.item_key),
        ]);
        updated++;
      }
    }
    console.log(`${target.table}：修正 ${scopeChanged} 条`);
  }

  console.log(`版本 ${ver}`);
  report(hits);
  console.log(DRY ? "\n（dry：未写回）" : `\n已写回 D1：${updated} 条`);
}

async function main(): Promise<void> {
  if (TO_DB) await runDb();
  else await runFile();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});