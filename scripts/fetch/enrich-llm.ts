import fs from "node:fs";
import path from "node:path";
import type { AITool, AIToolCategory } from "@horizons/shared";
import "./config"; // 副作用导入：触发 .env.local 加载
import { chatJSON, hasLLM } from "./sources/llm";
import { SYSTEM_DESC, ZH_RE } from "./translate";

/**
 * LLM 增强管线：中文一句话描述 + 品类分类 + 细分赛道标签。
 * 已处理过（descriptionSource === "ai"）的工具自动跳过，可重复执行增量补齐。
 *
 * 用法：
 *   pnpm run enrich:llm [--dry] [--limit N]            增量：只处理未处理过的条目
 *   pnpm run enrich:llm --desc-only [--dry] [--limit N] 只把英文简介翻译成中文
 *   pnpm run enrich:llm --redo-desc [--dry] [--limit N] 全量重写描述（不动分类 / 赛道）
 */

const TOOLS_PATH = path.resolve(process.cwd(), "content/aitools.json");

const CATEGORIES: AIToolCategory[] = [
  "AI Chat",
  "Image Gen",
  "Video",
  "Voice & Audio",
  "Writing",
  "Coding",
  "Automation",
  "Marketing",
  "Productivity",
  "Data & Analytics",
  "Other",
];

/**
 * 描述写作规则：生成与重写共用一份，避免两处 prompt 漂移。
 *
 * 老规则是「不超过 40 字，说清做什么、给谁用」。40 字塞不下三件事，
 * 模型只能退化成「面向 X 的 Y 工具」，523 条里 284 条落在同一个模板里，
 * 只有 37 条带主语。详情页 ToolHero 是整段展示（max-w-2xl text-lg），
 * 两行完全放得下，所以放宽到 60-85 字，并强制写出具体能力。
 *
 * 信息只从输入材料来：这些工具大多已有 aiInsight.intro（中位 105 字），
 * 这里的任务是压缩，不是扩写，所以明确禁止推测。
 */
const DESC_RULES = `写作要求：
1. 以工具名开头。主句式「{工具名} 是一个{品类定位}，{具体能力}。」，必要时接第三短句「面向{谁}，{场景}」。
   允许两个变体：①「{工具名} 把{输入}变成{输出}，…」②「{工具名} 是面向{谁}的{品类}，可…」。
2. 长度 60-85 个字符（中文按字计），少于 55 或多于 95 都算不合格。
3. 至少写出一处具体对象：支持的平台、数据源、文件格式、模型或输出形式。
   只使用输入材料里出现过的信息，不推测材料里没提的功能。
4. 不写价格与定价措辞（免费、免费起步、不加价、订阅档位），不写用户量、排名；
   不写「强大 / 领先 / 一站式 / 颠覆 / 最强 / 顶级 / 业界首个」这类空泛修饰。
5. 产品名、品牌名、平台名，以及 API / SDK / LLM 等术语保留原文。
6. 不用「该工具」「这是一款」开头；不出现英文句号；结尾不用「等所有平台」这类无法证伪的说法。`;

const SYSTEM = `你是 AI 工具目录网站的资深编辑。根据用户提供的工具信息，输出 JSON 对象，字段：
- "descriptionZh": 中文介绍；
- "categories": 从下列枚举中选 1-3 个最贴切的（按贴合度排序）：${CATEGORIES.join(", ")}；
- "segmentLabel": 6-12 字的细分赛道标签，如「AI 视频生成」「会议转写助手」。
${DESC_RULES}
只输出 JSON，不要多余文本。`;

/** 重写已有描述专用：只动 description，不重判分类与赛道，避免覆盖已校准的品类 */
const SYSTEM_DESC_ONLY = `你是 AI 工具目录网站的资深编辑。用户给出一批工具，每条含 name（工具名）、
intro（站内已有的中文介绍，通常 100 字左右）、features（功能标签）、tags（品类标签）、segment（赛道标签）。
把每条的 intro 压成一条中文介绍；没有 intro 时只能依据 name / features / tags 已知信息。
${DESC_RULES}
输出 JSON：{"items":[{"id":<原样返回的 id>,"zh":"<中文介绍>"}]}，条数与输入一致，不要多余文本。`;

