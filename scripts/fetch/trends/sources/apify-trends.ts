/**
 * Apify 上的 Google Trends Actor，作为 Google 内部接口被限流时的兜底通道。
 *
 * 为什么是 automationnation/google-trends-scraper，而不是 Apify 官方那个：
 * 官方 apify/google-trends-scraper 按 **dataset 行** 计费（$3/1000 行），
 * 一条 90 天日线就是 90 行，487 个词一轮约 $131；这一个按
 * **关键词 × 地区 × 时间范围** 算一份报告（$1/1000 份），一轮不到 $1。
 * 而且官方那个 30 天成功率只有 60%（超时占 25%），不适合定时任务。
 *
 * 输入输出刻意与 google-trends.ts 对齐（同名字段、同 0–100 语义、同 weak/missing
 * 分类），所以上层 run.ts 不需要知道数据是哪个通道来的。
 */
import type { TrendSeries } from "@horizons/shared";
import {
  KEEP_POINTS,
  TIME_RANGE,
  WEAK_PEAK,
  type BatchInterest,
  type InterestResult,
  type TrendingRssItem,
} from "./google-trends";
import { sleep } from "../http";

/** Actor 内建住宅代理升级与独立会话，这是它能在 429 下仍然出数的原因 */
const ACTOR = "automationnation~google-trends-scraper";
const APIFY_API = "https://api.apify.com/v2";
/**
 * Actor 自身的运行上限（秒）。
 *
 * 不能用 run-sync-get-dataset-items：那个接口的硬顶是 300 秒，而这个 actor
 * 首次调用要先 build 镜像、之后每批还要走住宅代理抓 Google，一批 5 词
 * 很容易超过 5 分钟——同步接口会在 build 完成前就 abort，看起来像
 * 「通道不可用」，实际只是没人给它时间。改成异步 run 后等待时长由我们决定。
 */
const RUN_TIMEOUT_SEC = 600;
/** 客户端最多等这么久，超了主动 abort，别让一批词占住整轮 */
const MAX_WAIT_MS = 10 * 60_000;
/** 轮询时让服务端最多阻塞这么久（长轮询），10 分钟只要十来个请求 */
const POLL_WAIT_SEC = 60;
/** 2GB 足够（纯 HTTP 抓取），按 $0.20/CU 计约 $0.0017/次 */
const RUN_MEMORY_MB = 2048;

export function hasApifyToken(): boolean {
  return !!(process.env.APIFY_TOKEN ?? "").trim();
}

/**
 * 兜底通道本身不可用：token 失效、额度耗尽、Actor 被下架。
 * 这类错误必须让调用方**回退到 Google**，而不是让整轮采集跟着报废——
 * 兜底通道挂了不能把主通道也一起拖下水。
 */
export class ApifyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApifyUnavailableError";
  }
}

/** 认证 / 计费 / Actor 不存在：换多少次都不会好 */
const FATAL_STATUS = new Set([401, 402, 403, 404]);

/* ------------------------------ 宽容解析 ------------------------------ */

/*
 * Actor 的字段名在不同版本间会漂（官方词表是 interestOverTime_timelineData，
 * 社区版有的写 timelineData / interestOverTime）。这里不赌某一个，
 * 按优先级试一遍——拿不到就退化成「这个词无数据」，比整批崩掉好。
 */

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function firstArray(o: Record<string, unknown>, keys: string[]): unknown[] | null {
  for (const k of keys) {
    const v = o[k];
    if (Array.isArray(v) && v.length > 0) return v;
  }
  return null;
}

