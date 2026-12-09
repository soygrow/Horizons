import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import "./config";
import { config } from "./config";
import { historyMeta, upsertSnapshot } from "./github-utils";

/**
 * 回填 GitHub 榜近 90 天的真实星标曲线。
 *
 * 数据来自 GitHub 官方 stargazers 接口（Accept: application/vnd.github.star+json），
 * 每条带 starred_at。按天聚合出「当日新增」，再从窗口起点累加成累计存量曲线。
 *
 * 口径说明（已确认接受）：接口只返回**当前仍 star 的用户**，历史取消星标的不会
 * 补回，因此累计数会略低于当时的真实总数；90 天窗口越长、回流越多时偏差越明显。
 * 用它做趋势展示足够，且起点/终点都是官方一手数据，比按仓库名反推的估算点强得多。
 *
 * 关键设计：
 *  1. 从最后一页往前翻，翻到 starred_at 早于 90 天窗口就停 —— 头部仓库也不过几十页；
 *  2. 幂等续跑：以 historyMeta.backfilledAt 为准，撞配额重跑自动跳过做完的仓库，
 *     30 天后自动重算一次；**不依赖本地进度文件**，因为 CI 每次都是干净 checkout，
 *     content/cache 又不在 git 里，写本地进度等于没写；
 *  3. 只改 history / historyMeta 两个字段，由调用方 repost 回 D1，不重排、不算分；
 *  4. 累计曲线从「窗口起点存量 = 当前 stars − 窗口内新增」起算，末端自然落到当前 stars。
 *     旧写法从 0 开始累加，会让前 89 天全部偏低，最后一天再硬改成当前值，形成假跳变。
 *
 *   pnpm tsx scripts/fetch/backfill-star-history.ts                    # 全榜
 *   pnpm tsx scripts/fetch/backfill-star-history.ts --limit 100        # 先跑 100 个
 *   pnpm tsx scripts/fetch/backfill-star-history.ts --days 90
 *   pnpm tsx scripts/fetch/backfill-star-history.ts --only owner/repo  # 单仓库验证
 *   pnpm tsx scripts/fetch/backfill-star-history.ts --reset            # 忽略已完成标记，强制重算
 */

const ROOT = path.resolve(process.cwd());
const JSON_PATH = path.join(ROOT, "content/github.json");
const PROGRESS_PATH = path.join(ROOT, "content/cache/star-history-progress.json");
const TOKEN = process.env.GITHUB_TOKEN;
const PER_PAGE = 100;

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string): string => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DAYS = Math.max(7, parseInt(arg("--days", "90"), 10) || 90);
const LIMIT = Math.max(0, parseInt(arg("--limit", "0"), 10) || 0);
const ONLY = arg("--only", "");
const RESET = argv.includes("--reset");

