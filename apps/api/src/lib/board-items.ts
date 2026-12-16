/**
 * 候选池（工作区）的 D1 读取 —— Worker 侧，后台专用。
 *
 * 后台不再读 content/*-staging.json：那些文件在 GitHub 仓库里，
 * 每次读要走 Contents API，还要处理 sha 冲突，而 Worker 本来就绑着 D1。
 *
 * 数据由采集流水线通过 scripts/admin/board-items.ts 写入；
 * 过渡期文件仍在写，库里没有数据时调用方可以回落到文件。
 */

/**
 * 条目状态：
 *   candidate     待审
 *   approved      已确认收录，等富化
 *   enriching     富化中（派发时写入，期间不可重复选择、不参与发布）
 *   enriched      富化成功
 *   enrich_failed 富化失败（脚本报错，或超过 ENRICH_TIMEOUT_MS 没回）
 *   publishing    发布中（派发发布任务时写入，脚本仍认它，跑完覆盖成 published）
 *   publish_failed 发布失败（流水线挂了，条目退回可发榜，能再次选中重发）
 *   published     发布成功，等人工点「处理完成」才从队列移除
 *   rejected      已拒绝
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
 * 富化超时：超过 60 分钟还停在 enriching 就判失败。
 *
 * 原来写的是 10 分钟，但一次富化是「并发 3、单批十几条、预算 45 分钟」——
 * 排在后面的条目光是排队就超过 10 分钟，还在跑就被后台改写成「富化失败」，
 * 而脚本其实正在富化它（tiden.ai 这类条目反复显示失败就是这么来的）。
 * 阈值必须覆盖「排队 + 45 分钟预算」，否则判死的一定是假失败。
 *
 * 必须与 scripts/admin/board-items.ts 的 ENRICH_TIMEOUT_MS 保持一致 ——
 * 两边都在判（脚本跑之前、后台读之前），口径不同就会出现
 * 「后台显示失败、脚本还在跑」这种自相矛盾的状态。
 */
export const ENRICH_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * 把卡住的「富化中」标记为失败，返回改动行数。
 *
 * 只按 updated_at 判断：进入 enriching 时写的就是它，富化成功会立刻
 * 覆盖成 enriched，所以正常完成的条目不会被误判。
 */
export async function expireStaleEnriching(db: D1Database, board: string): Promise<number> {
  const now = Date.now();
  const res = await db
    .prepare(
      "UPDATE board_items SET status='enrich_failed', updated_at=? " +
        "WHERE board=? AND status='enriching' AND updated_at < ?",
    )
    .bind(now, board, now - ENRICH_TIMEOUT_MS)
    .run();
  return res.meta?.changes ?? 0;
}

/**
 * 把待富化的条目标成 enriching（派发富化任务时调用）。
 *
 * domains 为空表示「队列里所有 approved」，用子查询取前 limit 条 ——
 * SQLite 的 UPDATE 不支持 LIMIT，只能这么写。
 * 已被别的任务占住的 enriching 不会被重复命中（WHERE 限定了 approved）。
 */
/**
 * 发布超时：超过 60 分钟还停在 publishing 就判失败。
 *
 * 与富化超时同理 —— 发布流水线卡住（dispatch 失败、run 被取消、worker 挂掉）时
 * 条目会永远停在「发布中」，既不能重发也不会消失，只能人工改库。
 * 60 分钟对齐 publish workflow 本身的上限。
 */
export const PUBLISH_TIMEOUT_MS = 60 * 60 * 1000;

/** 把卡住的「发布中」标记为失败，返回改动行数 */
export async function expireStalePublishing(db: D1Database, board: string): Promise<number> {
  const now = Date.now();
  const res = await db
    .prepare(
      "UPDATE board_items SET status='publish_failed', updated_at=? " +
        "WHERE board=? AND status='publishing' AND updated_at < ?",
    )
    .bind(now, board, now - PUBLISH_TIMEOUT_MS)
    .run();
  return res.meta?.changes ?? 0;
}

/**
 * 派发发布任务时占住条目：enriched / publish_failed → publishing。
 *
 * 先写库再 dispatch，后台立刻就能看到「发布中」，刷新页面也不会丢。
 * 脚本读队列时同样认 publishing，所以这一步不影响真正发出去的内容。
 * domains 为空表示「队列里所有可发榜的」。
 */