function firstString(o: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** epoch 秒 / epoch 毫秒 / ISO 字符串 / 区间文本，统一成 YYYY-MM-DD */
function pointDate(p: Record<string, unknown>): string | null {
  const raw = p.time ?? p.timestamp ?? p.date ?? p.formattedTime ?? p.formattedAxisTime;
  if (raw == null) return null;
  const n = num(raw);
  if (n != null) {
    const ms = n > 1e12 ? n : n * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  if (typeof raw === "string") {
    const t = Date.parse(raw);
    if (!Number.isNaN(t)) return new Date(t).toISOString().slice(0, 10);
  }
  return null;
}

/** 多词对比时 value 是数组（按 comparisonItem 位置），单词时可能是数字 */
function pointValue(p: Record<string, unknown>): number | null {
  const raw = p.value ?? p.values ?? p.interest;
  if (Array.isArray(raw)) return num(raw[0]);
  return num(raw);
}

function toSeries(item: Record<string, unknown>): { start: string; values: number[] } | null {
  const points = firstArray(item, [
    "interestOverTime_timelineData",
    "interestOverTime_timeline",
    "interestOverTime",
    "timelineData",
    "timeline",
    "interest_over_time",
  ]);
  if (!points) return null;

  const rows: { date: string; value: number }[] = [];
  for (const p of points) {
    if (!p || typeof p !== "object") continue;
    const point = p as Record<string, unknown>;
    const date = pointDate(point);
    const value = pointValue(point);
    if (date && value != null) rows.push({ date, value });
  }
  if (rows.length === 0) return null;

  rows.sort((a, b) => a.date.localeCompare(b.date));
  const kept = rows.slice(Math.max(0, rows.length - KEEP_POINTS));
  const values = kept.map((r) => Math.max(0, Math.round(r.value)));
  if (values.every((v) => v === 0)) return null;
  return { start: kept[0].date, values };
}

function keywordOf(item: Record<string, unknown>): string {
  return firstString(item, ["searchTerm", "keyword", "term", "query", "search_term"]).toLowerCase();
}

/** relatedQueries 可能是数组，也可能是 { top: [], rising: [] } */
function relatedOf(item: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const collect = (g: unknown): void => {
    if (!Array.isArray(g)) return;
    for (const q of g) {
      const s =
        typeof q === "string"
          ? q
          : q && typeof q === "object"
            ? firstString(q as Record<string, unknown>, ["query", "term", "title", "keyword"])
            : "";
      if (s) out.add(s);
    }
  };
  for (const key of [
    "relatedQueries",
    "relatedQueries_top",
    "relatedQueriesTop",
    "relatedQueries_rising",
    "relatedQueriesRising",
  ]) {
    const v = item[key];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      collect((v as Record<string, unknown>).top);
      collect((v as Record<string, unknown>).rising);
    } else {
      collect(v);
    }
  }
  return [...out].slice(0, 12);
}

/* ------------------------------ Actor 调用 ------------------------------ */

/** 终态：这些状态不会再变，出现即判失败 */
const DONE_BAD = new Set(["FAILED", "ABORTED", "TIMED-OUT"]);

async function callActor(input: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  const token = (process.env.APIFY_TOKEN ?? "").trim();
  if (!token) throw new ApifyUnavailableError("未配置 APIFY_TOKEN，无法回落到 Apify");

  const q = (extra: Record<string, string> = {}): string =>
    new URLSearchParams({ token, ...extra }).toString();
  const words = Array.isArray(input.searchTerms) ? input.searchTerms.length : 1;
  const startedAt = Date.now();

  /* 1) 启动 run。这一步本身要快，30 秒不回来说明网络或服务端有问题 */
  let runId: string;
  let datasetId: string;
  try {
    const res = await fetch(
      `${APIFY_API}/acts/${ACTOR}/runs?${q({
        memory: String(RUN_MEMORY_MB),
        timeout: String(RUN_TIMEOUT_SEC),
      })}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      if (FATAL_STATUS.has(res.status)) {
        throw new ApifyUnavailableError(`Apify ${res.status}：${body}`);
      }
      throw new Error(`Apify 启动失败 ${res.status}：${body}`);
    }
    const payload = (await res.json()) as {
      data?: { id?: unknown; defaultDatasetId?: unknown };
    };
    runId = String(payload.data?.id ?? "");
    datasetId = String(payload.data?.defaultDatasetId ?? "");
    if (!runId || !datasetId) throw new Error("Apify 未返回 runId / datasetId");
  } catch (e) {
    if (e instanceof ApifyUnavailableError) throw e;
    throw new Error(`Apify 启动失败：${e instanceof Error ? e.message : String(e)}`);
  }

  /*
   * 2) 长轮询。waitForFinish 让一次请求最多阻塞 60 秒，10 分钟下来只有十来个
   *    请求；轮询偶发 5xx 或超时不该判死整批，睡 3 秒接着问。
   */
  for (;;) {
    if (Date.now() - startedAt > MAX_WAIT_MS) {
      void abortRun(token, runId);
      throw new Error(
        `Apify 超过 ${Math.round(MAX_WAIT_MS / 60_000)} 分钟未完成（已取消该 run）`,
      );
    }
    let status = "";
    let message = "";
    try {
      const res = await fetch(
        `${APIFY_API}/actor-runs/${runId}?${q({ waitForFinish: String(POLL_WAIT_SEC) })}`,
        { signal: AbortSignal.timeout((POLL_WAIT_SEC + 30) * 1000) },
      );
      if (!res.ok) {
        await sleep(3_000);
        continue;
      }
      const payload = (await res.json()) as {
        data?: { status?: unknown; statusMessage?: unknown };
      };
      status = String(payload.data?.status ?? "");
      message = String(payload.data?.statusMessage ?? "");
    } catch {
      await sleep(3_000);
      continue;
    }
    if (status === "SUCCEEDED") break;
    if (DONE_BAD.has(status)) throw new Error(`Apify run ${status}：${message || "无详情"}`);
  }

  /* 3) 取结果 */
  const res = await fetch(
    `${APIFY_API}/datasets/${datasetId}/items?${q({ clean: "true", format: "json" })}`,
    { signal: AbortSignal.timeout(60_000) },
  );
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new Error(`Apify 取数据失败 ${res.status}：${body}`);
  }
  const data: unknown = await res.json();
  if (!Array.isArray(data)) throw new Error("Apify 返回的不是 dataset 数组");

  // 每批耗时是最需要盯的数字：它决定本轮到底跑不跑得完
  console.log(
    `[apify] ${words} 词完成，用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒`,
  );
  // 失败/无数据时 actor 会塞 notice 行，别把它当成一个关键词
  return data.filter(
    (x): x is Record<string, unknown> =>
      !!x && typeof x === "object" && (x as Record<string, unknown>).type !== "notice",
  );
}

/** 放弃时尽力取消，避免它继续占并发和计算额度 */
async function abortRun(token: string, runId: string): Promise<void> {
  try {
    await fetch(`${APIFY_API}/actor-runs/${runId}/abort?token=${token}`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    /* 取消失败无所谓，run 自己会到 timeout 结束 */
  }
}

/* ------------------------------ 对外接口 ------------------------------ */

/**
 * 单词曲线。单词请求时 actor 内部归一化到该词自己的峰值（接近 100），
 * 与 Google 单字请求语义一致。
 */
export async function fetchInterestApify(
  keyword: string,
  geo: string,
  withRelated = true,
): Promise<InterestResult> {
  const items = await callActor({
    searchTerms: [keyword],
    geo,
    timeRange: TIME_RANGE,
    compareAll: false,
  });
  const want = keyword.trim().toLowerCase();
  const hit = items.find((i) => keywordOf(i) === want) ?? items[0];
  const parsed = hit ? toSeries(hit) : null;
  if (!parsed) throw new Error(`空序列：${keyword}`);

  const series: TrendSeries = { start: parsed.start, stepDays: 1, values: parsed.values };
  return {
    series,
    relatedQueries: withRelated && hit ? relatedOf(hit) : [],
  };
}

/**
 * 批量曲线。一次最多 5 个词（与 Google 的 comparisonItem 上限一致），
 * 组内归一化到 100——和 fetchInterestBatch 的处理完全相同，
 * 所以 weak/missing 的下游逻辑（弱词回捞）不用改。
 */
export async function fetchInterestBatchApify(
  keywords: string[],
  geo: string,
): Promise<BatchInterest> {
  const items = await callActor({
    searchTerms: keywords,
    geo,
    timeRange: TIME_RANGE,
    compareAll: false,
  });

  const byKey = new Map<string, Record<string, unknown>>();
  for (const it of items) {
    const k = keywordOf(it);
    if (k) byKey.set(k, it);
  }
  // actor 偶尔只返回有量的词：按请求顺序逐个认领，认不到就是 missing
  if (items.length === 1 && keywords.length > 1 && byKey.size === 0) {
    byKey.set(keywords[0].toLowerCase(), items[0]);
  }

  const parsed = new Map<string, { start: string; values: number[] }>();
  for (const kw of keywords) {
    const it = byKey.get(kw.trim().toLowerCase());
    const s = it ? toSeries(it) : null;
    if (s) parsed.set(kw, s);
  }
  if (parsed.size === 0) throw new Error(`空序列：${keywords.join(" / ")}`);

  /*
   * 组内归一化。Actor 的 compareAll=false 已经在组内互比，理论上峰值就是 100；
   * 但实测不同版本有时按 compareAll 尺度返回（峰值低于 100），
   * 再归一化一次是幂等的，却能保证 weak 判断（< WEAK_PEAK）不误伤。
   */
  let groupPeak = 0;
  for (const s of parsed.values()) {
    for (const v of s.values) if (v > groupPeak) groupPeak = v;
  }
  const scale = groupPeak > 0 ? 100 / groupPeak : 1;

  const series = new Map<string, TrendSeries>();
  const weak: string[] = [];
  const missing: string[] = [];

  for (const kw of keywords) {
    const s = parsed.get(kw);
    if (!s) {
      missing.push(kw);
      continue;
    }
    const scaled = s.values.map((v) => Math.max(0, Math.round(v * scale)));
    const peak = Math.max(0, ...scaled);
    if (peak < WEAK_PEAK) {
      weak.push(kw);
      continue;
    }
    series.set(kw, { start: s.start, stepDays: 1, values: scaled });
  }

  return { series, weak, missing };
}

/** 只补相关查询（富化阶段用，十几个词） */
export async function fetchRelatedQueriesApify(keyword: string, geo: string): Promise<string[]> {
  try {
    const result = await fetchInterestApify(keyword, geo, true);
    return result.relatedQueries;
  } catch {
    return [];
  }
}

/**
 * Trending now。Google 侧的 RSS 是免费无配额的，极少失败；
 * 这里只是让「切换通道」在发现层也成立，字段尽量与 TrendingRssItem 对齐。
 */
export async function fetchTrendingApify(geo: string): Promise<TrendingRssItem[]> {
  const items = await callActor({ trendingGeos: [geo], trendingHours: 24 });
  const out: TrendingRssItem[] = [];
  for (const it of items) {
    const keyword = firstString(it, ["term", "keyword", "title", "searchTerm"]);
    if (!keyword) continue;
    const trafficRaw = it.approxTraffic ?? it.formattedTraffic ?? it.traffic;
    const approxTraffic =
      num(trafficRaw) ?? (typeof trafficRaw === "string" ? parseInt(trafficRaw.replace(/[^0-9]/g, ""), 10) || null : null);
    const newsUrls: string[] = [];
    const articles = firstArray(it, ["articles", "newsItems", "news"]);
    if (articles) {
      for (const a of articles) {
        if (!a || typeof a !== "object") continue;
        const url = firstString(a as Record<string, unknown>, ["url", "link", "articleUrl"]);
        if (url) newsUrls.push(url);
      }
    }
    const publishedAt = firstString(it, ["publishedAt", "pubDate", "startedAt"]);
    out.push({
      keyword,
      approxTraffic,
      publishedAt: publishedAt ? new Date(publishedAt).toISOString().slice(0, 10) : null,
      geo,
      newsUrls: newsUrls.slice(0, 3),
    });
  }
  return out;
}