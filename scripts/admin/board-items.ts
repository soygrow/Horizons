/**
 * 候选池（工作区）的 D1 读写 —— Node 侧，供采集 / 富化 / 发布脚本使用。
 *
 * 这里就是候选池的唯一存储：采集写、后台读、富化改、发布读，全部围绕
 * board_items。不再落 content/tools-staging.json —— 仓库文件既是并发写入的
 * 冲突源，也让「后台看到的」和「文件里的」有机会不一致。
 *
 * 写入失败不静默：调用方（fetch-staging）必须检查返回值，
 * 否则就是「采集成功但后台什么都没有」。
 */
import { createD1Client, d1Configured, type D1Client } from "./d1-client";

/**
 * 与 board_items.status 保持一致。
 *
 *   candidate      待审（采集刚写完）
 *   approved       已确认收录，等富化
 *   enriching      富化中（派发时写入，期间不能重复选、不能被发布带走）
 *   enriched       富化成功，可发榜
 *   enrich_failed  富化失败（脚本报错 / 超过 ENRICH_TIMEOUT_MS 没回）
 *   publishing     发布中（后台派发时写入，脚本照常认它）
 *   publish_failed 发布失败（日志里能看到原因，后台可重新选中再发）
 *   published      已上线，等人工在后台点「处理完成」
 *   rejected       已拒绝
 */
export type ItemStatus =
  | "candidate"
  | "approved"
  | "enriching"
  | "enriched"
  | "enrich_failed"
  | "publishing"
  | "publish_failed"
  | "published"
  | "rejected"
  | "discarded";

/**
 * 条目来源：新增 or 线上更新。
 *
 * 两个后台 tab 的数据在库里就要分开 —— 否则在「线上榜单」点发布，
 * 会把「数据抓取」里还没审核的新条目一起发上线。
 *
 *   new     采集到的新工具 → 发布时追加进榜单
 *   refresh 线上已有条目的重采结果 → 发布时覆盖同域名条目
 */
export type ItemKind = "new" | "refresh";

/**
 * 富化超时：单条超过 60 分钟还停在 enriching 就判失败。
 *
 * 富化是逐条起子进程，正常一条几分钟，但整批是「并发 3、预算 45 分钟」，
 * 排在后面的条目光排队就十分钟以上 —— 阈值太短会把「还在跑」的条目判死
 * （后台显示「富化失败」，脚本却正在富化它）。必须覆盖排队 + 预算。
 *
 * 超过这个时长要么 workflow 被取消、要么子进程挂死 —— 没有这个出口，
 * 条目会永远卡在「富化中」，既不能被再次选择，也不会进发布队列。
 */
export const ENRICH_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * 把卡住的「富化中」标记为失败。
 *
 * 只按 updated_at 判断：进入 enriching 时写入的就是这个时间，
 * 富化成功会立刻覆盖成 enriched，所以不会被误判。
 */
export async function expireStaleEnriching(
  board: string,
  log: (msg: string) => void = (m) => console.log(m),
): Promise<number> {
  const client = openClient();
  if (!client) return 0;
  const now = Date.now();
  try {
    const res = await client.query(
      "UPDATE board_items SET status='enrich_failed', updated_at=? " +
        "WHERE board=? AND status='enriching' AND updated_at < ?",
      [now, board, now - ENRICH_TIMEOUT_MS],
    );
    if (res.changes > 0) {
      log(`[items] ${res.changes} 条富化超时（> ${ENRICH_TIMEOUT_MS / 60000} 分钟），已标记为失败`);
    }
    return res.changes;
  } catch (e) {
    log(
      `::warning::[items] 富化超时判定失败：${
        e instanceof Error ? e.message.slice(0, 160) : String(e)
      }`,
    );
    return 0;
  }
}

export interface BoardItemInput {
  /** domain / owner-repo / slug / model-id */
  itemKey: string;
  name: string;
  url?: string | null;
  cats?: readonly string[] | null;
  status?: ItemStatus;
  /** 条目来源；缺省 new（采集写入的都是新条目） */
  kind?: ItemKind;
  /** 采集期判定，约 200B */
  judge?: unknown;
  /** 完整条目，后台读出来原样还原 */
  card?: unknown;
  /**
   * 来源渠道（0033 的 board_items.source）。
   *
   * trustmrr / iml / aiidelist / manual；不传就是 NULL（老渠道）。
   * 只用于后台展示与筛选，不参与任何判定。
   */
  source?: string | null;
}

