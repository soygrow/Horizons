/**
 * 人工批量「下榜 / 拉黑」工具站，直接写线上 D1（不经过后台页面）。
 *
 * 为什么需要它：后台一次只能勾一页（100 条），而人工清理榜单常常是「全部
 * 审一遍、一次性决定几十个域名」。页面点几十次既慢又容易漏，脚本可以把
 * 整轮决定写成一行命令，落库方式与后台完全一致。
 *
 * 语义与后台一致（见 apps/api/src/lib/tool-exclusions.ts）：
 *   --delist     只从线上榜单移除；采集侧不拦，以后可能重新收录
 *   --blacklist  明确不是 AI 工具站；采集直接跳过，永不发布
 *   --release    从名单里删掉（释放）。黑名单两侧都拦（采集不采、发布不发），
 *                想恢复必须先释放；下榜只是「这一版不要」，重新采集后照常能发
 *
 * 三件事缺一不可，少一件就会出现「后台点了、线上没动」：
 *   1. 写 tool_exclusions —— 跨版本的长期决定，发布/采集都读它
 *   2. 删 board_items 里的队列行 —— 否则它还在后台待审列表里
 *   3. 派发 publish-tools（kind=refresh）—— 由发布脚本生成「少了这些条」
 *      的新版本并触发站点构建，约 20 分钟后线上才真正消失
 *
 * 注意：不删 board_listed。那是版本快照，删了下次发布从 D1 基线重建
 * 又会原样写回来，等于白删。
 *
 * 用法：
 *   pnpm exec tsx scripts/admin/apply-exclusions.ts \
 *     --delist=a.com,b.com --blacklist=c.com --note="零流量待观察"
 *   # 只看会动哪些行，不写库、不派发
 *   pnpm exec tsx scripts/admin/apply-exclusions.ts --delist=a.com --dry
 *   # 写库但不派发重建（下次任意一次发布同样会排除）
 *   pnpm exec tsx scripts/admin/apply-exclusions.ts --blacklist=a.com --no-dispatch
 *   # 释放：从名单删除，之后重新采集的条目才能发布（单独执行）
 *   pnpm exec tsx scripts/admin/apply-exclusions.ts --release=a.com
 */
import { execFileSync } from "node:child_process";
import "../fetch/config"; // 副作用导入：加载 .env.local（GITHUB_TOKEN）
import { createD1Client } from "./d1-client";

const BOARD = "tools";
const PUBLISH_WORKFLOW = "publish-tools.yml";

type Kind = "delisted" | "blacklisted";

interface Snapshot {
  itemKey: string;
  name: string;
  url: string;
  description: string | null;
  monthlyVisits: number | null;
  snapshotMonth: string | null;
  listed: boolean;
}

const args = process.argv.slice(2);

function argValue(name: string): string {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return "";
  const eq = hit.indexOf("=");
  return eq >= 0 ? hit.slice(eq + 1) : "";
}

function hasFlag(name: string): boolean {
  return args.includes(`--${name}`);
}

/** 域名归一：去协议、去尾斜杠、转小写。名单和 board_* 的主键都按这个口径比对 */
function normalizeDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
}

function splitList(value: string): string[] {
  return value.split(",").map(normalizeDomain).filter(Boolean);
}

const DRY = hasFlag("dry");
const NO_DISPATCH = hasFlag("no-dispatch");
const NOTE = argValue("note").trim() || null;

const delist = splitList(argValue("delist"));
const blacklist = splitList(argValue("blacklist"));
/** 释放：把域名从名单里删掉，之后重新采集的条目才能正常发布 */
const release = splitList(argValue("release"));

if (delist.length === 0 && blacklist.length === 0 && release.length === 0) {
  console.error(
    "用法：--delist=a.com,b.com  --blacklist=c.com  --release=d.com" +
      " [--note=说明] [--dry] [--no-dispatch]",
  );
  process.exit(1);
}

const overlap = delist.filter((d) => blacklist.includes(d));
if (overlap.length > 0) {
  console.error(`同一个域名不能既下榜又拉黑：${overlap.join("、")}`);
  process.exit(1);
}

if (release.length > 0 && (delist.length > 0 || blacklist.length > 0)) {
  console.error("--release 要单独执行：先释放，再决定是否重新下榜/拉黑");
  process.exit(1);
}

/* ------------------------------ 读线上快照 ------------------------------ */

