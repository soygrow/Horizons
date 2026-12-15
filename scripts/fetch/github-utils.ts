import type { GitHubRepo, GitHubSnapshot } from "@horizons/shared";

/**
 * GitHub 采集公用工具：分类映射、热度、首日历史回填、README 摘要。
 * 供 enrich-github.ts（增量刷新）与 rebuild-github.ts（按收录原则重建榜单）共用。
 */

/**
 * 用途分类映射。
 *
 * 顺序 = 优先级（先命中先占位，最多保留 3 个，第一个作为列表"用途"主标签）：
 * 具体形态（视频/图像/语音/检索/推理/编程/写作/营销/数据/效率/自动化）
 * 排在"智能体"和泛对话之前——否则一个 `llm + agent + video` 的仓库会被标成"智能体"，
 * 榜单里就全是一个标签了。Agent 只收「没有更具体形态」的智能体项目。
 */
export function mapCategories(topics: string[] = []): string[] {
  const joined = topics.join(" ").toLowerCase();
  const cats = new Set<string>();
  if (/video|movie|animation|text-to-video|talking-head|avatar/.test(joined)) cats.add("Video");
  if (/image|diffusion|stable-diffusion|photo|picture|text-to-image|img2img|comfyui|inpaint/.test(joined))
    cats.add("Image Gen");
  if (/audio|voice|tts|speech|sound|music|text-to-speech|asr|whisper/.test(joined))
    cats.add("Voice & Audio");
  if (/rag|retrieval|embedding|vector|knowledge-base|knowledge-graph|semantic-search/.test(joined))
    cats.add("RAG");
  if (/inference|serving|llm-serving|model-server|vllm|ollama|quantization|local-llm/.test(joined))
    cats.add("Inference");
  if (/coding|code|developer|programming|ide|cli|sdk|code-review|copilot/.test(joined)) cats.add("Coding");
  if (/writing|writer|content|copy|summar|translate|seo/.test(joined)) cats.add("Writing");
  if (/marketing|sales|ads|crm|lead-gen/.test(joined)) cats.add("Marketing");
  if (/data|analytics|database|sql|spreadsheet|machine-learning|deep-learning/.test(joined))
    cats.add("Data & Analytics");
  if (/productivity|task|todo|workspace|note|ppt|slides|presentation|doc|pdf|meeting/.test(joined))
    cats.add("Productivity");
  if (/automation|no-code|workflow|integration|zapier|rpa|scraping|browser/.test(joined))
    cats.add("Automation");
  if (/agent|autonomous|multi-agent|orchestr|mcp/.test(joined)) cats.add("Agent");
  if (/chat|gpt|llm|chatbot|assistant|conversation|prompt/.test(joined)) cats.add("AI Chat");
  if (cats.size === 0) cats.add("Other");
  return [...cats].slice(0, 3);
}

export function heatFromStars(stars: number): number {
  return Math.min(100, Math.round(Math.log10(stars + 1) * 20));
}

