/**
 * 工具简介（description）的写作规则与硬校验。生成与重写共用这一份。
 *
 * 为什么抽成模块：
 *   这套规则原先只写在 `enrich-llm.ts` 里，而真正给**新采集工具**写简介的是另外三处 ——
 *   `enrich-site.ts`（≤40 字）、`ai-triage.ts`（≤60 字）、`translate.ts`（只翻译、无下限）。
 *   四处各写一份 prompt，规则一改就只有一处生效：榜单里全是 60-85 字的简介，
 *   候选池里却还是「面向 X 的 Y 工具」和英文原文并存，就是这么来的。
 *
 * 两个档位，按手里材料多少选：
 *   DESC_RULES        材料充足（官网正文 / 站内 intro）→ 强制 60-85 字，必须写出具体对象；
 *   DESC_RULES_BRIEF  只有一句 tagline → 句式与禁区照旧，长度以原文信息量为准。
 *                     材料不够还硬凑 60 字，模型只能编，编出来的功能比短简介更糟。
 */

/** 完整档：材料够，写满 60-85 字，必须有具体能力 */
export const DESC_RULES = `写作要求：
1. 以工具名开头。主句式「{工具名} 是一个{品类定位}，{具体能力}。」，必要时接第三短句「{面向谁}，{场景}」。
   允许两个变体：①「{工具名} 把{输入}变成{输出}，…」②「{工具名} 是面向{谁}的{品类}，可…」。
2. 长度 60-100 个字符（中文按字计），少于 55 算不合格；**宁可写长一点，也必须是一个完整的句子**。
   句号收尾是硬要求：不能停在「和」「并」「以及」「、」上，也不能把最后一个词切一半。
3. 至少写出一处具体对象：支持的平台、数据源、文件格式、模型或输出形式。
   只使用输入材料里出现过的信息，不推测材料里没提的功能。
4. 不写价格与定价措辞（免费、免费起步、不加价、订阅档位），不写用户量、排名；
   不写「强大 / 领先 / 一站式 / 颠覆 / 最强 / 顶级 / 业界首个」这类空泛修饰。
5. 产品名、品牌名、平台名，以及 API / SDK / LLM 等术语保留原文。
6. 不用「该工具」「这是一款」开头；不出现英文句号；结尾不用「等所有平台」这类无法证伪的说法。`;

/**
 * 宽松档：只有 tagline / 目录站一句简介时用。
 *
 * 去掉字数下限，其余禁令全部保留 —— 短是材料的问题，编是我们自己的问题。
 */
export const DESC_RULES_BRIEF = `写作要求：
1. 以工具名开头，主句式「{工具名} 是一个{品类定位}，{具体能力}。」，不要用「该工具」「这是一款」开头。
2. 长度以原文信息量为准，最多 85 字；原文只有一句标语时译通顺即可，
   不为凑字数补原文没有的功能、价格、用户量或排名。
3. 原文提到具体对象（平台、数据源、格式、模型、输出形式）就写出来；没提就只写到原文有的粒度，不推测。
4. 不写价格与定价措辞（免费、免费起步、不加价、订阅档位）；
   不写「强大 / 领先 / 一站式 / 颠覆 / 最强 / 顶级 / 业界首个」这类空泛修饰。
5. 产品名、品牌名、平台名，以及 API / SDK / LLM 等术语保留原文；不出现英文句号。`;

/** 描述里不该出现的空泛修饰，出现即判不合格 */
const BANNED_RE = /强大|领先|一站式|颠覆|最强|顶级|业界首|全球首|全能|必用/;

/**
 * 价格写进描述会随调价过期，详情页 Business 区块已有独立展示。
 * 除了货币符号，也要拦「免费起步」「不加价」这类措辞——模型很爱用它们充当卖点。
 * 不拦「免注册」「免费额度以外的功能描述」，那些是使用门槛不是定价。
 */
const PRICE_RE =
  /[$€¥￥]|免费起步|免费版|免费使用|永久免费|不加价|零成本|订阅价|\d+\s*(元|美元|欧元)\s*(?:\/|每)\s*(?:月|年)/;

/**
 * 从脏名字里取品牌主体。
 *
 * 数据源里的 name 常带副标题和杂讯，直接拿全名比对开头会误判——
 * 「ツSupercut v1.0」「MindShow官网」「agentcard.com」「Artflow AI, 2021 to 2026」
 * 这几条描述本身写得没问题，只是名字不是干净品牌名。
 */
export function nameCore(name: string): string {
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

export interface DescCheckOptions {
  /** 字数下限。完整档 55；材料只有 tagline 时传 0 */
  min?: number;
  /** 字数上限。默认 110（模型对中文长度估计偏保守，卡死 85 会大面积返工） */
  max?: number;
}

/** 简介的硬上限：超过这个长度才考虑收口，平时不动模型原文 */
export const DESC_HARD_MAX = 140;

/**
 * 按**句子边界**收口，绝不从中间切。
 *
 * 历史 bug：`translate.ts` / `enrich-llm.ts` 用 `zh.slice(0, 100)` 收尾，
 * 于是线上出现「…并被 ChatGPT、Perplexity 和」「…并接入 Playwright、Puppetee」——
 * 句子断在半截，还停在连词上。简介宁可长一点，也不能是半句话。
 *
 * 策略：不超上限就原样返回；超了就在上限内找最后一个句末标点，截到那里；
 * 一个句末标点都没有（模型没打句号）就原样返回 —— 让 descProblem 去判不合格，
 * 而不是我们偷偷把它砍断。
 */
export function clipToSentence(zh: string, max: number = DESC_HARD_MAX): string {
  const s = zh.trim();
  if ([...s].length <= max) return s;
  const chars = [...s];
  const head = chars.slice(0, max);
  for (let i = head.length - 1; i >= 0; i--) {
    if (/[。！？!?]/.test(head[i]!)) return head.slice(0, i + 1).join("");
  }
  return s;
}

/**
 * 描述硬校验。返回 null 表示通过，否则返回具体原因（写进日志/对照文件，供人一眼看出该条为什么没换）。
 *
 * 上限取 110 而不是 85：正常写出来的 60-85 字都在范围内，偶尔溢出十几个字
 * 不值得让模型整条重来，真正要守的是下限与「整句」—— 短句和半句话才是硬伤。
 */
export function descProblem(req: unknown, zh: string, opts: DescCheckOptions = {}): string | null {
  const name = String((req as { name?: string })?.name ?? req ?? "");
  const min = opts.min ?? 55;
  const max = opts.max ?? 110;
  const s = zh.trim();
  const len = [...s].length;
  if (!/[\u4e00-\u9fa5]/.test(s)) return "不含中文";
  if (len < min) return `太短（${len} 字）`;
  if (len > max) return `太长（${len} 字）`;
  /*
   * 半句话检测：接近硬上限又没有句末标点，几乎只可能是被 slice 砍断的
   * （线上 quickcreator / hyperbrowser 两条都是恰好 100 字、停在连词上）。
   * 阈值放在 95，避开「…官网」「…像有团队一样运转」这类本来就不带句号但完整的短句。
   */
  if (len >= 95 && !/[。！？!?]$/.test(s)) return "结尾不完整（疑似截断）";
  // 停在连词/顿号上的一定是半句话，与长度无关
  if (/[和与及、，,]$/.test(s)) return "结尾不完整（停在连词上）";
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
