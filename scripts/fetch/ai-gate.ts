/**
 * AI 相关性闸门：在**买流量之前**判断一个站该不该继续付费采集。
 *
 * 与 `ai-relevance.ts`（A1 粗筛）的分工：
 *   - A1 在「发现阶段」只看卡片上的名称 + 一句话简介，是用来决定要不要入池的；
 *   - 这里是「采集阶段」的闸门，手上已经有官网的 title / description / headings /
 *     分类 / 核心功能，判完直接决定要不要调 Apify（vortex 两种模式 + SERP，
 *     $0.006~$0.01/站）。判成非 AI 的站不买流量，钱省下来，结论照常展示给人工。
 *
 * 为什么不能只靠关键词：通用 SaaS 的落地页几乎都会蹭一句 "AI-powered"，
 * 光看 `\bai\b` 等于没筛；反过来很多真 AI 产品的描述里只写「转写」「生图」。
 * 所以这里走两条腿——规则先给结论，LLM 字段抽取顺带给出的语义判断优先。
 * LLM 结论来自 parseProfile 的同一次调用（prompt 里加了 isAi 字段），**不额外花钱**。
 *
 * 取向：只拦「有明确非 AI 品类证据」的站；拿不准的一律 unsure 放行，
 * 由人工在结果页看一眼，避免把真产品拦在门外。
 */

export type AiGateVerdict = "ai" | "unsure" | "not_ai";

export interface AiGateInput {
  name?: string | null;
  description?: string | null;
  headings?: string[] | null;
  /** 已抽出的分类（如「AI 写作」），命不中 AI 分类时不作为否决依据 */
  category?: string | null;
  features?: string | null;
  /** 页面正文节选，用于补足 meta description 写得很泛的站 */
  text?: string | null;
  /** LLM 字段抽取顺带给出的判断；没有 LLM 时传 null */
  llm?: { isAi?: boolean | null; reason?: string | null } | null;
}

export interface AiGateResult {
  verdict: AiGateVerdict;
  /** 一句话结论，直接展示给人工核对 */
  summary: string;
  /** 判据明细，逐条列出，供人工复核 */
  reasons: string[];
  /** 命中的非 AI 品类（如「记账 / 财税」） */
  offtopic?: string;
  /** 命中的 AI 能力信号 */
  aiSignal?: string;
  source: "rules" | "llm" | "rules+llm";
}

/** 强 AI 信号：命中即认为核心流程依赖模型能力 */
const AI_SIGNALS: ReadonlyArray<readonly [string, RegExp]> = [
  /*
   * 第一条必须是裸「AI / 人工智能」。
   *
   * 第一版漏了它，只写了具体能力词（生成 / 模型 / 对话），结果 Replit、
   * 2short、seowriting 这类描述里只写「AI 视频切片」「AI 写作」的产品全被判成
   * 非 AI —— 570 条回测出 40 个 not_ai，其中一半是误杀。
   * \b 边界能挡住 email / daily 这类词里的 ai 子串。
   */
  ["AI / 人工智能", /\bai\b|人工智能|a\.i\./i],
  ["大模型 / 模型部署", /大模型|开源模型|模型训练|模型推理|模型部署|\bllm\b|\bgpt\b|claude|gemini|llama|mistral|deepseek/i],
  /*
   * 「生成」单字也收：中文简介里最常见的写法就是「一句话生成视频」，
   * 只写「生成式」会漏掉一大批（Suno、幻灯片生成、图片放大都这么写）。
   * 代价是「生成报表」这类也会命中 —— 那是放行方向，不会误杀。
   */
  ["生成式能力", /生成|文生图|文生视频|图生图|图生视频|text[- ]to[- ](image|video|speech)|generative|gen-?ai|diffusion/i],
  /*
   * 「自然语言 / 对话」这几个词是给无代码生成类产品兜底的：
   * Builder、Vitara、HeyBoss 的中文简介写的是「用自然语言把想法生成网站」
   * 「对话式全栈应用生成器」，一个 AI 字面都没有，光靠前几条会全判成非 AI。
   */
  ["对话 / 智能体", /智能体|自然语言|对话|聊天|chatbot|\bagents?\b|agentic|copilot|prompt/i],
  ["语音 / 转写", /语音识别|语音转写|语音合成|语音克隆|transcri|speech[- ]to[- ]text|text[- ]to[- ]speech|whisper/i],
  ["理解 / 摘要 / 检索", /摘要|提炼|summari[sz]|语义|向量|embedding|rag\b|知识图谱|machine learning|deep learning|neural/i],
  ["识别 / 抽取", /识别|抽取|ocr|document ai|文档解析|自然语言处理|nlp\b/i],
];

/**
 * 非 AI 品类：整类产品抽掉 AI 依旧成立，才写进来。
 *
 * 不能收 "automation"、"analytics"、"marketing" 这类——AI 产品也天天用它们，
 * 收进来会把整批真产品误拦。
 */
