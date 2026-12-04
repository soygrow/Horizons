// Google Trends 非官方接口的最小客户端：会话持久化 + 限流识别 + 退避
// 只用于本地采集脚本；不进入前端构建。
import fs from "node:fs";
import path from "node:path";
import { exitLabel, proxyGet, rotateProxy } from "../proxy";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

let cookieHeader = "";
let cookieAt = 0;
/** 会话来源，只用于日志与自检 */
let cookieFrom: "none" | "env" | "disk" | "html" = "none";

export class RateLimitError extends Error {
  constructor(message = "Google Trends 返回 429") {
    super(message);
    this.name = "RateLimitError";
  }
}

/**
 * 出口本身不可用：explore 页被验证页挡住、拿不到任何 cookie。
 * 这种状态重试和退避都没意义（同一个 IP 只会继续被挡），只有换出口或者收工。
 */
export class ExitUnusableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExitUnusableError";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function baseHeaders(): Record<string, string> {
  return {
    "user-agent": UA,
    "accept-language": "en-US,en;q=0.9",
    accept: "application/json, text/plain, */*",
  };
}

const EXPLORE_PAGE = "https://trends.google.com/trends/explore?geo=US&hl=en-US";
/** Google 挡非浏览器流量时返回的验证页特征 */
const BLOCKED_PAGE = /unusual traffic|captcha|\/sorry\//i;

let warnedNoNid = false;

// ---------- 会话持久化 ----------

/**
 * 会话落盘位置。
 *
 * 整条链路里唯一会被 Google 机器人判定拦住的是 explore 这个 HTML 页，
 * 而它的作用只是发一个 NID cookie —— NID 一次能用数月。每轮都重新拉一遍
 * HTML 页，等于每天把 429 的暴露面重新放大一次；存到磁盘（CI 用
 * actions/cache 带回）之后，正常轮次完全不碰 HTML。
 * 文件里是会话凭据，所以 .cache/ 必须留在 .gitignore 里。
 */
const COOKIE_FILE = path.resolve(
  process.env.TRENDS_CACHE_DIR ?? path.join(process.cwd(), ".cache", "trends"),
  "cookie.json",
);
/** 内存副本有效期：进程内不必反复读盘 */
const COOKIE_MEMORY_MS = 6 * 3600_000;
/** 文件里的会话最多信 30 天（NID 实际能放数月，保守取一半） */
const COOKIE_MAX_AGE_MS = 30 * 86_400_000;

interface CookieFile {
  cookie: string;
  savedAt: string;
  /** 在哪个出口拿到的，排查时有用 */
  exit?: string;
}

let diskTried = false;

/**
 * 从环境变量或 .cache 恢复会话，命中就返回 true，调用方不必再碰 HTML 页。
 * TRENDS_COOKIE 优先级最高：CI 上可以直接用 Secret 灌一个已知可用的会话。
 */
function restoreCookie(): boolean {
  const fromEnv = (process.env.TRENDS_COOKIE ?? "").trim();
  if (fromEnv) {
    cookieHeader = fromEnv;
    cookieAt = Date.now();
    cookieFrom = "env";
    return true;
  }
  if (diskTried) return false;
  diskTried = true;
  try {
    const raw = JSON.parse(fs.readFileSync(COOKIE_FILE, "utf-8")) as Partial<CookieFile>;
    const age = Date.now() - Date.parse(raw.savedAt ?? "");
    if (!raw.cookie || !Number.isFinite(age) || age < 0 || age > COOKIE_MAX_AGE_MS) return false;
    cookieHeader = raw.cookie;
    cookieAt = Date.now();
    cookieFrom = "disk";
    console.log(
      `[trends] 载入落盘会话（${Math.round(age / 86_400_000)} 天前，来自 ${raw.exit ?? "未知出口"}）`,
    );
    return true;
  } catch {
    return false;
  }
}

function persistCookie(): void {
  if (!cookieHeader) return;
  try {
    fs.mkdirSync(path.dirname(COOKIE_FILE), { recursive: true });
    const body: CookieFile = {
      cookie: cookieHeader,
      savedAt: new Date().toISOString(),
      exit: exitLabel(),
    };
    fs.writeFileSync(COOKIE_FILE, JSON.stringify(body, null, 2), { mode: 0o600 });
  } catch (e) {
    // 写不进去只影响下一轮，不该让本轮采集失败
    console.warn(`[trends] 会话写盘失败：${e instanceof Error ? e.message : e}`);
  }
}

const COOKIE_FROM_LABEL = {
  env: "环境变量",
  disk: "落盘复用",
  html: "explore 页",
  none: "未知",
} as const;

/**
 * 当前会话来源，写进日志好判断 actions/cache 到底有没有命中。
 * 顺手把落盘会话读进来（零请求），否则调用方在还没发请求时只能看到「无会话」。
 */
