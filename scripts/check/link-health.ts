/**
 * 榜单链接体检：工具站首页是否还活着、GitHub 仓库是否还在。
 *
 * 这是「某个工具站 404 了」这条需求的实现。只查**在榜**条目（content 里就是榜单），
 * 每天一次，结果写 admin_alerts，由人决定是否下榜 —— 巡检自己不删任何东西。
 *
 * 三条判断上的取舍：
 *
 * 1. **403/429/503 不算失效**。大量站点有 Cloudflare 反爬或限流，把它们报成
 *    「挂了」只会淹没真正的 404，最后没人看这个通道。
 * 2. **先 HEAD 再 GET 兜底**。不少站点对 HEAD 返回 405/501，直接判死是误报；
 *    第二轮只读前 1KB 就 abort，不下载整页。
 * 3. **DNS 解析失败算 critical**（域名过期/拼错），超时算 warn（可能是网络抖动）。
 *
 * 用法：
 *   pnpm exec tsx scripts/check/link-health.ts --board=tools --limit=20
 *   pnpm exec tsx scripts/check/link-health.ts --board=all --dry
 *   pnpm exec tsx scripts/check/link-health.ts --only=bonscape.com
 */
import fs from "node:fs";
import path from "node:path";
import { raiseAlerts, type AlertInput } from "../lib/alerts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const TOOLS_PATH = path.join(ROOT, "content/aitools.json");
const GITHUB_PATH = path.join(ROOT, "content/github.json");

interface ToolRow {
  domain: string;
  name?: string;
  url?: string;
}

interface GithubRow {
  fullName: string;
  stars?: number;
}

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}

function has(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

type Verdict =
  | { kind: "ok" }
  | { kind: "dead"; status: number; note: string }
  | { kind: "dns" }
  | { kind: "timeout" }
  | { kind: "soft"; status?: number; note: string };

/**
 * 探一个 URL。
 *
 * `redirect: follow` 是故意的：站点换了域名（301 到新站）在榜单里是「还活着」，
 * 只是 url 该更新了 —— 这种情况不算失效，所以不单独上报。
 */
async function probe(url: string, timeoutMs: number): Promise<Verdict> {
  const once = async (method: "HEAD" | "GET"): Promise<Response | "dns" | "timeout" | "error"> => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        redirect: "follow",
        signal: ac.signal,
        headers: {
          // 部分站点对默认 UA 直接 403，装成普通浏览器
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36",
          ...(method === "GET" ? { range: "bytes=0-1023" } : {}),
        },
      });
      // 只需状态码，把连接立刻关掉，不读正文
      void res.body?.cancel().catch(() => {});
      return res;
    } catch (e) {
      const err = e as { name?: string; cause?: { code?: string }; code?: string };
      if (err.name === "AbortError") return "timeout";
      const code = err.cause?.code ?? err.code;
      if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns";
      return "error";
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await once("HEAD");
  /*
   * HEAD 被拒（405/501）、被反爬（403/429）或干脆挂住时，用 GET 再确认一次。
   * 超时也要重试：不少站点对 HEAD 直接 hang，GET 却正常，不重试就是一片误报。
   * DNS 失败不重试 —— 域名解析不了，换方法也一样。
   */
  const needGet =
    res === "error" ||
    res === "timeout" ||
    (res !== "dns" && [403, 405, 429, 501].includes(res.status));
  if (needGet) res = await once("GET");

  if (res === "dns") return { kind: "dns" };
  if (res === "timeout") return { kind: "timeout" };
  if (res === "error") return { kind: "soft", note: "连接失败" };

  const s = res.status;
  // 404/410 是确凿的「页面没了」；5xx 可能是临时故障，交给 warn
  if (s === 404 || s === 410 || s === 451) return { kind: "dead", status: s, note: `HTTP ${s}` };
  if (s >= 500) return { kind: "soft", status: s, note: `HTTP ${s}` };
  // 401/403/429：需要授权或被反爬拦了，链接本身未必失效
  if (s === 401 || s === 403 || s === 429) return { kind: "soft", status: s, note: `HTTP ${s}（反爬/限流）` };
  return { kind: "ok" };
}

/** 限并发跑一批任务，避免把 1180 个站点同时打出去 */
async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      out[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return out;
}

async function checkTools(limit: number, timeoutMs: number, concurrency: number): Promise<AlertInput[]> {
  const all = readJson<ToolRow[]>(TOOLS_PATH);
  if (!all?.length) {
    console.warn(`[health] 读不到 ${TOOLS_PATH}，先跑 pnpm --filter @horizons/site run data`);
    return [];
  }

  const only = arg("only")?.toLowerCase();
  const targets = (only ? all.filter((t) => t.domain.toLowerCase() === only) : all).slice(0, limit);
  console.log(`[health] 工具站 ${targets.length} 个（共 ${all.length}）`);

  const results = await pool(targets, concurrency, async (t) => {
    const url = t.url || `https://${t.domain}`;
    let v: Verdict;
    try {
      v = await probe(url, timeoutMs);
    } catch {
      v = { kind: "soft", note: "探测异常" };
    }
    return { tool: t, url, verdict: v };
  });

  const alerts: AlertInput[] = [];
  let ok = 0;
  let soft = 0;
  for (const { tool, url, verdict } of results) {
    if (verdict.kind === "ok") {
      ok++;
      continue;
    }
    if (verdict.kind === "dead" || verdict.kind === "dns") {
      const critical = verdict.kind === "dead";
      alerts.push({
        board: "tools",
        itemKey: tool.domain,
        kind: "site_down",
        level: critical ? "critical" : "warn",
        title: critical
          ? `首页返回 ${verdict.kind === "dead" ? verdict.note : ""}，站点可能已关停`
          : "域名解析失败，可能已过期",
        detail: {
          httpStatus: verdict.kind === "dead" ? verdict.status : undefined,
          reason: url,
          days: 1,
        },
      });
      continue;
    }
    // soft：连接超时 / 5xx / 反爬，属于「可能有问题」，不打扰
    soft++;
    if (verdict.kind === "timeout") {
      alerts.push({
        board: "tools",
        itemKey: tool.domain,
        kind: "site_down",
        level: "warn",
        title: "探活超时（可能是临时故障，连续出现再看）",
        detail: { reason: url },
      });
    }
  }

  console.log(`[health] 工具站：正常 ${ok}｜失效 ${alerts.filter((a) => a.level === "critical").length}｜可疑 ${soft}`);
  return alerts;
}