export async function markPublishing(
  db: D1Database,
  board: string,
  domains: readonly string[],
  /** 限定来源：在「线上榜单」点发布不能把「数据抓取」的待发新条目一起占住 */
  kind?: "new" | "refresh",
): Promise<number> {
  const now = Date.now();
  const kindSql = kind ? " AND kind=?" : "";
  const kindArgs: string[] = kind ? [kind] : [];
  if (domains.length === 0) {
    const res = await db
      .prepare(
        "UPDATE board_items SET status='publishing', updated_at=? " +
          `WHERE board=? AND status IN ('enriched','publish_failed')${kindSql}`,
      )
      .bind(now, board, ...kindArgs)
      .run();
    return res.meta?.changes ?? 0;
  }
  const stmt = db.prepare(
    "UPDATE board_items SET status='publishing', updated_at=? " +
      `WHERE board=? AND item_key=? AND status IN ('enriched','publish_failed')${kindSql}`,
  );
  const results = await db.batch(domains.map((d) => stmt.bind(now, board, d, ...kindArgs)));
  return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
}

/**
 * 发布失败：publishing / published → publish_failed，让人能重新选中再发一次。
 *
 * 为什么连 published 也退：脚本是先写 aitools.json、标 published，最后才由 workflow
 * 提交推送。推送那一步挂了，条目在后台看着是「发布成功」，线上其实没有 —— 只有退回
 * 才看得出来。误退的代价很小：重发时脚本按域名去重，已进榜的会跳过。
 * domains 为空表示该榜所有「发布中/已发榜」的都退回（任务没记 domains 时的兜底）。
 */
export async function releasePublishing(
  db: D1Database,
  board: string,
  domains: readonly string[],
): Promise<number> {
  const now = Date.now();
  if (domains.length === 0) {
    const res = await db
      .prepare(
        "UPDATE board_items SET status='publish_failed', updated_at=? " +
          "WHERE board=? AND status IN ('publishing','published')",
      )
      .bind(now, board)
      .run();
    return res.meta?.changes ?? 0;
  }
  const stmt = db.prepare(
    "UPDATE board_items SET status='publish_failed', updated_at=? " +
      "WHERE board=? AND item_key=? AND status IN ('publishing','published')",
  );
  const results = await db.batch(domains.map((d) => stmt.bind(now, board, d)));
  return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
}

/**
 * 富化任务失败时，把还挂在「富化中」的条目判成「富化失败」。
 *
 * 正常情况脚本自己会写（成功 → enriched、失败 → enrich_failed、没跑到的 → approved），
 * 但子进程崩溃、任务被 cancel、Actions 超时硬杀时收尾压根没执行，这批条目就一直是
 * enriching：后台显示「富化中」、复选框禁用、富化也选不中，跟运行记录里「失败 N 条」
 * 的数字对不上，只能等 expireStaleEnriching —— 而那个兜底靠 updated_at，任何一次
 * 写库都会把计时往后推，实际等于永久卡死（11-26 tiden.ai 卡了两小时就是这么来的）。
 *
 * 判「富化失败」而不是退回待富化：这批确实跑了没跑成，运营该看到失败并决定重试。
 * domains 为空时不动：说明派发时没记名单（按「全部已确认」派的），脚本 targets 本就
 * 覆盖全部，没有孤儿可收，乱改反而会打断排队中的下一批。
 */
export async function settleEnriching(
  db: D1Database,
  board: string,
  domains: readonly string[],
): Promise<number> {
  if (domains.length === 0) return 0;
  const now = Date.now();
  const stmt = db.prepare(
    "UPDATE board_items SET status='enrich_failed', updated_at=? " +
      "WHERE board=? AND item_key=? AND status='enriching'",
  );
  const results = await db.batch(domains.map((d) => stmt.bind(now, board, d)));
  return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
}

/**
 * 释放「僵尸占位」：publishing → enriched，让条目能再次被发布。
 *
 * 发布脚本跑空（域名已在线上被判重复）时占位没被还回来，条目会一直显示「发布中」，
 * 再点发布又被自己的占位挡住（markPublishing 不认 publishing）。
 * 只动超过 minAgeMs 没更新的行 —— 正在跑的发布刚标记过，不会被抢。
 */