/**
 * D1 单条语句最多 100 个绑定参数。
 * 0033 起每行 12 个（多了 source），→ 每批 8 行 = 96 个，卡在上限内。
 */
const PARAMS_PER_ROW = 12;
const ROWS_PER_STATEMENT = Math.floor(99 / PARAMS_PER_ROW);

/**
 * `IN (...)` 批量更新的每批条数。
 *
 * 上限是同一个 100，但这里的 SQL 除了 N 个 key，还要额外传 `now`、`board`
 * 两个参数 —— 原来写死 100 条一批，实际绑定 102 个参数，**整批被 D1 拒掉**。
 * 而 catch 里只 console.warn，于是 12-15 那次发布出现：
 *   日志「152 条已标记发布成功」，库里只有 52 条 published（第二批凑巧是 52 条），
 *   前 100 条状态没更新、随即被清出队列 —— 前端「待发布」和日志永远对不上。
 *
 * 留 10 个余量：将来给 SQL 再加参数（status、kind 之类）不必再回来改这里。
 */
const IN_KEYS_PER_STATEMENT = 90;

function openClient(): D1Client | null {
  if (!d1Configured()) return null;
  return createD1Client();
}

function jsonOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

/**
 * 从卡片里取批次号（0023 的 board_items.batch）。
 *
 * 只有机会榜的 card 带 batch；其余榜返回 null，列的默认值就是空。
 * 提成列是为了让后台按批次查候选时不再 json_extract 整个池子。
 */
