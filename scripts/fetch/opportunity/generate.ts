/**
 * 机会榜按批次生成（生成 / 拒绝补位共用一条路径）。
 *
 *   pnpm opps:generate --batch 2026-W47            # 生成 5 条候选
 *   pnpm opps:generate --batch 2026-W47 --fill     # 拒绝 1 条后补 1 条
 *   pnpm opps:generate --batch 2026-W47 --dry       # 只看 prompt 规模，不调模型
 *
 * 为什么逐条生成而不是一次出 5 条：
 * 拒绝补位的常态是「其余 4 条都留着，只换第 3 条」，逐条生成让正常生成和补位
 * 走完全相同的代码路径；同时每条都能把已经选中的标题喂回去，从源头压住重复。
 *
 * 产物两处：
 *   content/opportunities-staging.json  仓库留档，便于 diff 与回看
 *   D1 board_items(board=opps)          后台预览读这里（Worker 读不到仓库文件）
 *
 * 证据必须是四个榜单的真实主键 —— 构建期会逐个回查，引用不存在的 slug
 * 会让整次构建失败，所以这里先生成前拦住，别把问题留给构建。
 */
import "../config"; // 副作用导入：本地运行时加载 .env.local 里的 LLM_API_KEY

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  OPP_SCORING_VERSION,
  runOpportunityPipeline,
  type OppDraft,
  type OppEvidence,
  type OppSourceType,
} from "@horizons/shared/opportunity";

import { syncCandidates } from "../../admin/board-items";
import { chatJSON, IncompleteOutputError, llmModel } from "../sources/llm";

const ROOT = process.cwd();
const STAGING = join(ROOT, "content/opportunities-staging.json");
const CONTENT = join(ROOT, "content/opportunities.json");
/**
 * 六个模型任务的 prompt 原文。代码不再另写一份约束，只从这里读「禁止事项」，
 * 免得文档改了、线上生成还在按旧规则跑（两份文本必然漂移）。
 */
const TASK_PROMPTS = join(ROOT, "docs/opportunity/llm");
/**
 * 生成阶段的「唯一标准」。v2.3 起判据在 23 号文档与 shared/opportunity 代码里，
 * 这里只需要对外口径（一人公司适配、页面六问、标题规则）作为写作约束。
 */
const POLICY = join(ROOT, "docs/opportunity/README.md");

const BATCH_RE = /^\d{4}-W\d{2}$/;

interface Args {
  batch: string;
  count: number;
  fill: boolean;
  reason: string;
  exclude: string[];
  model: string;
  dry: boolean;
  writeD1: boolean;
}

function parseArgs(argv: string[]): Args {
  const pick = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  /**
   * 命令行优先，其次环境变量。
   *
   * 走环境变量是因为 GitHub Actions 里拼 base64/引号很容易被拒绝原因里的
   * 引号、换行打断 —— 让 shell 原样把 OPPS_REASON 交进来，省掉一层转义。
   */
  const fromArgOrEnv = (arg: string, env: string): string =>
    (pick(arg) ?? process.env[env] ?? "").trim();

  const batch = fromArgOrEnv("batch", "OPPS_BATCH");
  if (!BATCH_RE.test(batch)) {
    throw new Error(`批次号必须是 YYYY-Www 形式（例：2026-W47），收到「${batch}」`);
  }

  const fill = argv.includes("--fill") || process.env.OPPS_FILL === "true";
  const count = Number(fromArgOrEnv("count", "OPPS_COUNT") || (fill ? 1 : 5));
  return {
    batch,
    count: Number.isFinite(count) && count > 0 ? Math.min(count, 5) : 5,
    fill,
    reason: fromArgOrEnv("reason", "OPPS_REASON").slice(0, 300),
    exclude: fromArgOrEnv("exclude", "OPPS_EXCLUDE")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    model: pick("model") || process.env.OPPS_MODEL || llmModel(),
    dry: argv.includes("--dry"),
    writeD1: !argv.includes("--no-d1"),
  };
}

/* ----------------------------- 榜单素材 ----------------------------- */

interface TrendRow {
  slug: string;
  keyword: string;
  normalizedName?: string;
  category?: string;
  status?: string;
  why?: string;
  confidence?: string;
  updatedAt?: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  editorNote?: { audience?: string; entryAngle?: string; whyAccepted?: string };
}
interface ToolRow {
  id: string;
  name: string;
  domain: string;
  description?: string;
  categories?: string[];
  heatScore?: number;
  collectedAt?: string;
  firstSeenAt?: string;
  trafficMetrics?: { monthlyVisits?: number; monthlyVisitsGrowth?: number };
  opportunity?: { score?: number; verdict?: string; reason?: string };
  ideaSparks?: Array<{ title?: string }>;
}
interface RepoRow {
  fullName: string;
  description?: string;
  stars?: number;
  starsGrowth?: number;
  language?: string;
  lastCrawledAt?: string;
  pushedAt?: string;
  productScore?: { score?: number; grade?: string };
  derivative?: { untapped?: string[]; space?: number };
  insight?: { taglineZh?: string };
}
interface ModelRow {
  slug: string;
  name: string;
  provider: string;
  context?: number;
  price?: { input?: number; output?: number };
  capability?: number;
  tags?: string[];
  open?: boolean;
  releasedAt?: string;
}