export async function releaseStalePublishing(
  db: D1Database,
  board: string,
  domains: readonly string[],
  kind?: "new" | "refresh",
  minAgeMs = 5 * 60 * 1000,
): Promise<number> {
  const now = Date.now();
  const cutoff = now - minAgeMs;
  const kindSql = kind ? " AND kind=?" : "";
  const kindArgs: string[] = kind ? [kind] : [];
  if (domains.length === 0) {
    const res = await db
      .prepare(
        `UPDATE board_items SET status='enriched', updated_at=? ` +
          `WHERE board=? AND status='publishing' AND updated_at < ?${kindSql}`,
      )
      .bind(now, board, cutoff, ...kindArgs)
      .run();
    return res.meta?.changes ?? 0;
  }
  // D1 单条语句最多 100 个绑定参数，按 90 分批（域名上限 200）
  let changed = 0;
  for (let i = 0; i < domains.length; i += 90) {
    const chunk = domains.slice(i, i + 90);
    const res = await db
      .prepare(
        `UPDATE board_items SET status='enriched', updated_at=? ` +
          `WHERE board=? AND status='publishing' AND updated_at < ?${kindSql} ` +
          `AND item_key IN (${chunk.map(() => "?").join(",")})`,
      )
      .bind(now, board, cutoff, ...kindArgs, ...chunk)
      .run();
    changed += res.meta?.changes ?? 0;
  }
  return changed;
}

/**
 * 「处理完成」：把已发布成功的条目从队列删掉，后台不再显示。
 *
 * 只删 published 的行 —— 前端传错域名也不会误删还在队列里的条目。
 */
export async function deletePublished(
  db: D1Database,
  board: string,
  domains: readonly string[],
): Promise<number> {
  if (domains.length === 0) return 0;
  const stmt = db.prepare(
    "DELETE FROM board_items WHERE board=? AND item_key=? AND status='published'",
  );
  const results = await db.batch(domains.map((d) => stmt.bind(board, d)));
  return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
}

/**
 * 「批量处理完成」：把该榜所有 published 的条目一次性从队列删掉。
 *
 * 与 deletePublished 同样的边界 —— 只认 status='published'，
 * 发布中 / 发布失败 / 待富化的一条都碰不到，批量操作不会误伤队列。
 */
export async function deleteAllPublished(db: D1Database, board: string): Promise<number> {
  const res = await db
    .prepare("DELETE FROM board_items WHERE board=? AND status='published'")
    .bind(board)
    .run();
  return res.meta?.changes ?? 0;
}

export async function markEnriching(
  db: D1Database,
  board: string,
  domains: readonly string[],
  limit: number,
): Promise<number> {
  const now = Date.now();
  if (domains.length > 0) {
    // 必须跟脚本的 --limit 对齐：脚本只跑前 limit 条，
    // 多标出来的条目没人跑，只能等 10 分钟超时被判失败
    const picked = domains.slice(0, limit);
    const stmt = db.prepare(
      "UPDATE board_items SET status='enriching', updated_at=? " +
        "WHERE board=? AND item_key=? AND status IN ('approved','enrich_failed')",
    );
    const results = await db.batch(picked.map((d) => stmt.bind(now, board, d)));
    return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
  }

  const res = await db
    .prepare(
      "UPDATE board_items SET status='enriching', updated_at=? " +
        "WHERE board=? AND item_key IN (" +
        "  SELECT item_key FROM board_items WHERE board=? AND status IN ('approved','enrich_failed')" +
        "  ORDER BY updated_at DESC LIMIT ?)",
    )
    .bind(now, board, board, limit)
    .run();
  return res.meta?.changes ?? 0;
}

/**
 * 这些条目当前是否已被富化任务占住（status='enriching'）。
 *
 * 用来挡「重复提交同一批」：后台允许在一批跑着的时候再提交另一批（队列里的
 * 待富化条目不该被一个正在跑的任务全局堵住），代价是必须逐条比对，
 * 否则重叠的那部分会被脚本按域名无脑重跑一遍（脚本 --domains 不看状态）。
 */
export async function listEnrichingItems(
  db: D1Database,
  board: string,
  keys: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  // D1 单条 SQL 的绑定参数上限是 100
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const { results } = await db
      .prepare(
        "SELECT item_key FROM board_items WHERE board = ? AND status = 'enriching' AND item_key IN (" +
          chunk.map(() => "?").join(",") +
          ")",
      )
      .bind(board, ...chunk)
      .all<{ item_key: string }>();
    for (const r of results ?? []) out.add(r.item_key);
  }
  return out;
}

