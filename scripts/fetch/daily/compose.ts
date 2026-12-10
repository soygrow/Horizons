// 期总结：把一期里的条目归纳成两三句话，放在页面第一屏。
//
// 成稿（单条深度分析）已经移到 analyze.ts，这里只负责「一期的话头」。
// 只做归纳，不引入新材料：条数、类别分布、模块构成都直接来自本期条目。

import type { DailySummary, DigestItem, ModuleKey } from "./types";

/** 页面上的中文类别名（与站点 CATEGORY_LABEL 同口径，写死在脚本里以免跨包依赖） */
const CATEGORY_ZH: Record<string, string> = {
  model_release: "模型发布",
  product_launch: "产品发布",
  open_source: "开源项目",
  ai_agent: "智能体",
  ai_coding: "AI 编程",
  business: "商业化",
  monetize: "一人生意",
  tool_pick: "工具站",
  other: "其他",
};

/** 取第一句，用于总结里的一句话要点 */
function firstSentence(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const m = clean.match(/^[^。！？]*[。！？]/);
  const first = (m ? m[0] : clean).replace(/[。！？]$/, "").trim();
  return first.length > max ? `${first.slice(0, max)}…` : first;
}

export function composeBrief(modules: Array<{ key: ModuleKey; items: DigestItem[] }>): DailySummary {
  const all = modules.flatMap((m) => m.items).filter((i) => i.status !== "discarded");
  const countOf = (key: ModuleKey): number =>
    modules.find((m) => m.key === key)?.items.filter((i) => i.status !== "discarded").length ?? 0;
  const zh = (key: string) => CATEGORY_ZH[key] ?? key;

  const tally = new Map<string, number>();
  for (const item of all) tally.set(item.category, (tally.get(item.category) ?? 0) + 1);
  const topCats = [...tally.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([key, n]) => `${zh(key)} ${n} 条`);

  // 第一句要指出「今天最值得看的一件事」，只报数量等于没说重点
  const headlineMod = modules.find((m) => m.key === "headline");
  const first =
    (headlineMod?.items.find((i) => i.status !== "discarded")) ??
    all[0];
  const opener = first
    ? `今天最值得先看的是 ${first.sources[0]?.label ?? "一条官方消息"} 的 ${zh(first.category)}消息`
    : "";

  const model = countOf("model");
  const github = countOf("github");
  // 旧期只有 tools：话头照旧说法写，不出现「0 条模型发布」
  const tools = countOf("tools");
  const money = countOf("money");
  const monetize = countOf("monetize");
  const pick = countOf("pick");
  const parts: string[] = [];
  if (topCats.length > 0) parts.push(`${topCats.join("、")}，是变动最集中的方向`);
  if (model > 0) parts.push(`${model} 条模型发布或论文结论`);
  if (github > 0) parts.push(`${github} 个今天 Star 涨得最快的仓库`);
  if (tools > 0) parts.push(`${tools} 个能直接 clone 的开源项目`);
  if (money > 0) parts.push(`${money} 条商业或定价变化`);
  if (monetize > 0) parts.push(`${monetize} 条可以复制的新赚钱机会`);
  if (pick > 0) parts.push("1 个值得拆开的工具站");

  const lead =
    (opener ? `${opener}。` : "") +
    `整期 ${all.length} 条：${parts.join("；")}。每条都有一手出处，点开链接就能核对。`;

  const order: ModuleKey[] = ["headline", "model", "github", "money", "monetize", "pick"];
  const points = order
    .flatMap((key) => modules.find((m) => m.key === key)?.items ?? [])
    .filter((i) => i.status !== "discarded")
    .slice(0, 3)
    .map((item) => {
      const where = item.sources[0]?.label
        ? `${zh(item.category)} · ${item.sources[0].label}`
        : zh(item.category);
      return `${where}：${firstSentence(item.why.coreValue || item.why.opportunity || item.headline)}`;
    });

  return { lead, points };
}