function batchOf(card: unknown): string | null {
  const raw = (card as { batch?: unknown } | null | undefined)?.batch;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/**
 * 只增不减的热度信号。
 *
 * PH/HN 票数是「一次性拿到就再也拿不到」的料：两个源都按 topic 拉整页列表，
 * 没有按域名回查的接口。而人工点名采集（buildManualTools）造出来的卡片票数是
 * null —— 整卡 UPSERT 下去，历史上的 120 票就被抹成 0；之后 A4 的「没流量但
 * ≥10 票进观察区」兜底也跟着失效，那个站就再也出不来了。
 *
 * 所以旧值更大时一律保留。0 是有效值（确实一票没有），只有「这次是 null/缺字段」
 * 才算没采到，不能用它覆盖旧值。
 */
const HEAT_KEYS = [
  "phUpvotes",
  "phComments",
  "hnPoints",
  "githubStars",
  /**
   * 热度分也一起护住：排名和产物已改为从票数实时换算（heatOf），
   * 但它仍是「没有票数的目录源」唯一的兜底值 —— 被人工点名采集的 0 覆盖后，
   * 这些站在首页热门里会直接沉底，且没有票数能把它们捞回来。
   */
  "heatScore",
] as const;

function keepHeat(
  next: unknown,
  prev: Record<string, unknown> | undefined,
): unknown {
  if (!prev || !next || typeof next !== "object") return next;
  const merged = { ...(next as Record<string, unknown>) };
  for (const k of HEAT_KEYS) {
    const oldV = prev[k];
    const newV = merged[k];
    if (typeof oldV !== "number") continue;
    if (typeof newV !== "number" || newV < oldV) merged[k] = oldV;
  }
  return merged;
}

/** 库里现存的这一行长什么样（供 keepHeat 合并、以及「没变就不写」比对） */
interface CurrentItem {
  status: string;
  kind: string | null;
  name: string;
  url: string | null;
  cats: string | null;
  judge: string | null;
  cardRaw: string | null;
  /** 解析后的卡片，keepHeat 要用 */
  card: Record<string, unknown> | undefined;
  batch: string | null;
  /** 来源渠道（0033）；老数据为 NULL */
  source: string | null;
}

/**
 * 一次 SELECT 最多带几个 key：D1 单条语句 100 个绑定参数，还要留一个给 board。
 * 与写入侧的 9 行/批不是一回事 —— 读只按参数个数卡。
 */
const SELECT_KEYS_PER_STATEMENT = 90;

/**
 * 0033 迁移（board_items.source）是否已应用。
 *
 * 部署顺序不可控：脚本可能先于 `pnpm deploy api --migrate` 在跑。
 * 没这一列时不能整批落库失败，也不能整批读空 —— 于是按老列集合读写，
 * 只是丢掉来源标记。探测一次后缓存，避免每条 chunk 都多一次往返。
 */
let sourceColumnReady: boolean | null = null;
async function hasSourceColumn(client: D1Client): Promise<boolean> {
  if (sourceColumnReady !== null) return sourceColumnReady;
  try {
    await client.query("SELECT source FROM board_items LIMIT 1", []);
    sourceColumnReady = true;
  } catch {
    sourceColumnReady = false;
  }
  return sourceColumnReady;
}

/**
 * 读回这批条目在库里的现状。
 *
 * 读失败就返回空表：宁可这一轮按新值写，也不能因为一次 SELECT 没成让整批落不了库 ——
 * 落不了库的表现是「采集成功、后台一条没有」，比票数被覆盖严重得多。
 * 空表的下游效果是「全都当成新行写」，与改造前的行为一致。
 */
async function readCurrent(
  client: D1Client,
  board: string,
  keys: readonly string[],
): Promise<Map<string, CurrentItem>> {
  const out = new Map<string, CurrentItem>();
  if (keys.length === 0) return out;
  const withSource = await hasSourceColumn(client);
  const cols = withSource
    ? "item_key, status, kind, name, url, cats, judge, card, batch, source"
    : "item_key, status, kind, name, url, cats, judge, card, batch";
  try {
    for (let i = 0; i < keys.length; i += SELECT_KEYS_PER_STATEMENT) {
      const chunk = keys.slice(i, i + SELECT_KEYS_PER_STATEMENT);
      const holes = chunk.map(() => "?").join(",");
      const res = await client.query<{
        item_key: string;
        status: string;
        kind: string | null;
        name: string;
        url: string | null;
        cats: string | null;
        judge: string | null;
        card: string | null;
        batch: string | null;
        source?: string | null;
      }>(
        `SELECT ${cols}
           FROM board_items WHERE board = ? AND item_key IN (${holes})`,
        [board, ...chunk],
      );
      for (const r of res.results ?? []) {
        const parsed = r.card ? safeJson(r.card) : null;
        out.set(r.item_key, {
          status: r.status,
          kind: r.kind,
          name: r.name,
          url: r.url,
          cats: r.cats,
          judge: r.judge,
          cardRaw: r.card,
          card:
            parsed && typeof parsed === "object"
              ? (parsed as Record<string, unknown>)
              : undefined,
          batch: r.batch,
          source: r.source ?? null,
        });
      }
    }
  } catch (e) {
    console.warn(
      "[items] 读取现状失败，本轮按新值写入（票数可能被覆盖）：",
      e instanceof Error ? e.message.slice(0, 160) : e,
    );
    return new Map();
  }
  return out;
}

/** 递归按键名排序后再序列化：同一个对象、不同拼装顺序不算变化 */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) out[k] = sortKeysDeep(src[k]);
    return out;
  }
  return value;
}

/**
 * 两段 JSON 文本是不是同一个东西。
 *
 * 库里存的是 `JSON.stringify(对象)`，键序由当时的拼装顺序决定；这边要写的是刚
 * 算出来的新对象。直接比字符串会把「内容一样、键序不同」判成变化而白写一遍，
 * 所以两边都解析、按键排序后再比。解析不出来（历史脏数据）就退回原文比较 ——
 * 判成「变了」最多多写一次，判成「没变」才会丢数据，宁可偏保守。
 */
function sameJson(oldRaw: string | null, nextRaw: string | null): boolean {
  if (oldRaw === null || nextRaw === null) return oldRaw === nextRaw;
  if (oldRaw === nextRaw) return true;
  try {
    return (
      JSON.stringify(sortKeysDeep(JSON.parse(oldRaw))) ===
      JSON.stringify(sortKeysDeep(JSON.parse(nextRaw)))
    );
  } catch {
    return false;
  }
}