async function loadSnapshots(
  client: ReturnType<typeof createD1Client>,
  keys: string[],
) {
  const out = new Map<string, Snapshot>();
  if (keys.length === 0) return out;

  const ver = await client.query<{ val: string }>(
    "SELECT val FROM app_config WHERE key = 'config.current_version'",
  );
  const version = ver.results[0]?.val;
  if (!version)
    throw new Error("读不到 config.current_version，无法确定当前线上版本");

  const marks = keys.map(() => "?").join(",");
  const listed = await client.query<{
    item_key: string;
    name: string | null;
    url: string | null;
    description: string | null;
    visits: number | null;
    snap: string | null;
  }>(
    `SELECT item_key, name, url, description,
            json_extract(card, '$.trafficMetrics.monthlyVisits') AS visits,
            json_extract(card, '$.trafficMetrics.snapshotMonth') AS snap
       FROM board_listed
      WHERE version = ? AND board = ? AND item_key IN (${marks})`,
    [version, BOARD, ...keys],
  );

  for (const r of listed.results) {
    const key = r.item_key.toLowerCase();
    out.set(key, {
      itemKey: key,
      name: r.name || key,
      url: r.url || `https://${key}`,
      description: r.description,
      monthlyVisits: r.visits,
      snapshotMonth: r.snap,
      listed: true,
    });
  }

  // 不在线上（只在候选池、或已彻底消失）的补一条占位快照：名单仍要落库，
  // 否则采集侧下次又会把它捞回来。
  const queue = await client.query<{
    item_key: string;
    name: string | null;
    url: string | null;
    description: string | null;
    visits: number | null;
    snap: string | null;
  }>(
    `SELECT item_key, name, url,
            json_extract(card, '$.description') AS description,
            json_extract(card, '$.trafficMetrics.monthlyVisits') AS visits,
            json_extract(card, '$.trafficMetrics.snapshotMonth') AS snap
       FROM board_items
      WHERE board = ? AND item_key IN (${marks})`,
    [BOARD, ...keys],
  );
  for (const r of queue.results) {
    const key = r.item_key.toLowerCase();
    if (out.has(key)) continue;
    out.set(key, {
      itemKey: key,
      name: r.name || key,
      url: r.url || `https://${key}`,
      description: r.description,
      monthlyVisits: r.visits,
      snapshotMonth: r.snap,
      listed: false,
    });
  }

  /*
   * 最后一档回落：名单里已经有的旧行。
   *
   * 「先下榜、过一阵再改成拉黑」是很正常的操作顺序，而这时候它已经不在
   * 榜单也不在候选池里了。没有这一档，UPSERT 会把原本的名称/简介/流量
   * 覆盖成域名占位符 —— 名单页从此显示「thordata.com」而不是「Thordata」。
   */
  const existing = await client.query<{
    item_key: string;
    name: string | null;
    url: string | null;
    description: string | null;
    visits: number | null;
    snap: string | null;
  }>(
    `SELECT item_key, name, url, description,
            monthly_visits AS visits, snapshot_month AS snap
       FROM tool_exclusions
      WHERE board = ? AND item_key IN (${marks})`,
    [BOARD, ...keys],
  );
  for (const r of existing.results) {
    const key = r.item_key.toLowerCase();
    if (out.has(key)) continue;
    out.set(key, {
      itemKey: key,
      name: r.name || key,
      url: r.url || `https://${key}`,
      description: r.description,
      monthlyVisits: r.visits,
      snapshotMonth: r.snap,
      listed: false,
    });
  }

  return out;
}

/* -------------------------------- 写名单 -------------------------------- */

const UPSERT = `INSERT INTO tool_exclusions
    (board, item_key, kind, name, url, description, monthly_visits, snapshot_month, note, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(board, item_key) DO UPDATE SET
    kind = excluded.kind,
    name = excluded.name,
    url = excluded.url,
    description = excluded.description,
    monthly_visits = excluded.monthly_visits,
    snapshot_month = excluded.snapshot_month,
    note = excluded.note,
    created_at = excluded.created_at`;

