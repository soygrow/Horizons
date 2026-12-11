/**
 * 「当前精选集合」的只读查询，给 API 侧门禁用。
 *
 * 为什么 API 需要它：精选名单的唯一权威在 D1 的 `app_config.site.featured`，
 * 但 API Worker 读不到构建产物。收入信号接口要放行「精选 domain」，
 * 就必须有一份服务端可查的同口径名单。
 *
 * 缓存 60 秒：后台保存后最多一分钟收紧/放宽到位，比每次请求查一次库划算。
 * 单实例内存缓存，多实例各持一份并不影响正确性（只影响生效延迟）。
 */
import { FEATURED_CONFIG_KEY, normalizeFeaturedConfig, type FeaturedBoard } from "@horizons/shared";

interface FeaturedDb {
  prepare(sql: string): {
    bind(...values: unknown[]): { first<T = Record<string, unknown>>(): Promise<T | null> };
  };
}

const TTL_MS = 60_000;

type CacheEntry = { keys: Partial<Record<FeaturedBoard, Set<string>>>; at: number; version: number };

let cache: CacheEntry | null = null;
let cacheGeneration = 0;

/** 后台保存配置后可主动失效，避免最长一分钟的「刚改完还是旧的」 */
export function invalidateFeaturedKeys(): void {
  cache = null;
  cacheGeneration += 1;
}

/**
 * 取某榜的精选 key 集合。
 *
 * 读库失败或配置缺失时返回 null —— 调用方必须把它当作「没有名单」，
 * 而不是「名单为空」：前者应回落到默认拒绝，后者会把该榜全锁掉。
 */
export async function featuredKeys(
  db: FeaturedDb,
  board: FeaturedBoard,
): Promise<Set<string> | null> {
  const now = Date.now();
  if (cache && now - cache.at < TTL_MS) return cache.keys[board] ?? null;

  const generation = cacheGeneration;
  let keys: Partial<Record<FeaturedBoard, Set<string>>> = {};

  try {
    /*
     * 列名是 `val`，不是 `value`。写错的代价是静默的：查询抛错 → catch 返回 null
     * → 门禁把「名单不存在」当成「一条都没放行」，于是公开版列表里明明公开的
     * 收入信号，在工具详情页卡片上全变成「会员内容」，后台怎么配精选都不生效。
     */
    const row = await db
      .prepare("SELECT val FROM app_config WHERE key = ?")
      .bind(FEATURED_CONFIG_KEY)
      .first<{ val: string }>();
    const cfg = normalizeFeaturedConfig(row?.val ? JSON.parse(row.val) : null);
    for (const [key, rule] of Object.entries(cfg.boards)) {
      if (!rule.items.length) continue;
      keys[key as FeaturedBoard] = new Set(rule.items);
    }
  } catch {
    return null;
  }

  // 期间被 invalidate 过就不要回写，避免把新名单覆盖成旧的
  if (generation === cacheGeneration) {
    cache = { keys, at: now, version: generation };
  }
  return keys[board] ?? null;
}