interface BoardItemRow {
  item_key: string;
  status: string;
  /** new / refresh；老数据为 NULL，按 new 处理 */
  kind: string | null;
  name: string;
  url: string | null;
  cats: string | null;
  judge: string | null;
  card: string | null;
  updated_at: number;
  /** 来源渠道（0033）：trustmrr / iml / aiidelist / manual；老数据为 NULL */
  source?: string | null;
}

export interface BoardWorkspace<T = Record<string, unknown>> {
  /** 待审 + 已富化的条目（原样还原） */
  items: T[];
  /** 已拒绝的 item_key 列表，与原来的 staging.rejected 同义 */
  rejected: string[];
  /** 最近一次写入时间（ISO），库空时为 null */
  updatedAt: string | null;
  /** 最近一次采集运行的摘要（存在 card 之外，这里不还原） */
  lastRun: unknown;
}

function parse<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * 一行 board_items → 后台要的条目对象。
 *
 * status / kind 以列为唯一真相：卡片里的 stage 是采集那一刻的旧值，
 * 不覆盖的话后台点了「确认收录」再刷新还是待审。
 */
function toItem<T>(row: BoardItemRow): T {
  const card = parse<T>(row.card);
  /*
   * origin 是给后台看的「这批从哪来」，与 stage/kind 一样由行上的列覆盖卡片：
   * 卡片是采集时刻的快照，来源渠道可能后来被人工改动（source 用 COALESCE 更新），
   * 以库里的列为准才不会出现「列表标签说 iml、卡片里写着 manual」。
   */
  if (card && typeof card === "object") {
    (card as Record<string, unknown>).stage = row.status;
    (card as Record<string, unknown>).kind = row.kind === "refresh" ? "refresh" : "new";
    (card as Record<string, unknown>).origin = row.source ?? null;
    return card;
  }
  // 没有卡片时至少保留可用的最小结构，避免后台整行消失
  return {
    itemKey: row.item_key,
    name: row.name,
    url: row.url,
    stage: row.status,
    kind: row.kind ?? "new",
    origin: row.source ?? null,
  } as T;
}

/**
 * 读某榜的整个工作区。
 *
 * 返回结构与原来的 staging 文件对齐（items + rejected），
 * 这样后台路由的取数逻辑不用改，只换数据来源。
 */
export async function listWorkspace<T = Record<string, unknown>>(
  db: D1Database,
  board: string,
  /**
   * 只读某一批（机会榜用）。
   *
   * 不带这个参数就是整榜，调用方拿到后自己筛 —— 机会榜以前就是这么干的，
   * 结果每 20 秒轮询都把整个候选池（含历史批次与被拒绝行、每行几 KB 卡片）
   * 读出来只为取 5 条。0023 加了 batch 列，这里下推到 SQL，
   * 走 idx_items_batch (board, batch, updated_at DESC)，5 行且无需排序。
   */
  batch?: string,
): Promise<BoardWorkspace<T>> {
  const sql =
    "SELECT item_key, status, kind, name, url, cats, judge, card, updated_at FROM board_items WHERE board=?" +
    (batch ? " AND batch=?" : "") +
    " ORDER BY updated_at DESC";
  const stmt = db.prepare(sql);
  const { results } = await (batch ? stmt.bind(board, batch) : stmt.bind(board)).all<BoardItemRow>();

  const rows = results ?? [];
  const items: T[] = [];
  const rejected: string[] = [];
  let latest = 0;

  for (const row of rows) {
    latest = Math.max(latest, row.updated_at ?? 0);
    if (row.status === "rejected") {
      rejected.push(row.item_key);
      continue;
    }
    // 整批废弃的候选：既非可发布、也非「已拒绝单条」，从候选池视角直接隐藏
    if (row.status === "discarded") continue;
    items.push(toItem<T>(row));
  }

  return {
    items,
    rejected,
    updatedAt: latest ? new Date(latest).toISOString() : null,
    lastRun: null,
  };
}

/**
 * 这一榜最后一次落库的时间（epoch ms），没有数据时为 0。
 *
 * 走 idx_items_board_updated (board, updated_at DESC)：索引尾部一次点查，读 1 行。
 * 后台轮询先问它「变过没有」——没变就直接返回空响应，
 * 不必把上千行卡片重新读一遍再丢掉（那正是每天 9.4M 行读的来源）。
 */
export async function workspaceHead(db: D1Database, board: string): Promise<number> {
  const row = await db
    .prepare("SELECT updated_at FROM board_items WHERE board = ? ORDER BY updated_at DESC LIMIT 1")
    .bind(board)
    .first<{ updated_at: number }>()
    .catch(() => null);
  return row?.updated_at ?? 0;
}

