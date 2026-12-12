// 成稿终审：写完标题之后，最后再看一眼「这一栏里有没有同一件事说了两遍」。
//
// 为什么在事件层之外还要这一层：事件聚类面对的是原始标题（中英混杂、措辞各异），
// 再怎么调判据都会漏。12-10 实测——事件层把「OpenAI 暴力干预」三条、「Gemini
// Minis」五条、「Anthropic 禁研究」九条都并成了一条，但「苹果 App Store 榜单」
// 仍是中英各一条：中文标题没有拉丁专名，规则抓不到；全局聚类那次也漏了。
//
// 而到了成稿阶段，所有标题都已经是同一套中文写法、读者视角。让模型直接看
// 「这十条里有没有重复」，比在原始数据上猜准得多 —— 这正是读者会做的判断。
//
// 合并方式不是删掉这么简单：被并条目的出处会挂到保留条目上（多源印证），
// 读者看到一条，但三家媒体的报道都在。

import { chatJSON, hasLLM } from "../sources/llm";
import { digestQuota } from "./config";
import type { DigestItem, ModuleKey } from "./types";

export interface DigestModule {
  key: ModuleKey;
  items: DigestItem[];
}

const SYSTEM = `你是日报终审编辑。用户给你一栏里已经写好的条目标题，请找出「讲同一件事」的条目。

第一步：判断这两条是不是「同一个东西、同一次发布」？是就合并。

同一个产品/模型的一次发布，经常被不同媒体拆成几条不一样的标题，以下都算同一件事：
- 换了落地场景：企业版 / 个人版、登陆某个地区、接入某个平台、某个 App 里上线
  （例：「Google 向企业开放 Gemini Agent」与「Workspace 上线 Gemini Minis」是同一次发布）
  （例：「Meta Muse 登陆香港本地平台」与「Muse 接入 Messenger 和 Facebook」是同一次发布）
- 拆成不同功能点：一条写能力、一条写定价、一条写可用范围
- 一条中文、一条英文转述

第二步：不是同一次发布，就一律不动。同一家公司的不同产品、不同时间的事件不算重复：
- 「Google 发布 Gemini 3」与「Google 被判广告垄断」不是一件
- 「OpenAI 发布 GPT-5.5」与「OpenAI 起诉某公司」不是一件
- 「英伟达 CEO 民调」与「黄仁勋年薪 1 美元」不是一件

合并方式：保留信息最完整的一条（数字、结论、时间更全），其余并入。
判据只有一条：读者会不会觉得「这两个标题讲的是我看过的同一条」。会，就合并；
共享同一个产品名但不能确定是同一次发布时，宁可分开 —— 错删会让读者少看一条新闻。

输出必须是合法 JSON，只输出有重复的组：
{"groups":[{"keep":3,"drop":[7,8],"why":"一句话说明为什么是同一件事"}]}
keep 与 drop 都是条目编号（从 1 开始）。

特殊情形：如果用户额外给了「头条已发布」清单，说明这一栏不是头条。某条与本栏之外的头条讲的是
同一件事时，它不该再出现一次——这种组只写 drop，不写 keep：
{"groups":[{"drop":[2],"why":"头条第 5 条已经讲过 Meta Muse 上线"}]}
只能删，不要试图把头条的条目挪进本栏。

第三步：如果用户给了「往期已发布」清单（昨天及之前各期），再查一遍「旧闻重发」：
- 同一件事以前报过，今天被另一家媒体换个标题又写一遍（二次搬运），要删：
  {"groups":[{"drop":[2],"why":"12-10 已报道 Qwen-SVG"}]}
- 判据仍然是「同一件事」，不是「同一个产品」：往期那条是发布，今天这条是后续进展
  （价格、跑分、事故、监管决定），是新事件，保留。
- 往期清单里已经写过的产品名、又不确定是不是同一件事时，保留 —— 少删不错删优先。

判断「同一件事」时不要被体裁骗过去：同一个产品同一次上线，一条写发布、另一条只写这轮上线的
数据（月活、留存、DAU、下载量、收入），仍然是同一件事 —— 数据是这次发布的补充，不是新事件。
（例：头条「Meta 将 Muse 接入 Messenger 和 Facebook」与本栏「Muse 月活 2600 万、D14 留存 32%」
是同一件事，删本栏那条。）`;

/**
 * 对每一栏做终审去重，并把被并条目的出处汇总到保留条目。
 *
 * 失败（无 LLM / 调用出错 / 输出不合法）时原样返回：这一步是保险，
 * 不能因为它让整期停摆。
 */