function readJSON<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(join(ROOT, "content", file), "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** 数组容器兼容：有的榜是裸数组，有的是 { items: [...] } / { models: [...] } */
function asArray<T>(value: unknown, key: string): T[] {
  if (Array.isArray(value)) return value as T[];
  const bag = value as Record<string, unknown> | null;
  const inner = bag?.[key];
  return Array.isArray(inner) ? (inner as T[]) : [];
}

function truncate(text: string | undefined, max: number): string {
  if (!text) return "";
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** 距今多少天；时间戳缺失或非法返回 null（视为「不知道旧不旧」，不剔除）。 */
function daysSince(iso?: string | null): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return (Date.now() - t) / 86_400_000;
}

/** 已消费的素材沉底：未用过的在前、用过的在后，各自保持传入顺序，让「推进式覆盖」生效。 */
function sinkConsumed<T>(rows: T[], refOf: (r: T) => string, consumed: Set<string>): T[] {
  return [
    ...rows.filter((r) => !consumed.has(refOf(r))),
    ...rows.filter((r) => consumed.has(refOf(r))),
  ];
}

/**
 * 挑素材：每榜按「机会信号强度」排序，再叠加两条硬约束——
 *
 * 1. 新鲜度门槛：每榜取一条时间戳锚点，数据久未更新的素材剔除（models 例外，发布≠失效）。
 *    采集端若几周不刷榜，老素材会自动落选，而不是无限复用同一批僵尸信号。
 * 2. 已消费记忆：跨批次记住哪些 ref 已被引用过，沉底后让连续批次推进式消费素材库，
 *    而不是每批都撞同一批 top（解决「榜单不变 → 素材一样 → 机会重复」）。
 */
function buildMaterial(consumedRefs: Record<string, string[]> = {}): {
  trends: TrendRow[];
  tools: ToolRow[];
  repos: RepoRow[];
  models: ModelRow[];
  refs: { trends: Set<string>; tools: Set<string>; github: Set<string>; models: Set<string> };
  consumed: { trends: Set<string>; tools: Set<string>; github: Set<string>; models: Set<string> };
  dropped: { trends: number; tools: number; github: number };
} {
  const FRESH_DAYS = { trends: 30, tools: 45, github: 45 } as const;
  const CONF_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };
  const STATUS_RANK: Record<string, number> = { breaking: 2, gaining: 1, cooling: 0 };
  const consumed = {
    trends: new Set(consumedRefs.trends ?? []),
    tools: new Set(consumedRefs.tools ?? []),
    github: new Set(consumedRefs.github ?? []),
    models: new Set(consumedRefs.models ?? []),
  };

  // trends：breaking 优先、confidence 次之；剔除 cooling 与久未更新者
  const trendsRaw = readJSON<unknown>("trends.json", {});
  const trendsFresh = asArray<TrendRow>(trendsRaw, "keywords").filter(
    (t) => t.status !== "cooling" && t.slug && t.editorNote?.entryAngle,
  );
  const trendsAct = trendsFresh.filter((t) => {
    const age = daysSince(t.updatedAt ?? t.lastSeenAt);
    return age === null || age <= FRESH_DAYS.trends;
  });
  const trendRank = (t: TrendRow) =>
    (STATUS_RANK[t.status ?? "cooling"] ?? 0) * 10 + (CONF_RANK[t.confidence ?? "low"] ?? 1);
  const trends = sinkConsumed(
    trendsAct.sort((a, b) => trendRank(b) - trendRank(a)),
    (t) => t.slug,
    consumed.trends,
  ).slice(0, 60);

  // tools：机会分排序，剔除久未采集者
  const toolsRaw = readJSON<unknown>("aitools.json", []);
  const toolsFresh = asArray<ToolRow>(toolsRaw, "items").filter((t) => t.domain);
  const toolsAct = toolsFresh.filter((t) => {
    const age = daysSince(t.collectedAt ?? t.firstSeenAt);
    return age === null || age <= FRESH_DAYS.tools;
  });
  const tools = sinkConsumed(
    toolsAct.sort((a, b) => (b.opportunity?.score ?? 0) - (a.opportunity?.score ?? 0)),
    (t) => t.domain,
    consumed.tools,
  ).slice(0, 40);

  // repos：按机会空间（derivative.space 1-10）排序——不是 productScore 质量分；剔除久未抓取者
  const reposRaw = readJSON<unknown>("github.json", {});
  const reposFresh = asArray<RepoRow>(reposRaw, "repos").filter(
    (r) => r.fullName && r.derivative?.untapped?.length,
  );
  const reposAct = reposFresh.filter((r) => {
    const age = daysSince(r.lastCrawledAt ?? r.pushedAt);
    return age === null || age <= FRESH_DAYS.github;
  });
  const repos = sinkConsumed(
    reposAct.sort((a, b) => (b.derivative?.space ?? 0) - (a.derivative?.space ?? 0)),
    (r) => r.fullName,
    consumed.github,
  ).slice(0, 40);

  // models：服务于 feasible/timing，开源可复用优先、输入价升序；不设新鲜度门槛（发布≠失效）
  const modelsRaw = readJSON<unknown>("models.json", {});
  const models = sinkConsumed(
    asArray<ModelRow>(modelsRaw, "models")
      .filter((m) => m.slug)
      .sort(
        (a, b) =>
          (b.open ? 1 : 0) - (a.open ? 1 : 0) ||
          (a.price?.input ?? Number.POSITIVE_INFINITY) -
            (b.price?.input ?? Number.POSITIVE_INFINITY),
      ),
    (m) => m.slug,
    consumed.models,
  ).slice(0, 25);

  const allTrends = asArray<TrendRow>(trendsRaw, "keywords");
  const allTools = asArray<ToolRow>(toolsRaw, "items");
  const allRepos = asArray<RepoRow>(reposRaw, "repos");
  const allModels = asArray<ModelRow>(modelsRaw, "models");

  return {
    trends,
    tools,
    repos,
    models,
    // 校验用全量，不是裁剪后的前 N 条
    refs: {
      trends: new Set(allTrends.map((t) => t.slug).filter(Boolean)),
      tools: new Set(
        allTools.flatMap((t) => [t.domain, t.id]).filter((v): v is string => Boolean(v)),
      ),
      github: new Set(allRepos.map((r) => r.fullName).filter(Boolean)),
      models: new Set(allModels.map((m) => m.slug).filter(Boolean)),
    },
    consumed,
    dropped: {
      trends: trendsFresh.length - trendsAct.length,
      tools: toolsFresh.length - toolsAct.length,
      github: reposFresh.length - reposAct.length,
    },
  };
}

function renderMaterial(m: ReturnType<typeof buildMaterial>): string {
  const used = (board: keyof typeof m.consumed, ref: string) =>
    m.consumed[board].has(ref) ? "【已用过】" : "";

  const trends = m.trends
    .map(
      (t) =>
        `- ${used("trends", t.slug)}${t.slug} | ${truncate(t.editorNote?.entryAngle, 80)} | 受众 ${truncate(
          t.editorNote?.audience,
          30,
        )} | ${truncate(t.editorNote?.whyAccepted, 50)}`,
    )
    .join("\n");

  const tools = m.tools
    .map((t) => {
      const spark = t.ideaSparks?.[0];
      const tail = spark ? ` | 火花「${truncate(spark.title, 30)}」` : "";
      return `- ${used("tools", t.domain)}${t.domain} | ${t.name} | 机会 ${t.opportunity?.score ?? "?"} 分 ${
        t.opportunity?.verdict ?? ""
      } | ${truncate(t.opportunity?.reason, 60)}${tail}`;
    })
    .join("\n");

  const repos = m.repos
    .map((r) => {
      const untapped = r.derivative?.untapped?.[0];
      const tail = untapped ? ` | 机会 ${truncate(untapped, 60)}` : "";
      return `- ${used("github", r.fullName)}${r.fullName} | ${r.productScore?.grade ?? "?"}级 ${
        r.productScore?.score ?? "?"
      } 分 | ${truncate(r.insight?.taglineZh, 40)}${tail}`;
    })
    .join("\n");

  const models = m.models
    .map(
      (x) =>
        `- ${used("models", x.slug)}${x.slug} | ${x.provider} | ${x.open ? "开源" : "闭源"} | 能力 ${x.capability ?? "?"} | 价格 ${
          x.price?.input ?? "?"
        }/${x.price?.output ?? "?"} 美元每百万 | ${(x.tags ?? []).join("/")}`,
    )
    .join("\n");

  return [
    "## 趋势榜（搜索词，ref 用第一列；entryAngle 是采集端已想好的切入角度；【已用过】= 之前候选引用过，优先找没标的）",
    trends,
    "",
    "## 工具榜（ref 用域名；机会分与「火花」是采集端已算好的判断）",
    tools,
    "",
    "## GitHub 榜（ref 用 owner/repo；「机会」是采集端标的未占场景）",
    repos,
    "",
    "## 模型榜（ref 用 model slug）",
    models,
  ].join("\n");
}

