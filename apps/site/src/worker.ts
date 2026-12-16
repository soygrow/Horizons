/**
 * 站点 Worker：所有「同一份文件要按身份给不同内容」的路径都在这里分叉。
 *
 * 处理顺序（顺序本身是安全的一部分，改之前先读完）：
 *   1. /preview/*        管理员会话，进去才渲染（唯一会调用 Astro SSR 的路径）
 *   2. /pub/*            一律 404：公开版只作为「返回给 /tools 的内容」存在，
 *                        不能自己成为可访问 URL，否则等于多出一份可索引的重复站
 *   3. /data/*           白名单之外一律非会员 403（全量 JSON 是最大的一个洞）
 *   4. /opportunity /daily  整类会员内容，非会员给锁页。这两类各有一份保留
 *                        自身语境的专用锁页（pub/daily、pub/opportunity），
 *                        其余会员内容走通用锁页 membership
 *   5. 五张榜单           非会员拿 /pub 里的精选版，会员拿全量版
 *   6. /screenshots/*    R2 截图
 *   7. 其余              静态资产
 *
 * 两条不能动的底线：
 *
 * **会员响应必须显式覆写 cache-control。** 静态资产的默认头是 public 的，
 * 一旦 CDN 缓存了会员那份全量页，下一个人（匿名）拿到的就是全量。
 *
 * **锁页返回 200 + 原 URL，不做 302。** 302 会让搜索引擎判定为软跳转、
 * 也让读者看不清自己被拦的是哪一页；200 的代价是锁页本身必须 noindex
 * （否则每个被锁路径都会变成一份重复内容）。
 */
import { handle } from "@astrojs/cloudflare/handler";
import { resolveMember } from "@horizons/shared";
import { classify, normalizePath, under, type GateVerdict } from "./lib/gate";
import { readFilterState, searchRevenue, type RevenueSlim } from "./lib/revenue-search";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  IMAGES: { get(key: string): Promise<R2ObjectLike | null> };
  /** 与 API Worker 同一个 D1（admin_sessions 鉴权 + users.pro_until 会员判定） */
  DB?: {
    prepare(sql: string): {
      bind(...values: unknown[]): { first<T = Record<string, unknown>>(): Promise<T | null> };
    };
  };
  /** 与 API Worker 同一个会话密钥。未配置时门禁整体不生效（见 shared/member.ts） */
  SESSION_SECRET?: string;
}