/** 这一行与库里现存的行是否逐字段一致（一致就不写，见 syncCandidates 的注释） */
function sameRow(prev: CurrentItem, row: readonly unknown[]): boolean {
  const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return (
    (prev.kind ?? "new") === str(row[2]) &&
    prev.status === str(row[3]) &&
    prev.name === str(row[4]) &&
    (prev.url ?? null) === str(row[5]) &&
    (prev.batch ?? null) === str(row[9]) &&
    (prev.source ?? null) === str(row[10]) &&
    sameJson(prev.cats, str(row[6])) &&
    sameJson(prev.judge, str(row[7])) &&
    sameJson(prev.cardRaw, str(row[8]))
  );
}

/**
 * 批量写入候选条目（按 (board, item_key) 覆盖）。
 *
 * 采集结束后一次性落库：新增的插入，已有的更新判定与卡片。
 *
 * **内容没变就不写。** D1 的每日额度是按「行写入」计的，而且写一行要连带维护
 * 表上的每个索引 —— board_items 上 5 个索引，写 1 行就是 6 行配额。改造前这里
 * 无条件覆盖，于是每次发布把整个候选池（含上千条永不变化的「已拒绝」）重写一遍，
 * 一次发布就吃掉 1 万多行额度，12-07 那天直接把 10 万/天用尽、页面停了一整天。
 * 现在先读回现状逐字段比一遍，一致的直接跳过（连 updated_at 也不动，否则
 * 「复活重查」按 updated_at 轮转的顺序会被无关写入打乱）。
 *
 * 返回值是「这几条已经保证在库里了」的条数（写进去的 + 本来就一样的），
 * 调用方 `saved !== items.length` 的断言因此不用改。
 */
export async function syncCandidates(
  board: string,
  items: readonly BoardItemInput[],
): Promise<number> {
  if (items.length === 0) return 0;

  const client = openClient();
  if (!client) {
    console.warn(`::warning::[items] 未配置 D1 通道，跳过 ${board} 候选池落库（后台看不到这批数据）`);
    return 0;
  }

  const now = Date.now();
  let done = 0;
  let skipped = 0;
  const withSource = await hasSourceColumn(client);

  try {
    // 票数只增不减：写入前先读回旧卡片合并，见 keepHeat()
    const prev = await readCurrent(
      client,
      board,
      items.map((it) => it.itemKey),
    );

    // 先逐条算出「要写成的样子」，与库中一致的丢进跳过，剩下的才进 SQL
    const rows: unknown[][] = [];
    for (const it of items) {
      const old = prev.get(it.itemKey);
      const card = keepHeat(it.card, old?.card);
      const row = [
        board,
        it.itemKey,
        it.kind ?? "new",
        it.status ?? "candidate",
        it.name,
        it.url ?? null,
        jsonOrNull(it.cats),
        jsonOrNull(it.judge),
        jsonOrNull(card),
        batchOf(card),
        it.source ?? null,
        now,
      ];
      if (old && sameRow(old, row)) {
        skipped++;
        done++;
        continue;
      }
      rows.push(row);
    }

    for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
      const chunk = rows.slice(i, i + ROWS_PER_STATEMENT);
      /*
       * source 用 COALESCE 更新：外部目录导入写的是 trustmrr/iml/aiidelist，
       * 人工指定网站写的是 NULL。同一条域名两种渠道都碰过时，保留已有标记，
       * 别让后一次 NULL 把「这条从哪来」抹掉。
       */
      const cols = withSource
        ? "board, item_key, kind, status, name, url, cats, judge, card, batch, source, updated_at"
        : "board, item_key, kind, status, name, url, cats, judge, card, batch, updated_at";
      const holes = withSource ? "(?,?,?,?,?,?,?,?,?,?,?,?)" : "(?,?,?,?,?,?,?,?,?,?,?)";
      const touch = withSource
        ? `source = COALESCE(excluded.source, board_items.source),`
        : "";
      await client.query(
        `INSERT INTO board_items (${cols})
         VALUES ${chunk.map(() => holes).join(",")}
         ON CONFLICT (board, item_key) DO UPDATE SET
           kind = excluded.kind,
           status = excluded.status,
           name = excluded.name,
           url = excluded.url,
           cats = excluded.cats,
           judge = excluded.judge,
           card = excluded.card,
           batch = excluded.batch,
           ${touch}
           updated_at = excluded.updated_at`,
        // 没这一列时把 source 从绑定参数里摘掉，否则参数个数与占位符对不上
        chunk.map((r) => (withSource ? r : [r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[11]])).flat(),
      );
      done += chunk.length;
    }

    if (skipped > 0) {
      // 省下来的是「这一行 × 表上索引数」行的写配额，具体倍数看表结构，日志里只报条数
      console.log(
        `[items] ${board} 候选池：写入 ${rows.length} 条，跳过未变化 ${skipped} 条`,
      );
    }
    return done;
  } catch (e) {
    // 后台只读 D1，写失败等于「采集成功但后台什么都没有」。
    // 这里不抛错（仓库文件仍要提交），但必须在 Actions 里留一条错误注解，
    // 否则日志一片绿，人只会以为数据没抓到。
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(
      `::error::[items] 写入 ${board} 候选池失败，后台看不到这批数据：${msg.slice(0, 300)}`,
    );
    return done;
  }
}