/* ------------------------------ 输出校验 ------------------------------ */

interface Opportunity {
  slug: string;
  batch: string;
  title: string;
  oneLiner: string;
  audience?: string[];
  entryMode?: string;
  window?: string;
  scores?: Record<string, number>;
  scoreBasis?: Record<string, string>;
  solo?: { budget?: string; weeks?: number; channels?: string[]; firstWeek?: string[] };
  money?: { price?: string; payer?: string; first10?: string };
  thesis?: { where?: string; whyNow?: string; dont?: string };
  evidence?: Array<{
    board?: string;
    ref?: string;
    note?: string;
    /** v2.3 契约字段：层级、原始主键、观测时间 */
    layer?: string;
    origin_id?: string;
    observed_at?: string;
    /** 这条证据支撑哪几条主张（7.6.1）；G1 的 L0 覆盖靠它判 */
    claims?: string[];
    source_type?: string;
  }>;
  build?: {
    form?: string;
    mvpScope?: unknown;
    stack?: unknown;
    leverage?: unknown;
  };
  path?: Array<{ name?: string; actions?: unknown }>;
  outcome?: { targets?: unknown; ceiling?: string; reality?: string };
  risks?: unknown;
  /** v2.3：产出该记录的判据版本；缺失即按 v1.0 历史口径处理 */
  scoringVersion?: string;
  stage?: string;
  channel?: string;
  /** F 技术可行档位（不是分数） */
  f?: string;
  /** 证据强度 E 与机会成立度 V（由代码算，模型不写） */
  e?: number;
  V?: number;
  cheap_test?: string;
  /** G2 用：结论关键词 */
  summary_tokens?: string[];
  /**
   * 判据草稿（14.1）：模型只交结构化判断，V/E/F/档次/通道一律由代码算。
   * 缺项时流水线不参与判定（记一条 warning），不让整批生成失败。
   */
  draft?: Record<string, unknown>;
}

const REQUIRED: Array<[string, (o: Opportunity) => unknown]> = [
  ["slug", (o) => o.slug],
  ["title", (o) => o.title],
  ["oneLiner", (o) => o.oneLiner],
  ["audience", (o) => o.audience?.length],
  ["scores", (o) => o.scores],
  ["scoreBasis", (o) => o.scoreBasis],
  ["solo", (o) => o.solo],
  ["money", (o) => o.money],
  ["thesis", (o) => o.thesis],
  ["evidence", (o) => o.evidence?.length],
  ["build", (o) => o.build],
  ["path", (o) => o.path?.length],
  ["outcome", (o) => o.outcome],
  ["risks", (o) => o.risks],
];

/**
 * 校验一条机会。返回的问题列表 —— 空数组才算通过。
 *
 * 硬约束查三类：schema 缺字段、证据引用不存在、标题字数。风格问题（标题够不够
 * 口语、分数偏低）交给人在预览里判断，机器不该替人做审美；标题字数不算审美，
 * 只是「太长就会复述现象而不是给出结论」的客观兜底。
 */