interface R2ObjectLike {
  body: ReadableStream | null;
  httpEtag: string;
  writeHttpMetadata(headers: Headers): void;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

const SHOT_PREFIX = "/screenshots/";
const PREVIEW_PREFIX = "/preview";
const ADMIN_COOKIE = "hzn_admin";
const ADMIN_PAGE = "/admin";
/**
 * 公开版产物的物理前缀。
 *
 * 不能叫 /__pub：Astro 会忽略 pages 下任何以 `_` 开头的目录，
 * 页面根本不会被构建出来。所以实际目录是 pages/pub → /pub/*，
 * 再由本 Worker 对外一律 404（见 fetch 入口），只留内部取用。
 */
const PUB_PREFIX = "/pub";
const LOCK_PAGE = "/membership";
/**
 * 每日情报专用的锁页。
 *
 * 通用锁页是一张「会员专享」的墙，读者一点进来就离开了内容语境；
 * 日报不一样 —— 它的顶部本来就在讲「这份东西长什么样」，把那一段留住、
 * 只在正文位置放一句订阅提醒，比换一张墙有效得多。
 * 产物在 pages/pub/daily，与公开版榜单同目录：只能由本 Worker 取用，直连 404。
 */
const DAILY_LOCK_PAGE = "/pub/daily";
/**
 * 机会榜专用的锁页。
 *
 * 通用锁页是三档价格的墙，机会榜的读者落地时想的却是「这周有什么能做的」。
 * 这份锁页保留同一份页头与同一份收录原则，只把正文那 5 条换成订阅提醒 ——
 * 头尾和会员看到的一致，人不会觉得自己被踢出了这个频道。
 *
 * 顺带解决一个死链：会员版的「历史机会归档」指向 /opportunity/archive，
 * 而 archive 也被锁，点过去仍返回锁页（URL 变了内容没变）。锁页里那个入口只写「会员可见」。
 *
 * 产物在 pages/pub/opportunity，与公开版榜单同目录：只能由本 Worker 取用，直连 404。
 */
const OPPORTUNITY_LOCK_PAGE = "/pub/opportunity";
/** 一期详情的路径形态，探测时用它从 URL 里取出期号 */
const DIGEST_DAY_RE = /^\/daily\/(\d{4}-\d{2}-\d{2})$/;

/** 截图按域名命名、内容极少变化，给长缓存；入口 URL 不变，改图时可用域名后缀或清缓存 */
const CACHE_CONTROL = "public, max-age=604800, stale-while-revalidate=86400";

/** 公开版对所有匿名一致，可以进共享缓存；浏览器侧必须回源，避免会员刚登录还看到旧的公开版 */
const PUBLIC_CACHE = "public, max-age=0, s-maxage=60, stale-while-revalidate=300";

/** 会员版/私有数据：只允许浏览器自己缓存，且每次使用前必须回源确认 */
const PRIVATE_CACHE = "private, max-age=0, must-revalidate";

/* ------------------------------ 预览鉴权（原有） ------------------------------ */

function isPreviewPath(pathname: string): boolean {
  return pathname === PREVIEW_PREFIX || pathname.startsWith(`${PREVIEW_PREFIX}/`);
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

/** 与 API 的 readSession 保持同一口径：库里只存 sha256(token) */
async function isAdminSession(request: Request, env: Env): Promise<boolean> {
  const token = readCookie(request.headers.get("cookie"), ADMIN_COOKIE);
  if (!token || token.length < 20 || token.length > 128) return false;
  // 没绑 D1 时宁可拦下，也不放行未发布内容
  if (!env.DB) return false;

  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const tokenHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");

  try {
    const row = await env.DB.prepare("SELECT expires_at FROM admin_sessions WHERE token_hash = ?")
      .bind(tokenHash)
      .first<{ expires_at: number }>();
    return !!row && row.expires_at > Date.now();
  } catch {
    // 查库失败时按未授权处理（fail closed）
    return false;
  }
}

/**
 * 静态资产本身可能带公共缓存头，鉴权后的响应必须改掉，
 * 否则 CDN / 浏览器缓存会把未发布内容存下来，鉴权等于没做。
 */
function privateResponse(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("cache-control", "private, no-store");
  headers.set("x-robots-tag", "noindex, nofollow");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function servePreview(
  request: Request,
  env: Env,
  ctx: ExecutionContextLike,
  url: URL,
): Promise<Response> {
  if (!(await isAdminSession(request, env))) {
    const next = encodeURIComponent(url.pathname + url.search);
    return new Response(null, {
      status: 302,
      headers: { location: `${ADMIN_PAGE}?next=${next}`, "cache-control": "no-store" },
    });
  }
  return privateResponse(await handle(request, env as never, ctx as never));
}

/* ------------------------------ 静态资产取用 ------------------------------ */

/**
 * 从资产层取一份产物。
 *
 * 这里刻意用 ASSETS.fetch 而不是 handle：/pub 不在 Astro 的路由表里
 * （它是构建产物，不是页面），走 SSR 入口只会拿到 404。
 * 注意 ASSETS.fetch 不受 run_worker_first 影响 —— 这就是「Worker 自己能读、
 * 外部访问一律 404」的实现方式。
 */
async function fetchAsset(path: string, url: URL, env: Env): Promise<Response | null> {
  let target: string;
  try {
    target = new URL(path, url.origin).toString();
  } catch {
    return null;
  }
  try {
    return await env.ASSETS.fetch(new Request(target, { method: "GET" }));
  } catch {
    return null;
  }
}

function withCache(res: Response, cacheControl: string, robots?: string): Response {
  const headers = new Headers(res.headers);
  headers.set("cache-control", cacheControl);
  if (robots) headers.set("x-robots-tag", robots);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * 只有 /data/* 这种「不做锁页、直接拒绝」的请求会走到这里。
 *
 * 打一行结构化日志：线上如果某天突然出现大量 403，多半是前端又多了一个
 * 去拉全量 JSON 的调用点 —— 有这行日志才能一眼看出是哪个路径。
 * 榜单路径不会记（它们给的是公开版，不是拒绝）。
 */
function forbidden(path?: string, reason?: string): Response {
  if (path) console.log(JSON.stringify({ evt: "gate_deny", path, reason: reason ?? null }));
  return new Response(JSON.stringify({ error: "members_only" }), {
    status: 403,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * 锁页：把 /membership 的内容以 200 返回，URL 保持原样。
 * 锁页本身必须 noindex —— 否则每个被锁路径都会以同一份内容进索引。
 *
 * 带 `?probe=` 的请求额外回写一个 `x-digest-rev`：推送脚本要确认「线上这一版
 * 就是刚生成的那一版」才能把详情链接带上（见 scripts/fetch/daily/page-ready.ts）。
 * 门禁上线后，匿名拿到的 /daily/<date> 是同一份锁页，里面没有那一期的
 * data-digest-rev，探测只能一直判「页面还没上线」，于是每条推送都退化成无链接
 * （12-11 就是这样）。所以这里替它把版本戳从**静态产物**里读出来放进响应头 ——
 * 只给探测请求、只泄漏一个时间戳，正文一个字都不外露。
 */
async function lockResponse(url: URL, env: Env): Promise<Response> {
  // 被锁的品类各有自己的锁页：日报保留情报语境、机会榜保留榜单语境，
  // 其余会员内容仍走通用锁页
  const path = normalizePath(url.pathname);
  const page = under(path, "/daily")
    ? DAILY_LOCK_PAGE
    : under(path, "/opportunity")
      ? OPPORTUNITY_LOCK_PAGE
      : LOCK_PAGE;
  const res = await fetchAsset(page, url, env);
  if (!res || res.status !== 200) {
    // 锁页缺失时宁可 403，也不能退化成「放行」或「404 掉整站」
    return forbidden();
  }
  const locked = withCache(res, "no-store", "noindex, nofollow");

  if (!url.searchParams.has("probe")) return locked;
  const day = DIGEST_DAY_RE.exec(path)?.[1];
  if (!day) return locked;
  const rev = await digestRev(`/daily/${day}`, url, env);
  if (!rev) return locked;

  const headers = new Headers(locked.headers);
  headers.set("x-digest-rev", rev);
  return new Response(locked.body, { status: locked.status, statusText: locked.statusText, headers });
}

/** 从静态产物里抠出这一期的版本戳；页面还不存在（构建没跑完）时返回 null */
async function digestRev(pagePath: string, url: URL, env: Env): Promise<string | null> {
  const res = await fetchAsset(pagePath, url, env);
  if (!res || res.status !== 200) return null;
  const html = await res.text();
  return /data-digest-rev="([^"]+)"/.exec(html)?.[1] ?? null;
}

/**
 * 非会员访问榜单：先找该路径的公开版，找不到就锁页。
 *
 * 榜单首页与分页都落到公开版第一页：分页的每一页都能用来重建整张榜，
 * 所以公开版根本不分页。
 */
async function publicBoard(
  path: string,
  verdict: GateVerdict,
  url: URL,
  env: Env,
): Promise<Response> {
  const root = verdict.root as string;
  const isList = verdict.list === true;

  const target = isList ? `${PUB_PREFIX}${root}` : `${PUB_PREFIX}${path}`;
  const res = await fetchAsset(target, url, env);
  if (res && res.status === 200) return withCache(res, PUBLIC_CACHE);

  // 非精选条目：没有公开版详情，但也不该 404 —— 回到该榜公开版第一页
  if (!isList) {
    const list = await fetchAsset(`${PUB_PREFIX}${root}`, url, env);
    if (list && list.status === 200) return withCache(list, PUBLIC_CACHE);
  }
  return lockResponse(url, env);
}

/* --------------------------------- 门禁 --------------------------------- */

/**
 * @returns 命中门禁时的响应；返回 null 表示「不归我管」，交给后续流程
 */
async function serveGated(
  request: Request,
  env: Env,
  url: URL,
  verdict: GateVerdict,
): Promise<Response | null> {
  if (verdict.kind === "other") return null;

  /*
   * 只读站点：这些路径上出现别的 method 一律 405，**不能交回默认处理**。
   *
   * 这条是绕过实测出来的：POST /tools 落到 Astro 的 SSR 入口时，渲染的是
   * 会员版页面（全量 22 行），而静态资产对 method 并不敏感 ——
   * 等于把「换个 method」当成了一把钥匙。405 同时挡掉 PUT/DELETE 之类的探测。
   */
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), {
      status: 405,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        allow: "GET, HEAD",
      },
    });
  }

  const path = normalizePath(url.pathname);

  // /data 白名单不是会员内容，照常给；但必须在这里返回，
  // 落到下面的 handle() 会因为它是构建产物（不在 Astro 路由表里）而 404
  if (verdict.kind === "data" && verdict.publicData) {
    const res = await fetchAsset(path, url, env);
    return res ?? new Response("Not Found", { status: 404 });
  }

  /**
   * 唯一的一处「放行判断」。resolveMember 内部已处理：
   * 未配置密钥/未绑库 → enforced=false（整站回到旧行为）；
   * D1 抖动 → member=true（不误伤付费用户）；
   * 其余情况按签名 + pro_until 判。
   */
  const state = await resolveMember(request.headers.get("cookie"), env);
  const allowed = !state.enforced || state.member;

  if (verdict.kind === "data") {
    if (!allowed) return forbidden(path, state.reason);
    const res = await fetchAsset(path, url, env);
    return res ? withCache(res, PRIVATE_CACHE) : forbidden(path, "asset_missing");
  }

  if (verdict.kind === "locked") {
    if (!allowed) return lockResponse(url, env);
    const res = await fetchAsset(path, url, env);
    return res ? withCache(res, PRIVATE_CACHE) : lockResponse(url, env);
  }

  // 五张榜
  if (allowed) {
    const res = await fetchAsset(path, url, env);
    return res ? withCache(res, PRIVATE_CACHE) : lockResponse(url, env);
  }

  return publicBoard(path, verdict, url, env);
}

/* ---------------------- 收入榜检索（R2，只回 20 行） ---------------------- */

/**
 * 收入榜搜索接口。
 *
 * 为什么不是 `/api/*`：那个前缀被 horizons-api 的路由（horizons.tools/api/*）
 * 整段接管，请求根本到不了这个 Worker。`/revenue/*` 本来就在 run_worker_first
 * 里，`/revenue/search` 又不在静态产物的 getStaticPaths 中，正好可以在这里拦。
 *
 * 数据住在 R2（私有对象，没有公网 URL）：浏览器最多拿到当前页 20 行，
 * 全量精简数据只在 Worker ↔ R2 之间流动，不落进任何用户手里。
 */
const REVENUE_SEARCH_PATH = "/revenue/search";
const REVENUE_R2_KEY = "data/revenue/current.json";
/** 精简数据 60 秒内复用：同一 isolate 的连续搜索不重复读 R2 */
const REVENUE_CACHE_MS = 60_000;
/** 单账号每分钟上限。只在 isolate 内存里计数，重启即清零 —— 零依赖，够挡住脚本 */
const REVENUE_RATE_LIMIT = 60;

let revenueCache: { at: number; data: RevenueSlim } | null = null;
const revenueHits = new Map<string, { n: number; reset: number }>();

function rateLimited(key: string): boolean {
  const now = Date.now();
  const cur = revenueHits.get(key);
  if (!cur || cur.reset <= now) {
    revenueHits.set(key, { n: 1, reset: now + 60_000 });
    return false;
  }
  cur.n += 1;
  return cur.n > REVENUE_RATE_LIMIT;
}

async function loadRevenue(env: Env): Promise<RevenueSlim | null> {
  if (revenueCache && Date.now() - revenueCache.at < REVENUE_CACHE_MS) return revenueCache.data;
  const obj = await env.IMAGES.get(REVENUE_R2_KEY);
  if (!obj?.body) return null;
  const data = (await new Response(obj.body).json()) as RevenueSlim;
  revenueCache = { at: Date.now(), data };
  return data;
}

async function serveRevenueSearch(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), {
      status: 405,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        allow: "GET, HEAD",
      },
    });
  }

  const state = await resolveMember(request.headers.get("cookie"), env);
  if (state.enforced && !state.member) return forbidden(url.pathname, state.reason);

  const key = state.user?.id || request.headers.get("cf-connecting-ip") || "anon";
  if (rateLimited(key)) {
    return new Response(JSON.stringify({ error: "too_many_requests" }), {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": "60",
      },
    });
  }

  const query = readFilterState(url.searchParams);
  const batch = url.searchParams.get("batch") || "";
  const data = await loadRevenue(env);

  /*
   * R2 没数据时不要回空列表：前端会把它当成「筛选结果为空」，用户看到
   * 「没有符合条件的站」而实际是搜索不可用。503 让前端保留静态列表并提示。
   */
  if (!data) {
    console.log(JSON.stringify({ evt: "revenue_search_missing", key: REVENUE_R2_KEY }));
    return new Response(JSON.stringify({ error: "search_unavailable" }), {
      status: 503,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": "30",
      },
    });
  }

  /* 页面是构建期这一批、R2 已经是下一批时，宁可让前端整页刷新，也不要混版 */
  if (batch && data.batchId && batch !== data.batchId) {
    return new Response(JSON.stringify({ error: "batch_mismatch", batchId: data.batchId }), {
      status: 409,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const t0 = Date.now();
  const result = searchRevenue(data, query);
  console.log(
    JSON.stringify({
      evt: "revenue_search",
      key,
      board: query.board,
      q: query.q,
      page: result.page,
      total: result.total,
      ms: Date.now() - t0,
    }),
  );

  const body = JSON.stringify({ ok: true, batchId: data.batchId, ...result });
  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

/* --------------------------------- 入口 --------------------------------- */

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);
    const verdict = classify(url.pathname);
    const path = normalizePath(url.pathname);

    if (isPreviewPath(path)) return servePreview(request, env, ctx, url);

    if (path === REVENUE_SEARCH_PATH) return serveRevenueSearch(request, env, url);

    /*
     * 收入榜全量 JSON 已下线。
     *
     * 页面早就改成「首屏 20 行静态 + 本地显隐」，这个文件没有任何消费者，
     * 但对会员来说它仍是一次 8.6MB 的完整批次下载。410 比 404 更明确：
     * 不是「文件丢了」，是「这个出口被有意关掉了」。
     */
    if (path === "/data/revenue.json") {
      return new Response(JSON.stringify({ error: "gone", hint: "使用 /revenue/search" }), {
        status: 410,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // 公开版只能被 Worker 内部取用；直连一律 404，避免多出一份可索引的重复站
    if (verdict.kind === "pub") {
      return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store" } });
    }

    const gated = await serveGated(request, env, url, verdict);
    if (gated) return gated;

    /*
     * 交给 Astro 的 SSR 入口，而不是直接 ASSETS.fetch。
     * 构建期 adapter 会起一个 workerd 预渲染服务器、通过内部路径向本 Worker
     * 索取静态路由表；把请求直接甩给 ASSETS 会让它拿到 404（构建就断在这）。
     * 生产环境其余路径由 run_worker_first 白名单挡在 Worker 之外，
     * 走不到这里，静态直出的性能不受影响。
     */
    if (!url.pathname.startsWith(SHOT_PREFIX)) {
      return handle(request, env as never, ctx as never);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    let key: string;
    try {
      key = decodeURIComponent(url.pathname.slice(SHOT_PREFIX.length));
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    // 只允许桶内平铺的文件名，挡掉路径穿越
    if (!key || key.includes("..") || key.includes("/")) {
      return new Response("Not Found", { status: 404 });
    }

    const object = await env.IMAGES.get(key);
    // 尚未上传的站仍回落静态资产（通常是 404 页），不阻断整站
    if (!object) return env.ASSETS.fetch(request);

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("cache-control", CACHE_CONTROL);

    return new Response(request.method === "HEAD" ? null : object.body, { headers });
  },
};