function loadTools(): AITool[] {
  try {
    return JSON.parse(fs.readFileSync(TOOLS_PATH, "utf-8")) as AITool[];
  } catch {
    return [];
  }
}

function saveTools(tools: AITool[]): void {
  fs.writeFileSync(TOOLS_PATH, JSON.stringify(tools, null, 2) + "\n", "utf-8");
}

function parseLimit(): number {
  const i = process.argv.indexOf("--limit");
  if (i >= 0 && process.argv[i + 1]) {
    const n = parseInt(process.argv[i + 1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

/**
 * 跳过前 N 条。全量 523 条要跑二十多分钟，中途断了靠这个续跑：
 * filter 顺序稳定（数组顺序不变），所以 offset 是可靠的。
 */
function parseOffset(): number {
  const i = process.argv.indexOf("--offset");
  if (i >= 0 && process.argv[i + 1]) {
    const n = parseInt(process.argv[i + 1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

/** 只重跑名字命中这些子串的条目（`--only "Supercut|MindShow"`），补单条不用重跑全量 */
function parseOnly(): string[] {
  const i = process.argv.indexOf("--only");
  if (i >= 0 && process.argv[i + 1]) {
    return process.argv[i + 1]
      .split("|")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
  return [];
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface LLMOut {
  descriptionZh?: string;
  categories?: string[];
  segmentLabel?: string;
}

interface DescBatchOut {
  items?: Array<{ id?: number; zh?: string }>;
}

/** 描述里不该出现的空泛修饰，出现即判不合格 */
const BANNED_RE = /强大|领先|一站式|颠覆|最强|顶级|业界首|全球首|全能|必用/;

/**
 * 价格写进描述会随调价过期，详情页 Business 区块已有独立展示。
 * 除了货币符号，也要拦「免费起步」「不加价」这类措辞——模型很爱用它们充当卖点。
 * 不拦「免注册」「免费额度以外的功能描述」，那些是使用门槛不是定价。
 */
const PRICE_RE = /[$€¥￥]|免费起步|免费版|免费使用|永久免费|不加价|零成本|订阅价|\d+\s*(元|美元|欧元)\s*(?:\/|每)\s*(?:月|年)/;

/**
 * 描述硬校验。返回 null 表示通过，否则返回具体原因（写进对照文件，供人一眼看出该条为什么没换）。
 *
 * 上限取 90 而不是 85：模型对中文长度估计偏保守，卡死在 85 会大面积返工；
 * 下限 55 才是真正要守的，短句就是老问题的根源（中位 33 字）。
 */
/**
 * 从脏名字里取品牌主体。
 *
 * 数据源里的 name 常带副标题和杂讯，直接拿全名比对开头会误判——
 * 「ツSupercut v1.0」「MindShow官网」「agentcard.com」「Artflow AI, 2021 to 2026」
 * 这几条描述本身写得没问题，只是名字不是干净品牌名。
 */
function nameCore(name: string): string {
  const raw = name.trim();
  const core = raw
    // 前导装饰符号（ツ、•、★）：只留 ASCII 可见字符与汉字，纯日文名会被清空，下面回退
    .replace(/^[^\x20-\x7E\u4e00-\u9fa5]+/, "")
    .split(/[:：|｜(（]/)[0]! // 冒号 / 括号后的副标题
    .replace(/\s*,\s*\d{4}.*$/i, "") // ", 2021 to 2026"
    .replace(/(官网|官方网站|官网入口)$/u, "")
    .replace(/\.(com|cn|ai|io|app|net|co|dev|so|xyz)$/i, "")
    .replace(/\s+v?[\d.]+$/i, "") // " v1.0"
    .trim();
  return core || raw;
}

function descProblem(name: string, zh: string): string | null {
  const s = zh.trim();
  const len = [...s].length;
  if (!ZH_RE.test(s)) return "不含中文";
  if (len < 55) return `太短（${len} 字）`;
  if (len > 90) return `太长（${len} 字）`;
  if (/^(该工具|这是一款|一款)/.test(s)) return "开头冗余";
  if (BANNED_RE.test(s)) return "含空泛修饰";
  if (PRICE_RE.test(s)) return "含价格";
  // 名字过长或本身就是脏数据（如「X is now part of Y」）时不强制以名字开头
  const key = nameCore(name).toLowerCase();
  if (key.length > 0 && key.length <= 24 && !s.toLowerCase().startsWith(key)) {
    return "未以工具名开头";
  }
  return null;
}

/** 单条重写时的提示词：批处理里不合格的那几条，带上次的失败原因再来一次 */
const SYSTEM_DESC_ONE = `你是 AI 工具目录网站的资深编辑。根据用户给出的工具信息写一条中文介绍。
${DESC_RULES}
输出 JSON：{"zh":"<中文介绍>"}，不要多余文本。`;

const DIFF_PATH = path.resolve(process.cwd(), "content/cache/desc-diff.json");

interface DescDiffRow {
  name: string;
  domain: string;
  old: string;
  next: string;
}

interface DescReject {
  name: string;
  zh: string;
  problem: string;
}

function saveDiff(changed: DescDiffRow[], rejected: DescReject[]): void {
  fs.mkdirSync(path.dirname(DIFF_PATH), { recursive: true });
  fs.writeFileSync(
    DIFF_PATH,
    JSON.stringify({ generatedAt: new Date().toISOString(), changed, rejected }, null, 2) + "\n",
    "utf-8",
  );
  console.log(`[llm] 对照文件：${path.relative(process.cwd(), DIFF_PATH)}`);
}

/**
 * 喂给模型的素材：intro 是压缩的原料，其余是兜底线索。
 *
 * name 传干净品牌名而不是原始 name：原始数据里有「ツSupercut v1.0」「MindShow官网」
 * 这种带杂讯的名字，模型会整段照抄进描述开头。
 */
function descPayload(tool: AITool): Record<string, unknown> {
  return {
    name: nameCore(tool.name),
    intro: tool.aiInsight?.intro?.slice(0, 260) ?? "",
    features: tool.featureTags?.slice(0, 6) ?? [],
    tags: tool.categoryTags?.slice(0, 8) ?? [],
    segment: tool.segmentLabel ?? "",
  };
}

/**
 * 重写全部已有描述（--redo-desc）。
 *
 * 和 translateDescriptions 的区别：那个只处理英文条目、只做翻译；
 * 这个无条件重写，原料是 aiInsight.intro（覆盖率 521/523，中位 105 字），
 * 所以是「压缩成 60-85 字」，不是凭空扩写。
 *
 * 只改 description 与 descriptionSource：categories / segmentLabel 已经人工校准过，
 * 机器重判只会把好数据洗坏。
 */
async function redoDescriptions(
  tools: AITool[],
  dry: boolean,
  limit: number,
  offset = 0,
): Promise<void> {
  const only = parseOnly();
  let targets = tools.filter((t) => t.name && t.description);
  if (only.length > 0) {
    targets = targets.filter((t) => only.some((k) => t.name.toLowerCase().includes(k)));
  }
  if (offset > 0) targets = targets.slice(offset);
  if (limit > 0) targets = targets.slice(0, limit);
  if (targets.length === 0) {
    console.log("[llm] 没有可重写的描述");
    return;
  }

  const noMaterial = targets.filter((t) => !t.aiInsight?.intro).length;
  console.log(
    `[llm] 待重写 ${targets.length} 条${dry ? "（dry-run）" : ""}｜其中 ${noMaterial} 条没有 intro，只能靠标签`,
  );

  const BATCH = 10;
  const changed: DescDiffRow[] = [];
  const rejected: DescReject[] = [];
  /** 批处理不合格的条目，最后一轮单条重试 */
  const retry: Array<{ tool: AITool; problem: string }> = [];

  for (let i = 0; i < targets.length; i += BATCH) {
    const chunk = targets.slice(i, i + BATCH);
    const input = JSON.stringify(chunk.map((t, idx) => ({ id: idx, ...descPayload(t) })));

    try {
      // 8000 而不是 4000：思考型模型在 10 条一批上偶尔会把 4000 token 全花在思考上，
      // 返回空内容后框架再升额度重试，白等一轮；直接给够
      const out = await chatJSON<DescBatchOut>(SYSTEM_DESC_ONLY, input, 8000, 0.3);
      for (const item of out.items ?? []) {
        const idx = item.id;
        const tool = typeof idx === "number" ? chunk[idx] : undefined;
        const zh = item.zh?.trim();
        if (!tool || !zh) continue;

        const problem = descProblem(tool.name, zh);
        if (problem) {
          retry.push({ tool, problem });
          continue;
        }
        const old = tool.description;
        if (!dry) {
          tool.description = zh;
          tool.descriptionSource = "ai";
        }
        changed.push({ name: tool.name, domain: tool.domain, old: old ?? "", next: zh });
      }
    } catch (e) {
      console.warn(
        `[llm] 批次 ${Math.floor(i / BATCH) + 1} 失败：`,
        e instanceof Error ? e.message.slice(0, 120) : e,
      );
    }

    if (!dry && changed.length > 0) saveTools(tools);
    console.log(
      `[llm] 进度 ${Math.min(i + BATCH, targets.length)}/${targets.length}｜已换 ${changed.length}｜待重试 ${retry.length}`,
    );
    await sleep(300);
  }

  // 单条重试：带上一次的失败原因，让它自己收缩或补齐主语
  for (const { tool, problem } of retry) {
    try {
      const out = await chatJSON<{ zh?: string }>(
        SYSTEM_DESC_ONE,
        JSON.stringify({
          ...descPayload(tool),
          retryReason: `上一条不合格：${problem}。必须控制在 60-85 个字，超长就删掉修饰语和并列项，只保留最核心的能力。`,
        }),
        3000,
        0.3,
      );
      const zh = out.zh?.trim();
      const again = zh ? descProblem(tool.name, zh) : "没有输出";
      if (!zh || again) {
        rejected.push({ name: tool.name, zh: zh ?? "", problem: again ?? "未知" });
        continue;
      }
      const old = tool.description;
      if (!dry) {
        tool.description = zh;
        tool.descriptionSource = "ai";
      }
      changed.push({ name: tool.name, domain: tool.domain, old, next: zh });
    } catch (e) {
      rejected.push({
        name: tool.name,
        zh: "",
        problem: e instanceof Error ? e.message.slice(0, 60) : "调用失败",
      });
    }
    await sleep(200);
  }

  if (!dry && changed.length > 0) saveTools(tools);
  saveDiff(changed, rejected);

  console.log(
    `[llm] 重写完成：换掉 ${changed.length}｜保留原样 ${rejected.length}${dry ? "（dry-run 未写入）" : ""}`,
  );
  for (const row of rejected.slice(0, 10)) {
    console.log(`[llm] 未通过 ${row.name}：${row.problem}｜${row.zh.slice(0, 40)}`);
  }
}

/**
 * 批量把英文简介翻成中文。按 10 条一批请求，逐批落盘，中断后可续跑。
 * 判定依据是「描述里有没有中文字符」，而不是 descriptionSource，
 * 这样历史上被误标成 ai 却仍是英文的条目也能覆盖到。
 */
async function translateDescriptions(tools: AITool[], dry: boolean, limit: number): Promise<void> {
  const ZH = ZH_RE;
  let targets = tools.filter((t) => t.description && !ZH.test(t.description));
  if (limit > 0) targets = targets.slice(0, limit);

  if (targets.length === 0) {
    console.log("[llm] 没有需要翻译的英文简介");
    return;
  }
  console.log(`[llm] 待翻译 ${targets.length} 条${dry ? "（dry-run）" : ""}`);

  const BATCH = 10;
  let done = 0;
  let failed = 0;

  for (let i = 0; i < targets.length; i += BATCH) {
    const chunk = targets.slice(i, i + BATCH);
    const input = JSON.stringify(
      chunk.map((t, idx) => ({ id: idx, name: t.name, tagline: t.description })),
    );

    try {
      const out = await chatJSON<{ items?: Array<{ id?: number; zh?: string }> }>(
        SYSTEM_DESC,
        input,
      );
      for (const item of out.items ?? []) {
        const idx = item.id;
        const target = typeof idx === "number" ? chunk[idx] : undefined;
        const zh = item.zh?.trim();
        // 必须真的含中文，避免模型原样返回英文却被当成翻译结果
        if (!target || !zh || !ZH.test(zh)) continue;
        target.description = zh.slice(0, 100);
        target.descriptionSource = "ai";
        done++;
      }
    } catch (e) {
      failed += chunk.length;
      console.warn(
        `[llm] 批次 ${Math.floor(i / BATCH) + 1} 失败：`,
        e instanceof Error ? e.message.slice(0, 120) : e,
      );
    }

    if (!dry && done > 0) saveTools(tools);
    console.log(`[llm] 进度 ${Math.min(i + BATCH, targets.length)}/${targets.length}｜已译 ${done}`);
    await sleep(300);
  }

  if (!dry && done > 0) saveTools(tools);
  console.log(
    `[llm] 翻译完成：成功 ${done}｜失败 ${failed}${dry ? "（dry-run 未写入）" : ""}`,
  );
}

async function main(): Promise<void> {
  if (!hasLLM()) {
    console.error("[llm] 未配置 LLM_API_KEY，请在 .env.local 填写");
    process.exit(1);
  }
  const dry = process.argv.includes("--dry");
  const limit = parseLimit();
  const tools = loadTools();

  // --desc-only：只把英文简介翻译成中文，不重判分类 / 赛道
  if (process.argv.includes("--desc-only")) {
    await translateDescriptions(tools, dry, limit);
    return;
  }

  // --redo-desc：无条件重写全部已有描述，只改 description，不动分类 / 赛道
  if (process.argv.includes("--redo-desc")) {
    await redoDescriptions(tools, dry, limit, parseOffset());
    return;
  }

  let processed = 0;
  let updated = 0;

  for (const tool of tools) {
    if (limit > 0 && processed >= limit) break;
    if (tool.descriptionSource === "ai") continue; // 已处理，增量跳过
    processed++;

    const input = JSON.stringify({
      ...descPayload(tool),
      tagline: tool.description,
      topics: tool.topicSlugs ?? [],
      domain: tool.domain,
    });

    try {
      const out = await chatJSON<LLMOut>(SYSTEM, input);
      const cats = (out.categories ?? []).filter((c): c is AIToolCategory =>
        (CATEGORIES as string[]).includes(c),
      );
      if (out.descriptionZh) {
        // 不合格就整条不换：分类与赛道照常写入，描述保留原文等下轮
        const problem = descProblem(tool.name, out.descriptionZh);
        if (problem) {
          console.warn(`[llm] ${tool.name} 描述不合格（${problem}），保留原文`);
        } else {
          tool.description = out.descriptionZh;
          tool.descriptionSource = "ai";
        }
      }
      if (cats.length > 0) tool.categories = cats;
      if (out.segmentLabel) tool.segmentLabel = out.segmentLabel;
      tool.collectedAt = new Date().toISOString();
      updated++;
      console.log(`[llm] ${tool.name}：${tool.description}｜${tool.categories.join("/")}`);
    } catch (e) {
      console.warn(
        `[llm] ${tool.name} 失败：`,
        e instanceof Error ? e.message : e,
      );
    }
    await sleep(200);
  }

  if (!dry && updated > 0) saveTools(tools);
  console.log(
    `[llm] 完成：处理 ${processed} 个，更新 ${updated} 个${dry ? "（dry-run 未写入）" : ""}`,
  );
}

main().catch((e) => {
  console.error("[llm] 失败：", e);
  process.exit(1);
});