const OFFTOPIC: ReadonlyArray<readonly [string, RegExp]> = [
  ["记账 / 财税", /记账|财税|会计|代账|bookkeeping|accounting|tax (filing|prep)/i],
  ["播客托管", /播客托管|播客平台|播客分发|podcast host/i],
  ["客户评价 / 口碑", /客户评价|用户评价|口碑|testimonial|review (collection|widget)/i],
  ["邮件群发 / 冷邮件", /群发|冷邮件|cold email|mail merge|email outreach|邮件外联|邮件追踪/i],
  ["社媒排期 / 分发", /社媒排期|内容排期|多平台发布|社媒分发|social media (scheduling|scheduler|management)|content calendar/i],
  ["招聘 / 简历", /简历|求职|招聘|\bats\b|applicant tracking|resume/i],
  ["招标 / 采购情报", /招标|投标|中标|政府采购|procurement|tender/i],
  ["安防监控硬件", /安防|摄像机|网络录像机|门禁|surveillance|\bnvr\b|ip camera/i],
  ["卫星遥感 / 地理数据", /卫星|遥感|地球观测|satellite|remote sensing|geospatial/i],
  ["融资 / 投资人", /融资|路演|投资人|investor|fundrais|pitch deck/i],
  ["主机 / 域名 / VPN", /主机|域名注册|虚拟主机|web hosting|domain registrar|\bvpn\b/i],
  ["电商建站 / 独立站", /独立站|建站|shopify|storefront|website builder/i],
  ["课程 / 教程", /在线课程|训练营|教程内容|bootcamp/i],
  ["销售线索 / 外呼", /销售线索|外呼|lead generation|sales intelligence|prospect list/i],
  ["金融数据 API", /金融数据|另类数据|行情数据|market data|financial data api/i],
];

function firstMatch(
  patterns: ReadonlyArray<readonly [string, RegExp]>,
  text: string,
): string | undefined {
  for (const [label, re] of patterns) if (re.test(text)) return label;
  return undefined;
}

/** 只看规则：给没配 LLM 的场景（freeOnly / 本地调试）用 */
export function gateByRules(input: AiGateInput): AiGateResult {
  // 判据文本：名称权重最高（它往往就是品类词），其次是简介与小标题
  const text = [
    input.name ?? "",
    input.description ?? "",
    (input.headings ?? []).slice(0, 8).join(" "),
    input.category ?? "",
    input.features ?? "",
    (input.text ?? "").slice(0, 4000),
  ]
    .filter(Boolean)
    .join("\n");

  const aiSignal = firstMatch(AI_SIGNALS, text);
  const offtopic = firstMatch(OFFTOPIC, text);
  const reasons: string[] = [];

  if (aiSignal) {
    reasons.push(`命中 AI 能力信号：${aiSignal}`);
    if (offtopic) reasons.push(`同时也命中非 AI 品类词：${offtopic}（关键词层面两类信号都出现）`);
    return {
      verdict: "ai",
      summary: `判定为 AI 相关（${aiSignal}）`,
      reasons,
      aiSignal,
      offtopic,
      source: "rules",
    };
  }

  if (offtopic) {
    reasons.push(`命中非 AI 品类：${offtopic}`);
    reasons.push("名称 / 简介 / 小标题 / 正文里没有任何 AI 能力信号");
    return {
      verdict: "not_ai",
      summary: `判定为非 AI 相关：主营是「${offtopic}」，抽掉 AI 核心流程照样成立`,
      reasons,
      offtopic,
      source: "rules",
    };
  }

  reasons.push("没命中 AI 能力信号，也没命中已知的非 AI 品类");
  return {
    verdict: "unsure",
    summary: "未能确认 AI 相关性，按 AI 站放行（关键词层面没有明确结论）",
    reasons,
    source: "rules",
  };
}

/**
 * 闸门总判定：LLM 有结论时以 LLM 为准（它读的是整页正文），否则用规则。
 *
 * LLM 说 false 但规则命中强 AI 信号时仍判 not_ai，但会把规则证据写进 reasons ——
 * 人工看结果页时能一眼判断是「模型判错」还是「关键词误命中」。
 */
export function judgeAiGate(input: AiGateInput): AiGateResult {
  const rules = gateByRules(input);
  const llmIsAi = input.llm?.isAi;
  const llmReason = (input.llm?.reason ?? "").trim();

  if (typeof llmIsAi !== "boolean") return rules;

  const modelLine = llmReason
    ? `模型判断：${llmReason}`
    : `模型判断：核心流程${llmIsAi ? "依赖" : "不依赖"}模型能力`;
  /*
   * 规则那几条只作参考，不能原样带进来：规则判 ai、模型判 not_ai 时
   * （mailmeteor 就是——简介里有一句 AI 群发，主体是邮件合并），
   * 原样保留「按 AI 站放行」会和最终结论打架，人工看页面时反而更糊涂。
   */
  const refs = rules.reasons.map((r) => `关键词参考 —— ${r}`);

  return {
    ...rules,
    verdict: llmIsAi ? "ai" : "not_ai",
    summary: llmIsAi
      ? llmReason
        ? `判定为 AI 相关（${llmReason}）`
        : "判定为 AI 相关"
      : `判定为非 AI 相关：${llmReason || "核心流程不依赖模型能力"}`,
    reasons: [modelLine, ...refs],
    source: rules.source === "rules" ? "llm" : "rules+llm",
  };
}