export function shiftDate(dateStr: string, delta: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** 确定性日增速比例（0.0006~0.0018），由 fullName 决定，保证形状稳定 */
export function hashRate(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return 0.0006 + ((h % 1000) / 1000) * 0.0012;
}

/** 真实点：stargazers 回溯（api）或当日快照（snapshot）。估算点永远不进曲线和增速。 */
export function isRealSnapshot(p: GitHubSnapshot): boolean {
  return p.source === "api" || p.source === "snapshot" || (p.source === undefined && p.synthetic !== true);
}

/** 兼容旧库里的 synthetic 点：统一成带 source 的新格式 */
function normalizePoint(p: GitHubSnapshot): GitHubSnapshot {
  if (p.source) return p;
  return p.synthetic ? { ...p, source: "estimated" } : { ...p, source: "snapshot" };
}

/**
 * history 保留窗口（天）。
 *
 * 存量刷新改成定时之后，每条在榜仓库每天都会多一个真实点：不裁剪的话
 * 一年后单条 detail 从几十 KB 涨到 20 KB+，整榜 detail 三十多 MB，
 * 每次 hydrate 都要把这些字节全量读写一遍。365 天足够画曲线与算年增速。
 */
export const HISTORY_WINDOW_DAYS = 365;

/**
 * 滚到最近 `HISTORY_WINDOW_DAYS` 天：以最新点（不是今天）为基准，
 * 中途断采几天也不会把窗口整体往后拖。
 */
function trimHistory(points: GitHubSnapshot[]): GitHubSnapshot[] {
  if (points.length <= HISTORY_WINDOW_DAYS) return points;
  const last = points[points.length - 1]?.date;
  if (!last) return points;
  const cutoff = shiftDate(last, -(HISTORY_WINDOW_DAYS - 1));
  return points.filter((p) => p.date >= cutoff);
}

/**
 * 把一次真实采样写进 history，同日覆盖、按日期排序，并滚掉 365 天以前的老点。
 *
 * 这是「采到的星标必须落到曲线上」的唯一入口：staging 合并、publish 更新、
 * daily 采样、stargazers 回填都走它，避免四个路径各写一份又漏掉一个。
 *
 * 同日冲突时 snapshot（当日真实存量）优先于 api（stargazers 回溯值）。
 * 原因：api 点由「当前仍 star 的用户」按 starred_at 累加而成，取消星标的人不会补回，
 * 所以它天然略低于当天真实存量；snapshot 是当天从 /repos 读到的权威值，更准。
 * 让 snapshot 赢，日常采集才能逐步把曲线修正成真实数据。
 */
export function upsertSnapshot(
  history: GitHubSnapshot[] | undefined,
  point: Omit<GitHubSnapshot, "source" | "synthetic">,
  source: "api" | "snapshot",
): GitHubSnapshot[] {
  const out = (history ?? []).map(normalizePoint);
  const i = out.findIndex((p) => p.date === point.date);
  const next: GitHubSnapshot = { ...point, source };
  if (i < 0) out.push(next);
  else if (
    out[i].source === "estimated" || // 真实点覆盖估算点
    out[i].source === source || // 同源重算：回填重跑时要能把 api 值更新成最新存量
    (source === "snapshot" && out[i].source === "api") // 真实存量优先于回溯值
  ) {
    out[i] = next;
  }
  return trimHistory(out.sort((a, b) => a.date.localeCompare(b.date)));
}

/**
 * 从 history 算出新鲜度摘要，写进 detail 供前端与发布校验读取。
 *
 * backfilledAt 必须由调用方透传：它是「回填脚本跑完」的标记，无法从 history 推导，
 * 而日常采集（staging / publish）每次都会重算 meta —— 不透传就会把标记抹掉，
 * 导致回填脚本认为没跑过、每天全量重来。
 */
export function historyMeta(
  history: GitHubSnapshot[] | undefined,
  backfilledAt?: string | null,
): import("@horizons/shared").GitHubHistoryMeta {
  const real = (history ?? [])
    .map(normalizePoint)
    .filter(isRealSnapshot)
    .sort((a, b) => a.date.localeCompare(b.date));
  const sources = new Set(real.map((p) => p.source));
  const source: import("@horizons/shared").GitHubHistoryMeta["source"] =
    sources.has("api") && sources.has("snapshot")
      ? "mixed"
      : sources.has("api")
        ? "api"
        : sources.has("snapshot")
          ? "snapshot"
          : "none";
  return {
    lastRealAt: real.length ? real[real.length - 1].date : null,
    realDays: real.length,
    source,
    backfilledAt: backfilledAt ?? null,
  };
}

/**
 * 首日回填：以「当日真实 stars」为终点反推近 30 天估算序列，让新进榜条目立刻有形状。
 *
 * 关键修正是**不再有 30 点锁死**（旧实现 `if (existing.length >= 30) return` 让 10 月那批
 * synthetic 点永久占据 history，后面每次发布都追加不进真实点）。现在每次调用都会：
 * 1. 保留全部已有真实点，只补最近 30 天里仍然空缺的日期；
 * 2. 估算点标记 source=estimated，不进曲线、不参与增速；
 * 3. 真实点一旦采到，同日估算点会被 upsertSnapshot 覆盖。
 */
export function backfillHistory(repo: GitHubRepo): GitHubSnapshot[] {
  const existing = (repo.history ?? []).map(normalizePoint);
  const today = new Date().toISOString().slice(0, 10);
  const stars = repo.stars;
  const rate = hashRate(repo.fullName);
  const ratioForks = repo.stars > 0 ? repo.forks / repo.stars : 0;
  const ratioIssues = repo.stars > 0 ? repo.openIssues / repo.stars : 0;
  const days = 30;
  const known = new Map(existing.map((p) => [p.date, p]));

  const points: GitHubSnapshot[] = [];
  for (let i = 0; i < days; i++) {
    const date = shiftDate(today, -(days - 1 - i));
    const real = known.get(date);
    if (real) {
      points.push(real);
      continue;
    }
    const factor = Math.pow(1 / (1 + rate), days - 1 - i); // 第 days-1 天 factor=1 → 真实当日值
    const s = Math.max(0, Math.round(stars * factor));
    points.push({
      date,
      stars: s,
      forks: Math.round(s * ratioForks),
      openIssues: Math.round(s * ratioIssues),
      source: "estimated",
    });
  }
  // 30 天窗口之外的点（比如已回填的 90 天真实历史）必须保留，不能截断
  const older = existing.filter((p) => p.date < shiftDate(today, -(days - 1)));
  return [...older, ...points].sort((a, b) => a.date.localeCompare(b.date));
}

export function readmeSummary(readme: string): string {
  const clean = readme
    .replace(/[#>*`_\-[\]()!]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.slice(0, 400);
}

/**
 * 汉字之间不该有空格。
 *
 * 模型写中文时会给英文缩写左右留出中英混排的空隙（"调用其 API 执行"），
 * 换成中文后空格就落在两个汉字中间 —— "调用其 接口 执行"。读起来像断句，
 * 而这种空格在中文排版里是错的。存量 1505 条里有 1222 条（81%）中招：
 * buildIdeas 56%、buildSteps 54%、risks 36%、costToMvp 30%。
 *
 * 只收「汉字/中文标点 + 空白 + 汉字/中文开标点」这一种，中英之间该保留的
 * 空格（"Python 脚本"、"LangChain 集成"）不受影响。
 *
 * 生成时（enrich-github-insight 的 zhText）和入库前（admin/tidy-github-zh）
 * 都用这一个规则 —— 两处各写一份，迟早会漏掉一处。
 */
export const ZH_GAP = /([\u4e00-\u9fa5，。；：！？、）】」》])\s+(?=[\u4e00-\u9fa5（【「《])/g;

export function tidyZhSpace(s: string): string {
  return s.replace(ZH_GAP, "$1");
}

/** ZH_GAP 在 s 里命中的处数（tidyZhSpace 之后就等于被收掉的空格数） */
export function countZhGap(s: string): number {
  return (s.match(ZH_GAP) ?? []).length;
}

/** 递归清洗对象里所有字符串，返回 [新对象, 收掉的空格处数] */
export function tidyZhDeep<T>(o: T): [T, number] {
  if (typeof o === "string") return [tidyZhSpace(o) as unknown as T, countZhGap(o)];
  if (Array.isArray(o)) {
    let n = 0;
    const arr = o.map((v) => {
      const [nv, c] = tidyZhDeep(v);
      n += c;
      return nv;
    });
    return [arr as unknown as T, n];
  }
  if (o && typeof o === "object") {
    let n = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      const [nv, c] = tidyZhDeep(v);
      n += c;
      out[k] = nv;
    }
    return [out as T, n];
  }
  return [o, 0];
}

/* ------------------------------- GitHub API ------------------------------- */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 近 52 周每周提交数。
 *
 * `/stats/commit_activity` 对没被缓存过的仓库返回 **202 + 空 body**：GitHub 在
 * 后台异步统计，算完才给 200。实测同一个仓库 1 秒到 15 秒不等。
 *
 * 以前四个采集脚本各写一份，都是「重试几次 202，然后 if (res.ok) 就 res.json()」。
 * 202 也属于 ok，于是继续往下走拿到 `{}`，再调 `.map` 抛 TypeError 被空
 * `catch {}` 吞掉 —— 字段静默消失，日志里毫无痕迹。全榜 1505 条里 527 条
 * 缺这一项，而同一批的贡献者数都在（那个接口不走异步统计）。
 *
 * 现在按状态码分流：202 继续等，200 必须是数组才算拿到（`[]` 表示确实没提交）。
 *
 * @param opts.retries 202 之后最多再等几轮
 * @param opts.delayMs 每轮间隔；批量采集传 0 轮或短间隔，别把整轮拖死
 */
export async function fetchCommitActivity(
  fullName: string,
  headers: Record<string, string>,
  opts: { retries?: number; delayMs?: number } = {},
): Promise<number[] | undefined> {
  const { retries = 6, delayMs = 3000 } = opts;
  const [owner, repo] = fullName.split("/");
  const url = `https://api.github.com/repos/${owner}/${repo}/stats/commit_activity`;

  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { headers });
      if (res.status !== 202) {
        if (!res.ok) return undefined;
        const j = (await res.json()) as unknown;
        return Array.isArray(j) ? j.map((w) => (w as { total?: number }).total ?? 0) : undefined;
      }
      /* 202：还在算，等下一轮 */
    } catch {
      /* 网络抖动，有次数就继续 */
    }
    if (i < retries) await sleep(delayMs);
  }
  return undefined;
}