/**
 * 只覆盖卡片内容，不动 status。
 *
 * 为什么不用 syncCandidates：那条语句会把 status 一起写成传入值，
 * 后台已经「确认收录」的条目会被打回 candidate，等于把人工审核抹掉。
 * 这里只改 card（描述就存在 card 里），status/name/url 一律不动。
 */
export async function updateCards(
  board: string,
  entries: readonly { itemKey: string; card: unknown }[],
  log: (msg: string) => void = (m) => console.log(m),
): Promise<number> {
  if (entries.length === 0) return 0;
  const client = openClient();
  if (!client) {
    log("::warning::[items] 未配置 D1 通道，卡片更新跳过");
    return 0;
  }

  const now = Date.now();
  let done = 0;
  for (const it of entries) {
    try {
      await client.query(
        "UPDATE board_items SET card = ?, updated_at = ? WHERE board = ? AND item_key = ?",
        [jsonOrNull(it.card), now, board, it.itemKey],
      );
      done++;
    } catch (e) {
      log(
        `::warning::[items] 更新 ${it.itemKey} 卡片失败：${
          e instanceof Error ? e.message.slice(0, 160) : String(e)
        }`,
      );
    }
  }
  return done;
}

/** 把条目标记为已拒绝（后台点「拒绝」后要让采集不再重复抓） */
export async function rejectCandidate(board: string, itemKey: string): Promise<boolean> {
  const client = openClient();
  if (!client) return false;
  try {
    await client.query(
      "UPDATE board_items SET status='rejected', updated_at=? WHERE board=? AND item_key=?",
      [Date.now(), board, itemKey],
    );
    return true;
  } catch (e) {
    console.warn("[items] 标记拒绝失败：", e);
    return false;
  }
}

/**
 * 刷新一批「已拒绝」条目的 updated_at，status 不动。
 *
 * 用途：复活重查（fetch-staging 的 reviveRejected）捞出来重查过流量、
 * 但仍然不合格的条目。采集端每轮按 updated_at 从旧到新取固定名额，
 * 不刷新时间戳的话它会一直排在最前面 —— 等于每轮都重查同一个站，
 * 别的拒绝条目永远轮不到。
 *
 * 只更新 status='rejected' 的行：期间被人工改成别的状态时不该被这条逻辑覆盖。
 */
export async function touchRejected(board: string, itemKeys: readonly string[]): Promise<number> {
  if (!itemKeys.length) return 0;
  const client = openClient();
  if (!client) return 0;
  const now = Date.now();
  let changed = 0;
  for (let i = 0; i < itemKeys.length; i += IN_KEYS_PER_STATEMENT) {
    const chunk = itemKeys.slice(i, i + IN_KEYS_PER_STATEMENT);
    try {
      const res = await client.query(
        `UPDATE board_items SET updated_at=? WHERE board=? AND status='rejected' AND item_key IN (${chunk
          .map(() => "?")
          .join(",")})`,
        [now, board, ...chunk],
      );
      changed += res.changes;
    } catch (e) {
      console.warn("[items] 刷新拒绝时间失败：", e);
    }
  }
  return changed;
}

