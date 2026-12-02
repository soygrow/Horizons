/**
 * 工具榜数据源：D1 优先，本地快照兜底。
 *
 * 事实来源是 D1 的 board_listed（已发布快照）。content/aitools.json 只是某个时点的
 * 导出快照，会落后：实测 D1 最新 version 有 537 个工具，本地快照只有 420 个，
 * 117 个站根本不在本地文件里。拿快照算榜单 = 漏站 + 排名错位。
 *
 * 三个约束：
 *
 * 1. **按 version 缓存**。CLI 通道拉 537 行 card（7MB）要 27 秒，每次评估都拉一遍
 *    不可接受；version 是不可变快照，同名缓存永远有效。
 * 2. **同步入口**。调用方（构建、评估）都在 CJS 语境下，用不了顶层 await，
 *    所以对外只暴露 loadToolsSync：读缓存，缺了才起子进程拉一次。
 * 3. **无凭据不静默降级**。CI 里可能既没 API token 也没 wrangler 登录，
 *    这时退回本地快照并明确打警告——否则会让人以为算的是全量。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { AITool } from "@horizons/shared";

import { createD1Client, d1Configured } from "../admin/d1-client";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CACHE_DIR = path.join(ROOT, "content/cache/d1");
const LATEST = path.join(CACHE_DIR, "latest.json");
const FETCH_SCRIPT = path.join(ROOT, "scripts/lib/fetch-d1-tools.ts");
const SNAPSHOT = path.join(ROOT, "content/aitools.json");

export type ToolSourceOrigin = "d1" | "snapshot";

export interface ToolSource {
  tools: AITool[];
  /** D1 快照版本；快照兜底时为空串 */
  version: string;
  origin: ToolSourceOrigin;
}

interface LatestFile {
  version: string;
  count: number;
  pulledAt: string;
}

const cachePath = (version: string) => path.join(CACHE_DIR, `tools-${version.replace(/[:.]/g, "-")}.json`);

function readJson<T>(p: string): T | null {
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as T;
  } catch {
    // 缓存坏了当没有：重拉一次，比带着半个文件继续算安全
    return null;
  }
}

/** 异步拉取（子进程与测试用）；写入缓存后返回 */
export async function fetchToolsFromD1(): Promise<ToolSource> {
  if (!d1Configured()) {
    throw new Error("D1 不可用（需 CLOUDFLARE_API_TOKEN+ACCOUNT_ID，或本机 wrangler login）");
  }
  const client = createD1Client();
  const v = await client.query<{ version: string }>(
    "SELECT version FROM board_listed WHERE board = 'tools' ORDER BY version DESC LIMIT 1",
  );
  const version = v.results[0]?.version;
  if (!version) throw new Error("board_listed 里没有 tools 记录");

  const rows = await client.query<{ card: string }>(
    "SELECT card FROM board_listed WHERE version = ? AND board = 'tools' ORDER BY rank",
    [version],
  );
  const tools = rows.results
    .map((r) => {
      try {
        return JSON.parse(r.card) as AITool;
      } catch {
        return null;
      }
    })
    // 坏行直接丢：一张卡片解析失败不该让整榜算不出来
    .filter((t): t is AITool => !!t && !!t.domain);

  if (tools.length === 0) throw new Error("tools 榜解析后为空");

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(cachePath(version), JSON.stringify(tools));
  fs.writeFileSync(LATEST, JSON.stringify({ version, count: tools.length, pulledAt: new Date().toISOString() }));
  return { tools, version, origin: "d1" };
}

function readSnapshot(): AITool[] {
  if (!fs.existsSync(SNAPSHOT)) throw new Error(`本地快照不存在：${SNAPSHOT}`);
  return JSON.parse(fs.readFileSync(SNAPSHOT, "utf8")) as AITool[];
}

function fromCache(version: string): ToolSource | null {
  const tools = readJson<AITool[]>(cachePath(version));
  return tools?.length ? { tools, version, origin: "d1" } : null;
}

/**
 * 同步取数：优先用本版本缓存；没有就起一次子进程拉 D1。
 * 全部失败才回落本地快照（并警告）。
 */
export function loadToolsSync(options: { refresh?: boolean } = {}): ToolSource {
  const latest = readJson<LatestFile>(LATEST);
  if (!options.refresh && latest) {
    const hit = fromCache(latest.version);
    if (hit) return hit;
  }

  if (!d1Configured()) {
    console.warn("[tools] D1 不可用（无 API token / wrangler 未登录），改用本地快照 content/aitools.json");
    return { tools: readSnapshot(), version: "", origin: "snapshot" };
  }

  try {
    // 用当前 node + tsx loader 起子进程：不依赖 pnpm 是否在 PATH（CI 里未必有）
    // TSX_TSCONFIG_PATH 是外层 pnpm 脚本按相对路径注入的，cwd 换了会解析失败，必须剔除
    const env = { ...process.env };
    delete env.TSX_TSCONFIG_PATH;
    execFileSync(process.execPath, ["--import", "tsx", FETCH_SCRIPT], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    const fresh = readJson<LatestFile>(LATEST);
    const hit = fresh && fromCache(fresh.version);
    if (hit) return hit;
    throw new Error("子进程返回后仍无缓存");
  } catch (e) {
    console.warn(`[tools] D1 拉取失败，改用本地快照：${(e as Error).message}`);
    return { tools: readSnapshot(), version: "", origin: "snapshot" };
  }
}