const headers = (): Record<string, string> => {
  const h: Record<string, string> = {
    "User-Agent": config.userAgent,
    Accept: "application/vnd.github.star+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (TOKEN) h.Authorization = `Bearer ${TOKEN}`;
  return h;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dayStr = (d: Date) => d.toISOString().slice(0, 10);

type Snapshot = {
  date: string;
  stars: number;
  forks: number;
  openIssues: number;
  source?: "api" | "snapshot" | "estimated";
  synthetic?: boolean;
};
type Repo = {
  fullName: string;
  forks: number;
  openIssues: number;
  stars: number;
  history?: Snapshot[];
  historyMeta?: {
    lastRealAt: string | null;
    realDays: number;
    source: string;
    /** 回填完成标记，存在且未过期时重跑直接跳过 */
    backfilledAt?: string | null;
  };
};
type Board = { repos?: Repo[] };

interface PageInfo {
  pages: number;
  remaining: number;
  ok: boolean;
  /** 非 2xx 的状态码与 GitHub 给的原因，用来区分「token 没权限」和「仓库没了」 */
  status?: number;
  message?: string;
}

/** 拿 last page 与剩余配额；403/404 单独报出来，不静默跳过 */
async function probe(full: string): Promise<PageInfo> {
  const [owner, repo] = full.split("/");
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/stargazers?per_page=${PER_PAGE}&page=1`,
    { headers: headers() },
  );
  const remaining = Number(res.headers.get("x-ratelimit-remaining") ?? 0);
  if (!res.ok) {
    /* 把 GitHub 原话捞出来：403 的 message 通常直接写着
       "Resource not accessible by personal access token" 之类，比我们自己猜准 */
    let message = "";
    try {
      message = ((await res.json()) as { message?: string }).message ?? "";
    } catch {
      /* 非 JSON（5xx 网关页之类）就留空 */
    }
    return { pages: 0, remaining, ok: false, status: res.status, message };
  }
  const link = res.headers.get("link") ?? "";
  const m = link.match(/page=(\d+)>;\s*rel="last"/);
  return { pages: m ? Number(m[1]) : 1, remaining, ok: true };
}

/** 只输出凭据的**类型前缀**，用于判断该配哪种 token；不打印 token 本身 */
function tokenFingerprint(): string {
  if (!TOKEN) return "未设置（匿名限流 60 次/小时，跑不完）";
  if (TOKEN.startsWith("github_pat_")) return "fine-grained PAT（github_pat_…）";
  if (TOKEN.startsWith("ghp_")) return "classic PAT（ghp_…）";
  if (TOKEN.startsWith("ghs_")) return "GitHub App installation token（ghs_…，只能读安装范围内的仓库）";
  if (TOKEN.startsWith("gho_")) return "OAuth token（gho_…）";
  return "未知类型（既不是 ghp_ / github_pat_ / ghs_）";
}

/** token 的 sha256 前 8 位：用于确认「自检」和「脚本」用的是不是同一个凭据，不泄露原值 */
function tokenHash(): string {
  return TOKEN ? createHash("sha256").update(TOKEN).digest("hex").slice(0, 8) : "-";
}

/**
 * 启动自检：向 /user 发一次请求，把凭据的真实身份打出来。
 *
 * 这一步是必要的，不是装饰：上一轮 500 个仓库全 404，日志里没有任何一处能证明
 * 「到底是谁在请求」。而 x-ratelimit-limit 能直接区分匿名（60）与认证（5000），
 * x-oauth-scopes 能直接说明有没有 public_repo —— 比逐个仓库试错快得多。
 */
async function verifyToken(): Promise<void> {
  if (!TOKEN) return;
  console.log(
    `[backfill] 凭据：${tokenFingerprint()} · 长度 ${TOKEN.length} · 指纹 ${tokenHash()}`,
  );
  /* 尾部空白是常见的手填 Secret 事故：GitHub 会原样保存，拼进 Authorization 就成了无效值 */
  if (TOKEN !== TOKEN.trim()) {
    console.warn("[backfill] 警告：token 首尾有空白字符，可能是粘贴时带进来的");
  }
  const res = await fetch("https://api.github.com/user", { headers: headers() });
  let login = "-";
  try {
    login = ((await res.json()) as { login?: string }).login ?? "-";
  } catch {
    /* 非 JSON 响应就保持占位 */
  }
  const scopes = res.headers.get("x-oauth-scopes") ?? "(无此响应头：fine-grained PAT 或 App token 不会带)";
  const quota = res.headers.get("x-ratelimit-limit") ?? "?";
  console.log(
    `[backfill] /user → HTTP ${res.status} · login=${login} · scopes=${scopes} · 小时限额=${quota}`,
  );
  if (res.status === 401) {
    throw new Error(
      `凭据被 GitHub 拒绝（401），token 无效或被撤销。指纹 ${tokenHash()}。\n` +
        `请确认 Secret 里存的是完整 token 值（不是名字），且没有多余空白。`,
    );
  }
  if (quota === "60") {
    throw new Error(
      `请求按匿名处理（小时限额 60），说明 Authorization 头没生效。指纹 ${tokenHash()}。`,
    );
  }
}

/**
 * 从最后一页往前拉，收集窗口内每条 starred_at 的日期。
 * 返回 date -> 当日新增数。翻页到早于窗口就停。
 */
async function collectNewStars(
  full: string,
  pages: number,
  sinceMs: number,
): Promise<{ counts: Map<string, number>; requests: number; ok: boolean }> {
  const [owner, repo] = full.split("/");
  const counts = new Map<string, number>();
  let requests = 0;

  for (let page = pages; page >= 1; page--) {
    if (requests >= 90) break; // 单仓库硬上限，防止异常仓库吃掉整晚
    let res: Response | null = null;
    try {
      res = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/stargazers?per_page=${PER_PAGE}&page=${page}`,
        { headers: headers() },
      );
    } catch {
      return { counts, requests, ok: false };
    }
    requests++;
    if (!res.ok) {
      if (res.status === 403 || res.status === 429) return { counts, requests, ok: false };
      if (res.status === 404) return { counts, requests, ok: false };
      return { counts, requests, ok: false };
    }
    const rows = (await res.json()) as { starred_at?: string }[];
    if (!Array.isArray(rows)) return { counts, requests, ok: false };

    let allOld = true;
    for (const r of rows) {
      if (!r.starred_at) continue;
      const ms = Date.parse(r.starred_at);
      if (!Number.isFinite(ms)) continue;
      if (ms < sinceMs) continue;
      allOld = false;
      const d = dayStr(new Date(ms));
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
    await sleep(120);
    /* 整页都早于窗口就停：stargazers 按 starred_at 升序，往前只会更老。
       只判 allOld 即可 —— 早先版本还要求「窗口内见过日期」，导致 90 天零新增的仓库
       第一页就全是窗口外、那个标记仍为空，于是一路翻到第 1 页。 */
    if (allOld) break;
  }
  return { counts, requests, ok: true };
}

