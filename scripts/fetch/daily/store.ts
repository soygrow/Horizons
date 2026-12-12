// 采集层存储：只写 date-partitioned 的原始 JSON + Star 采样状态。
// 原子写入，避免中断留下半个文件；重复执行同一天会覆盖当天的原始文件（幂等）。

import fs from "node:fs";
import path from "node:path";
import { dailyConfig } from "./config";
import type { Digest, RawDigest, SourceReport, StarState } from "./types";

const ROOT = path.resolve(process.cwd(), "content/digest");
export const RAW_DIR = path.join(ROOT, "raw");
const STATE_DIR = path.join(ROOT, "state");
export const STAR_STATE_PATH = path.join(STATE_DIR, "github-stars.json");

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function writeJsonAtomic(file: string, payload: unknown): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, file);
}

export function rawPath(date: string): string {
  return path.join(RAW_DIR, `${date}.json`);
}

export function saveRawDigest(digest: RawDigest): string {
  const file = rawPath(digest.date);
  writeJsonAtomic(file, digest);
  return file;
}

export function digestPath(date: string): string {
  return path.join(ROOT, `${date}.json`);
}

export function saveDigest(digest: Digest): string {
  const file = digestPath(digest.date);
  writeJsonAtomic(file, digest);
  return file;
}

export function loadDigest(date: string): Digest | null {
  try {
    return JSON.parse(fs.readFileSync(digestPath(date), "utf-8")) as Digest;
  } catch {
    return null;
  }
}

export function loadRawDigest(date: string): RawDigest | null {
  try {
    return JSON.parse(fs.readFileSync(rawPath(date), "utf-8")) as RawDigest;
  } catch {
    return null;
  }
}

/** 跨天「见过」索引：url -> 首次发现时间，用于首次发现展示与旧闻识别 */
export interface SeenIndex {
  [key: string]: { firstSeenAt: string; date: string };
}

export const SEEN_INDEX_PATH = path.join(STATE_DIR, "seen.json");

export function loadSeenIndex(): SeenIndex {
  try {
    return JSON.parse(fs.readFileSync(SEEN_INDEX_PATH, "utf-8")) as SeenIndex;
  } catch {
    return {};
  }
}

export function saveSeenIndex(index: SeenIndex): void {
  writeJsonAtomic(SEEN_INDEX_PATH, index);
}

/** 只保留最近 60 天的记录，避免索引无限膨胀 */
export function pruneSeenIndex(index: SeenIndex, keepDays = 60): SeenIndex {
  const cutoff = new Date(Date.now() - keepDays * 86_400_000).toISOString();
  const out: SeenIndex = {};
  for (const [key, value] of Object.entries(index)) {
    if (value.firstSeenAt >= cutoff) out[key] = value;
  }
  return out;
}

export function loadStarState(): StarState {
  try {
    return JSON.parse(fs.readFileSync(STAR_STATE_PATH, "utf-8")) as StarState;
  } catch {
    return {};
  }
}

export function saveStarState(state: StarState): void {
  writeJsonAtomic(STAR_STATE_PATH, state);
}

/**
 * 记录本次采样并返回相对上一次采样的增量。
 * 只有一次采样时 delta 为 0——不能因为「今天第一次看到」就说它在涨。
 */
export function recordStarSample(
  state: StarState,
  repo: string,
  stars: number,
  at: string,
): number {
  const history = state[repo] ?? [];
  const prev = history.length > 0 ? history[history.length - 1].stars : null;
  // 同一分钟内重复执行不追加样本
  const lastAt = history.length > 0 ? Date.parse(history[history.length - 1].at) : 0;
  if (Date.now() - lastAt > 60_000) {
    history.push({ at, stars });
    state[repo] = history.slice(-dailyConfig.github.keepSamples);
  } else {
    state[repo] = history;
  }
  return prev === null ? 0 : Math.max(0, stars - prev);
}

/**
 * 「今日新增」Star：以距今天 00:00（北京时间）最近的一次采样为基线。
 *
 * 为什么不用别的字段：starDelta 是「相对上一次采样」，采集一天跑几次它就是几小时的
 * 增量；starPerDay 是累计 Star ÷ 仓库存活天数（见 sources/github.ts），老仓库的
 * 「日均 +139」其实是历史平均，不是今天涨的。两个字段都不是「今日」，以前成稿时
 * 分别被写成「本次 +1592」「日均 +422」「今日 +1847」，同一栏三种口径，读者没法比。
 *
 * 算不出来（昨天没有采过这个仓库）返回 null —— 调用方写「新进榜」，不要拿别的
 * 字段顶替成「今日」。
 */