function validate(
  opp: Opportunity,
  refs: ReturnType<typeof buildMaterial>["refs"],
  usedSlugs: Set<string>,
): string[] {
  const problems: string[] = [];

  for (const [name, get] of REQUIRED) {
    if (!get(opp)) problems.push(`缺少字段 ${name}`);
  }
  if (opp.slug && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(opp.slug)) {
    problems.push(`slug 必须是 kebab-case：${opp.slug}`);
  }
  if (opp.slug && usedSlugs.has(opp.slug)) {
    problems.push(`slug 与已有机会重复：${opp.slug}`);
  }
  if (opp.batch && !BATCH_RE.test(opp.batch)) {
    problems.push(`batch 格式不对：${opp.batch}`);
  }
  const titleLen = [...(opp.title ?? "")].length;
  if (opp.title && (titleLen < 24 || titleLen > 40)) {
    problems.push(`标题 ${titleLen} 字，需在 24–40 字：必须说清「什么产品 + 谁用 + 省掉什么麻烦」，别写成操作说明`);
  }

  const scores = opp.scores ?? {};
  const isV23 = opp.scoringVersion === "v2.3";

  if (isV23) {
    // v2.3：F 已退出 V，只交 D/G/M/T 四项；feasible 若仍写了只当参考，不做门槛。
    for (const key of ["demand", "gap", "timing", "monetize"]) {
      const v = scores[key];
      if (typeof v !== "number" || v < 0 || v > 100) {
        problems.push(`scores.${key} 必须是 0-100 的数字（v2.3 的 V 只含 D/G/M/T）`);
      }
    }
    if (!["validated_market", "exploratory"].includes(opp.stage ?? "")) {
      problems.push(`stage 必须是 validated_market / exploratory，收到「${opp.stage}」`);
    }
    if (!["A", "B"].includes(opp.channel ?? "")) {
      problems.push(`channel 必须是 A / B，收到「${opp.channel}」`);
    }
    if (opp.stage === "exploratory" && opp.channel !== "B") {
      problems.push(`stage=exploratory 时 channel 必须是 B，收到「${opp.channel}」`);
    }
    if (opp.stage === "exploratory" && !opp.cheap_test) {
      problems.push("exploratory 记录必须写 cheap_test（两周内花多少钱、去哪测什么）");
    }
    if (!["A", "B", "C"].includes(opp.f ?? "")) {
      problems.push(`f 必须是档位 A/B/C（不是分数），收到「${opp.f}」`);
    }
    if (!opp.evidence?.some((e) => e.layer === "L0")) {
      problems.push("evidence 至少一条 layer = L0");
    }
    opp.evidence?.forEach((e, i) => {
      if (!e.origin_id) problems.push(`evidence[${i}] 缺 origin_id`);
      if (!e.observed_at) problems.push(`evidence[${i}] 缺 observed_at（ISO 日期）`);
    });
  } else {
    // v1.0 历史口径：F 仍在分内且是门槛。仅用于尚未重算的记录。
    for (const key of ["demand", "gap", "feasible", "timing", "monetize"]) {
      const v = scores[key];
      if (typeof v !== "number" || v < 0 || v > 100) problems.push(`scores.${key} 必须是 0-100 的数字`);
    }
    if (typeof scores.feasible === "number" && scores.feasible < 60) {
      problems.push(`feasible=${scores.feasible} 低于门槛 60`);
    }
    if (typeof scores.monetize === "number" && scores.monetize < 50) {
      problems.push(`monetize=${scores.monetize} 低于门槛 50`);
    }
  }
  /*
   * 周数上限只看口径：v1.0 历史记录仍是 ≤6；v2.3 由 F 档表达（A ≤2 / B 3–12 / C >12），
   * 再套一层 6 周会把合法记录打回，也会让 F 档失去意义。
   */
  if (!isV23 && opp.solo?.weeks && opp.solo.weeks > 6) {
    problems.push(`solo.weeks=${opp.solo.weeks} 超过 6 周上限`);
  }
  if (isV23 && !(typeof opp.solo?.weeks === "number" && opp.solo.weeks > 0)) {
    problems.push("v2.3 记录必须写 solo.weeks（F 档由它决定）");
  }

  /*
   * 结构校验：详情页对这些字段是直接 map 的，模型一旦换个写法（把 risks 写成
   * { biggest, mitigation }、把 outcome 写成 { success, fail }），存进库后
   * 发布出去的页面「效果」「风险」两节会渲染不出来，而且要到构建或点开详情才暴露。
   * 所以形状不对就在生成阶段打回重试，别等到发布。
   */
  const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

  const outcome = opp.outcome;
  if (!Array.isArray(outcome?.targets) || !outcome.targets.length) {
    problems.push(`outcome.targets 必须是非空数组，形如 [{ metric: "指标名", value: "目标值" }]`);
  } else {
    const bad = (outcome.targets as Array<{ metric?: unknown; value?: unknown }>).find(
      (t) => !isText(t?.metric) || !isText(t?.value),
    );
    if (bad) problems.push(`outcome.targets 每一项都要有 metric 和 value：${JSON.stringify(bad)}`);
  }
  if (!isText(outcome?.ceiling)) problems.push("outcome.ceiling 必须是非空字符串（天花板怎么算）");
  if (!isText(outcome?.reality)) problems.push("outcome.reality 必须是非空字符串（什么条件下不成立）");

  if (!Array.isArray(opp.risks) || !opp.risks.length) {
    problems.push(`risks 必须是非空数组，形如 [{ risk: "风险", mitigation: "怎么对冲" }]`);
  } else {
    const bad = (opp.risks as Array<{ risk?: unknown; mitigation?: unknown }>).find(
      (r) => !isText(r?.risk) || !isText(r?.mitigation),
    );
    if (bad) problems.push(`risks 每一项都要有 risk 和 mitigation：${JSON.stringify(bad)}`);
  }

  for (const key of ["mvpScope", "stack", "leverage"] as const) {
    if (!Array.isArray(opp.build?.[key]) || !(opp.build[key] as unknown[]).length) {
      problems.push(`build.${key} 必须是非空数组`);
    }
  }
  (opp.path ?? []).forEach((phase, i) => {
    if (!Array.isArray(phase?.actions) || !phase.actions.length) {
      problems.push(`path[${i}].actions 必须是非空数组`);
    }
  });

  const boardMap: Record<string, Set<string>> = {
    trends: refs.trends,
    tools: refs.tools,
    github: refs.github,
    models: refs.models,
  };
  for (const ev of opp.evidence ?? []) {
    const pool = ev.board ? boardMap[ev.board] : undefined;
    if (!pool) {
      problems.push(`evidence.board 不认识：${ev.board}`);
      continue;
    }
    if (!ev.ref || !pool.has(ev.ref)) {
      problems.push(`evidence.ref 在 ${ev.board} 榜单里不存在：${ev.ref}`);
    }
  }

  return problems;
}

/* ------------------------------ 判据流水线（14.1） ------------------------------ */

/** 榜单 → 来源类型：证据来源决定默认主张归属与可靠度，模型不必再写一遍 */
const BOARD_SOURCE: Record<string, OppSourceType> = {
  trends: "traffic_estimate",
  tools: "official_pricing",
  github: "github_meta",
  models: "model_release",
};

/** 模型交的 draft 块：只声明会用到的那几项，其余字段引擎有默认 */
interface DraftPayload {
  excluded_group?: string;
  task?: string;
  change_fact?: OppDraft["change_fact"];
  falsifier?: string;
  missing?: OppDraft["missing"];
  align?: OppDraft["align"];
  dims?: OppDraft["dims"];
  feasibility?: OppDraft["feasibility"];
  distribution?: OppDraft["distribution"];
  facet?: OppDraft["facet"];
  g3?: OppDraft["g3"];
}

/**
 * 模型交的 draft → OppDraft。
 *
 * 缺块时返回 missing 而不是抛错：生成流水线的第一要务是出稿，
 * 判据引擎当"附加闸门"用——缺项就明说没走判据，别让整批因为一个字段失败。
 */
