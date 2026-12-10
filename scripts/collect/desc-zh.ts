/**
 * 模型简介中文化：把源里的英文 desc 改写成中文，写进 descZh。
 *
 * 展示口径是 descZh ?? desc（见 ModelDetailView / 详情页 / artifacts.ts），
 * 所以只要这里补上 descZh，前台就是全中文；英文原文仍留在 desc 里可回溯。
 *
 * 两个调用点：
 *   - scripts/collect/index.mjs：采集写库前就地翻译（定向刷新 / 全量刷新都走）；
 *   - scripts/fetch/enrich-models-zh.ts：本地构建缓存 content/models.json 补齐。
 *
 * 增量判定：descZhSrc 记住「这条中文是从哪段英文翻出来的」。源里 desc 没变就跳过，
 * 变了（或首次入库、或旧翻译没有来源标记）才重译 —— 全量刷新一次就能把整榜补齐。
 * 注意：descZh 是机器产物，人工改文案请改 desc 之外的字段（strengths / useCases），
 * 否则下次采集会被重新翻译覆盖。
 */
/* 副作用导入：本地跑采集时从 .env.local 读 LLM_API_KEY（CI 里用 Secrets，文件不存在也无害） */
import "../fetch/config";
import { chatJSON, hasLLM, llmLabel } from "../fetch/sources/llm";

const ZH = /[\u4e00-\u9fa5]/;

/** 与详情页排版对齐：两句话、90 字以内，超过就在标点处收尾，别把卡片撑变形 */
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

const SYSTEM = `你是 AI 模型目录的中文编辑。把下面每个模型的英文简介改写成中文，读者是不太懂技术的普通用户：
- 每条 30~50 字、最多两句：先说它是什么样的模型（谁家的、什么规格），再说它擅长什么；
- 用日常语气，像跟朋友解释；不要「该模型」「这是一款」「赋能」「一站式」「革命性」这类腔调；
- 模型名、公司/实验室名、技术缩写（MoE、FP8、128K、SOTA、CoT 等）保留原文，不要硬译；
- 数字和事实照原文，原文没说的能力不要补；不写「最强」「碾压」「颠覆」等宣传语。
只输出 JSON：{"items":[{"id":<原样返回的 id>,"zh":"<中文简介>"}]}，条数与输入一致，不要多余文本。`;

export interface DescModel {
  name?: string;
  provider?: string;
  desc?: string | null;
  descZh?: string;
  /** descZh 是从哪段英文翻出来的；和 desc 不一致说明源侧改过简介 */
  descZhSrc?: string;
  [key: string]: unknown;
}

export interface TranslateStats {
  /** 本次新译的条数 */
  translated: number;
  /** 失败的条数（下轮还会再试） */
  failed: number;
  /** 没配 LLM key，整段跳过 */
  skipped: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 需要（重新）翻译的条目：有英文简介、且当前中文不是从这段英文翻出来的 */
export function needsZh(m: DescModel): boolean {
  const desc = (m.desc ?? "").trim();
  if (!desc || ZH.test(desc)) return false;
  return !m.descZh || m.descZhSrc !== desc;
}

export interface TranslateOptions {
  batchSize?: number;
  /** 只翻前面 N 条，方便本地试跑 */
  limit?: number;
  /** 批间停顿，给供应商的限流留点余量 */
  pauseMs?: number;
}

/**
 * 就地改写 models 里的 descZh / descZhSrc，返回统计。
 * 单批失败只记 warn 不中断：简介是锦上添花，不能因为它把整次采集搞挂。
 */
export async function translateModelDescs(
  models: DescModel[],
  opts: TranslateOptions = {},
): Promise<TranslateStats> {
  const stats: TranslateStats = { translated: 0, failed: 0, skipped: false };
  if (!hasLLM()) {
    console.warn("[models-zh] 没有配置 LLM_API_KEY，本次跳过简介中文化（前台会退回英文原文）");
    stats.skipped = true;
    return stats;
  }

  let targets = models.filter(needsZh);
  if (opts.limit && opts.limit > 0) targets = targets.slice(0, opts.limit);
  if (targets.length === 0) return stats;

  const batchSize = opts.batchSize ?? 10;
  const pauseMs = opts.pauseMs ?? 200;
  console.log(`[models-zh] 待翻译 ${targets.length} 条（${llmLabel()}）`);

  for (let i = 0; i < targets.length; i += batchSize) {
    const chunk = targets.slice(i, i + batchSize);
    const input = JSON.stringify(chunk.map((m, idx) => ({ id: idx, name: m.name, desc: m.desc })));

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
        /* 模型原样返回英文（或空串）时不能当成翻译结果 */
        if (!target || !zh || !ZH.test(zh)) continue;
        target.descZh = clip(zh, MAX_CHARS);
        target.descZhSrc = (target.desc ?? "").trim();
        stats.translated++;
      }
    } catch (e) {
      stats.failed += chunk.length;
      console.warn(
        `[models-zh] 第 ${Math.floor(i / batchSize) + 1} 批失败：`,
        e instanceof Error ? e.message.slice(0, 120) : e,
      );
    }

    console.log(
      `[models-zh] 进度 ${Math.min(i + batchSize, targets.length)}/${targets.length}｜已译 ${stats.translated}`,
    );
    await sleep(pauseMs);
  }

  return stats;
}