export function cookieSummary(): string {
  if (!cookieHeader) restoreCookie();
  if (!cookieHeader) return "无会话（免 cookie 走接口）";
  return `${COOKIE_FROM_LABEL[cookieFrom]}会话`;
}

/**
 * 拉一次 explore 页面并接管 cookie。返回页面状态，让调用方能判断
 * 「出口被挡」（页面就不对）和「接口限流」（页面正常、api 429）的区别。
 */
async function fetchCookie(): Promise<{ status: number; nid: boolean; blocked: boolean }> {
  const res = await proxyGet(EXPLORE_PAGE, {
    headers: { ...baseHeaders(), accept: "text/html" },
    timeoutMs: 30_000,
  });
  const jar = res.setCookies();
  const html = await res.text().catch(() => "");
  const picked = jar
    .map((c) => c.split(";")[0].trim())
    .filter((c) => /^(NID|CONSENT|__Secure|AEC)/.test(c));
  cookieHeader = picked.join("; ");
  cookieAt = Date.now();
  cookieFrom = "html";
  const nid = picked.some((c) => c.startsWith("NID="));
  // 只有真拿到 NID 才值得存：没有 NID 的会话打接口照样 429
  if (nid) persistCookie();
  return {
    status: res.status,
    nid,
    blocked: BLOCKED_PAGE.test(html.slice(0, 4000)),
  };
}

/**
 * 确保有会话可用。
 *
 * 顺序刻意是 环境变量 → 落盘 → HTML 页：前两者零请求，
 * 只有确实没有会话时才去碰那个最容易被 429 判定的 HTML 页。
 */
async function bootstrapCookie(force = false): Promise<void> {
  if (!force && cookieHeader && Date.now() - cookieAt < COOKIE_MEMORY_MS) return;
  if (!force && restoreCookie()) return;
  const info = await fetchCookie();
  // 页面都打不开就没有会话可言，硬着头皮打 api 只是给封禁加码
  /*
   * 走到这里说明环境变量和落盘都没有会话，只能现取。
   * 体检结论：不带 cookie 时**任何出口**的接口都是 429，所以这句报错必须
   * 指向会话而不是 IP——否则下次 cookie 过期，看日志的人又去买代理。
   */
  if (info.status !== 200 || info.blocked) {
    throw new ExitUnusableError(
      `explore 页${info.blocked ? "被验证页拦截" : `返回 ${info.status}`}（${exitLabel()}），`
        + "且本地没有可用会话：不带 cookie 时换哪个出口都是 429，补 TRENDS_COOKIE 才有解",
    );
  }
  if (!info.nid && !warnedNoNid) {
    warnedNoNid = true;
    console.warn(`[trends] 出口 ${exitLabel()} 没拿到 NID cookie，接口可能直接 429`);
  }
}

/**
 * GET Trends 内部接口。429 抛 RateLimitError（由调用方熔断，不在这里死磕），
 * 5xx 做有限重试。
 *
 * 关键改动：不再「先 bootstrap 再请求」。没有可用会话时先空手打一次接口，
 * 被挡（401/403/429）才回头去取会话。如果接口本来就不挑 cookie，那么
 * 整条「explore 页 → 429」的路径直接绕开了，每天少一次暴露。
 */