function toPipelineDraft(opp: Opportunity, batch: string): { draft: OppDraft | null; missing: string[] } {
  const d = (opp.draft ?? {}) as DraftPayload;
  const missing: string[] = [];

  for (const key of ["excluded_group", "task", "change_fact", "falsifier", "align", "dims", "feasibility", "distribution", "facet"] as const) {
    if (!d[key]) missing.push(`draft.${key}`);
  }
  if (d.dims && (typeof d.dims.demand !== "number" || typeof d.dims.monetize !== "number" || !d.dims.timing)) {
    missing.push("draft.dims.demand/monetize/timing");
  }
  if (d.feasibility && typeof d.feasibility.mvpWeeks !== "number") missing.push("draft.feasibility.mvpWeeks");
  if (d.distribution && !d.distribution.df) missing.push("draft.distribution.df");
  if (missing.length) return { draft: null, missing };

  const evidence: OppEvidence[] = (opp.evidence ?? [])
    .filter((e) => e.origin_id && e.layer && e.observed_at)
    .map((e) => ({
      origin_id: String(e.origin_id),
      layer: e.layer as OppEvidence["layer"],
      derivation: "direct",
      observed_at: String(e.observed_at),
      source_type: (e.source_type as OppSourceType | undefined) ?? BOARD_SOURCE[e.board ?? ""] ?? "community_voice",
      claims: (e.claims ?? []) as OppEvidence["claims"],
      claim_primary: (e.claims?.[0] ?? undefined) as OppEvidence["claim_primary"],
      excerpt: e.note,
    }));

  return {
    draft: {
      id: opp.slug,
      slug: opp.slug,
      batch,
      title: opp.title,
      oneLiner: opp.oneLiner,
      excluded_group: String(d.excluded_group),
      task: String(d.task),
      change_fact: d.change_fact!,
      falsifier: String(d.falsifier),
      evidence,
      missing: d.missing,
      cheap_test: opp.cheap_test,
      g3: d.g3,
      align: d.align,
      dims: d.dims!,
      feasibility: d.feasibility!,
      distribution: d.distribution!,
      facet: d.facet!,
      summary_tokens: opp.summary_tokens,
      scoring_version: OPP_SCORING_VERSION,
    },
    missing: [],
  };
}

/**
 * 用判据引擎复核一条候选：硬阻断、G0–G3、DF/DA、F 档、分级、V/E 全部走代码。
 *
 * 返回值三态：problems 非空 → 打回重试；skipped 非空 → 没走判据（日志要说清）；
 * 两者都空 → 判据通过，且 V/E/F/档次/通道已按代码结果覆盖。
 */
function applyPipeline(opp: Opportunity, batch: string): { problems: string[]; skipped: string[] } {
  const { draft, missing } = toPipelineDraft(opp, batch);
  if (!draft) return { problems: [], skipped: missing };

  const out = runOpportunityPipeline({ drafts: [draft], batch, select: false });
  const ev = out.results[0];
  if (!ev) return { problems: ["判据引擎没有返回结果"], skipped: [] };

  if (!ev.ok) {
    const problems = ev.rejections.map((r) => `判据未过（${r.stage}/${r.code}）：${r.detail}`);
    return { problems: problems.length ? problems : ["判据未过（未给出原因）"], skipped: [] };
  }

  /* 分数与分级一律以代码为准：模型写过的同名字段在这里被覆盖 */
  opp.scoringVersion = "v2.3";
  opp.V = ev.scores?.V;
  opp.e = ev.scores?.E;
  opp.f = ev.f_grade;
  if (ev.stage) opp.stage = ev.stage;
  if (ev.channel) opp.channel = ev.channel;
  return { problems: [], skipped: [] };
}

/* ------------------------------ 提示词 ------------------------------ */

function loadPolicy(): string {
  try {
    return readFileSync(POLICY, "utf8");
  } catch {
    return "（原则文档缺失，仍按「一人公司、两周到十二周能跑通、首月零成本」的默认口径执行）";
  }
}

/**
 * 从六个任务 prompt 里抽取「禁止事项」，作为系统提示的一部分。
 *
 * 为什么这样做：这些禁止条款以前在代码里抄了一遍，改了文档线上不生效，
 * 改了代码文档又对不上。现在文档是唯一来源，缺文件就退化为空（不阻断生成）。
 */
