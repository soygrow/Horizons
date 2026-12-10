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

const SYSTEM = `你是日报终审编辑。用户给你一栏里已经写好的条目标题，请找出「讲同一件事」的条目 —— 同一次发布、同一篇报道、同一件事被写成几条不同标题。

判定标准：
1. 同一事件的不同表述算重复；同一公司的不同事件不算重复。
2. 一栏里同一事件最多保留一条：保留信息最完整的那条（数字/结论更全），其余合并进它。
3. 拿不准就不要合并 —— 错删会让读者少看一条新闻。

输出必须是合法 JSON，只输出有重复的组：
{"groups":[{"keep":3,"drop":[7,8],"why":"一句话说明为什么是同一件事"}]}
keep 与 drop 都是条目编号（从 1 开始）。`;

/**
 * 对每一栏做终审去重，并把被并条目的出处汇总到保留条目。
 *
 * 失败（无 LLM / 调用出错 / 输出不合法）时原样返回：这一步是保险，
 * 不能因为它让整期停摆。
 */
export async function dedupeFinal(modules: DigestModule[]): Promise<DigestModule[]> {
  // 头条在分配时是超取的（多 2 条用于去重后补位），无论走不走模型都要收口到配额，
  // 否则无 LLM 的机器上会发出 12 条头条。
  const clamp = (list: DigestModule[]): DigestModule[] =>
    list.map((m) =>
      m.key === "headline" ? { key: m.key, items: m.items.slice(0, digestQuota.headline) } : m,
    );

  if (!hasLLM()) return clamp(modules);

  const out: DigestModule[] = [];
  for (const m of modules) {
    if (m.items.length < 2) {
      out.push(m);
      continue;
    }

    const lines = m.items.map((it, i) => `${i + 1} | ${it.headline || it.title}`);
    let res: { groups?: Array<{ keep?: number; drop?: number[]; why?: string }> };
    try {
      res = await chatJSON(
        SYSTEM,
        `栏目：${m.key}\n条目：\n${lines.join("\n")}`,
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