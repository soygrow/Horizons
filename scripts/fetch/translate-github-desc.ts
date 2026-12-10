/**
 * GitHub 榜中文简介：把仓库的英文 description 翻成中文写进 descriptionZh。
 *
 * 为什么要单独一个字段：`description` 是 GitHub 的原文，删了就没法回溯，
 * 也不该让翻译去覆盖采集结果；展示侧统一按 `descriptionZh ?? description` 取，
 * 所以只要这里补上，前台和后台就都是中文。
 *
 * 增量靠 `descriptionZhSrc`：记住这条中文是从哪段英文翻出来的。
 * 源里简介没变就跳过，变了（或首次入库）才重译 —— 每次发布顺手补齐，
 * 存量 1500 条在第一次发布时翻完，之后每轮只翻新进榜和改过简介的几条。
 *
 * 规则与 scripts/collect/desc-zh.ts（模型榜）同一套口径：短、日常语气、保留技术缩写。
 */
import "../fetch/config";
import { chatJSON, hasLLM, llmLabel } from "./sources/llm";

const ZH = /[\u4e00-\u9fa5]/;

/** 列表一列放得下 90 字（CSS 还会再省略），超过就在标点处收尾，别把半句话截断 */
const MAX_CHARS = 90;

/** 硬截断会切出「……自带 SVG，」这种半句，优先在最近的标点处收，收不动才硬切 */
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const at = Math.max(
    cut.lastIndexOf("。"),
    cut.lastIndexOf("，"),
    cut.lastIndexOf("；"),
    cut.lastIndexOf("、"),
    cut.lastIndexOf("！"),
    cut.lastIndexOf("？"),
  );
  return at >= max * 0.5 ? cut.slice(0, at + 1) : cut;
}

const SYSTEM = `你是开源项目目录的中文编辑。把下面每个仓库的英文简介改写成中文，读者是想找项目做产品的普通用户：
- 每条 20~40 字、一句话说完：它是什么、能拿来做什么；
- 用日常语气，像跟朋友介绍；不要「该项目」「一款」开头，不要「赋能」「一站式」「强大的」「革命性」这类空话；
- 项目名、公司名、技术缩写（API、SDK、LLM、RAG、TTS、CLI 等）保留原文，不要硬译；
- 只写原文说了的事，原文没提的功能不要补；不写「最强」「碾压」「颠覆」等宣传语。
只输出 JSON：{"items":[{"id":<原样返回的 id>,"zh":"<中文简介>"}]}，条数与输入一致，不要多余文本。`;

export interface DescRepo {
  fullName?: string;
  description?: string | null;
  descriptionZh?: string;
  /** descriptionZh 是从哪段英文翻出来的；和 description 不一致说明源侧改过简介 */
  descriptionZhSrc?: string;
  [key: string]: unknown;
}

export interface TranslateStats {
  translated: number;
  failed: number;
  /** 没配 LLM key，整段跳过 */
  skipped: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 需要（重新）翻译：有英文简介、且当前中文不是从这段英文翻出来的 */
export function needsZh(r: DescRepo): boolean {
  const desc = (r.description ?? "").trim();
  if (!desc || ZH.test(desc)) return false;
  return !r.descriptionZh || r.descriptionZhSrc !== desc;
}

export interface TranslateOptions {
  batchSize?: number;
  limit?: number;
  pauseMs?: number;
}

/**
 * 就地改写 repos 里的 descriptionZh / descriptionZhSrc，返回统计。
 * 单批失败只告警不中断：简介翻译不该把正式发布搞挂。
 */
export async function translateGithubDescriptions(
  repos: DescRepo[],
  opts: TranslateOptions = {},
): Promise<TranslateStats> {
  const stats: TranslateStats = { translated: 0, failed: 0, skipped: false };
  if (!hasLLM()) {
    console.warn("[github-zh] 没有配置 LLM_API_KEY，本次跳过简介翻译（列表会退回英文原文）");
    stats.skipped = true;
    return stats;
  }

  let targets = repos.filter(needsZh);
  if (opts.limit && opts.limit > 0) targets = targets.slice(0, opts.limit);
  if (targets.length === 0) return stats;

  const batchSize = opts.batchSize ?? 10;
  const pauseMs = opts.pauseMs ?? 200;
  console.log(`[github-zh] 待翻译 ${targets.length} 条（${llmLabel()}）`);

  for (let i = 0; i < targets.length; i += batchSize) {
    const chunk = targets.slice(i, i + batchSize);
    const input = JSON.stringify(
      chunk.map((r, idx) => ({ id: idx, name: r.fullName, desc: r.description })),
    );

    try {
      const out = await chatJSON<{ items?: Array<{ id?: number; zh?: string }> }>(
        SYSTEM,
        input,
        2000,
        0.3,
      );
      for (const item of out.items ?? []) {
        const target = typeof item.id === "number" ? chunk[item.id] : undefined;
        const zh = item.zh?.trim();
        /* 模型原样返回英文（或空串）不算成功，留到下一轮重试 */
        if (!target || !zh || !ZH.test(zh)) continue;
        target.descriptionZh = clip(zh, MAX_CHARS);
        target.descriptionZhSrc = (target.description ?? "").trim();
        stats.translated++;
      }
    } catch (e) {
      stats.failed += chunk.length;
      console.warn(
        `[github-zh] 第 ${Math.floor(i / batchSize) + 1} 批失败：`,
        e instanceof Error ? e.message.slice(0, 120) : e,
      );
    }

    if ((i / batchSize + 1) % 10 === 0 || i + batchSize >= targets.length) {
      console.log(
        `[github-zh] 进度 ${Math.min(i + batchSize, targets.length)}/${targets.length}｜已译 ${stats.translated}`,
      );
    }
    await sleep(pauseMs);
  }

  return stats;
}