export interface DedupeFinalOptions {
  /**
   * 昨天及之前各期已发布的条目（按日期倒序），每期一组摘要行。
   *
   * 12-12 实测的漏网之鱼：Qwen-SVG 在 12-10 的「模型与论文」里已经发过，
   * 12-12 又被 The Decoder 换个标题重写一遍、进了头条第 2 条。事件层的
   * `repeat` 是按 URL 认的，换源转载天然认不出来 —— 只有把「我们发过什么」
   * 交给终审一起看，才能判出「这条是旧闻重发」。
   */
  recent?: Array<{ date: string; lines: string[] }>;
}

export async function dedupeFinal(
  modules: DigestModule[],
  opts: DedupeFinalOptions = {},
): Promise<DigestModule[]> {
  // 头条在分配时是超取的（多 2 条用于去重后补位），无论走不走模型都要收口到配额，
  // 否则无 LLM 的机器上会发出 12 条头条。
  const clamp = (list: DigestModule[]): DigestModule[] =>
    list.map((m) =>
      m.key === "headline" ? { key: m.key, items: m.items.slice(0, digestQuota.headline) } : m,
    );

  if (!hasLLM()) return clamp(modules);

  const out: DigestModule[] = [];
  // 头条是当天最重要的一条主线，别栏目里再出现同一次发布就是「隐性重复」：
  // 12-10 实测 head 讲了「Meta Muse 登陆香港」，model 栏又有一条「Muse 月活 2600 万」。
  // 把头条标题作为对照传给其他栏目，由模型判断要不要删（只删，不搬家）。
  const headlineTitles = modules
    .find((m) => m.key === "headline")
    ?.items.map((it, i) => `${i + 1} | ${it.headline || it.title}`) ?? [];
  const recent = opts.recent ?? [];

  for (const m of modules) {
    if (m.items.length < 2) {
      out.push(m);
      continue;
    }

    const lines = m.items.map((it, i) => `${i + 1} | ${it.headline || it.title}`);
    const headlineContext =
      m.key !== "headline" && headlineTitles.length > 0
        ? `\n\n头条已发布（本栏条目若与其为同一件事，只输出 drop，不要保留副本）：\n${headlineTitles.join("\n")}`
        : "";
    const recentContext =
      recent.length > 0
        ? `\n\n往期已发布（本栏条目若是其中某条的重复报道，只输出 drop）：\n${recent
            .map((r) => `${r.date}\n${r.lines.map((l) => `  ${l}`).join("\n")}`)
            .join("\n")}`
        : "";
    const context = `${headlineContext}${recentContext}`;
    let res: { groups?: Array<{ keep?: number; drop?: number[]; why?: string }> };
    try {
      res = await chatJSON(
        SYSTEM,
        `栏目：${m.key}\n条目：\n${lines.join("\n")}${context}`,
        6000,
        0,
      );
    } catch (e) {
      console.warn(`[dedupe] ${m.key} 终审失败，保持原样：${e instanceof Error ? e.message : String(e)}`);
      out.push(m);
      continue;
    }

    const items = [...m.items];
    const removed = new Set<number>(); // 0-based
    for (const g of res.groups ?? []) {
      // 没有 keep 的组 = 「与头条重复」：本栏这条直接删掉，出处也不搬（头条自己带着）
      if (g.keep === undefined || g.keep === null) {
        for (const raw of g.drop ?? []) {
          const idx = Number(raw);
          if (!Number.isInteger(idx) || idx < 1 || idx > items.length) continue;
          removed.add(idx - 1);
          console.log(
            `[dedupe] ${m.key}：删去「${(items[idx - 1]!.headline || items[idx - 1]!.title).slice(0, 34)}」${g.why ? `（${g.why.slice(0, 34)}）` : "（与他处重复）"}`,
          );
        }
        continue;
      }
      const keepIdx = Number(g.keep);
      if (!Number.isInteger(keepIdx) || keepIdx < 1 || keepIdx > items.length) continue;
      const keep = items[keepIdx - 1]!;
      for (const raw of g.drop ?? []) {
        const idx = Number(raw);
        if (!Number.isInteger(idx) || idx < 1 || idx > items.length) continue;
        const gone = items[idx - 1]!;
        if (gone.id === keep.id || removed.has(idx - 1)) continue;
        // 出处合并：页面只留一条，但来源不丢
        for (const s of gone.sources) {
          if (!keep.sources.some((k) => k.url === s.url)) keep.sources.push(s);
        }
        removed.add(idx - 1);
        console.log(
          `[dedupe] ${m.key}：并入「${(gone.headline || gone.title).slice(0, 34)}」→「${(keep.headline || keep.title).slice(0, 34)}」${g.why ? `（${g.why.slice(0, 30)}）` : ""}`,
        );
      }
    }

    const kept = items.filter((_, i) => !removed.has(i));
    // 头条是超取后截断的（见 score.ts），去重完再按配额收口
    out.push({
      key: m.key,
      items: m.key === "headline" ? kept.slice(0, digestQuota.headline) : kept,
    });
  }
  return out;
}