async function checkGithub(limit: number): Promise<AlertInput[]> {
  const data = readJson<{ repos: GithubRow[] }>(GITHUB_PATH);
  if (!data?.repos?.length) {
    console.warn(`[health] 读不到 ${GITHUB_PATH}，跳过 GitHub 检查`);
    return [];
  }

  const only = arg("only")?.toLowerCase();
  const targets = (only ? data.repos.filter((r) => r.fullName.toLowerCase() === only) : data.repos).slice(0, limit);
  console.log(`[health] GitHub 仓库 ${targets.length} 个（共 ${data.repos.length}）`);

  const token = process.env.GITHUB_TOKEN;
  const alerts: AlertInput[] = [];
  let checked = 0;
  let missing = 0;
  let rateLimited = false;

  // 串行 + 小并发：GitHub 未认证 60 次/小时，认证 5000 次/小时
  const results = await pool(targets, token ? 8 : 2, async (repo) => {
    if (rateLimited) return { repo, status: 0 };
    try {
      const res = await fetch(`https://api.github.com/repos/${repo.fullName}`, {
        headers: {
          accept: "application/vnd.github+json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(10_000),
      });
      void res.body?.cancel().catch(() => {});
      if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") {
        rateLimited = true;
        console.warn("[health] GitHub API 限流，剩余仓库跳过");
      }
      return { repo, status: res.status };
    } catch {
      return { repo, status: -1 };
    }
  });

  for (const { repo, status } of results) {
    if (!status) continue;
    checked++;
    if (status !== 404) continue;
    missing++;
    alerts.push({
      board: "github",
      itemKey: repo.fullName,
      kind: "repo_gone",
      level: "critical",
      title: "仓库 404（已删除或改名），榜单里的链接会打不开",
      detail: { httpStatus: 404, reason: `https://github.com/${repo.fullName}` },
    });
  }

  console.log(`[health] GitHub：检查 ${checked}｜失效 ${missing}${rateLimited ? "｜（限流中断）" : ""}`);
  return alerts;
}

/**
 * 自检：用三个已知 URL 验证判定逻辑没写反。
 *
 * 探活最难的不是发请求，是「什么算死」。这里把三条边界钉死：
 * 能开的站是 ok、GitHub 上不存在的仓库是 404（dead）、不存在的域名是 DNS。
 */
async function selfTest(): Promise<void> {
  const cases: Array<[string, string]> = [
    /*
     * 用 api.github.com 而不是 github.com：网页站在部分网络下 HEAD 会挂住，
     * 那是被测目标的问题，不该让自检失败（CI 里跑同理，更稳）。
     */
    ["https://api.github.com", "ok"],
    // 用 API 而不是网页：网页对 HEAD 很慢，会把「存在性」测成超时
    ["https://api.github.com/repos/horizons-not-a-real-repo-9f2k", "dead"],
    ["https://this-domain-should-not-exist-9k2j7.com", "dns"],
  ];
  let failed = 0;
  for (const [url, expect] of cases) {
    const v = await probe(url, 10_000);
    const got = v.kind === "dead" ? "dead" : v.kind;
    const ok = got === expect;
    if (!ok) failed++;
    console.log(`${ok ? "✓" : "✗"} ${url} → ${got}（期望 ${expect}）`);
  }
  if (failed) {
    console.error(`[health] 自检失败 ${failed}/${cases.length}`);
    process.exitCode = 1;
  } else {
    console.log("[health] 自检通过");
  }
}

async function main(): Promise<void> {
  if (has("self-test")) {
    await selfTest();
    return;
  }

  const board = arg("board") ?? "all";
  const limit = Number(arg("limit") ?? 0) || Number.MAX_SAFE_INTEGER;
  const timeoutMs = Number(arg("timeout") ?? 8000);
  const concurrency = Number(arg("concurrency") ?? 6);
  const dry = has("dry");

  const alerts: AlertInput[] = [];
  if (board === "all" || board === "tools") alerts.push(...(await checkTools(limit, timeoutMs, concurrency)));
  if (board === "all" || board === "github") alerts.push(...(await checkGithub(limit)));

  if (!alerts.length) {
    console.log("[health] 没有发现失效链接");
    return;
  }

  if (dry) {
    console.log(`[health] dry-run，将上报 ${alerts.length} 条：`);
    for (const a of alerts.slice(0, 15)) console.log(`  [${a.level}] ${a.itemKey} · ${a.title}`);
    if (alerts.length > 15) console.log(`  …其余 ${alerts.length - 15} 条`);
    return;
  }

  const res = await raiseAlerts(alerts);
  console.log(`[health] 告警写入 ${res.written} 条，推送 ${res.notified} 条`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
