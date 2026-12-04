/**
 * 趋势数据通道：默认 Google 内部接口，撞墙后整轮回落到 Apify。
 *
 * 为什么是「整轮 sticky」而不是「逐词尝试」：
 * Google 的配额绑在 cookie 会话上，一旦 429，后面每个词都会再撞一次墙、
 * 再退避 30 秒起步（指数增长）。487 个词分 98 批，逐词试探等于 49 分钟白等。
 * 所以第一次确认通道不可用就切，之后整轮走 Apify，run.ts 完全不用感知——
 * 它拿到的还是同样的 BatchInterest，429 熔断、弱词回捞这些逻辑原样生效。
 *
 * 只有「通道不可用」（429 / explore 页被挡）才回落。
 * 空序列、无量是词本身的问题，换通道结果一样，不该白花一次 Apify 的钱。
 *
 * 环境变量：
 *   TRENDS_PROVIDER=google|apify  默认 google；apify 需要 APIFY_TOKEN
 *   APIFY_TOKEN                   Apify 平台令牌（与流量采集共用同一个）
 */
import { ExitUnusableError, RateLimitError } from "../http";
import * as apify from "./apify-trends";
import * as google from "./google-trends";
import type { BatchInterest, InterestResult, TrendingRssItem } from "./google-trends";

export { COMPARE_LIMIT, TIME_RANGE, KEEP_POINTS, ANCHOR_KEYWORD } from "./google-trends";

type Channel = "google" | "apify";

function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 懒初始化：等 ../config 加载完 .env.local 之后再读环境变量 */
let channel: Channel | null = null;
/** 进程启动时选的通道（不含降级），RSS 用它——它不该被曲线降级牵连 */
let requested: Channel | null = null;
let fellBack = false;
/** 兜底通道连续失败的次数：Apify 自己也挂了就别再往它身上送 */
let apifyFailStreak = 0;
/** 显式指定 Apify 时的软失败计数（超时/抖动），容忍两批再整轮放弃 */
let apifySoftFailures = 0;
/** 兜底彻底不可用（token 失效等）：本轮回退 Google，不再尝试降级 */
let fallbackDisabled = false;

function initialChannel(): Channel {
  const want = (process.env.TRENDS_PROVIDER ?? "google").trim().toLowerCase();
  if (want === "apify") {
    if (apify.hasApifyToken()) return "apify";
    console.warn("[trends] TRENDS_PROVIDER=apify 但缺少 APIFY_TOKEN，退回 Google 通道");
  } else if (want !== "google") {
    console.warn(`[trends] 未知 TRENDS_PROVIDER=${want}，按 google 处理`);
  }
  return "google";
}

/** 用户显式指定的通道，不随降级改变 */
function explicit(): Channel {
  if (!requested) requested = initialChannel();
  return requested;
}

/** 当前实际在用的通道，会随降级改变 */
function current(): Channel {
  if (!channel) channel = explicit();
  return channel;
}

/** 写进启动日志，一眼看出这轮数据从哪来 */
export function channelSummary(): string {
  const c = current();
  if (c === "apify") return fellBack ? "Apify（本轮由 Google 回落）" : "Apify";
  if (fallbackDisabled) return "Google（Apify 兜底已禁用）";
  return "Google";
}

/** 通道级故障：这类错误换通道才有意义 */
function channelBroken(e: unknown): boolean {
  return e instanceof RateLimitError || e instanceof ExitUnusableError;
}