/**
 * 刷新一批「已拒绝」条目的 updated_at + 卡片，status 不动。
 *
 * 与 touchRejected 的区别：重查过的条目要把「已重查 N 次」写回卡片，
 * 后台列表才能显示查过几次；同时仍要刷新时间戳把它排到轮转队尾。
 *
 * 只更新 status='rejected' 的行：期间被人工改成别的状态时不该被这条逻辑覆盖，
 * 这也是它不能直接复用 syncCandidates 的原因（后者是 UPSERT，会强写 status）。
 */
export async function stampRejected(
  board: string,
  items: readonly { itemKey: string; judge?: unknown; card?: unknown; name?: string }[],
): Promise<number> {
  if (!items.length) return 0;
  const client = openClient();
  if (!client) return 0;
  const now = Date.now();
  let changed = 0;
  for (const it of items) {
    try {
      /*
       * name 用 COALESCE(NULLIF(?,''), name) 而不是直接覆盖：
       * 强制重采会拿到新的 title（原来是空的、或干脆是域名），这时该更新；
       * 普通重查不传 name，空字符串归一成 NULL，保持原值不动。
       */
      const res = await client.query(
        "UPDATE board_items SET judge=?, card=?, name=COALESCE(NULLIF(?, ''), name), updated_at=?" +
          " WHERE board=? AND item_key=? AND status='rejected'",
        [jsonOrNull(it.judge), jsonOrNull(it.card), it.name ?? "", now, board, it.itemKey],
      );
      changed += res.changes;
    } catch (e) {
      console.warn(`[items] 刷新拒绝卡片失败（${it.itemKey}）：`, e);
    }
  }
  return changed;
}

/**
 * 把逐条结果写回任务行（目前只有拒绝池重查用）。
 *
 * 只写 result，不写 status：状态由 API 轮询 GitHub run 校准。脚本在 runner 上
 * 跑，跑完这一行代码时 run 还停在 in_progress，此时抢着写 success 会和 API
 * 的判断打架 —— 各管各的字段，才不会出现「脚本说成功、run 说失败」。
 *
 * 失败只告警不抛：任务本身已经做完了（钱花了、库改了），因为回写一个展示字段
 * 失败而让整个 Actions 变红，是让界面问题污染数据。0026 迁移没跑时这里必然失败，
 * 那也不该让本轮重查白跑。
 */
export async function setJobResult(jobId: string, result: unknown): Promise<boolean> {
  if (!jobId) return false;
  const client = openClient();
  if (!client) return false;
  try {
    const res = await client.query("UPDATE tool_jobs SET result=?, updated_at=? WHERE id=?", [
      JSON.stringify(result),
      Date.now(),
      jobId,
    ]);
    return res.changes > 0;
  } catch (e) {
    console.warn(`[items] 写任务结果失败（${jobId}）：`, e);
    return false;
  }
}

/**
 * 单行 JSON 坏了不该让整个池读不出来。
 *
 * card/judge 是自由格式的 JSON 列，早期版本写进去过非 JSON 字符串；这里一抛，
 * listCandidates 就被 catch 成空数组 —— 表现是「拒绝池 0 条，一条也查不出来」，
 * 而库里的数据其实好好的。
 */
function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 读取某榜的条目，供发布脚本合并 */
export async function listCandidates<T = unknown>(
  board: string,
  status?: ItemStatus,
): Promise<
  Array<{
    itemKey: string;
    status: string;
    kind: string;
    name: string;
    /**
     * 最后更新时间（epoch ms）。
     *
     * 采集侧拿它给「已拒绝」排队：复活重查（fetch-staging 的 reviveRejected）
     * 每轮取最久没动过的 N 个重查流量。拒绝是人工判断，但产品会改版、
     * 流量也可能当初没查成（vortex 失败和 Similarweb 没收录长得一样），
     * 永久拉黑等于判死刑，所以按时间轮转着给第二次机会。
     */
    updatedAt: number;
    /**
     * 判定快照（原样返回，结构由调用方决定）。
     *
     * 单独查这一列而不是从 card 里掏：`judge` 是判定写入时的原文，后台统计
     * （/tools/rejected 的「因流量被拒」计数）读的也是它。历史上有一部分行的
     * card 里没有 verdict（早期卡片结构不同），只认 card 会导致「面板上明明
     * 有几百条流量拒绝，脚本一条都挑不出来」。
     */
    judge: unknown;
    card: T | null;
  }>