export function todayStarDelta(
  history: Array<{ at: string; stars: number }> | undefined,
  stars: number,
  at: string,
): number | null {
  if (!history || history.length === 0) return null;
  const now = Date.parse(at);
  if (Number.isNaN(now)) return null;
  const CN_OFFSET = 8 * 3_600_000;
  const dayStart = Math.floor((now + CN_OFFSET) / 86_400_000) * 86_400_000 - CN_OFFSET;

  // 取「距今天 0 点最近」的那次采样当基线：0 点之后几分钟内通常就有一次采集，
  // 比拿昨晚的采样当基线更接近「今日」（昨晚那次会把昨天的涨幅算进来）。
  // 本次采集本身要排除，否则 delta 恒为 0。
  let base: { at: string; stars: number } | null = null;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const s of history) {
    const ts = Date.parse(s.at);
    if (Number.isNaN(ts) || now - ts < 5 * 60_000) continue;
    const gap = Math.abs(ts - dayStart);
    if (gap < bestGap) {
      bestGap = gap;
      base = s;
    }
  }
  // 最近的基线离 0 点超过 12 小时，说明这一仓库今天没被采过：不给数字，标「新进榜」
  if (!base || bestGap > 12 * 3_600_000) return null;
  return Math.max(0, stars - base.stars);
}

/**
 * 这个仓库在往期采样里的痕迹：上次是哪天采到、当时多少星、连着几天在榜。
 *
 * 为什么不用「往期日报里有没有这个仓库」判断：日报的榜单每期只取 5 条，
 * 一个仓库在飙升榜上连着一周，也不会天天入选（12-10 的 Orca 就没进栏），
 * 拿成稿历史判断会把「一直在榜」误判成「新进榜」。采样历史是每天都有的。
 */
export interface StarBoardInfo {
  /** 上次采样日期（北京时间，YYYY-MM-DD） */
  lastDate: string;
  /** 上次采样时的 Star 总数 */
  lastStars: number;
  /** 连续在榜天数（含上次采样日，往今天方向数；不连续则为 1） */
  streakDays: number;
}

export function starBoardInfo(
  history: Array<{ at: string; stars: number }> | undefined,
  at: string,
): StarBoardInfo | null {
  if (!history || history.length === 0) return null;
  const now = Date.parse(at);
  if (Number.isNaN(now)) return null;

  const CN_OFFSET = 8 * 3_600_000;
  const dayStart = Math.floor((now + CN_OFFSET) / 86_400_000) * 86_400_000 - CN_OFFSET;
  const dayOf = (ts: number): number => Math.floor((ts + CN_OFFSET) / 86_400_000);

  // 今天这次采样要排除：它正是「现在」的星数，不能拿来跟自己比
  const prior = history.filter((s) => {
    const ts = Date.parse(s.at);
    return !Number.isNaN(ts) && ts < dayStart;
  });
  const last = prior[prior.length - 1];
  if (!last) return null;

  const lastDay = dayOf(Date.parse(last.at));
  const days = new Set(prior.map((s) => dayOf(Date.parse(s.at))));
  let streakDays = 1;
  while (days.has(lastDay - streakDays)) streakDays += 1;

  return {
    lastDate: new Date(lastDay * 86_400_000).toISOString().slice(0, 10),
    lastStars: last.stars,
    streakDays,
  };
}

/* ---------- 跨天源健康索引 ---------- */

/** source -> 连续失败次数，用于区分「临时抽风」还是「源已经死了」 */
export interface SourceHealth {
  [key: string]: { consecutiveFailures: number; lastOkAt: string | null; lastError: string | null };
}

export const SOURCE_HEALTH_PATH = path.join(STATE_DIR, "source-health.json");

export function loadSourceHealth(): SourceHealth {
  try {
    return JSON.parse(fs.readFileSync(SOURCE_HEALTH_PATH, "utf-8")) as SourceHealth;
  } catch {
    return {};
  }
}

export function saveSourceHealth(health: SourceHealth): void {
  writeJsonAtomic(SOURCE_HEALTH_PATH, health);
}

/** 用当次采集报告更新健康状态：ok 清零、fail 累加 */
export function recordSourceHealth(
  reports: SourceReport[],
  health: SourceHealth,
  at: string,
): SourceHealth {
  for (const r of reports) {
    const prev = health[r.source] ?? { consecutiveFailures: 0, lastOkAt: null, lastError: null };
    health[r.source] = r.ok
      ? { consecutiveFailures: 0, lastOkAt: at, lastError: null }
      : {
          consecutiveFailures: prev.consecutiveFailures + 1,
          lastOkAt: prev.lastOkAt,
          lastError: r.error ?? "未知错误",
        };
  }
  return health;
}