async function route<T>(label: string, call: (c: Channel) => Promise<T>): Promise<T> {
  if (current() === "apify") {
    try {
      const out = await call("apify");
      apifySoftFailures = 0;
      return out;
    } catch (e) {
      /*
       * 硬错误（token 失效 / 额度耗尽 / Actor 下架）重试多少次都一样，直接放弃。
       *
       * 软失败（run 超时、网络抖动、actor 临时故障）先容忍两批：社区 actor
       * 首次调用要 build 镜像，那是一次性成本，下一批通常就快了。这类失败
       * 只把**本批**交给 Google，通道指针不动，下一批继续试 Apify——
       * 一旦第一批超时就把整轮钉死在 Google，等于永远用不上这条通道。
       */
      if (!(e instanceof apify.ApifyUnavailableError) && apifySoftFailures < 2) {
        apifySoftFailures++;
        console.warn(
          `[trends] Apify 本批失败（${msgOf(e)}），本批改走 Google，`
            + `下一批再试（连续 ${apifySoftFailures}/2 次）`,
        );
        return await call("google");
      }
      fallbackDisabled = true;
      channel = "google";
      requested = "google";
      fellBack = false;
      console.warn(`[trends] Apify 通道不可用（${msgOf(e)}）→ 本轮改用 Google`);
      return await call("google");
    }
  }
  try {
    return await call("google");
  } catch (e) {
    if (fallbackDisabled || !apify.hasApifyToken() || !channelBroken(e)) throw e;
    channel = "apify";
    fellBack = true;
    console.warn(
      `[trends] Google 通道失效（${label}：${msgOf(e)}）→ 本轮剩余请求改用 Apify`
        + "（按关键词报告计费，约 $1/1000 词；失败与无量不计费）",
    );
    return await callApify(call, e);
  }
}

/**
 * 落到 Apify。它自己也挂掉时必须把控制权还给 Google：
 * 兜底通道的职责是「在主通道不行时顶上」，不是「把整轮拖成 0 成功」。
 * token 失效/额度耗尽这类一次性的硬错误直接永久禁用降级；
 * 偶发失败（actor 重启、网络）容忍两次，仍失败同样禁用。
 */
async function callApify<T>(call: (c: Channel) => Promise<T>, googleError: unknown): Promise<T> {
  try {
    const out = await call("apify");
    apifyFailStreak = 0;
    return out;
  } catch (ae) {
    apifyFailStreak++;
    const fatal = ae instanceof apify.ApifyUnavailableError || apifyFailStreak >= 2;
    if (fatal) {
      fallbackDisabled = true;
      channel = "google";
      console.warn(
        `[trends] Apify 兜底不可用（${msgOf(ae)}），本轮不再降级，按 Google 通道继续排错重试`,
      );
    } else {
      console.warn(`[trends] Apify 本次失败（${msgOf(ae)}），下次仍在 Google 失败时重试兜底`);
    }
    // 抛原始 Google 错误：429 熔断 / patience 那套逻辑本来就是为它写的
    throw googleError;
  }
}

export function fetchInterest(
  keyword: string,
  geo: string,
  withRelated = true,
): Promise<InterestResult> {
  return route("单字", (c) =>
    c === "apify"
      ? apify.fetchInterestApify(keyword, geo, withRelated)
      : google.fetchInterest(keyword, geo, withRelated),
  );
}

export function fetchInterestBatch(
  keywords: string[],
  geo: string,
  anchor?: string,
): Promise<BatchInterest> {
  return route(`批量 ${keywords.length} 词`, (c) =>
    c === "apify"
      ? apify.fetchInterestBatchApify(keywords, geo)
      : google.fetchInterestBatch(keywords, geo, anchor),
  );
}

export function fetchRelatedQueriesOnly(keyword: string, geo: string): Promise<string[]> {
  return route("相关查询", (c) =>
    c === "apify"
      ? apify.fetchRelatedQueriesApify(keyword, geo)
      : google.fetchRelatedQueriesOnly(keyword, geo),
  );
}

/**
 * Trending now。这里刻意**不走降级**：RSS 是独立端点、免费无配额，
 * 实测 explore 被 429 时它照常返回 200。曲线换成 Apify 之后仍让它留在
 * Google，既能省 Apify 的调用费，也避免发现层被一个无关的故障牵连。
 * 只有显式 --provider apify 才切过去。
 */
export function fetchTrendingRss(geo: string): Promise<TrendingRssItem[]> {
  return explicit() === "apify" ? apify.fetchTrendingApify(geo) : google.fetchTrendingRss(geo);
}