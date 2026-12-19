/**
 * 首页精选（构建期读快照，不读 D1）。
 *
 * 唯一的配置入口是 `content/featured.json`，由 scripts/admin/hydrate-featured.ts
 * 从 `app_config.site.featured` 还原。这里不做任何二次编辑，也不允许页面各自解释配置。
 */
import raw from "../../../../content/featured.json";
import {
  FALLBACK_HOME_ROWS,
  FEATURED_BOARDS,
  isFeaturedBoard,
  normalizeFeaturedConfig,
  type FeaturedBoard,
  type FeaturedConfig,
} from "@horizons/shared";

export const featuredConfig: FeaturedConfig = normalizeFeaturedConfig(raw);

/**
 * 某榜没有配置精选时的回落条数。
 *
 * 值定义在 `@horizons/shared`：构建期用它决定公开版发布哪几个详情页，
 * 运行期 `/api/revenue/signal` 用同一个数决定匿名能看哪几条 ——
 * 两处各写一份就会漂移，最后表现为「收入榜页有数据、工具卡片说会员内容」。
 *
 * 之所以要回落：首次上线 / 后台把某榜清空时，首页不能整块消失。
 * 回落取「按名次前 N」，恰好也是榜单本身的说服力来源。
 */
export { FALLBACK_HOME_ROWS };

/**
 * 各榜「列表页自己的排序」。
 *
 * 回落必须跟着页面走，不能统一按 rank：模型榜按得分排、趋势词按趋势强度排，
 * 它们的数组顺序与展示顺序并不相同。用 rank 回落会让公开版前 10 和会员版前 10
 * 不是同一批条目 —— 读者会看到「同一条榜单两个首页」。
 */
type SortableRow = { rank: number } & Record<string, unknown>;

const BOARD_ORDER: Record<FeaturedBoard, (a: SortableRow, b: SortableRow) => number> = {
  tools: (a, b) => a.rank - b.rank,
  revenue: (a, b) => a.rank - b.rank,
  github: (a, b) => a.rank - b.rank,
  models: (a, b) =>
    Number(b.score) - Number(a.score) || String(a.name).localeCompare(String(b.name)),
  trends: (a, b) =>
    Number(b.sortOverall) - Number(a.sortOverall) ||
    Number(b.sortTrend) - Number(a.sortTrend) ||
    String(a.slug).localeCompare(String(b.slug)),
};

export interface FeaturedResolution<T> {
  rows: T[];
  /** 配置里有、当前榜单没有的 key。构建日志必须打出来，后台另有红标 */
  missing: string[];
  /** true = 该榜没有配置精选，用的是按名次前 N 的回落 */
  fallback: boolean;
}

/**
 * 把配置里的 key 映射成行，并**在这里**定好展示顺序。
 *
 * 契约：返回值已经排好序，调用方不需要、也不允许再按配置数组顺序渲染。
 *   - 精选路径：先取配置里的行，再交给 sortByRank —— 精选只回答「展示哪几条」，
 *     顺序一律由名次决定；配置里存的是上一次拖拽/勾选的旧顺序，名次一刷新就会
 *     出现「第一行 #273、第二行 #29」。
 *   - 回落路径（该榜没配精选）：按各榜自己的口径取前 N，见 BOARD_ORDER。
 *
 * 排序放在这里而不是各页面：公开版有 5 个列表页 + 首页，任何一处漏掉就会重新
 * 出现乱序；新增榜单时也不必记得「还要再包一层」。
 *
 * 排序只在构建期对内存里的几十行做一次，不读 D1/R2 —— 千万不要为了「按名次
 * 分页」把这件事下推到查询层，那会变成每次 PV 的行读取。
 */
export function resolveFeatured<T extends { rank: number }>(
  board: FeaturedBoard,
  rows: T[],
  keyOf: (row: T) => string,
): FeaturedResolution<T> {
  const rule = featuredConfig.boards[board];
  if (!rule.on) return { rows: [], missing: [], fallback: false };

  if (rule.items.length === 0) {
    const order = BOARD_ORDER[board];
    const sorted = [...(rows as unknown as SortableRow[])].sort(order);
    return { rows: sorted.slice(0, FALLBACK_HOME_ROWS) as unknown as T[], missing: [], fallback: true };
  }

  const byKey = new Map(rows.map((row) => [keyOf(row), row]));
  const out: T[] = [];
  const missing: string[] = [];
  for (const key of rule.items) {
    const row = byKey.get(key);
    if (row) out.push(row);
    else missing.push(key);
  }
  return { rows: sortByRank(out), missing, fallback: false };
}

/**
 * 首页展示顺序：名次小的在前，没有名次（rank<=0 或缺失，如已下榜的趋势词）排最后。
 *
 * 精选只回答「展示哪几条」，顺序一律交还给名次。存量数据一刷新名次就会变，
 * 若还按配置里存的旧顺序渲染，首页会出现第一行 #273、第二行 #29 这种读不通的排列
 * —— 榜单的说服力全靠名次递增，顺序一乱，读者第一眼看到的就是「这榜不可信」。
 *
 * 排序必须发生在取完精选之后：早排会让「按名次前 N」的回落和精选走成两套语义。
 */
export function sortByRank<T extends { rank: number }>(rows: T[]): T[] {
  const key = (row: T): number => (row.rank > 0 ? row.rank : Number.POSITIVE_INFINITY);
  return [...rows].sort((a, b) => key(a) - key(b));
}

/** 首页板块是否启用（后台可以单榜关闭，但保留已选条目） */
export function featuredBoardOn(board: string): boolean {
  return isFeaturedBoard(board) ? featuredConfig.boards[board].on : false;
}

/**
 * 配置与当前数据的一致性摘要，构建时打日志用。
 * 只在真有缺失时输出，避免正常构建刷屏。
 */
export function reportFeaturedMisses(
  resolutions: Partial<Record<FeaturedBoard, FeaturedResolution<unknown>>>,
): void {
  for (const board of FEATURED_BOARDS) {
    const res = resolutions[board];
    if (!res || res.missing.length === 0) continue;
    console.warn(
      `[featured] ${board} 有 ${res.missing.length} 条精选已不在当前榜单，首页将跳过：` +
        `${res.missing.slice(0, 10).join(", ")}${res.missing.length > 10 ? " …" : ""}`,
    );
  }
}