> {
  const client = openClient();
  if (!client) return [];
  try {
    const sql = status
      ? "SELECT item_key, status, kind, name, updated_at, judge, card FROM board_items WHERE board=? AND status=? ORDER BY updated_at DESC"
      : "SELECT item_key, status, kind, name, updated_at, judge, card FROM board_items WHERE board=? ORDER BY updated_at DESC";
    const res = await client.query<{
      item_key: string;
      status: string;
      kind: string | null;
      name: string;
      updated_at: number | null;
      judge: string | null;
      card: string | null;
    }>(sql, status ? [board, status] : [board]);

    return (res.results ?? []).map((r) => ({
      itemKey: r.item_key,
      status: r.status,
      // 迁移前的行 kind 为 NULL（列刚加上），按新增处理，历史行为不变
      kind: r.kind ?? "new",
      name: r.name,
      // 列定义为 NOT NULL，但历史迁移补列时可能留下 NULL：按 0 处理 = 从未更新 = 视为已过期
      updatedAt: r.updated_at ?? 0,
      judge: r.judge ? safeJson(r.judge) : null,
      card: r.card ? (safeJson(r.card) as T | null) : null,
    }));
  } catch (e) {
    console.warn("[items] 读取候选池失败：", e);
    return [];
  }
}

/**
 * 按「队列形态」读回：status 列是真相（后台的确认/拒绝都写这里），
 * 卡片里存的是采集当时的旧 stage，所以用 status 覆盖后再返回。
 *
 * rejected 单独返回：它不参与发布，只用于采集端跳过已拒的域名。
 * published 直接跳过：已经上线了，留在库里只是为了让人在后台看到「发布成功」，
 * 绝不能再次进入发布队列（否则同一批会被重复合并进榜单）。
 */
export async function readWorkspace<T = Record<string, unknown>>(
  board: string,
): Promise<{ items: Array<T & { stage?: string; kind?: string }>; rejected: string[] }> {
  const rows = await listCandidates<T & { stage?: string }>(board);

  const items: Array<T & { stage?: string; kind?: string }> = [];
  const rejected: string[] = [];
  for (const r of rows) {
    if (r.status === "rejected") {
      rejected.push(r.itemKey);
      continue;
    }
    if (r.status === "published") continue;
    if (r.card) items.push({ ...r.card, stage: r.status, kind: r.kind });
  }
  return { items, rejected };
}

/**
 * 把本次发布的条目标记为已上线。
 *
 * 必须在清空工作区之前调用：clearCandidates 只删非 published 的行，
 * 这些刚标记的行会留下来，后台才能显示「发布成功」等人工确认。
 */
export async function markPublished(board: string, domains: readonly string[]): Promise<number> {
  if (domains.length === 0) return 0;
  const client = openClient();
  if (!client) return 0;
  let changed = 0;
  const now = Date.now();
  for (let i = 0; i < domains.length; i += IN_KEYS_PER_STATEMENT) {
    const chunk = domains.slice(i, i + IN_KEYS_PER_STATEMENT);
    try {
      const res = await client.query(
        `UPDATE board_items SET status='published', updated_at=? WHERE board=? AND item_key IN (${chunk
          .map(() => "?")
          .join(",")})`,
        [now, board, ...chunk],
      );
      changed += res.changes;
    } catch (e) {
      // 批量语句挂了也要把这一批救回来：逐条重试，单条只有 3 个参数，撞不到上限。
      // 以前这里只 warn 就算了 —— 「已发布成功」没标上，条目随后被清出队列，
      // 后台看不到、日志里又有「152 条」，人只会以为面板算错了。
      console.warn(`[items] 标记已发布失败（${chunk.length} 条），改逐条重试：`, e);
      for (const key of chunk) {
        try {
          const one = await client.query(
            "UPDATE board_items SET status='published', updated_at=? WHERE board=? AND item_key=?",
            [now, board, key],
          );
          changed += one.changes;
        } catch (e2) {
          console.warn(`[items] 标记 ${key} 已发布失败：`, e2);
        }
      }
    }
  }
  return changed;
}