/** 点查单条：后台详情抽屉、拒绝/恢复后的回显都只需要这一条 */
export async function getWorkspaceItem<T = Record<string, unknown>>(
  db: D1Database,
  board: string,
  itemKey: string,
): Promise<{ item: T | null; rejected: boolean }> {
  const row = await db
    .prepare(
      "SELECT item_key, status, kind, name, url, cats, judge, card, updated_at" +
        "  FROM board_items WHERE board = ? AND item_key = ?",
    )
    .bind(board, itemKey)
    .first<BoardItemRow>();
  if (!row) return { item: null, rejected: false };
  if (row.status === "rejected") return { item: null, rejected: true };
  if (row.status === "discarded") return { item: null, rejected: false };
  return { item: toItem<T>(row), rejected: false };
}

export interface WorkspaceCounts {
  /** key = `${kind}|${status}`，kind 已归一到 new / refresh */
  byKindStatus: Map<string, number>;
  /** 该榜全部行（含 rejected） */
  total: number;
}

/**
 * 按 kind + status 分组计数，不读 card。
 *
 * 走 idx_items_kind (board, kind, status, updated_at DESC) 覆盖索引：
 * 后台下拉里的「待确认 12 / 待发布 3」只需要计数，不需要把每行几 KB 的卡片捞出来。
 *
 * 唯一例外是 traffic 筛选：它只能靠 card 里的月访问量判断，必须回表读卡片。
 * 调用方只在审核员主动打开「仅看有流量」时才传这个参数 —— 关掉就走原来的覆盖索引，
 * 常开的轮询则被 since 短路挡在前面，不会每次都付这笔行读。
 */
export async function countWorkspaceStatuses(
  db: D1Database,
  board: string,
  q?: string,
  origin?: string,
  traffic?: TrafficFilter,
): Promise<WorkspaceCounts> {
  const where = ["board = ?"];
  const args: unknown[] = [board];
  if (q) {
    where.push("(lower(item_key) LIKE ? OR lower(name) LIKE ?)");
    args.push(`%${q}%`, `%${q}%`);
  }
  // 口径与 listWorkspacePage 完全一致，否则会出现「下拉写 5 条、列表 0 条」
  if (origin && origin !== "all") {
    if (origin === "manual") {
      where.push("(source IS NULL OR source = 'manual')");
    } else {
      where.push("source = ?");
      args.push(origin);
    }
  }
  pushTrafficWhere(where, traffic);
  const { results } = await db
    .prepare(
      `SELECT kind, status, COUNT(*) AS n
         FROM board_items
        WHERE ${where.join(" AND ")}
        GROUP BY kind, status`,
    )
    .bind(...args)
    .all<{ kind: string | null; status: string; n: number }>();

  const byKindStatus = new Map<string, number>();
  let total = 0;
  for (const r of results ?? []) {
    const kind = r.kind === "refresh" ? "refresh" : "new";
    byKindStatus.set(`${kind}|${r.status}`, Number(r.n ?? 0));
    total += Number(r.n ?? 0);
  }
  return { byKindStatus, total };
}

/** 流量筛选：has = 只留有月访问量的；none = 只留没数的；all = 不筛 */
export type TrafficFilter = "all" | "has" | "none";

/**
 * 「有没有月访问量」的 SQL 谓词，口径与卡片上的 hasVisits 一致：
 * trafficMetrics 优先、metrics 兜底，> 0 才算有数据。
 *
 * 为什么必须带 json_valid：卡片是流水线写进来的 JSON 文本，历史上有过解析不出来的
 * 脏行（半截写入、编码坏掉）。直接 json_extract 会让整条查询报 malformed JSON，
 * 一行坏数据就能把整个后台列表打成 500 —— 少筛一条远比这个代价小。
 *
 * 另外注意：月访问量只可能是正数或不存在。采集侧解析时就把 <= 0 的月份丢掉了
 * （见 apply-vortex.ts 的 parseMonthlyVisits），所以「没有这个字段」表示
 * Similarweb 没给出数据，而不是「流量为 0」。
 */
const HAS_VISITS_SQL =
  "(json_valid(card)" +
  " AND COALESCE(json_extract(card, '$.trafficMetrics.monthlyVisits')," +
  " json_extract(card, '$.metrics.monthlyVisits'), 0) > 0)";

