/**
 * 机会榜按批次生成（生成 / 拒绝补位共用一条路径）。
 *
 *   pnpm opps:generate --batch 2026-12-16            # 生成 5 条候选
 *   pnpm opps:generate --batch 2026-12-16 --fill     # 拒绝 1 条后补 1 条
 *   pnpm opps:generate --batch 2026-12-16 --dry       # 只看 prompt 规模，不调模型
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
  batchDayIndex,
  batchKey,
  isBatchId,
  OPP_SCORING_VERSION,
  runOpportunityPipeline,
  todayBatch,
  type OppDraft,
  type OppEvidence,
  type OppSourceType,
} from "@horizons/shared/opportunity";

import { syncCandidates } from "../../admin/board-items";
import {
  chatJSON,
  endpointHost,
  hasLLM,
  IncompleteOutputError,
  llmModel,
  probeLLM,
} from "../sources/llm";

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

interface Args {
  batch: string;
  count: number;
  fill: boolean;
  /** 保底：正常全拒时用「F 档 C 放宽」再跑一条 */
  floor: boolean;
  reason: string;
  exclude: string[];
  model: string;
  dry: boolean;
  writeD1: boolean;
  strict: boolean;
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

  /* 批次号留空 = 北京时间的今天：每日流水线不必在 shell 里拼日期（UTC 23:30 会写错一天） */
  const batch = fromArgOrEnv("batch", "OPPS_BATCH") || todayBatch();
  if (!isBatchId(batch)) {
    throw new Error(`批次号必须是 YYYY-MM-DD（历史批次 YYYY-Www 也接受），收到「${batch}」`);
  }

  const fill = argv.includes("--fill") || process.env.OPPS_FILL === "true";
  const count = Number(fromArgOrEnv("count", "OPPS_COUNT") || (fill ? 1 : 5));
  return {
    batch,
    count: Number.isFinite(count) && count > 0 ? Math.min(count, 5) : 5,
    fill,
    floor: argv.includes("--floor") || process.env.OPPS_FLOOR === "true",
    reason: fromArgOrEnv("reason", "OPPS_REASON").slice(0, 300),
    exclude: fromArgOrEnv("exclude", "OPPS_EXCLUDE")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    model: pick("model") || process.env.OPPS_MODEL || llmModel(),
    dry: argv.includes("--dry"),
    writeD1: !argv.includes("--no-d1"),
    /*
     * 默认「跳过失败条目、继续生成」：一条机会三次判据不过就整批 exit 1，
     * 等于这一期的其余四条全白跑。staging 本来就是待人工筛选的中间态，
     * 少一条换回四条是划算的；调试时用 --strict 恢复「一条失败即中止」。
     */
    strict: argv.includes("--strict") || process.env.OPPS_STRICT === "true",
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
  /** 采集端给的细分标签，L3 的品类去重优先用它 */
  segmentLabel?: string;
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
  topics?: string[];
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
 * 每榜三层的配额。总数固定，比例按「这个榜的变化速度」定：
 *
 * - L1 新信号：刚进库 / 刚变化，时机窗口还开着。tools 每天新增两三百条，给最多
 * - L2 强势存量：信号一直在、但还没被引用过 —— 有承接、没被占
 * - L3 冷门覆盖：质量一般但从没进过 prompt、品类与已选不重合 —— 躲开拥挤方向的入口
 *
 * 为什么不能只按「最新」取：每天取头部会让素材永远在最新那一段打转，879 条工具
 * 里只有前 40 条被反复看见。分层是把「新」和「旧但没被用」分开配额，各自有
 * 独立的入选理由，而不是让老的充当兜底。
 */
const MATERIAL_LAYOUT = {
  trends: { l1: 14, l2: 12, l3: 9 },
  tools: { l1: 30, l2: 26, l3: 19 },
  github: { l1: 12, l2: 10, l3: 8 },
  models: { l1: 8, l2: 7, l3: 5 },
} as const;

/** 「新」的时间窗：变化越快的榜窗口越短 */
const FRESH_WINDOW_DAYS = { trends: 7, tools: 7, github: 14, models: 30 } as const;

/** 已消费记忆只留最近这么多条（约两圈），否则一天十几条、一年就堆成几千条 */
const CONSUMED_KEEP = 500;

/**
 * 沿批次时间轴取一段连续窗口。
 *
 * L2 的候选远多于配额（tools 有几百条），按分数取头部永远是同一批。
 * 起点按「天序号 × 每次前进的配额」推进，`候选数 / 配额` 天正好覆盖全部候选，
 * 然后从新一轮开始 —— 重来时分数已经变过一轮，不是机械重复。
 */
function rotateWindow<T>(rows: T[], size: number, stride: number, batch: string): T[] {
  if (rows.length <= size) return rows;
  const step = stride > 0 ? stride : 1;
  const start = (((batchDayIndex(batch) * step) % rows.length) + rows.length) % rows.length;
  return Array.from({ length: Math.min(size, rows.length) }, (_, i) => rows[(start + i) % rows.length]!);
}

interface TierLayout {
  l1: number;
  l2: number;
  l3: number;
}

/**
 * 分层挑选：三层各自排序、各自占配额，缺口从全体候选按质量回填。
 *
 * 回填必须存在：某天采集没跑，L1 会空，空着等于白扔名额，不如让 L2 多取几条，
 * 总数保持稳定。
 */
function pickTiered<T>(options: {
  rows: T[];
  layout: TierLayout;
  refOf: (r: T) => string;
  consumed: Set<string>;
  batch: string;
  isNew: (r: T) => boolean;
  newness: (r: T) => number;
  quality: (r: T) => number;
  bucket: (r: T) => string;
}): { picked: T[]; stats: TierLayout } {
  const { rows, layout, refOf, consumed, batch, isNew, newness, quality, bucket } = options;
  const total = layout.l1 + layout.l2 + layout.l3;
  const picked: T[] = [];
  const seen = new Set<string>();
  const take = (r: T): boolean => {
    const ref = refOf(r);
    if (!ref || seen.has(ref)) return false;
    seen.add(ref);
    picked.push(r);
    return true;
  };

  // L1 新信号：越新越前，同一天按质量分
  let l1 = 0;
  const fresh = rows.filter(isNew).sort((a, b) => newness(b) - newness(a) || quality(b) - quality(a));
  for (const r of fresh) {
    if (l1 >= layout.l1) break;
    if (take(r)) l1 += 1;
  }

  const rest = rows.filter((r) => !seen.has(refOf(r))).sort((a, b) => quality(b) - quality(a));

  // L2 强势存量：窗口负责长期覆盖，窗口内已消费的沉底
  let l2 = 0;
  const l2Window = rotateWindow(rest, layout.l2 * 3, layout.l2, batch);
  for (const r of sinkConsumed(l2Window, refOf, consumed)) {
    if (l2 >= layout.l2) break;
    if (take(r)) l2 += 1;
  }

  // L3 冷门覆盖：按品类分桶，每桶先取一条（未消费优先）；桶的起点随批次轮转
  const buckets = new Map<string, T[]>();
  for (const r of rows) {
    const key = bucket(r) || "other";
    const list = buckets.get(key);
    if (list) list.push(r);
    else buckets.set(key, [r]);
  }
  for (const list of buckets.values()) {
    list.sort(
      (a, b) =>
        Number(consumed.has(refOf(a))) - Number(consumed.has(refOf(b))) || quality(b) - quality(a),
    );
  }
  const keys = [...buckets.keys()].sort();
  const pivot = keys.length ? ((batchDayIndex(batch) % keys.length) + keys.length) % keys.length : 0;
  const ordered = [...keys.slice(pivot), ...keys.slice(0, pivot)];
  let l3 = 0;
  for (let round = 0; l3 < layout.l3; round++) {
    let progressed = false;
    for (const key of ordered) {
      if (l3 >= layout.l3) break;
      const r = buckets.get(key)?.[round];
      if (r && take(r)) {
        l3 += 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  // 缺口回填：某层池子不够时不让名额空转
  if (picked.length < total) {
    for (const r of [...rows].sort((a, b) => quality(b) - quality(a))) {
      if (picked.length >= total) break;
      take(r);
    }
  }

  return { picked, stats: { l1, l2, l3 } };
}

/**
 * 挑素材：先过新鲜度门槛，再按三层配额挑选。
 *
 * 1. 新鲜度门槛：数据久未更新的素材剔除（models 例外，发布≠失效）。
 *    采集端若几周不刷榜，老素材会自动落选，而不是无限复用同一批僵尸信号。
 * 2. 分层配额：见 MATERIAL_LAYOUT。只按「最新」取会让素材永远在头部打转。
 * 3. 已消费记忆：跨批次记住哪些 ref 已被引用过，在 L2 / L3 内沉底。
 */
function buildMaterial(
  consumedRefs: Record<string, string[]> = {},
  batch: string = todayBatch(),
): {
  trends: TrendRow[];
  tools: ToolRow[];
  repos: RepoRow[];
  models: ModelRow[];
  refs: { trends: Set<string>; tools: Set<string>; github: Set<string>; models: Set<string> };
  consumed: { trends: Set<string>; tools: Set<string>; github: Set<string>; models: Set<string> };
  dropped: { trends: number; tools: number; github: number };
  stats: Record<string, TierLayout>;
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
  /** 趋势词的「新」看内容更新时间：全量刷新只碰 updatedAt，不能让整榜都算新 */
  const trendStamp = (t: TrendRow) => t.contentUpdatedAt ?? t.updatedAt ?? t.lastSeenAt;
  const trendsPick = pickTiered({
    rows: trendsAct,
    layout: MATERIAL_LAYOUT.trends,
    refOf: (t) => t.slug,
    consumed: consumed.trends,
    batch,
    isNew: (t) => {
      const age = daysSince(trendStamp(t));
      return age !== null && age <= FRESH_WINDOW_DAYS.trends;
    },
    newness: (t) => -(daysSince(trendStamp(t)) ?? 9_999),
    quality: trendRank,
    bucket: (t) => t.category ?? "other",
  });

  // tools：L1 用 firstSeenAt（真正的新工具），不用 collectedAt ——
  // 后者是「最近一次抓取时间」，全量重采会把老工具刷成新
  const toolsRaw = readJSON<unknown>("aitools.json", []);
  const toolsFresh = asArray<ToolRow>(toolsRaw, "items").filter((t) => t.domain);
  const toolsAct = toolsFresh.filter((t) => {
    const age = daysSince(t.collectedAt ?? t.firstSeenAt);
    return age === null || age <= FRESH_DAYS.tools;
  });
  const toolsPick = pickTiered({
    rows: toolsAct,
    layout: MATERIAL_LAYOUT.tools,
    refOf: (t) => t.domain,
    consumed: consumed.tools,
    batch,
    isNew: (t) => {
      const age = daysSince(t.firstSeenAt);
      return age !== null && age <= FRESH_WINDOW_DAYS.tools;
    },
    newness: (t) => -(daysSince(t.firstSeenAt) ?? 9_999),
    quality: (t) => t.opportunity?.score ?? 0,
    bucket: (t) => t.segmentLabel ?? t.categories?.[0] ?? "other",
  });

  // repos：按机会空间（derivative.space 1-10）排序——不是 productScore 质量分；剔除久未抓取者
  const reposRaw = readJSON<unknown>("github.json", {});
  const reposFresh = asArray<RepoRow>(reposRaw, "repos").filter(
    (r) => r.fullName && r.derivative?.untapped?.length,
  );
  const reposAct = reposFresh.filter((r) => {
    const age = daysSince(r.lastCrawledAt ?? r.pushedAt);
    return age === null || age <= FRESH_DAYS.github;
  });
  const reposPick = pickTiered({
    rows: reposAct,
    layout: MATERIAL_LAYOUT.github,
    refOf: (r) => r.fullName,
    consumed: consumed.github,
    batch,
    isNew: (r) => {
      const age = daysSince(r.pushedAt);
      return age !== null && age <= FRESH_WINDOW_DAYS.github;
    },
    newness: (r) => -(daysSince(r.pushedAt) ?? 9_999),
    quality: (r) => r.derivative?.space ?? 0,
    bucket: (r) => r.language ?? r.topics?.[0] ?? "other",
  });

  // models：服务于 feasible/timing，开源可复用优先、输入价升序；不设新鲜度门槛（发布≠失效）
  const modelsRaw = readJSON<unknown>("models.json", {});
  const modelsPick = pickTiered({
    rows: asArray<ModelRow>(modelsRaw, "models").filter((m) => m.slug),
    layout: MATERIAL_LAYOUT.models,
    refOf: (m) => m.slug,
    consumed: consumed.models,
    batch,
    isNew: (m) => {
      const age = daysSince(m.releasedAt);
      return age !== null && age <= FRESH_WINDOW_DAYS.models;
    },
    newness: (m) => -(daysSince(m.releasedAt) ?? 9_999),
    quality: (m) => (m.open ? 1_000 : 0) - (m.price?.input ?? 999),
    bucket: (m) => m.provider ?? "other",
  });

  const trends = trendsPick.picked;
  const tools = toolsPick.picked;
  const repos = reposPick.picked;
  const models = modelsPick.picked;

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
    stats: {
      trends: trendsPick.stats,
      tools: toolsPick.stats,
      github: reposPick.stats,
      models: modelsPick.stats,
    },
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
/**
 * 判断层自身的可校验项。
 *
 * title 与 evidence 都只由判断层产出，成稿层的白名单改不动它们；不在这里先查，
 * 就会在成稿层反复报「标题 43 字」「ref 在榜单里不存在」——那是判断层的问题，
 * 重试成稿层永远修不好，只是白烧两次调用。
 */
/** 标题归一化：去标点与空白后再比，否则「，」改「,」就算一条新机会 */
function titleKey(title: string | undefined): string {
  return (title ?? "").replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
}

function validateJudgement(
  opp: Opportunity,
  refs: ReturnType<typeof buildMaterial>["refs"],
  usedSlugs: Set<string>,
  usedTitles: Set<string>,
): string[] {
  const problems: string[] = [];
  /* slug 与标题重复只能在这一层拦：成稿层改不动它们，等它报重复等于白烧两次写作调用 */
  if (opp.slug && usedSlugs.has(opp.slug)) {
    problems.push(`slug 与已有机会重复：${opp.slug}——换一个能区分这条机会的 slug`);
  }
  if (opp.title && usedTitles.has(titleKey(opp.title))) {
    problems.push(`标题与本批已采纳的条目重复：${opp.title}——同一件事换个说法不算新机会，换品类或换人群`);
  }
  const titleLen = [...(opp.title ?? "")].length;
  if (!opp.title || titleLen < 24 || titleLen > 40) {
    problems.push(`标题 ${titleLen} 字，需在 24–40 字：说清「什么产品 + 谁用 + 省掉什么麻烦」，别写操作说明`);
  }
  const ev = opp.evidence ?? [];
  if (ev.length < 3) problems.push(`evidence 至少 3 条，当前 ${ev.length} 条`);
  for (const e of ev) {
    const set = refs[e.board ?? ""];
    if (set && e.ref && !set.has(e.ref)) {
      /*
       * 只报「不存在」模型下一轮还是照编。把该榜真实 ref 的前几个给它当锚点，
       * 它才知道该抄什么——实测能显著提高第二次的修复率。
       */
      const samples = [...set].slice(0, 6).join(" / ");
      problems.push(
        `evidence.ref 在 ${e.board} 榜单里不存在：${e.ref}——ref 只能原样照抄素材表，可选的例如：${samples}`,
      );
    }
    if (!e.origin_id || !e.observed_at || !(e.claims ?? []).length) {
      problems.push(`evidence ${e.ref ?? "?"} 缺 origin_id / observed_at / claims`);
    }
  }
  return problems;
}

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
/**
 * 证据层级由来源决定，不由模型自报。
 *
 * tools 引的是官方定价页、github 引的是仓库元数据、models 引的是官方发布页，
 * 这三类天然是 L0；trends 是第三方热度榜单，只能是 L1。
 * 让模型自己填 layer 的后果实测过：素材没变、它这次写 L1，于是 HB5「缺 L0」
 * 反复打回，重试两轮都在同一个地方撞墙。
 */
const L0_BOARDS = new Set(["tools", "github", "models"]);

function normalizeEvidenceLayers(opp: Opportunity): void {
  for (const e of opp.evidence ?? []) {
    if (L0_BOARDS.has(e.board ?? "")) e.layer = "L0";
    else if (e.board === "trends") e.layer = "L1";
  }
}

/**
 * 把错放到顶层的 draft 块挪回 draft 下面。
 *
 * 模型经常把 facet / g3 这些「看起来像结论」的块写在 opportunity 顶层，
 * 于是判据报「缺 draft.facet」，重试三次都缺——而内容其实已经写了，
 * 只是挂错层级。位置错不是判断错，代码纠正即可。
 */
const DRAFT_BLOCKS = [
  "excluded_group",
  "task",
  "change_fact",
  "falsifier",
  "missing",
  "align",
  "dims",
  "feasibility",
  "distribution",
  "facet",
  "g3",
] as const;

function normalizeDraftPlacement(opp: Opportunity): void {
  const top = opp as unknown as Record<string, unknown>;
  const draft = { ...((opp.draft ?? {}) as Record<string, unknown>) };
  let moved = false;
  for (const key of DRAFT_BLOCKS) {
    if (draft[key] === undefined && top[key] !== undefined) {
      draft[key] = top[key];
      moved = true;
    }
  }
  if (moved) opp.draft = draft as DraftPayload;
}

function applyPipeline(
  opp: Opportunity,
  batch: string,
  relaxF = false,
): { problems: string[]; skipped: string[] } {
  normalizeDraftPlacement(opp);
  normalizeEvidenceLayers(opp);
  const { draft, missing } = toPipelineDraft(opp, batch);
  if (!draft) return { problems: [], skipped: missing };

  const out = runOpportunityPipeline({ drafts: [draft], batch, select: false, relaxF });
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

/**
 * 判据的拒绝码 → 一句可执行的改法。
 *
 * 原文（「判据未过（hard_blockers/HB2_TASK_IS_CATEGORY）：写的不是任务，是品类名」）
 * 是代码视角的诊断，模型拿到它只会重新猜一遍；补一句「照着这么改」，
 * 第二次尝试才有意义。
 */
const GATE_HINTS: Record<string, string> = {
  HB2_TASK_IS_CATEGORY: "task 改成「给/为/帮/让/把/替 + 谁 + 动词（筛出/汇总/校对/改写/提醒/对比…）」的句子，不要写品类名。",
  STAGE_INCOMPLETE: "要么补齐 C2/C3 的 L0 证据走 validated_market，要么把 wtp_layer 降到「①」走 exploratory，不要停在中间。",
  STAGE_NO_CHANGE: "change_fact 必须是可定位的新变化（时间戳 / 斜率 / 前后成本对比），不是「一直都有这个需求」。",
  F_C_EXCEPTION: "把 mvpWeeks 压到 12 周以内、externalDeps 写 0；确实做不完就换一个更小的切口。",
  F_FOUR_QUESTIONS: "五个硬约束里有不通过项：换一个能单人、无不可控资源、可维护、风险可接受地做出来的切口。",
  F_HARD_CONSTRAINT: "hardStop 命中硬约束，必须换切口。",
  HB5_L0_EVIDENCE: '证据里至少一条 layer 写 "L0"（官方定价页 / 官方 changelog / 仓库元数据这类一手来源）。',
  HB1_EXCLUDED_GROUP: "excluded_group 写清明确不服务的那类人。",
  HB3_CHANGE_FACT: "change_fact 的 type 与 anchor 都要写。",
  HB4_FALSIFIER: "falsifier 写一个可被推翻的具体观察。",
  B_NO_CHEAP_TEST: "exploratory 必须写 cheap_test：两周内花多少钱、在哪个社区测什么、看什么信号才算过。",
  B_NO_MISSING_NOTE: 'exploratory 的 missing 必须非空，写清缺的是哪一层，例如 ["Q4:①"] 或 ["Q1:②"]。',
  HB7_CHEAP_TEST_MISSING: "channel 为 B 时必须有 cheap_test。",
  C3_CHANNEL: "exploratory 的 channel 只能是 B；要在 A 上成立，证据得够到 validated_market。",
  C3_EXPLORATORY_IN_A: "exploratory 不能走 A 渠道，要么补证据升到 validated_market，要么改走 B。",
  C4_NO_L0: '至少要有一条 layer = "L0" 的证据，且它要支撑对应的主张。',
  C2_V: "机会成立度不够：加强需求/缺口/时机/变现里的薄弱项，或者换一条更强的机会。",
  C2_F: "F 档不达标：把 mvpWeeks 压小、externalDeps 写 0。",
  G3_VENDOR_TAKEOVER: "g3.vendorTakeover 判成 likely 等于说厂商会顺手做掉，换切口。",
  G3_NO_SURVIVAL_PATH: "g3.onlyWayToSurvive 要写「如果一定要做，唯一能活的方式」，不能留空。",
  G3_DISTRIBUTION: "g3.distribution.stronghold 写清这条机会能长期占住的壁垒（渠道/数据/关系）。",
  G3_PSEUDO_HIGH_FREQ: "frequency 写了高频但场景不是真高频，改成 daily/weekly/yearly 里真实的那一档。",
};

function humanizeGateProblems(problems: string[]): string[] {
  const hints = new Set<string>();
  for (const p of problems) {
    for (const [code, hint] of Object.entries(GATE_HINTS)) {
      if (p.includes(code)) hints.add(hint);
    }
  }
  return [...problems, ...hints];
}

/** 0–100 夹取：页面按百分比画进度条，越界会把布局撑破 */
function clampScore(v: unknown): number {
  const n = typeof v === "number" && Number.isFinite(v) ? v : 0;
  return Math.round(Math.max(0, Math.min(100, n)));
}

/**
 * scores 由 draft 回填，模型不再自报这四个数。
 *
 * 为什么：draft.dims 里已经有 demand/monetize/gap 三个子维，再让模型在成稿层
 * 抄一遍等于给它一次写不一致的机会（页面显示 78、判据用的是 72）。这里统一
 * 从判据输入算，页面展示值与判据口径一致。
 *
 * 说明：这是「页面展示用的分数」，V 仍由 shared/score 计算，两者不冲突——
 * timing 在本文件没有独立原始分，用 t_cap/closure/in_window 合成一个 0–100
 * 的可读值，只用于页面呈现。
 */
function scoresFromDraft(d: DraftPayload): Record<string, number> {
  const dims = d.dims;
  if (!dims) return {};
  const gapParts = [dims.gap?.user?.score, dims.gap?.flow?.score, dims.gap?.biz?.score].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  const gap = gapParts.length ? gapParts.reduce((a, b) => a + b, 0) / gapParts.length : 0;
  const t = dims.timing ?? { t_cap: 0, closure: 0 as const, in_window: false };
  const timing = t.t_cap * 60 + t.closure * 25 + (t.in_window ? 15 : 0);
  return {
    demand: clampScore(dims.demand),
    gap: clampScore(gap),
    monetize: clampScore(dims.monetize),
    timing: clampScore(timing),
  };
}

/**
 * 成稿层的字段白名单：它只能补这几块。
 *
 * 不合并整对象是为了挡住「成稿层顺手改了 title 或 V」——那些值判据已经定过，
 * 被模型覆盖等于绕开判据。solo.weeks 也不接受，它必须等于 draft 的 mvpWeeks，
 * 否则 F 档与页面写的工期会互相矛盾。
 */
const COMPOSE_FIELDS = ["scoreBasis", "solo", "money", "thesis", "build", "path", "outcome", "risks"] as const;

function mergeCompose(base: Opportunity, part: Opportunity): Opportunity {
  const merged: Opportunity = { ...base };
  for (const key of COMPOSE_FIELDS) {
    const value = part[key];
    if (value !== undefined && value !== null) {
      (merged as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

/** 落盘前的最后一步：把能由代码算的字段钉死，然后交给 validate */
function finalize(opp: Opportunity): void {
  const d = (opp.draft ?? {}) as DraftPayload;
  const scores = scoresFromDraft(d);
  if (Object.keys(scores).length) opp.scores = scores;

  const weeks = d.feasibility?.mvpWeeks;
  if (typeof weeks === "number" && weeks > 0) {
    opp.solo = { ...(opp.solo ?? {}), weeks };
  }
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

/**
 * 判据 prompt 只喂近期历史。
 *
 * 每周 5 条时全量注入才几十条；日更后一年 1800 条 × 每条约 100 字 ≈ 18 万字，
 * 判据层本身已经三万字，再加这个会直接顶到上下文上限，而且会稀释当期素材。
 */
const EXISTING_DAYS = 30;
const EXISTING_MAX = 100;

/** 全量历史 —— 只用于 slug / 标题去重，去重不能只看近期，否则一年前的会重发 */
function loadExisting(): Opportunity[] {
  try {
    const data = JSON.parse(readFileSync(CONTENT, "utf8")) as { opportunities?: Opportunity[] };
    return data.opportunities ?? [];
  } catch {
    return [];
  }
}

/** 近 30 天、最多 100 条 —— 只用于 prompt */
function recentExisting(all: Opportunity[]): Opportunity[] {
  const cutoff = Date.now() - EXISTING_DAYS * 86_400_000;
  return all
    .filter((o) => {
      const t = Date.parse(`${batchKey(o.batch)}T00:00:00Z`);
      return Number.isNaN(t) || t >= cutoff;
    })
    .sort((a, b) => batchKey(a.batch).localeCompare(batchKey(b.batch)))
    .slice(-EXISTING_MAX);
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

/**
 * 判断层的系统提示：只讲「判断什么、怎么判、判据要什么」。
 *
 * 与成稿层分开的理由见文件顶部注释：一次让模型同时交判断与成稿，
 * 输出会撞上 max_tokens 天花板（思考 14k + 正文 10k），表现为
 * finish_reason=length 空正文，或写到 draft 结束就收尾、后半段全缺。
 */
function judgeSystemPrompt(policy: string, rules = ""): string {
  return [
    "你是一家小型工作室的机会研究员。你的读者是中国的独立开发者与一人公司，他们在找「两周到十二周内能做出可收费最小版本」的缝隙。",
    "",
    "## 收录原则（唯一标准，逐条遵守）",
    policy,
    ...(rules ? ["", rules] : []),
    "",
    "## 这一层只做判断，不写页面文案",
    "- 只输出 JSON 对象，不要任何解释文字。",
    "- 只交 slug / title / oneLiner / audience / entryMode / window / summary_tokens / cheap_test / evidence / draft。",
    "- 不要交 scores / scoreBasis / solo / money / thesis / build / path / outcome / risks —— 这些由下一步单独生成。",
    "- 不要交 V / E / stage / channel / f —— 这四个值由判据引擎从 draft 算出，你写了也会被覆盖。",
    "",
    "## 标题与一句话（这一层就要定稿）",
    "- 标题 24–40 字，一句话里必须同时说清三件事：①这是个什么产品——要有明确的品类名词（监测服务 / 批注工具 / 调试器 / 体检工具 / 诊断工具等），不能只用『账本』『医生』这类隐喻代替品类；②谁会用它——写具体人群，不要笼统的「用户」；③替这个人省掉什么麻烦。",
    "- 三件事都要有，但表达方式别固定：可以问句开头、场景起因开头、痛点前置、产品前置，或者角色名加品类词。本批已采纳的标题列在下面，新标题不要复用它们的句式。",
    "- 不写操作步骤与耗时，输入格式和流程交给 oneLiner。禁止冒号副标题、营销腔，以及「现在没人做」「缺一个……」这类行业现状抱怨。",
    "- **标题字数会机器校验，42 字会被直接打回。写完后自己数一遍，超过 40 字就砍掉修饰词。**",
    "",
    "## evidence（判据与页面共用，格式错会被打回）",
    "- 至少 3 条，board 取 trends / tools / github / models，ref 必须原样照抄下表；编造 ref 会让构建失败。",
    "- 每条必须有 layer（L0/L1/L2/L3）、origin_id（榜单条目的原始主键，通常是 ref 本身）、observed_at（ISO 日期）、claims（C1–C5 数组）。",
    "- 至少一条 layer = L0（官方定价页 / 官方 changelog / GitHub 仓库元数据这类一手来源），否则契约校验会拒稿。",
    "- note 写这条证据说明了什么，一句话，不要复述素材原句。",
    "",
    "## draft（判据引擎的输入，每一块都必须写全；下面几条是机器硬判定，违反即打回）",
    "",
    "### task：必须能被机器认出是「任务」",
    "- 必须以「给 / 为 / 帮 / 让 / 把 / 替」之一开头，后面接「谁」和「一个具体动作」。",
    "- 必须含一个具体动作词：生成、监控、对比、筛选、提醒、汇总、校对、排版、导出、检索、改写、拆解、报价、排期、回复、归档、整理、替换、迁移、抓取、清洗、标注、复盘之一。",
    "- 反例（会被判成品类名打回）：「封面诊断工具」「运营把封面发给平台前判断会不会被划走」（「判断」不在动作词表里）。",
    "- 正例：「给自媒体运营筛出封面里容易被划走的部分」「帮公众号作者把长文改写成封面文案」。",
    "",
    "### stage：三条路里必须走通一条，别停在中间",
    "- 走 validated_market：L0 证据同时覆盖 C1、C2、C3 三条主张，且 dims.wtp_layer 是「①②」或「①②③」。",
    "- 走 exploratory：wtp_layer 写「①」或 dims 里缺 L0/C1 —— 这是完全合法的降级，不会拒稿。**但 exploratory 必须同时写 cheap_test，且 missing 必须非空**（写清缺的是 Q1 还是 Q4 哪一层，例如 [\"Q4:①\"]）。缺了会被判 B_NO_CHEAP_TEST / B_NO_MISSING_NOTE。",
    "- 切忌：L0 只盖了 C1、wtp_layer 写了「①②」，C2/C3 却没有 L0 —— 这条会判 STAGE_INCOMPLETE。要么把 C2/C3 的 L0 补上，要么把 wtp_layer 降到「①」。",
    "",
    "### feasibility：F 档决定规则",
    "- 五个硬约束（hardStop / independent / noUncontrolledResource / maintainable / riskAcceptable）任一不满足就会被判 C 档并打回，默认都应写 false / true 里的「通过」值。",
    "- mvpWeeks 目标定在 2–12 周（≤2 为 A 档，3–12 且 externalDeps = 0 为 B 档）。",
    "- **externalDeps 必须写数字**（0 表示不依赖外部团队/审批/数据授权）。漏写会导致 B 档判不出来、掉进 C 档打回。",
    "- 不要把自己判进 C 档（>12 周）：除非同时写全 cException 的 t1ThreeConditions、daComplete、以及 priceUsdYear / oneOffUsd，否则一定被 F_C_EXCEPTION 打回。做不完就换一个更小的切口。",
    "",
    "### g3：三向对抗的必填项随 stage 变",
    '- stage 为 exploratory 时：g3.distribution 必须写 hypothesis 与 cheapTest（顶层 cheap_test 写同一件事），缺任一项判 G3_DISTRIBUTION。',
    '- stage 为 validated_market 时：g3.distribution 必须写 stronghold / channel / audienceSource，缺任一项判 G3_DISTRIBUTION。',
    "- frequency 写 daily / weekly / yearly 里真实的那一档。",
    "- **priceUsd 写年客单价（USD / 年），不是月费**：只要 frequency 不是 daily，就必须 ≥ 100（例如 129 美元/年）。低频还只收 12 美元/月，等于这件事养不活，会被判 PSEUDO_HIGH_FREQ；要么改成按年收费，要么换一个值得这个价的切口。",
    "- g3.onlyWayToSurvive 必须写反方结论：如果一定要做，唯一能活的方式是什么，不能留空。",
    "",
    "### 其余块",
    "- excluded_group 写明确不服务的那类人；change_fact 写清这是新出现的事件 / 趋势 / 条件，anchor 要能定位（时间戳、序列斜率、前后成本对比）。",
    "- falsifier 写「什么观察一旦出现就说明这条判断错了」，必须是可被推翻的具体观察。",
    "- dims.demand / dims.monetize 是 0–100 的归一化分；dims.gap 三个子维各带一句依据；dims.timing 的 t_cap 是 0–1 的能力变化强度，closure 取 0 / 0.5 / 1，in_window 是布尔值。",
    "- distribution 的 df 五项是「这条机会是否依赖不该依赖的东西」，命中即 true；da 的 where / how / affordable 各要 ref、scale、reason，reason 必须是一句可被反驳的话。",
    "- **facet 与 g3 都写在 draft 下面**（draft.facet / draft.g3），不要写到顶层：draft.facet = { category, audience, entryPoint, pricing }；draft.g3 = { vendorTakeover, differentiatedHold, distribution, frequency, priceUsd, onlyWayToSurvive }。",
    "- **facet 的 category 与 audience 不能与本批已采纳的条目重复**：同一品类换个措辞不算新机会（「小程序审核自查」与「小程序隐私自查」是同一条），要换品类或换人群。",
    "- 确实判断不了的数值写 null，并把它记进 missing（如缺 Q4:①）；编一个像样的数字会被判为造假。",
    "- 拿不准的名字写 unknown，不要编具体名；写 unknown 会被降为 exploratory，不会被拒稿。",
    "",
    "## 提交前自检（这六条每条都对应一个会把你打回的机器判据）",
    "1. title 数一遍字数，24–40 之间。",
    "2. task 以「给 / 为 / 帮 / 让 / 把 / 替」开头，且含动作词。",
    "3. exploratory 的话：cheap_test 非空、missing 非空。",
    "4. frequency 不是 daily 的话：priceUsd ≥ 100（按年算）。",
    "5. feasibility.externalDeps 是数字，mvpWeeks 在 2–12。",
    "6. evidence 至少 3 条，每条有 origin_id / observed_at / claims。",
    "7. wtp_layer 写了「①②」或「①②③」的话：确认 L0 证据的 claims 里已经覆盖 C1、C2、C3；覆盖不全就把 wtp_layer 改成「①」（走 exploratory），否则会判 STAGE_INCOMPLETE。",
  ].join("\n");
}

/**
 * 成稿层的系统提示：这一层不判断、不重写结论，只把已通过的判断写成页面字段。
 *
 * 刻意不注入 policy 全文：判断已经做完，再把 4000 字收录原则塞进来只会
 * 让它重新评估方向、偏离给定结论，也白白抬高输入成本。
 */
function composeSystemPrompt(): string {
  return [
    "你把一条已经通过判据的机会，写成机会页要用的字段。判断已经定了，你的工作只是把结论落到页面上，不要重新评估方向。",
    "",
    "## 输出要求",
    "- 只输出 JSON 对象，不要任何解释文字。",
    "- 只交 scoreBasis / solo / money / thesis / build / path / outcome / risks。",
    "- 不要交 title / oneLiner / evidence / draft / scores / stage / channel / f —— 这些已经由判断层与代码定了，你写了也会被丢弃。",
    "- 全部中文，不要营销腔，不要「赋能」「闭环」「一站式」这类词。",
    "",
    "## 各字段怎么写",
    "- scoreBasis 四条：demand / gap / monetize / timing。每条一句话，**必须引用素材里的一个具体数字**（月访问、环比、星数、价格、发布时间），不要写抽象定性理由。",
    "- solo.budget 写首月与稳定期的成本；solo.channels 写 1–3 个具体渠道；solo.firstWeek 写 2–3 个第一周要做的验证动作。solo.weeks 不要写，由代码按 F 档填。",
    "- money 写 price（具体数字与周期）/ payer（谁会掏钱）/ first10（前 10 个付费用户从哪来）。",
    "- thesis 写 where（缺口在哪一层）/ whyNow（为什么现在成立）/ dont（不要做什么）。",
    "- build.form 写产品形态；build.mvpScope / stack / leverage 都是非空数组，leverage 每项写 { kind, ref, how }，ref 用素材里的仓库名。",
    "- path 至少 2 个阶段，每项 { phase, name, weeks, actions, deliverable, gate }，actions 必须是非空数组，gate 写「过了这道门才继续」的判断条件。",
    "- outcome.targets 是非空数组，每项 { metric, value }；ceiling 写天花板怎么算（单价 × 可触达客户数）；reality 写这条机会在什么条件下不成立。",
    "- risks 是非空数组，每项 { risk, mitigation }，至少 2 条，写真正的风险而不是凑数量。",
  ].join("\n");
}

/** 判断层：判据草稿的字段示例（只有这一层需要的字段） */
const JUDGE_SHAPE = {
  slug: "kebab-case-slug",
  title: "给自媒体运营的封面诊断工具，发出去前先知道哪里会让人划走",
  oneLiner: "两三句讲清需求从哪来、谁在疼、怎么收钱",
  audience: ["独立创作者", "播客主"],
  entryMode: "product",
  window: "3–6 个月",
  summary_tokens: ["封面", "点击率", "改版前判断"],
  cheap_test: "两周内花 X 元，在 Y 社区做 Z，看是否有人主动问价（exploratory 必填，validated_market 可省）",
  evidence: [
    {
      board: "tools",
      ref: "素材里的域名",
      origin_id: "该榜单条目的原始主键",
      layer: "L0",
      claims: ["C1", "C3"],
      observed_at: "2026-12-07",
      note: "这条证据说明什么",
    },
  ],
  draft: {
    excluded_group: "明确不服务的那类人",
    task: "给谁会做什么（以「给/为/帮/让/把/替」开头，含动作词，不是品类名）",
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
      /* 必须写数字：漏写会让 B 档判不出来、掉进 C 档 */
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
      distribution: {
        /* validated_market 必填这三项 */
        stronghold: "长期积累的壁垒（渠道 / 数据 / 关系）",
        channel: "分发渠道",
        audienceSource: "人从哪来",
        /* exploratory 必填这两项，与顶层 cheap_test 同一件事 */
        hypothesis: "分发假设：人在哪、为什么会点进来",
        cheapTest: "两周内花多少钱、在哪个社区测什么",
      },
      frequency: "daily | weekly | yearly",
      /* frequency 不是 daily 时，priceUsd 必须 ≥ 100，否则判 PSEUDO_HIGH_FREQ */
      priceUsd: 129,
      onlyWayToSurvive: "如果一定要做，唯一能活的方式",
    },
  },
};

/** 成稿层：页面字段示例（数字与结论沿用判断层，这里只写文案与结构） */
const COMPOSE_SHAPE = {
  scoreBasis: {
    demand: "依据：某 tool 月访问 XXX 且环比 +X%（引素材真数字）",
    gap: "依据：某 repo 的 derivative 显示「X」未占场景",
    monetize: "依据：某 tool pricing 已跑通 X 元/月",
    timing: "依据：某 trend 是新词（近期才出现）",
  },
  solo: {
    budget: "首月 0 美元 · 稳定期 ≤ 60 美元/月",
    channels: ["Google 搜索"],
    firstWeek: ["第一周要做的验证动作"],
  },
  money: { price: "12 美元/月", payer: "自己付钱的人", first10: "前 10 个付费用户具体怎么来" },
  thesis: { where: "缺口在哪一层", whyNow: "为什么现在成立", dont: "不要做什么" },
  build: {
    form: "产品形态",
    mvpScope: ["MVP 边界"],
    stack: ["技术栈"],
    leverage: [{ kind: "open-source", ref: "owner/repo", how: "怎么复用" }],
  },
  path: [
    { phase: "0", name: "手工验证", weeks: "1–2 周", actions: ["做什么"], deliverable: "交付物", gate: "过了这道门才继续" },
    { phase: "1", name: "最小版本", weeks: "2–4 周", actions: ["做什么"], deliverable: "交付物", gate: "过了这道门才继续" },
  ],
  outcome: {
    targets: [{ metric: "可量化的指标名", value: "目标值" }],
    ceiling: "天花板怎么算：单价 × 可触达客户数，说明为什么是这个量级",
    reality: "这条机会在什么条件下不成立",
  },
  risks: [
    { risk: "最大的风险", mitigation: "怎么对冲" },
    { risk: "第二个风险", mitigation: "怎么对冲" },
  ],
};

function judgePrompt(options: {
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
    parts.push("", "## 上一次的错误（必须全部修掉）", options.problems.map((p) => `- ${p}`).join("\n"));
  }

  parts.push(
    "",
    "## 可引用的素材（ref 必须原样取自下表）",
    options.material,
    "",
    "## 结构示例（只学结构与详略程度，不要复用其内容；scores/build/path 等字段这一层不要写）",
    JSON.stringify({ opportunity: JUDGE_SHAPE }, null, 1),
    "",
    "## 本次任务",
    options.reason || options.exclude.length
      ? "判断出 1 条新的机会，补足本批次。"
      : "判断出 1 条新的机会。它会和另外几条一起组成本批次。",
    '只返回 {"opportunity": {...}} 这一个对象。',
  );

  return parts.join("\n");
}

/** 判断结论 → 成稿层的输入。只传成稿要用的部分，别把整个 draft 的原始结构再塞一遍。 */
function renderJudgment(opp: Opportunity): string {
  const d = (opp.draft ?? {}) as DraftPayload;
  return JSON.stringify(
    {
      title: opp.title,
      oneLiner: opp.oneLiner,
      audience: opp.audience,
      task: d.task,
      excluded_group: d.excluded_group,
      change_fact: d.change_fact,
      falsifier: d.falsifier,
      missing: d.missing,
      dims: d.dims,
      feasibility: d.feasibility,
      distribution: d.distribution,
      facet: d.facet,
      g3: d.g3,
      cheap_test: opp.cheap_test,
      /* 代码算出的结论：成稿只能与它对齐，不能改 */
      scoringVersion: opp.scoringVersion,
      stage: opp.stage,
      channel: opp.channel,
      f: opp.f,
      V: opp.V,
      E: opp.e,
    },
    null,
    1,
  );
}

/**
 * 成稿层：输入只有「已通过的判断 + 被引用的那几条素材」。
 *
 * 不重发全量素材是关键 —— 30k 字的素材表会把这层变成第二次判断，
 * 而它只需要引用被选中证据里的数字。
 */
function composePrompt(options: {
  batch: string;
  judgment: string;
  evidence: string;
  problems?: string[];
}): string {
  const parts = [
    `## 本期批次：${options.batch}`,
    "",
    "## 已经通过判据的判断（结论与数字都不可改）",
    options.judgment,
    "",
    "## 这条机会引用的素材（scoreBasis 的数字只能来自这里）",
    options.evidence,
  ];

  if (options.problems?.length) {
    parts.push("", "## 上一次的错误（必须全部修掉）", options.problems.map((p) => `- ${p}`).join("\n"));
  }

  parts.push(
    "",
    "## 结构示例（只学结构与详略程度，不要复用其内容）",
    JSON.stringify({ opportunity: COMPOSE_SHAPE }, null, 1),
    "",
    "## 本次任务",
    "把上面这条判断写成机会页字段。",
    '只返回 {"opportunity": {...}} 这一个对象。',
  );

  return parts.join("\n");
}

/**
 * 从素材里挑出被引用的条目，渲染成成稿层能读的数字来源。
 *
 * 拿不到对应行的 ref 也要保留（打印一行"素材里没有这一条"），
 * 否则 scoreBasis 会凭空写数字，而 validate 只管字段不管真假。
 */
function renderCitedMaterial(m: ReturnType<typeof buildMaterial>, evidence: Opportunity["evidence"]): string {
  const lines: string[] = [];
  for (const ev of evidence ?? []) {
    const ref = ev.ref ?? "";
    const picked = pickMaterial(m, new Set([ref]));
    const hit =
      picked.trends.length || picked.tools.length || picked.repos.length || picked.models.length;
    const row = hit
      ? renderMaterial(picked)
          .split("\n")
          .filter((line) => line.startsWith("- "))
          .join("\n")
      : `- ${ref}（素材表里没有找到这一条，数字请改用其它已引用素材）`;
    lines.push(`### ${ev.board ?? "?"} / ${ref}\n${row}`);
  }
  return lines.join("\n\n");
}

/** 只保留命中 ref 的素材条目（成稿层用，避免重发全量表） */
function pickMaterial(
  m: ReturnType<typeof buildMaterial>,
  refs: Set<string>,
): ReturnType<typeof buildMaterial> {
  return {
    ...m,
    trends: m.trends.filter((t) => refs.has(t.slug)),
    tools: m.tools.filter((t) => refs.has(t.domain) || (t.id ? refs.has(t.id) : false)),
    repos: m.repos.filter((r) => refs.has(r.fullName)),
    models: m.models.filter((x) => refs.has(x.slug)),
  };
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
      /** 执行代价（15.15）：调用次数与墙钟耗时，供 audit 与复盘用；按层分开便于定位「钱花在判断还是写作」 */
      cost?: {
        calls: number;
        judgeCalls?: number;
        composeCalls?: number;
        ms: number;
        accepted?: number;
      };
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

/**
 * 两层的输出预算。
 *
 * 判断层要交完整 draft（深嵌套）+ 3 条证据，思考型模型光 reasoning 就吃 13–16k，
 * 给 16000 的结果是 finish_reason=length、正文 0 字；给 24000 才留得下正文空间。
 * 成稿层关掉思考、只写七块文案，8000 够用，也离 HARD_MAX_OUTPUT=32000 很远。
 */
const JUDGE_MAX_TOKENS = 24000;
const COMPOSE_MAX_TOKENS = 8000;
/** 判断层重试次数：这一层失败等于整条报废，而第二次往往只差一口 */
const JUDGE_ATTEMPTS = 3;

/**
 * 判断层是否允许思考，默认关。
 *
 * 实测（2026-W51）：开着思考时一调用就烧 2.2 万 reasoning token，
 * 24000 预算里正文只剩 4k 字就 finish_reason=length；而且想得越多越爱
 * 把结论绕回「中立」，判据通过率并没有变高。关掉后同样一条能在一次调用内
 * 写完 draft 并进判据，所以默认关，需要时用 OPPS_JUDGE_THINKING=1 打开对比。
 */
function judgeThinking(): boolean {
  return (process.env.OPPS_JUDGE_THINKING ?? "0").trim() === "1";
}

/** 执行代价（15.15）：按层分开计，才看得出钱花在判断还是写作上 */
interface Cost {
  calls: number;
  judgeCalls: number;
  composeCalls: number;
  ms: number;
  accepted: number;
}

/**
 * 一层的模型调用：负责计时、计次与「没写完」的降级。
 *
 * 只吞 IncompleteOutputError（截断 / 空正文 / JSON 不合法），别的错误
 * （key 失效、模型名不存在、400 参数错）直接冒泡——重试也是白搭。
 */
async function callStage<T>(
  stage: "judge" | "compose",
  system: string,
  prompt: string,
  maxTokens: number,
  model: string,
  thinking: boolean | undefined,
  cost: Cost,
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const t0 = Date.now();
  cost.calls += 1;
  if (stage === "judge") cost.judgeCalls += 1;
  else cost.composeCalls += 1;
  try {
    const data = await chatJSON<T>(system, prompt, maxTokens, 0.7, model, { thinking });
    return { ok: true, data };
  } catch (e) {
    if (!(e instanceof IncompleteOutputError)) throw e;
    return { ok: false, error: e.message };
  } finally {
    /* 失败的调用也算代价：重试两次的批次，成本是单次的两倍 */
    cost.ms += Date.now() - t0;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // 先读 staging：它携带的 consumedRefs 决定本批素材怎么沉底（推进式消费）
  const staging = readStaging();
  const material = buildMaterial(staging.consumedRefs ?? {}, args.batch);
  const policy = loadPolicy();
  const allExisting = loadExisting();
  /* 去重用全量；喂 prompt 只用近 30 天 / 最多 100 条 */
  const existing = recentExisting(allExisting);

  const usedSlugs = new Set(allExisting.map((o) => o.slug));
  const usedTitles = new Set(allExisting.map((o) => titleKey(o.title)));
  const accepted: Opportunity[] = [];
  /** 跳过的条目：不阻断同批其它条目，但要留痕，否则「为什么这期少一条」无从查 */
  const failed: string[] = [];

  // 补位时把该批次已存在的候选也算进"别重复"名单
  const rejections = staging.rejections ?? [];
  const batchItems = staging.batches[args.batch]?.items ?? [];
  for (const o of batchItems) usedSlugs.add(o.slug);
  const excludeTitles = [...args.exclude, ...batchItems.map((o) => o.title)].filter(Boolean);

  /* 判据引擎与写作规则都从仓库读，代码里不留第二份 */
  const judgeSystem = judgeSystemPrompt(policy, loadTaskPromptRules());
  const composeSystem = composeSystemPrompt();
  /** 执行代价（15.15）：调用次数与墙钟耗时——比 token 数更容易横向比较 */
  const cost: Cost = { calls: 0, judgeCalls: 0, composeCalls: 0, ms: 0, accepted: 0 };
  const materialText = renderMaterial(material);
  const { dropped } = material;
  if (dropped.trends || dropped.tools || dropped.github) {
    console.log(
      `[opps] stale 剔除：trends ${dropped.trends} / tools ${dropped.tools} / github ${dropped.github}（超过新鲜度门槛的素材）`,
    );
  }
  /* 括号里是「L1+L2+L3（+缺口回填）」，方便一眼看出哪一层的池子不够 */
  const tier = (s: TierLayout | undefined, total: number) => {
    if (!s) return "?";
    const fill = total - s.l1 - s.l2 - s.l3;
    return fill > 0 ? `${s.l1}+${s.l2}+${s.l3}+补${fill}` : `${s.l1}+${s.l2}+${s.l3}`;
  };
  console.log(
    `[opps] 批次 ${args.batch} · 生成 ${args.count} 条 · 模型 ${args.model} · 素材 trends ${material.trends.length}(${tier(material.stats.trends, material.trends.length)}) / tools ${material.tools.length}(${tier(material.stats.tools, material.tools.length)}) / github ${material.repos.length}(${tier(material.stats.github, material.repos.length)}) / models ${material.models.length}(${tier(material.stats.models, material.models.length)})`,
  );
  console.log(
    `[opps] 分层 L1 新信号 + L2 强势存量 + L3 冷门覆盖 · 滑动窗口起点 day=${batchDayIndex(args.batch)}`,
  );

  /* dry-run：两层的 prompt 规模都要能看见，否则改完不知道是变长还是变短 */
  if (args.dry) {
    const dryJudge = judgePrompt({
      batch: args.batch,
      material: materialText,
      existing,
      exclude: excludeTitles,
      reason: args.reason,
      rejections,
    });
    const dryCompose = composePrompt({
      batch: args.batch,
      judgment: "（dry-run：判断层产出占位）",
      evidence: "（dry-run：被引用素材占位）",
    });
    console.log(
      `[opps] dry-run：判断层 system ${judgeSystem.length} / user ${dryJudge.length} 字；` +
        `成稿层 system ${composeSystem.length} / user ≥${dryCompose.length} 字`,
    );
    return;
  }

  /*
   * 开跑前打一枪：CI runner 在境外，到百炼国内 token-plan 端点的 TCP 会整段不通
   * （SYN 被丢）。不通时逐条跑的结果是「5 次退避共 31 秒 + 每条白烧一份 3 万字 prompt」，
   * 最后只剩一句 fetch failed，分不清是网络、key 还是模型。
   *
   * 只有**连接层**失败才短路：HTTP 4xx 说明网是通的，参数问题留给正式调用报，
   * 预检不该替它下结论。
   */
  /* 没 key 时 probe 的 detail 是「未配置…」，别把它误报成端点不通 */
  if (!hasLLM()) throw new Error("未配置 LLM_API_KEY（或 DASHSCOPE_API_KEY）");

  const probe = await probeLLM();
  /*
   * 判据是「有没有拿到 HTTP 响应」，而不是「错误文本像不像网络错误」：
   * 连不上时 probe 的 detail 可能是 ETIMEDOUT、也可能是本地 12s 预检自己 abort
   * （The operation was aborted due to timeout），后者同样代表不可达，
   * 但要靠 isNetworkError 匹配就漏了。拿到 HTTP 4xx/5xx 的才是「网通了、参数不对」。
   */
  const unreachable = !probe.ok && !probe.detail.startsWith("HTTP ");
  if (unreachable) {
    throw new Error(
      `LLM 端点不可达（${endpointHost()}，预检 ${probe.ms}ms）：${probe.detail}\n` +
        `这不是模型或 key 的问题，是这个出口连不上端点。三条路：\n` +
        `  1) 换境内机器跑同一条命令（本地 pnpm exec tsx scripts/fetch/opportunity/generate.ts）；\n` +
        `  2) 给 CI 配 HTTPS_PROXY，脚本走 CONNECT 隧道（proxy.ts 已支持）；\n` +
        `  3) 把仓库变量 LLM_BASE_URL 换成境外可达的端点（如 dashscope-intl）并配对应 key。`,
    );
  }
  if (!probe.ok) {
    console.warn(
      `[opps] 端点预检未通过（${probe.ms}ms）：${probe.detail}——网络是通的，继续正式调用`,
    );
  }

  /*
   * 保底：跑满一整轮仍 0 条通过时追加 1 条，只放宽 F 档。
   * 用 while 而不是 for —— 循环体里有大量 continue（判断层/成稿层没过），
   * 检查点放在体末尾会被 continue 跳过，第 count 条自己失败时永远触发不到保底。
   */
  let target = args.count;
  let relaxF = false;
  let round = 0;

  while (round < target) {
    if (round === args.count && args.floor && !relaxF && accepted.length === 0) {
      relaxF = true;
      target += 1;
      console.log("[opps] 本轮 0 条通过，追加 1 条保底（F 档放宽到 C）");
    }
    const i = round;
    round += 1;

    const judgeInput = {
      batch: args.batch,
      material: materialText,
      existing,
      /* 标题之外带上 facet：同一品类换个措辞，模型自己看不出是重复 */
      exclude: [
        ...excludeTitles,
        ...accepted.map((o) => {
          const facet = ((o.draft ?? {}) as DraftPayload).facet;
          return facet?.category
            ? `${o.title}（品类：${facet.category} / 人群：${facet.audience ?? "?"}）`
            : o.title;
        }),
      ],
      reason: args.reason,
      rejections,
    };

    /* ---------- 第一层：判断（判据引擎在这里收口） ---------- */
    let judgeProblems: string[] = [];
    let judgement: Opportunity | null = null;

    for (let attempt = 0; attempt < JUDGE_ATTEMPTS && !judgement; attempt++) {
      const prompt =
        attempt === 0 ? judgePrompt(judgeInput) : judgePrompt({ ...judgeInput, problems: judgeProblems });
      const res = await callStage<{ opportunity?: Opportunity }>(
        "judge",
        judgeSystem,
        prompt,
        JUDGE_MAX_TOKENS,
        args.model,
        judgeThinking(),
        cost,
      );

      if (!res.ok) {
        judgeProblems = [
          `上一次调用没有返回完整 JSON：${res.error}`,
          "这次把 draft 每一块写全，但每条理由只写一句话，不要展开论证，也不要在 draft 之外多写字段。",
        ];
        console.log(`[opps] 第 ${i + 1} 条判断调用失败（第 ${attempt + 1} 次）：${res.error}`);
        continue;
      }

      const opp = res.data.opportunity;
      if (!opp) {
        judgeProblems = ["返回里没有 opportunity 字段"];
        continue;
      }

      opp.batch = args.batch;
      const gate = applyPipeline(opp, args.batch, relaxF);
      /*
       * draft 不全是结构问题，与「判据没过」分开报：
       * 混成一句时模型会以为方向错了，下一轮去改方向，而它只该把缺的块补上。
       */
      if (gate.skipped.length) {
        judgeProblems = [
          `draft 不完整，缺 ${gate.skipped.join("、")}——每一块都要写，判断不出的数值写 null 也要写`,
        ];
        console.log(`[opps] 第 ${i + 1} 条判断层 draft 不全（第 ${attempt + 1} 次）：缺 ${gate.skipped.join("、")}`);
        continue;
      }
      if (gate.problems.length) {
        judgeProblems = humanizeGateProblems(gate.problems);
        console.log(`[opps] 第 ${i + 1} 条判据未过（第 ${attempt + 1} 次）：${gate.problems.join("；")}`);
        continue;
      }

      /* 判据只查 draft 契约，标题字数与 ref 真实性要在这里补查，否则成稿层修不动 */
      const selfProblems = validateJudgement(opp, material.refs, usedSlugs, usedTitles);
      if (selfProblems.length) {
        judgeProblems = selfProblems;
        console.log(`[opps] 第 ${i + 1} 条判断层字段不合格（第 ${attempt + 1} 次）：${selfProblems.join("；")}`);
        continue;
      }

      judgement = opp;
    }

    if (!judgement) {
      const reason = `第 ${i + 1} 条判断 ${JUDGE_ATTEMPTS} 次都没过判据：${judgeProblems.join("；")}`;
      if (args.strict) throw new Error(reason);
      console.log(`[opps] 跳过 ${reason}`);
      failed.push(reason);
      continue;
    }

    /* ---------- 第二层：成稿（不重新判断，只落页面字段） ---------- */
    const judgmentText = renderJudgment(judgement);
    const citedText = renderCitedMaterial(material, judgement.evidence);
    let picked: Opportunity | null = null;
    let composeProblems: string[] = [];

    for (let attempt = 0; attempt < 2 && !picked; attempt++) {
      const prompt = composePrompt({
        batch: args.batch,
        judgment: judgmentText,
        evidence: citedText,
        problems: attempt === 0 ? undefined : composeProblems,
      });
      const res = await callStage<{ opportunity?: Opportunity }>(
        "compose",
        composeSystem,
        prompt,
        COMPOSE_MAX_TOKENS,
        args.model,
        false,
        cost,
      );

      if (!res.ok) {
        composeProblems = [
          `上一次调用没有返回完整 JSON：${res.error}`,
          "这次只写 scoreBasis / solo / money / thesis / build / path / outcome / risks，每条一句，不展开。",
        ];
        console.log(`[opps] 第 ${i + 1} 条成稿调用失败（第 ${attempt + 1} 次）：${res.error}`);
        continue;
      }

      const part = res.data.opportunity;
      if (!part) {
        composeProblems = ["返回里没有 opportunity 字段"];
        continue;
      }

      const merged = mergeCompose(judgement, part);
      finalize(merged);
      composeProblems = validate(merged, material.refs, usedSlugs);
      if (!composeProblems.length) {
        picked = merged;
        break;
      }
      console.log(`[opps] 第 ${i + 1} 条成稿未通过校验（第 ${attempt + 1} 次）：${composeProblems.join("；")}`);
    }

    if (!picked) {
      const reason = `第 ${i + 1} 条成稿两次都未通过校验：${composeProblems.join("；")}`;
      if (args.strict) throw new Error(reason);
      console.log(`[opps] 跳过 ${reason}`);
      failed.push(reason);
      continue;
    }

    usedSlugs.add(picked.slug);
    usedTitles.add(titleKey(picked.title));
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
  /* 只留最近 500 条：一天十几条 ref，不裁一年就堆成几千条，还会撑大 staging */
  const keepRecent = (set: Set<string>) => [...set].slice(-CONSUMED_KEEP);
  staging.consumedRefs = {
    trends: keepRecent(consumedAdd.trends),
    tools: keepRecent(consumedAdd.tools),
    github: keepRecent(consumedAdd.github),
    models: keepRecent(consumedAdd.models),
  };

  // 落盘：同批次补位是追加，不是覆盖
  const merged = [...batchItems.filter((o) => !accepted.some((a) => a.slug === o.slug)), ...accepted];
  cost.accepted = accepted.length;
  staging.batches[args.batch] = {
    generatedAt: new Date().toISOString(),
    model: args.model,
    items: merged,
    cost: { ...cost },
  };
  saveStaging(staging);
  console.log(`[opps] 已写 content/opportunities-staging.json（本批次共 ${merged.length} 条）`);
  if (cost.calls) {
    /*
     * 采纳比是这一层唯一的质量代理指标：调用数 ↗ 而采纳数不变，
     * 说明 prompt 或判据开始和模型打架，比「这批机会好不好」更早可见。
     */
    const perItem = cost.calls / Math.max(1, accepted.length);
    console.log(
      `[opps] 本次代价：${cost.calls} 次调用（判断 ${cost.judgeCalls} / 成稿 ${cost.composeCalls}）/ ` +
        `${(cost.ms / 1000).toFixed(1)} 秒，采纳 ${accepted.length} 条，` +
        `采纳比 ${perItem.toFixed(1)} 次调用/条`,
    );
  }

  if (args.writeD1) {
    const n = await pushToD1(args.batch, accepted);
    console.log(n ? `[opps] 已写入 D1 候选池 ${n} 条，后台可见` : "[opps] D1 未配置，后台看不到这批候选（仅文件留档）");
  }

  if (failed.length) {
    console.log(
      `[opps] 本期跳过 ${failed.length} 条（要求 ${args.count} 条，采纳 ${accepted.length} 条）：\n` +
        failed.map((r) => `  - ${r}`).join("\n"),
    );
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