/**
 * 释放后台派发时写下的 publishing 占位：条目退回 enriched（待发）。
 *
 * 发布没真正发生（重复收录 / 更新目标线上不存在 / 命中拒绝名单）时必须调用，
 * 否则这些行会永远停在「发布中」—— 既不能重发也不会消失，只能等 60 分钟超时
 * 被判失败。范围由调用方给定，避免误放另一个正在跑的发布任务占住的条目。
 */
export async function releasePublishing(board: string, itemKeys: readonly string[]): Promise<number> {
  if (itemKeys.length === 0) return 0;
  const client = openClient();
  if (!client) return 0;
  let changed = 0;
  const now = Date.now();
  for (let i = 0; i < itemKeys.length; i += IN_KEYS_PER_STATEMENT) {
    const chunk = itemKeys.slice(i, i + IN_KEYS_PER_STATEMENT);
    try {
      const res = await client.query(
        `UPDATE board_items SET status='enriched', updated_at=? ` +
          `WHERE board=? AND status='publishing' AND item_key IN (${chunk.map(() => "?").join(",")})`,
        [now, board, ...chunk],
      );
      changed += res.changes;
    } catch (e) {
      console.warn("[items] 释放发布占位失败：", e);
    }
  }
  return changed;
}

/** 发布完成后清空该榜工作区（与原来清空 staging 文件等价），保留等确认的已发布行 */
export async function clearCandidates(board: string): Promise<void> {
  const client = openClient();
  if (!client) return;
  try {
    await client.query("DELETE FROM board_items WHERE board=? AND status<>'published'", [board]);
  } catch (e) {
    console.warn("[items] 清空候选池失败：", e);
  }
}

/**
 * 只删这几个 key（发布后「这一轮真的消失了」的条目）。
 *
 * 与 clearCandidates 的区别是把「清空整个池子再全量写回」换成「删掉不在了的、
 * 其余原地不动」：一次发布里真正消失的通常只有几十条，而池子里有上千条「已拒绝」
 * 永远不会消失 —— 全清全写等于凭空多写两遍（删除也计行、连带索引）。
 *
 * status='published' 的行不动：那是已经上线、留给人看「发布成功」的记录，
 * 发布流程正在同一个函数里标记它们，绝不能顺手删掉。
 */
export async function deleteCandidates(
  board: string,
  itemKeys: readonly string[],
): Promise<number> {
  if (itemKeys.length === 0) return 0;
  const client = openClient();
  if (!client) return 0;
  // 一条语句最多 100 个参数：留一个给 board，其余塞 key
  const KEYS_PER_STATEMENT = 90;
  let deleted = 0;
  for (let i = 0; i < itemKeys.length; i += KEYS_PER_STATEMENT) {
    const chunk = itemKeys.slice(i, i + KEYS_PER_STATEMENT);
    try {
      const res = await client.query(
        `DELETE FROM board_items WHERE board=? AND status<>'published'
           AND item_key IN (${chunk.map(() => "?").join(",")})`,
        [board, ...chunk],
      );
      deleted += res.changes;
    } catch (e) {
      console.warn(`[items] 删除候选条目失败（${chunk[0]}…）：`, e);
    }
  }
  return deleted;
}

/** 库里是否已有该榜条目 —— 发布时据此决定读库还是读文件 */
export async function hasCandidates(board: string): Promise<boolean> {
  const client = openClient();
  if (!client) return false;
  try {
    const res = await client.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM board_items WHERE board=?",
      [board],
    );
    return (res.results?.[0]?.n ?? 0) > 0;
  } catch {
    return false;
  }
}