/** 把流量条件拼进 WHERE；all 或未传不拼 */
function pushTrafficWhere(where: string[], traffic?: TrafficFilter): void {
  if (traffic === "has") where.push(HAS_VISITS_SQL);
  else if (traffic === "none") where.push(`NOT ${HAS_VISITS_SQL}`);
}

export interface WorkspacePageQuery {
  /** 命中的状态集合（由后台档位映射而来，全部是白名单常量） */
  statuses: readonly ItemStatus[];
  kind?: "new" | "refresh";
  /**
   * 流量筛选（后台「仅看有流量」）。
   *
   * 待发布列表里混着一批「富化跑完了，但 Similarweb 没收录」的条目，月访问量压根
   * 不存在，留着只能占版面。筛选下推 SQL 是为了分页仍然正确 —— 前端筛会退化成
   * 「读一页再丢掉几条」。
   */
  traffic?: TrafficFilter;
  q?: string;
  /**
   * 来源渠道（board_items.source，0033）。
   * 传 "all" 或留空表示不筛；取值由后端白名单收口，不能直接拼用户输入。
   */
  origin?: string;
  limit: number;
  offset: number;
}

/**
 * 只取一页，把筛选与分页下推到 SQL。
 *
 * 原来 GET /admin/tools/staging 是「整榜读出来 → JS 里 filter → slice」，
 * 每次请求都是 1000+ 行 × 每行 1–3KB 卡片，一天几千次轮询直接把额度打爆。
 */
export async function listWorkspacePage<T = Record<string, unknown>>(
  db: D1Database,
  board: string,
  query: WorkspacePageQuery,
): Promise<T[]> {
  const where = ["board = ?", `status IN (${query.statuses.map(() => "?").join(",")})`];
  const args: unknown[] = [board, ...query.statuses];
  if (query.kind) {
    where.push("kind = ?");
    args.push(query.kind);
  }
  if (query.q) {
    where.push("(lower(item_key) LIKE ? OR lower(name) LIKE ?)");
    args.push(`%${query.q}%`, `%${query.q}%`);
  }
  if (query.origin && query.origin !== "all") {
    // 老数据 source 为 NULL，用「人工」这一档来兜：它们本来就是人工渠道的
    if (query.origin === "manual") {
      where.push("(source IS NULL OR source = 'manual')");
    } else {
      where.push("source = ?");
      args.push(query.origin);
    }
  }
  pushTrafficWhere(where, query.traffic);

  const { results } = await db
    .prepare(
      `SELECT item_key, status, kind, name, url, cats, judge, card, updated_at, source
         FROM board_items
        WHERE ${where.join(" AND ")}
        ORDER BY updated_at DESC
        LIMIT ? OFFSET ?`,
    )
    .bind(...args, query.limit, query.offset)
    .all<BoardItemRow>();

  const out: T[] = [];
  for (const row of results ?? []) out.push(toItem<T>(row));
  return out;
}

/** 库中该榜是否已有数据 —— 调用方据此决定要不要回落到文件 */
export async function hasWorkspace(db: D1Database, board: string): Promise<boolean> {
  try {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM board_items WHERE board=?")
      .bind(board)
      .first<{ n: number }>();
    return (row?.n ?? 0) > 0;
  } catch {
    return false;
  }
}

/** 更新单条状态（收录 / 拒绝），返回是否真的命中一行 */
export async function setItemStatus(
  db: D1Database,
  board: string,
  itemKey: string,
  status: ItemStatus,
): Promise<boolean> {
  const res = await db
    .prepare("UPDATE board_items SET status=?, updated_at=? WHERE board=? AND item_key=?")
    .bind(status, Date.now(), board, itemKey)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/** 批量更新状态，返回命中行数 */
export async function setItemsStatus(
  db: D1Database,
  board: string,
  itemKeys: readonly string[],
  status: ItemStatus,
): Promise<number> {
  if (itemKeys.length === 0) return 0;
  const stmt = db.prepare(
    "UPDATE board_items SET status=?, updated_at=? WHERE board=? AND item_key=?",
  );
  const now = Date.now();
  const batch = itemKeys.map((k) => stmt.bind(status, now, board, k));
  const results = await db.batch(batch);
  return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
}

/** 发布后清空工作区 */
export async function clearWorkspace(db: D1Database, board: string): Promise<void> {
  await db.prepare("DELETE FROM board_items WHERE board=?").bind(board).run();
}