async function main(): Promise<void> {
  const client = createD1Client();
  const now = Date.now();

  /*
   * 释放：只删名单行，不重新采集、不发布。
   *
   * 黑名单是真封禁：采集侧直接跳过（省探活/翻译/流量钱），发布侧也不放行，
   * 名字留在表里就永远回不来 —— 想恢复只能先删这一行。
   * 下榜只是「这一版不要」，人工重新采集后照常能发布，不删也行；这里对两种
   * kind 都生效，用来彻底清掉名单记录。
   */
  if (release.length > 0) {
    const hit = await client.query<{ item_key: string }>(
      `SELECT item_key FROM tool_exclusions WHERE board = ? AND item_key IN (${release.map(() => "?").join(",")})`,
      [BOARD, ...release],
    );
    const found = new Set(hit.results.map((r) => r.item_key.toLowerCase()));
    const absent = release.filter((k) => !found.has(k));
    console.log(
      `[excl] 释放 ${found.size} 个${absent.length ? `（${absent.length} 个本来就不在名单里：${absent.join("、")}）` : ""}`,
    );

    if (DRY) {
      console.log("[excl] --dry：未写库");
      return;
    }
    if (found.size === 0) return;

    const del = await client.query(
      `DELETE FROM tool_exclusions WHERE board = ? AND item_key IN (${[...found].map(() => "?").join(",")})`,
      [BOARD, ...found],
    );
    console.log(
      `[excl] 已从名单删除 ${del.changes} 条：重新采集即可正常走富化与发布`,
    );
    return;
  }

  const delistedKeys = delist;
  const blacklistedKeys = blacklist;
  const allKeys = [...delistedKeys, ...blacklistedKeys];
  const snaps = await loadSnapshots(client, allKeys);

  const missing = allKeys.filter((k) => !snaps.has(k));
  const rows = allKeys.map((k) => {
    const s = snaps.get(k);
    const kind: Kind = blacklistedKeys.includes(k) ? "blacklisted" : "delisted";
    return {
      kind,
      itemKey: k,
      name: s?.name ?? k,
      url: s?.url ?? `https://${k}`,
      description: s?.description ?? null,
      monthlyVisits: s?.monthlyVisits ?? null,
      snapshotMonth: s?.snapshotMonth ?? null,
      listed: s?.listed ?? false,
    };
  });

  const onList = rows.filter((r) => r.listed).length;
  console.log(
    `[excl] 下榜 ${delistedKeys.length} 个 / 拉黑 ${blacklistedKeys.length} 个，` +
      `其中 ${onList} 个当前在线上${missing.length ? `；${missing.length} 个查不到快照（仍会写入名单）` : ""}`,
  );
  for (const r of rows) {
    console.log(
      `  ${r.kind === "blacklisted" ? "拉黑" : "下榜"}  ${r.itemKey}  ${r.listed ? "线上" : "不在线上"}` +
        `  ${r.name}`,
    );
  }

  if (DRY) {
    console.log("[excl] --dry：未写库，也未派发重建");
    return;
  }

  // 1. 写名单（覆盖写：同一域名先下榜再拉黑时，快照与时间按最后一次算）
  await client.batch(
    rows.map((r) => ({
      sql: UPSERT,
      params: [
        BOARD,
        r.itemKey,
        r.kind,
        r.name,
        r.url,
        r.description,
        r.monthlyVisits,
        r.snapshotMonth,
        NOTE,
        now,
      ] as const,
    })),
  );
  console.log(`[excl] 已写入 tool_exclusions ${rows.length} 条`);

  // 2. 清队列：拉黑/下榜之后它们不该再出现在后台待审列表
  const cleared = await client.query(
    `DELETE FROM board_items WHERE board = ? AND item_key IN (${allKeys.map(() => "?").join(",")})`,
    [BOARD, ...allKeys],
  );
  console.log(`[excl] 已从后台队列移除 ${cleared.changes} 条`);

  // 3. 派发重建，否则线上要等下一次别的发布才动
  if (NO_DISPATCH) {
    console.log(
      "[excl] --no-dispatch：跳过重建派发，下次任意一次发布同样会排除这些域名",
    );
    return;
  }

  const runUrl = await dispatchPublish();
  if (runUrl) {
    console.log(
      `[excl] 已派发 publish-tools（kind=refresh），约 20 分钟后线上消失：${runUrl}`,
    );
  }

  /*
   * 收入榜是独立批次（0028），下榜只改 board_listed，不会回头清
   * revenue_items。不提醒的话，被拉黑的站会一直挂在收入榜上 ——
   * 2026-12-06 实测：工具榜清完，收入榜 525 条里 174 个站早已下榜。
   *
   * 现在发布侧有护栏（stale 批次发不出去），但护栏只报错不给下一步，
   * 在这里直接把两条命令写出来更省事。
   */
  console.log(
    "[excl] 提示：收入榜不会自动同步本次下榜。若受影响，重算并发布：\n" +
      "        pnpm exec tsx scripts/admin/revenue-recompute.ts --refresh\n" +
      "        pnpm exec tsx scripts/admin/revenue-publish.ts",
  );
}

/* ------------------------------ 派发重建 ------------------------------ */

function repoSlug(): string | null {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf-8",
    }).trim();
    const m = remote.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

async function dispatchPublish(): Promise<string | null> {
  const token = process.env.GITHUB_TOKEN?.trim();
  const repo = repoSlug();
  if (!token || !repo) {
    console.warn(
      "[excl] 缺少 GITHUB_TOKEN 或仓库名，跳过重建派发（下次发布同样会排除）",
    );
    return null;
  }

  const res = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${PUBLISH_WORKFLOW}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "horizons-admin-script",
      },
      body: JSON.stringify({
        ref: "main",
        inputs: {
          note: "人工批量下榜/拉黑（apply-exclusions）",
          domains: "",
          drops: "0",
          kind: "refresh",
          patch: "1",
          /*
           * 拉黑/下榜本身就会让榜单变小。不传这个，增量发布会把被排除的
           * 条目误判成「本次只发了部分数据」，整次发布直接中止 ——
           * 表现是 D1 里 tool_exclusions 写进去了，线上却一条没动。
           */
          allow_shrink: "1",
          job_id: crypto.randomUUID(),
        },
      }),
    },
  );

  if (!res.ok) {
    const body = await res.text();
    throw new Error(
      `派发 publish-tools 失败（HTTP ${res.status}）：${body.slice(0, 300)}\n` +
        `名单已写入，不影响正确性；可到 GitHub Actions 手动 Run workflow（kind=refresh, patch=1）。`,
    );
  }
  return `https://github.com/${repo}/actions/workflows/${PUBLISH_WORKFLOW}`;
}

main().catch((e) => {
  console.error(`[excl] 失败：${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