function loadProgress(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(PROGRESS_PATH, "utf-8")) as Record<string, string>;
  } catch {
    return {};
  }
}
function saveProgress(p: Record<string, string>): void {
  fs.mkdirSync(path.dirname(PROGRESS_PATH), { recursive: true });
  fs.writeFileSync(PROGRESS_PATH, JSON.stringify(p, null, 2) + "\n", "utf-8");
}

/** 回填结果的有效期：过了这段时间允许重算，让滚动窗口里的 stargazers 数据更新进来 */
const BACKFILL_TTL_DAYS = 30;

/**
 * 幂等判断：只认 historyMeta.backfilledAt。
 *
 * 为什么不能用「history 里有 api 点」：
 *  - 第一版脚本从 0 累加，写进去的错误数据同样带 api 点，而且末端被强行改成了
 *    repo.stars，所以「最大值接近当前 stars」也识别不出来 —— 会被当成已完成，
 *    错误曲线永久留在库里；
 *  - 90 天零新增的冷仓库回填后可能只有 1 个 api 点，用点数判断又会每次重跑。
 *
 * 显式标记没有这些问题：日常采集会把 backfilledAt 透传保留，只有回填脚本会写。
 */
function alreadyFilled(repo: Repo): boolean {
  const at = repo.historyMeta?.backfilledAt;
  if (!at) return false;
  const ms = Date.parse(`${at}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return Date.now() - ms < BACKFILL_TTL_DAYS * 86_400_000;
}

/** 读 daily 的真实采样，作为快照点补进 history（它不是逐日历史，但都是真实存量） */
function dailySamples(): Record<string, { at: string; stars: number }[]> {
  const p = path.join(ROOT, "content/digest/state/github-stars.json");
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8")) as Record<string, { at: string; stars: number }[]>;
  } catch {
    return {};
  }
}

async function main() {
  if (!fs.existsSync(JSON_PATH)) {
    throw new Error(`读不到 ${JSON_PATH}：先跑 hydrate-github 从库还原现榜`);
  }
  if (!TOKEN) {
    console.warn("[backfill] 没设 GITHUB_TOKEN，匿名 60/h 跑不完；强烈建议带 token");
  }
  await verifyToken();
  const board = JSON.parse(fs.readFileSync(JSON_PATH, "utf-8")) as Board;
  const repos = board.repos ?? [];
  const progress = RESET ? {} : loadProgress();
  const samples = dailySamples();

  let todo = repos.filter((r) => {
    if (RESET) return true;
    if (progress[r.fullName]) return false;
    return !alreadyFilled(r);
  });
  if (ONLY) todo = todo.filter((r) => r.fullName.toLowerCase() === ONLY.toLowerCase());
  if (LIMIT > 0) todo = todo.slice(0, LIMIT);
  const preFilled = repos.filter(alreadyFilled).length;
  console.log(
    `[backfill] 全榜 ${repos.length} · 库内已完成 ${preFilled} · 本次 ${todo.length} · 窗口 ${DAYS} 天`,
  );
  if (!todo.length) {
    console.log("[backfill] 没有待回填的仓库");
    return;
  }

  const sinceMs = Date.now() - DAYS * 86_400_000;
  const today = dayStr(new Date());
  let done = 0;
  let failed = 0;
  let pointsAdded = 0;
  /* 连续失败计数：用来判断「是这批仓库有问题」还是「凭据/接口整体挂了」 */
  let consecutiveFail = 0;
  const noteFail = (reason: string): void => {
    failed++;
    consecutiveFail++;
    /*
     * 连续 5 个都失败就不再往下跑。
     * 上一轮就是没有这道闸：500 个仓库全 404，脚本照样跑完并「正常结束」，
     * 既烧了配额，也让人以为只是榜单脏数据 —— 实际是凭据读不了这些仓库。
     */
    if (consecutiveFail >= 5) {
      throw new Error(
        `连续 ${consecutiveFail} 个仓库请求失败（最近一个 ${reason}）。\n` +
          `这通常不是「仓库都不存在」，而是凭据或接口层面的问题；已中止，避免把配额烧在剩余 ${todo.length - done - failed} 个仓库上。\n` +
          `当前凭据：${tokenFingerprint()} · 指纹 ${tokenHash()} · 本次已成功 ${done} 个。\n` +
          `先用同一个 token 手动验证：curl -H "Authorization: Bearer $TOKEN" https://api.github.com/repos/lobehub/lobe-icons/stargazers?per_page=1`,
      );
    }
  };

  for (const repo of todo) {
    const p = await probe(repo.fullName);
    if (!p.ok) {
      /*
       * 403 分三种，处理方式不同：
       *  · 限流（message 含 rate limit）：配额打光了，继续跑也是白跑，直接停；
       *  · 第一个仓库就 403：几乎一定是凭据权限问题，整批都会撞同一堵墙，停下来讲清楚；
       *  · 后面的单个仓库 403：GitHub 对个别被限制的仓库会单独给 403，
       *    不该因此中断整批，跳过继续。
       * 404 是仓库被删/改名，直接跳过。
       */
      if (p.status === 403) {
        const msg = p.message ?? "";
        if (/rate limit/i.test(msg)) {
          throw new Error(
            `触发 GitHub 限流（${msg}）。配额已耗尽，本次停在 ${done} 个，稍后重跑会接着做。`,
          );
        }
        if (!done) {
          throw new Error(
            `stargazers 接口返回 403（${msg || "无 message"}）。\n` +
              `当前凭据：${tokenFingerprint()}\n` +
              `stargazers 要求凭据能读「任意公开仓库」，只能是：\n` +
              `  · classic PAT：勾选 public_repo（ghp_ 前缀），最省事\n` +
              `  · fine-grained PAT：Repository access 必须选 "All public repositories"，\n` +
              `    Permissions → Repository permissions → Metadata: Read-only\n` +
              `  · Actions 内置 GITHUB_TOKEN、GitHub App token（ghs_）都不行 —— 它们只对本仓库有效\n` +
              `把可用的 token 存成 Secret STAR_BACKFILL_TOKEN 后重跑，已回填的仓库会自动跳过。`,
          );
        }
        console.log(`[backfill] ${repo.fullName}：403 ${msg || ""}，跳过`);
        noteFail(`${repo.fullName} 403`);
        continue;
      }
      /* 失败不写 progress：否则 token 修好后这批仓库会被永久跳过，
         下次重跑就再也补不上。让它们留在待办里，把 token 修好重跑即可。 */
      console.log(
        `[backfill] ${repo.fullName}：HTTP ${p.status}${p.message ? ` ${p.message}` : ""}，跳过`,
      );
      noteFail(`${repo.fullName} ${p.status}`);
      continue;
    }
    if (p.remaining <= 5) {
      console.log(`[backfill] 配额只剩 ${p.remaining}，停在 ${done} 个（重跑会接着做）`);
      break;
    }

    const { counts, ok } = await collectNewStars(repo.fullName, p.pages, sinceMs);
    if (!ok) {
      console.log(`[backfill] ${repo.fullName}：翻页失败，跳过`);
      noteFail(`${repo.fullName} 翻页失败`);
      continue;
    }

    /* counts 是「当日新增」，要还原成「累计存量」才是曲线该画的东西。
       窗口起点存量 = 当前 stars − 窗口内新增总数（stargazers 只含当前仍 star 的人，
       所以这个差额正好是窗口起点那一刻的存量）。从它开始累加，末端自然落在 repo.stars，
       不需要事后强行覆盖 —— 旧写法从 0 起算会让前 89 天全部偏低、末日暴涨成假跳变。 */
    let history = repo.history ?? [];
    const dates = [...counts.keys()].sort();
    const totalNew = [...counts.values()].reduce((a, b) => a + b, 0);
    let running = Math.max(0, repo.stars - totalNew);

    if (!dates.length) {
      /* 窗口内零新增：补一条窗口起点的平线，保证这类「冷仓库」也有两个真实点可画，
         否则它们会永远画不出曲线、被产物断言判成不可画。 */
      const sinceDate = dayStr(new Date(sinceMs));
      history = upsertSnapshot(
        history,
        { date: sinceDate, stars: repo.stars, forks: repo.forks, openIssues: repo.openIssues },
        "api",
      );
      pointsAdded++;
    } else {
      for (const d of dates) {
        running += counts.get(d) ?? 0;
        history = upsertSnapshot(
          history,
          {
            date: d,
            stars: running,
            forks: Math.round((running / Math.max(repo.stars, 1)) * repo.forks),
            openIssues: Math.round((running / Math.max(repo.stars, 1)) * repo.openIssues),
          },
          "api",
        );
        pointsAdded++;
      }
    }

    // daily 采样补成 snapshot 点（早于窗口的也收，让曲线更长）
    for (const s of samples[repo.fullName] ?? []) {
      const d = s.at.slice(0, 10);
      if (d > today) continue;
      history = upsertSnapshot(
        history,
        { date: d, stars: s.stars, forks: repo.forks, openIssues: repo.openIssues },
        "snapshot",
      );
    }

    // 最后补一个当日真实点，保证「最近同步」与曲线末端一致
    history = upsertSnapshot(
      history,
      { date: today, stars: repo.stars, forks: repo.forks, openIssues: repo.openIssues },
      "snapshot",
    );

    repo.history = history;
    /* today 同时写进 backfilledAt：重跑时据此跳过，30 天后自动重新回填 */
    repo.historyMeta = historyMeta(history, today);
    progress[repo.fullName] = today;
    saveProgress(progress);
    done++;
    consecutiveFail = 0;
    if (done % 25 === 0) {
      console.log(`[backfill] 进度 ${done}/${todo.length}，新增 ${pointsAdded} 点`);
      fs.writeFileSync(JSON_PATH, JSON.stringify(board, null, 2) + "\n", "utf-8");
    }
  }

  fs.writeFileSync(JSON_PATH, JSON.stringify(board, null, 2) + "\n", "utf-8");
  console.log(`[backfill] 完成：${done} 个仓库写入 ${pointsAdded} 个 api 点，失败 ${failed} 个`);
  console.log("[backfill] 记得跑 publish-github --repost 把结果推回 D1");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