export async function trendsGet(
  pathname: string,
  params: Record<string, string>,
): Promise<string> {
  const url = new URL(`https://trends.google.com${pathname}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  let lastError: unknown;
  /** 会话只确认一次：有落盘/环境里的就直接带上（零请求） */
  let sessionChecked = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!sessionChecked) {
        restoreCookie();
        sessionChecked = true;
      }
      const res = await proxyGet(url, {
        headers: { ...baseHeaders(), ...(cookieHeader ? { cookie: cookieHeader } : {}) },
        timeoutMs: 30_000,
      });
      // 没带 cookie 时 Google 会用 401/403/429 之一表示「没有会话」，
      // 先把这三种都当成「去取一次会话」而不是直接判限流
      if ((res.status === 401 || res.status === 403 || res.status === 429) && !cookieHeader) {
        if (attempt < 2) {
          await bootstrapCookie();
          continue;
        }
      }
      /*
       * 这里原本写着 `cookieHeader = ""`（下次换一个 cookie）。那句话是错的：
       * 唯一的 cookie 来源是环境变量/落盘，置空之后 restoreCookie() 又被
       * sessionChecked 挡在循环外，等于**永久**变成匿名请求。
       *
       * 实测（trends-probe，10 个出口 + 直连）：匿名请求在任何出口上都是 429，
       * 带 cookie 才是 200。所以清空 cookie 会把一次偶发限流放大成整轮报废——
       * 日志会连续打印「批量 429 → 已换到出口 X」，看似在换 IP，实际是拿爱
       * 匿名身份挨个撞墙，换到第 10 个也不会好。
       *
       * 429 只说明「这次太快」，该做的是退避或换出口，绝不能丢会话。
       */
      if (res.status === 429) {
        /*
         * 不再换出口。依据是实测：10 个不同 IP 共用同一个 cookie，被限流后
         * 逐个试过去**全部** 429；而同一个 cookie 单独请求任一出口都是 200。
         * 说明配额绑在会话上，换 IP 不解决问题，只会把「确认一次」放大成
         * 「确认十次」，每次还白等 3–7 秒；而且同一会话在 30 秒内连跳十个
         * 数据中心 IP，本身就是比限流更明显的机器特征。
         *
         * 退避交给上层 rateLimitWait（指数增长）。
         */
        throw new RateLimitError(`429 @ ${exitLabel()}`);
      }
      if (res.status >= 500) {
        lastError = new Error(`Trends ${pathname} ${res.status}`);
        await sleep(2000 * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        throw new Error(`Trends ${pathname} ${res.status}: ${(await res.text()).slice(0, 160)}`);
      }
      return await res.text();
    } catch (e) {
      if (e instanceof RateLimitError) throw e;
      lastError = e;
      const from = exitLabel();
      // 出口被挡：换出口是唯一出路，没有别的出口就直接把结论抛给上层
      if (e instanceof ExitUnusableError) {
        cookieHeader = "";
        if (rotateProxy()) {
          console.warn(`[trends] 出口 ${from} 不可用（${e.message}），切到 ${exitLabel()}`);
          continue;
        }
        throw e;
      }
      // 出口整体不可达（直连被墙 / 代理挂了）：先换出口再重试，别在这里耗死
      if (rotateProxy()) {
        console.warn(
          `[trends] 出口 ${from} 不可达（${e instanceof Error ? e.message.slice(0, 60) : e}），切到 ${exitLabel()}`,
        );
        continue;
      }
      await sleep(1500 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Trends 请求失败");
}

/** 去掉 Google 的 XSSI 前缀 )]}', */
export function stripXssi(text: string): string {
  return text.replace(/^\)\]\}',?\s*/, "");
}

// ---------- 出口自检 ----------

/**
 * 四列体检结果。只有把「哪一层被挡」拆开，才知道该修 HTML 页还是该换 IP。
 */
export interface ExitProbe {
  exit: string;
  /** ① explore 页（HTML）状态码，0 表示根本没连上 */
  html: number;
  nid: boolean;
  /** ② 不带任何 cookie 直接打 /trends/api/explore，0 表示没走到这一步 */
  anon: number;
  /** ③ 带上 cookie 打同一个接口，0 表示没有 cookie 可带 */
  authed: number;
  /** ④ Trending RSS 状态码（同域、不挑会话，用来证明域名没被整体拉黑） */
  rss: number;
  /** RSS 条目数，>0 说明「发现层」这条免费路是通的 */
  rssItems: number;
  /** 最终真拿到点数的那条路径 */
  via: "cookie" | "anon" | "rss" | "";
  /** 时间序列点数，>0 才算这个出口真能采曲线 */
  points: number;
  ms: number;
  ok: boolean;
  note: string;
}

/** 自检关键词：常年有量，能出数据就说明接口是通的 */
const PROBE_KEYWORD = "chatgpt";

interface ProbeWidget {
  id: string;
  token: string;
  request: unknown;
}

function apiUrl(pathname: string, params: Record<string, string>): URL {
  const url = new URL(`https://trends.google.com${pathname}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url;
}

interface ExploreCall {
  status: number;
  /** 200 但不是 JSON：多半被换成了验证页，状态码却仍然是 200 */
  json: boolean;
  ts?: ProbeWidget;
}

/** 直接打 explore 接口；cookie 由调用方显式给定，避免被模块级状态串味 */
async function probeExplore(geo: string, cookie: string): Promise<ExploreCall> {
  const req = {
    comparisonItem: [{ keyword: PROBE_KEYWORD, geo, time: "today 3-m" }],
    category: 0,
    property: "",
  };
  const res = await proxyGet(
    apiUrl("/trends/api/explore", { hl: "en-US", tz: "0", req: JSON.stringify(req) }),
    { headers: { ...baseHeaders(), ...(cookie ? { cookie } : {}) }, timeoutMs: 30_000 },
  );
  const text = await res.text();
  if (!res.ok) return { status: res.status, json: false };
  try {
    const widgets = (JSON.parse(stripXssi(text)) as { widgets?: ProbeWidget[] }).widgets ?? [];
    return { status: res.status, json: true, ts: widgets.find((w) => w.id === "TIMESERIES") };
  } catch {
    return { status: res.status, json: false };
  }
}

async function probePoints(
  ts: ProbeWidget,
  cookie: string,
): Promise<{ status: number; points: number }> {
  const res = await proxyGet(
    apiUrl("/trends/api/widgetdata/multiline", {
      hl: "en-US",
      tz: "0",
      req: JSON.stringify(ts.request),
      token: ts.token,
    }),
    { headers: { ...baseHeaders(), ...(cookie ? { cookie } : {}) }, timeoutMs: 30_000 },
  );
  const text = await res.text();
  if (!res.ok) return { status: res.status, points: 0 };
  try {
    const data = JSON.parse(stripXssi(text)) as { default?: { timelineData?: unknown[] } };
    return { status: res.status, points: data.default?.timelineData?.length ?? 0 };
  } catch {
    return { status: res.status, points: 0 };
  }
}

async function probeRss(geo: string): Promise<{ status: number; items: number }> {
  try {
    const res = await proxyGet(`https://trends.google.com/trending/rss?geo=${geo}`, {
      headers: { ...baseHeaders(), accept: "application/rss+xml, application/xml, text/xml" },
      timeoutMs: 20_000,
    });
    const xml = await res.text();
    return { status: res.status, items: (xml.match(/<item>/g) ?? []).length };
  } catch {
    return { status: 0, items: 0 };
  }
}

/**
 * 给单个出口做四列体检，把「哪一层被挡」摊开：
 *   ① RSS          同域、不挑会话 —— 它通了说明域名没被整体拉黑
 *   ② HTML explore 页 —— 唯一会被机器人判定拦住的入口（只为发 NID）
 *   ③ API 无 cookie —— 通了就意味着整条 HTML 路径可以跳掉
 *   ④ API 有 cookie —— 现有采集的真实姿势
 * 顺序按真实采集走，状态码原样带回（429 就是 429），
 * 这样「页面被挡」「没会话」「IP 限流」能当场分清。
 */
export async function probeExit(geo = "US"): Promise<ExitProbe> {
  const started = Date.now();
  const out: ExitProbe = {
    exit: exitLabel(),
    html: 0,
    nid: false,
    anon: 0,
    authed: 0,
    rss: 0,
    rssItems: 0,
    via: "",
    points: 0,
    ms: 0,
    ok: false,
    note: "",
  };
  const done = (note: string, ok = false): ExitProbe => {
    out.note = note;
    out.ok = ok;
    out.ms = Date.now() - started;
    return out;
  };
  const why = (code: number): string => (code === 429 ? "（限流）" : code === 0 ? "（没连上）" : "");

  try {
    // ① RSS：先确认这个出口到底能不能到 trends.google.com
    const rss = await probeRss(geo);
    out.rss = rss.status;
    out.rssItems = rss.items;

    // ② HTML 页：拿会话。被挡也不提前返回 —— 后面两列才是我们要的答案
    cookieHeader = "";
    const info = await fetchCookie();
    out.html = info.status;
    out.nid = info.nid;
    const htmlNote =
      info.status !== 200
        ? `explore 页 ${info.status}${why(info.status)}`
        : info.blocked
          ? "explore 页被验证页拦截"
          : "";
    const cookie = info.nid ? cookieHeader : "";

    // ③ 无 cookie 直接打接口
    const anon = await probeExplore(geo, "");
    out.anon = anon.status;

    // ④ 带 cookie 打同一个接口（没拿到 NID 就没这一列）
    const authed = cookie ? await probeExplore(geo, cookie) : null;
    if (authed) out.authed = authed.status;

    const usable =
      authed?.ts != null
        ? { ts: authed.ts, cookie }
        : anon.ts != null
          ? { ts: anon.ts, cookie: "" }
          : null;

    if (!usable) {
      const parts = [htmlNote];
      if (anon.status) {
        parts.push(
          `API 无 cookie ${anon.status}${why(anon.status)}${anon.status === 200 && !anon.json ? "（回的不是 JSON）" : ""}`,
        );
      }
      if (authed) parts.push(`API 有 cookie ${authed.status}${why(authed.status)}`);
      return done(parts.filter(Boolean).join("；") || "接口没返回 TIMESERIES");
    }

    out.via = usable.cookie ? "cookie" : "anon";
    const ml = await probePoints(usable.ts, usable.cookie);
    out.points = ml.points;
    if (ml.points === 0) {
      return done(`multiline ${ml.status}${why(ml.status)}：序列为空（没量或被软限流）`);
    }

    const notes = [out.via === "anon" ? "免 cookie 即可采" : "带 cookie 可采"];
    if (htmlNote) notes.push(`${htmlNote}，这条路径可以跳过`);
    return done(notes.join("；"), true);
  } catch (e) {
    return done(e instanceof Error ? e.message.slice(0, 70) : String(e));
  }
}