function loadTaskPromptRules(): string {
  let files: string[] = [];
  try {
    files = readdirSync(TASK_PROMPTS)
      .filter((f) => f.endsWith(".md"))
      .sort();
  } catch {
    return "";
  }

  const blocks = files
    .map((file) => {
      let text = "";
      try {
        text = readFileSync(join(TASK_PROMPTS, file), "utf8");
      } catch {
        return "";
      }
      const title = text.match(/^#\s+(.+)$/m)?.[1] ?? file;
      /* 只取「禁止」小节：输入/输出 schema 是给流水线任务用的，单发场景用不上 */
      const start = text.search(/^##\s*禁止/m);
      if (start < 0) return "";
      const rest = text.slice(start);
      const next = rest.slice(1).search(/^##\s/m);
      const section = (next < 0 ? rest : rest.slice(0, next + 1))
        .split("\n")
        .filter((line) => line.trim())
        .slice(0, 8)
        .join("\n");
      return `### ${title}\n${section}`;
    })
    .filter(Boolean);

  if (!blocks.length) return "";
  return ["## 六个任务的禁止事项（源：docs/opportunity/llm/*.md，逐条遵守）", ...blocks].join("\n\n");
}

function loadExisting(): Opportunity[] {
  try {
    const data = JSON.parse(readFileSync(CONTENT, "utf8")) as { opportunities?: Opportunity[] };
    return data.opportunities ?? [];
  } catch {
    return [];
  }
}

function renderSummary(items: Opportunity[]): string {
  if (!items.length) return "（无）";
  return items
    .map((o) => {
      const refs = (o.evidence ?? [])
        .map((e) => e.ref)
        .filter(Boolean)
        .join("、");
      return `- ${o.slug} | ${o.title} | ${truncate(o.oneLiner, 40)}${refs ? ` | 已引用：${refs}` : ""}`;
    })
    .join("\n");
}

function systemPrompt(policy: string, rules = ""): string {
  return [
    "你是一家小型工作室的机会研究员。你的读者是中国的独立开发者与一人公司，他们在找「两周到十二周内能做出可收费最小版本」的缝隙。",
    "",
    "## 收录原则（唯一标准，逐条遵守）",
    policy,
    ...(rules ? ["", rules] : []),
    "",
    "## 输出要求",
    "- 只输出 JSON 对象，不要任何解释文字。",
    "- 结构必须与示例完全一致，字段名不得增删改。",
    "- 全部中文，标题要像人说的话，不要营销腔。",
    "- 标题 24–40 字，一句话里必须同时说清三件事：①这是个什么产品——要有明确的品类名词（监测服务 / 批注工具 / 调试器 / 体检工具 / 诊断工具等），不能只用『账本』『医生』这类隐喻代替品类；②谁会用它——写具体人群，不要笼统的「用户」；③替这个人省掉什么麻烦。",
    "- 三件事都要有，但表达方式别固定：可以问句开头、场景起因开头、痛点前置、产品前置，或者角色名加品类词。本批已采纳的标题列在下面，新标题不要复用它们的句式。",
    "- 不写操作步骤与耗时，输入格式和流程交给 oneLiner。禁止冒号副标题、营销腔，以及「现在没人做」「缺一个……」这类行业现状抱怨。",
    "- evidence 至少 3 条，ref 必须来自给定榜单且原样照抄；编造 ref 会让构建失败。",
    "- scores 的 5 个维度各自打分，scoreBasis 每一条都必须引用素材里的具体数字（某 tool 的月访问与环比、某 repo 的星数或评分、某 trend 的热度变化、某 model 的价格），不得只写抽象定性理由。",
    "- 整体篇幅与结构示例一致，不要展开：scoreBasis 每条一句话、只引一个具体数字，evidence 3~4 条即可，其余字段按示例的详略程度写。",
    "- solo.weeks 写 1–12 的整数（F 档由它决定：≤2 为 A，3–12 为 B；超过 12 只有同时给出 C 档三条例外才允许）。",
    "- scores 五项都要填 0–100，但 v2.3 只有 D/G/M/T 参与 V；feasible 与 monetize 不再单独设门槛。",
    "",
    "## v2.3 附加字段（必填，缺一即打回）",
    '- scoringVersion 固定写 "v2.3"。',
    '- stage 只能取 "validated_market" 或 "exploratory"：Q1–Q3 有 L0 证据、Q4 至少到付费能力层才算 validated_market；否则 exploratory。',
    '- channel 只能取 "A" 或 "B"。stage 为 exploratory 时 channel 必须是 B；stage 为 validated_market 时 A/B 都可，B 需写 cheap_test（两周内花多少钱、去哪测什么）。',
    '- f 是技术可行档位，只能取 "A"/"B"/"C"：A = 单人 ≤ 2 周；B = 3–12 周；C = > 12 周。C 档必须同时给出三条例外理由。**f 不是分数，不要写数字。**',
    "- scores 里的 V 只能由代码算：你只交 D/G/M/T 四项原始分（0–100），不要自己算综合分；F 不进 V。",
    "- evidence 每一项除了 board/ref/note，必须补 layer（L0/L1/L2/L3）、origin_id（榜单主键的原始标识）、observed_at（ISO 日期）、claims（数组，取值 C1–C5：这条证据支撑哪几条主张）。至少一条 layer = L0，否则契约校验会抛错。",
    "- draft 是判据的原始输入（见示例）。你只交「事实与结构化判断」，不要交 V、E、stage、channel、f —— 这五个值由代码从 draft 算出，你写了也会被覆盖。",
    "- draft 里确实写不出的子项写 null，代码会按缺项降级；编一个像样的数字反而会被判为造假。",
    "- 拿不准的字段写 unknown，不要编一个看起来合理的具体名字；填 unknown 的条目会被降为 exploratory，不会被拒稿。",
  ].join("\n");
}

function userPrompt(options: {
  batch: string;
  material: string;
  existing: Opportunity[];
  exclude: string[];
  reason: string;
  rejections?: Rejection[];
  problems?: string[];
}): string {
  const parts = [
    `## 本期批次：${options.batch}`,
    "",
    `## 已经在线上的机会（不要重复方向，也不要复用它们已引用的证据 ref）`,
    renderSummary(options.existing),
  ];

  if (options.exclude.length) {
    parts.push("", "## 本批次已采纳的机会（同样不要重复）", options.exclude.map((s) => `- ${s}`).join("\n"));
  }
  if (options.reason) {
    parts.push("", "## 上一条被拒绝的原因（这次必须避开同样的问题）", options.reason);
  }
  if (options.rejections?.length) {
    parts.push(
      "",
      "## 历史被拒记录（这些方向已被否决，换新角度，不要重蹈）",
      options.rejections
        .slice(-15)
        .map(
          (r) =>
            `- [${r.batch}] ${r.reason || "（无理由）"}${
              r.exclude?.length ? `（被拒 slug: ${r.exclude.join("、")}）` : ""
            }`,
        )
        .join("\n"),
    );
  }
  if (options.problems?.length) {
    parts.push("", "## 上一次生成的错误（必须全部修掉）", options.problems.map((p) => `- ${p}`).join("\n"));
  }

  parts.push(
    "",
    "## 可引用的素材（ref 必须原样取自下表）",
    options.material,
    "",
    "## 结构示例（只学结构与详略程度，不要复用其内容）",
    JSON.stringify(
      {
        slug: "sample-slug",
        batch: options.batch,
        scoringVersion: "v2.3",
        stage: "validated_market",
        channel: "A",
        f: "B",
        title: "给自媒体运营的封面诊断工具，发出去前先知道哪里会让人划走",
        oneLiner: "两三句讲清需求从哪来、谁在疼、怎么收钱",
        audience: ["独立创作者", "播客主"],
        entryMode: "product",
        window: "3–6 个月",
        scores: { demand: 78, gap: 72, feasible: 86, timing: 78, monetize: 80 },
        scoreBasis: {
          demand: "依据：某 tool 月访问 XX 且环比 +X%、某 trend 热度近 X 周 +X%（要真数字）",
          gap: "依据：某 repo 的 derivative 显示「X」未占场景、某 model 明确是闭源/高价",
          feasible: "依据：某 repo 开源可复用（X 星 / MIT）、某 tool buildBlueprint 首版 ≤ X 周",
          timing: "依据：某 trend 是新词（近期才出现）、某 tool/model 近期才发布",
          monetize: "依据：某 tool pricing 已跑通 X 元/月、同类已有的定价参照",
        },
        solo: { budget: "首月 0 美元 · 稳定期 ≤ 60 美元/月", weeks: 4, channels: ["Google 搜索"], firstWeek: ["第一周要做的验证动作"] },
        money: { price: "12 美元/月", payer: "自己付钱的人", first10: "前 10 个付费用户具体怎么来" },
        thesis: { where: "缺口在哪一层", whyNow: "为什么现在成立", dont: "不要做什么" },
        evidence: [
          {
            board: "trends",
            ref: "素材里的 slug",
            origin_id: "该榜单条目的原始主键",
            layer: "L0",
            claims: ["C1"],
            observed_at: "2026-12-07",
            note: "这条证据说明什么",
          },
        ],
        cheap_test: "两周内花 X 元，在 Y 社区做 Z，看是否有人主动问价（仅 exploratory 必填）",
        draft: {
          excluded_group: "明确不服务的那类人",
          task: "用户要完成的任务（动宾短语，不是品类名）",
          change_fact: { type: "event | trend | condition", anchor: "时间戳 / 序列斜率 / 前后成本对比" },
          falsifier: "什么观察一旦出现就说明这条判断错了",
          missing: ["Q4:①"],
          align: { hardKey: true, semanticSim: 0.8 },
          dims: {
            demand: 78,
            gap: {
              user: { score: 72, who: "被漏掉的那群人" },
              flow: { score: 68, breakPoint: "现有方案在哪一步断裂" },
              biz: { score: 70, pricingGap: "定价缺口怎么算出来" },
            },
            monetize: 80,
            wtp_layer: "① / ①② / ①②③ / none",
            free_alternative_hits: [],
            payment_verified: false,
            timing: { t_cap: 0.8, closure: 1, in_window: true },
          },
          feasibility: {
            hardStop: false,
            independent: true,
            noUncontrolledResource: true,
            maintainable: true,
            riskAcceptable: true,
            mvpWeeks: 4,
            externalDeps: 0,
          },
          distribution: {
            df: { offlineDelivery: false, enterpriseSales: false, customPerOrder: false, complianceMaintenance: false, oncallSupport: false },
            da: {
              where: { ref: "具体社区/关键词", scale: "成员量或搜索量", reason: "可被反驳的一句话" },
              how: { ref: "具体渠道", scale: "可核对数字", reason: "为什么这条路通" },
              affordable: { ref: "渠道", scale: "单次成本", reason: "为什么付得起" },
            },
          },
          facet: { category: "品类", audience: "人群", entryPoint: "入口", pricing: "定价形态" },
          g3: {
            vendorTakeover: "likely | unlikely",
            differentiatedHold: true,
            distribution: { stronghold: "长期积累的壁垒" },
            frequency: "daily | weekly | yearly",
            priceUsd: 12,
            onlyWayToSurvive: "如果一定要做，唯一能活的方式",
          },
        },
        build: { form: "产品形态", mvpScope: ["MVP 边界"], stack: ["技术栈"], leverage: [{ kind: "open-source", ref: "owner/repo", how: "怎么复用" }] },
        path: [{ phase: "0", name: "手工验证", weeks: "1–2 周", actions: ["做什么"], deliverable: "交付物", gate: "过了这道门才继续" }],
        outcome: {
          targets: [{ metric: "可量化的指标名", value: "目标值" }],
          ceiling: "天花板怎么算：单价 × 可触达客户数，说明为什么是这个量级",
          reality: "这条机会在什么条件下不成立",
        },
        risks: [{ risk: "最大的风险", mitigation: "怎么对冲" }],
      },
      null,
      1,
    ),
    "",
    "## 本次任务",
    options.reason || options.exclude.length
      ? "生成 1 条新的机会，补足本批次。"
      : "生成 1 条新的机会。它会和另外几条一起组成本批次。",
    '只返回 {"opportunity": {...}} 这一个对象。',
  );

  return parts.join("\n");
}

/* ------------------------------ 落库 ------------------------------ */

/** 一条被人工拒绝的记录：周期内最强的反馈信号（人为、显式、即时）。
 *  跨批次沉淀后喂回生成，避免下批再踩同样的坑。 */
interface Rejection {
  at: string;
  batch: string;
  reason: string;
  exclude: string[];
}

interface StagingFile {
  updatedAt: string;
  batches: Record<
    string,
    {
      generatedAt: string;
      model: string;
      items: Opportunity[];
      /** 执行代价（15.15）：调用次数与墙钟耗时，供 audit 与复盘用 */
      cost?: { calls: number; ms: number };
    }
  >;
  rejections?: Rejection[];
  /** 跨批次已引用过的素材 ref，按 board（trends/tools/github/models）分组。
   *  供 buildMaterial 沉底，推进式消费素材库，避免榜单不变时每批都撞同一批头部素材。 */
  consumedRefs?: Record<string, string[]>;
}

function readStaging(): StagingFile {
  if (!existsSync(STAGING)) {
    return { updatedAt: new Date().toISOString(), batches: {}, rejections: [], consumedRefs: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(STAGING, "utf8")) as Partial<StagingFile>;
    return {
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      batches: parsed.batches ?? {},
      rejections: parsed.rejections ?? [],
      consumedRefs: parsed.consumedRefs ?? {},
    };
  } catch {
    return { updatedAt: new Date().toISOString(), batches: {}, rejections: [], consumedRefs: {} };
  }
}

function saveStaging(file: StagingFile): void {
  file.updatedAt = new Date().toISOString();
  writeFileSync(STAGING, `${JSON.stringify(file, null, 2)}\n`, "utf8");
}

/** 后台预览读 D1，所以生成完必须落库；文件只是留档 */
async function pushToD1(batch: string, items: Opportunity[]): Promise<number> {
  return syncCandidates(
    "opps",
    items.map((opp) => ({
      itemKey: opp.slug,
      name: opp.title,
      url: null,
      cats: opp.audience ?? null,
      status: "candidate" as const,
      kind: "new" as const,
      judge: { batch, generatedBy: "generate.ts" },
      /*
       * batch 以命令行参数为准，不信任模型的输出：
       * 0023 之后 board_items.batch 由 card.batch 提成（syncCandidates 填），
       * 后台按批次查候选全靠这一列 —— 模型漏写 batch 就等于候选「不属于任何批次」，
       * 预览页永远看不到它。
       */
      card: { ...opp, batch },
    })),
  );
}

/* ------------------------------- 主流程 ------------------------------- */

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // 先读 staging：它携带的 consumedRefs 决定本批素材怎么沉底（推进式消费）
  const staging = readStaging();
  const material = buildMaterial(staging.consumedRefs ?? {});
  const policy = loadPolicy();
  const existing = loadExisting();

  const usedSlugs = new Set(existing.map((o) => o.slug));
  const accepted: Opportunity[] = [];

  // 补位时把该批次已存在的候选也算进"别重复"名单
  const rejections = staging.rejections ?? [];
  const batchItems = staging.batches[args.batch]?.items ?? [];
  for (const o of batchItems) usedSlugs.add(o.slug);
  const excludeTitles = [...args.exclude, ...batchItems.map((o) => o.title)].filter(Boolean);

  /* 判据引擎与写作规则都从仓库读，代码里不留第二份 */
  const system = systemPrompt(policy, loadTaskPromptRules());
  /** 执行代价（15.15）：调用次数与墙钟耗时——比 token 数更容易横向比较 */
  const cost = { calls: 0, ms: 0 };
  const materialText = renderMaterial(material);
  const { dropped } = material;
  if (dropped.trends || dropped.tools || dropped.github) {
    console.log(
      `[opps] stale 剔除：trends ${dropped.trends} / tools ${dropped.tools} / github ${dropped.github}（超过新鲜度门槛的素材）`,
    );
  }
  console.log(
    `[opps] 批次 ${args.batch} · 生成 ${args.count} 条 · 模型 ${args.model} · 素材 trends ${material.trends.length} / tools ${material.tools.length} / github ${material.repos.length} / models ${material.models.length}`,
  );

  for (let i = 0; i < args.count; i++) {
    const user = userPrompt({
      batch: args.batch,
      material: materialText,
      
      existing,
      exclude: [...excludeTitles, ...accepted.map((o) => o.title)],
      reason: args.reason,
      rejections,
    });

    if (args.dry) {
      console.log(`[opps] dry-run：system ${system.length} 字 / user ${user.length} 字`);
      return;
    }

    let lastProblems: string[] = [];
    let picked: Opportunity | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const prompt =
        attempt === 0
          ? user
          : userPrompt({
              batch: args.batch,
              material: materialText,
              
              existing,
              exclude: [...excludeTitles, ...accepted.map((o) => o.title)],
              reason: args.reason,
              rejections,
              problems: lastProblems,
            });

      // max_tokens 给到 16000：scoreBasis 要引用具体数字后，单条完整 JSON 会逼近 8k
      // 上限，三条证据 + 五维打分 + 路径/结果/风险全写满时 8000 会被截断。
      // deepseek-flash（V4.1-Flash-1017）的 maxOutput 达 90 万+，16000 在其能力内，且单价约为 pro 的 1/3。
      // 换成输出上限更低的模型时不必改这里：配 LLM_MAX_OUTPUT，chatJSON 会取两者较小值。
      let res: { opportunity?: Opportunity };
      const t0 = Date.now();
      try {
        res = await chatJSON<{ opportunity?: Opportunity }>(system, prompt, 16000, 0.7, args.model);
      } catch (e) {
        /*
         * 只有「模型没写完」才值得换一种问法再试：外面还有 4 条要生成，
         * 一条被截断就整批丢掉（staging 都还没落盘）代价太大。
         * 别的错误（key 失效、模型名不存在、400 参数错）重试也是白搭，直接冒泡。
         */
        if (!(e instanceof IncompleteOutputError)) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        lastProblems = [
          `上一次调用没有返回完整 JSON：${msg}`,
          "这次务必把篇幅压到最短：scoreBasis 每条一句且只引一个数字、evidence 3 条、path 2 个阶段、其余字段不展开。",
        ];
        console.log(`[opps] 第 ${i + 1} 条调用失败（第 ${attempt + 1} 次）：${msg}`);
        continue;
      } finally {
        /* 失败的调用也算代价：重试两次的批次，成本是单次的两倍 */
        cost.calls += 1;
        cost.ms += Date.now() - t0;
      }
      const opp = res.opportunity;
      if (!opp) {
        lastProblems = ["返回里没有 opportunity 字段"];
        continue;
      }

      opp.batch = args.batch;
      /*
       * 先过判据、再查页面字段：判据通过时 V/E/F/档次/通道会由代码覆盖，
       * 页面字段的校验才有意义（否则是拿模型自报的分级去校验它自己）。
       */
      const gate = applyPipeline(opp, args.batch);
      if (gate.skipped.length) {
        console.log(`[opps] 第 ${i + 1} 条没走判据引擎：缺 ${gate.skipped.join("、")}（退回页面字段校验）`);
      }
      lastProblems = gate.problems.length ? gate.problems : validate(opp, material.refs, usedSlugs);
      if (!lastProblems.length) {
        picked = opp;
        break;
      }
      console.log(`[opps] 第 ${i + 1} 条未通过校验（第 ${attempt + 1} 次）：${lastProblems.join("；")}`);
    }

    if (!picked) {
      throw new Error(`第 ${i + 1} 条两次尝试都未通过校验：${lastProblems.join("；")}`);
    }

    usedSlugs.add(picked.slug);
    accepted.push(picked);
    console.log(`[opps] ✓ ${picked.slug} · ${picked.title}`);
  }

  // 补位 = 「拒绝某条后换一条」，把这次被拒的理由沉淀下来，跨批次喂回
  if (args.reason || args.exclude.length) {
    staging.rejections = [
      ...(staging.rejections ?? []),
      { at: new Date().toISOString(), batch: args.batch, reason: args.reason, exclude: args.exclude },
    ];
  }

  // 已消费记忆：把本批采纳机会引用的素材 ref 沉淀进 staging.consumedRefs，
  // 下批 buildMaterial 会把这些 ref 沉底，推进式消费素材库，避免撞同一批头部素材
  const consumedRefs = staging.consumedRefs ?? {};
  const consumedAdd: Record<string, Set<string>> = {
    trends: new Set(consumedRefs.trends ?? []),
    tools: new Set(consumedRefs.tools ?? []),
    github: new Set(consumedRefs.github ?? []),
    models: new Set(consumedRefs.models ?? []),
  };
  for (const o of accepted) {
    for (const e of o.evidence ?? []) {
      if (e.board && e.ref && consumedAdd[e.board]) consumedAdd[e.board].add(e.ref);
    }
  }
  staging.consumedRefs = {
    trends: [...consumedAdd.trends],
    tools: [...consumedAdd.tools],
    github: [...consumedAdd.github],
    models: [...consumedAdd.models],
  };

  // 落盘：同批次补位是追加，不是覆盖
  const merged = [...batchItems.filter((o) => !accepted.some((a) => a.slug === o.slug)), ...accepted];
  staging.batches[args.batch] = {
    generatedAt: new Date().toISOString(),
    model: args.model,
    items: merged,
    cost: { calls: cost.calls, ms: cost.ms },
  };
  saveStaging(staging);
  console.log(`[opps] 已写 content/opportunities-staging.json（本批次共 ${merged.length} 条）`);
  if (cost.calls) {
    console.log(
      `[opps] 本次代价：${cost.calls} 次模型调用 / ${(cost.ms / 1000).toFixed(1)} 秒，` +
        `平均每条约 ${(cost.ms / cost.calls / 1000).toFixed(1)} 秒`,
    );
  }

  if (args.writeD1) {
    const n = await pushToD1(args.batch, accepted);
    console.log(n ? `[opps] 已写入 D1 候选池 ${n} 条，后台可见` : "[opps] D1 未配置，后台看不到这批候选（仅文件留档）");
  }

  if (merged.length > 5) {
    console.log(`::warning::[opps] 本批次已有 ${merged.length} 条，超过 5 条上限，发布前请先拒绝多余条目`);
  }
}

main().catch((e) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`[opps] 生成失败：${msg}`);
  process.exit(1);
});