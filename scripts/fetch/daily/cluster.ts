// 事件聚类：把「同一件事的多篇报道」并成一个事件，供成稿前使用。
//
// 为什么需要这一层：events.ts 的 mergeEvents 只能做词面比对（实体 + 词重合 ≥0.6），
// 而同一件事的多篇报道经常是——官方英文标题、英文媒体改写、中文媒体转述，
// 三者词面几乎没有交集。12-10 实测「OpenAI + Moonshot 暴力干预」这天有三条
// （openai.com 官方 / 英文媒体 / ithome），一条都没合并，全进了头条；
// 「Gemini Minis」同样四条没合并，占了头条 30% 版面。
//
// 词面比不过语义，所以这里用一次 LLM 调用做批量聚类：把当天候选的标题列给模型，
// 让它按「是不是同一件具体的事」分组。规则侧的 mergeEvents 仍然保留：
//   · 同链接合并（确定性，不需要模型）
//   · 模型不可用 / 调用失败 → 原样返回，退回原来的行为，不会让整期停摆
//
// 原则与 events.ts 一致：宁可漏合并，不可错合并。所以对模型的输出还要过几道闸门
// （见 acceptGroup）。

import { chatJSON, hasLLM } from "../sources/llm";
import { canonicalUrl } from "./normalize";
import type { Event } from "./types";

/**
 * 交给模型的事件上限。
 *
 * 不能只给「前 60」：排序若按条数，那么多条 items=1 的事件会被随机截断，
 * 而真正需要合并的（官方一条 + 媒体两条）恰恰可能是 1 条 items 的事件。
 * 120 行标题约 5k token，一次调用可接受，且能覆盖当天绝大部分候选。
 */
const MAX_INPUT = 120;

/** 同一事件的多篇报道，发布时间相隔超过这个小时数就认为不是同一件（防跨天旧闻被并） */
const MAX_SPAN_HOURS = 48;

const SYSTEM = `你是新闻编辑。用户给你当天的一批新闻标题（可能含中英文、来自不同媒体），请把「讲同一件具体事件」的标题分到同一组。

判定标准：
1. 同一事件 = 同一主体（公司/产品/人物）+ 同一件事（同一次发布、同一篇论文、同一次政策调整、同一起事故、同一笔融资）。
2. 同一发布被多家媒体从不同角度报道算同一事件。典型形态：官方原文写「政策/机制」，媒体写「上线功能」，另一家写「与某公司合作」—— 实为同一次发布。中文媒体转述英文报道同样算。
3. 同一次发布会上的多个动作（一家写「开放第三方模型接入」、另一家写「推出 AI 同事 Minis」）算同一事件。
4. 只是「同一家公司」或「同一个话题」不算同一事件：OpenAI 的收入增长与 OpenAI 的安全政策是两件事。
5. 仓库（GitHub）与非仓库内容永不合并；只出现在一行的标题不要输出。
6. 判断时优先看「动作 + 对象」是否一致，不要因为措辞不同就拆开。宁可多合并一次同事件的多篇报道，也不要让读者在头条里看到同一件事三遍；但完全无关的两件事必须分开。

示例（应当合并）：
· "OpenAI and Moonshot partner to introduce earlier interventions to help prevent violence-related harm" + "OpenAI 在 ChatGPT 中上线新的干预机制，可自动发出警告并终止有害对话" + "OpenAI says ChatGPT has new interventions for conversations involving a risk of violence" → 同一次「暴力干预机制上线」。
· "Google brings rival AI models into its Gemini business agent while launching Minis" + "Google launches Gemini minis, cute assistants like Dots and Muse" + "As Google launches its AI agent minis, Meta's Muse comes to Messenger" → 同一次「Gemini Minis 发布」。

示例（不应合并）：
· "OpenAI 与博通合作定制芯片" 与 "OpenAI 上调 API 价格" → 同公司、不同事件。

输出必须是合法 JSON，只输出合并后的组，单条事件不要输出：
{"groups":[{"ids":["evt_a","evt_b"],"why":"一句话说明为什么是同一件事"}]}`;

interface ClusterOut {
  groups?: Array<{ ids?: string[]; why?: string }>;
}

/** 事件的「时间」：取主条目发布时间；缺失返回 null（不参与跨度校验） */
function timeOf(ev: Event): number | null {
  for (const it of ev.items) {
    const t = Date.parse(it.publishedAt ?? "");
    if (!Number.isNaN(t)) return t;
  }
  return null;
}

function isRepo(ev: Event): boolean {
  return ev.items[0].source === "github";
}

/** 组内标题：主标题必给，其余最多两条去重后的不同写法 —— 跨语言的关键就在这里 */
function titlesOf(ev: Event): string[] {
  const out: string[] = [];
  for (const it of ev.items) {
    const t = it.title.trim();
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 3) break;
  }
  return out;
}

function promptOf(events: Event[]): string {
  const lines = events.map((ev) => {
    // 每条最多给两个标题、每个截到 90 字：目的是让模型「认出这是同一件事」，
    // 不是读全标题。行太长会把预算耗在思考上，反而漏组。
    const titles = titlesOf(ev).slice(0, 2).map((t) => t.slice(0, 90));
    const srcs = [...new Set(ev.items.map((it) => it.source))].join(",");
    return `${ev.id} | ${titles.join(" ／ ")} | 来源:${srcs}`;
  });
  return `当天标题（每行：事件ID | 标题（已合并的同一事件多篇写法用 ／ 分隔）| 来源类型）：\n${lines.join("\n")}`;
}

/**
 * 校验模型给的一组是不是真的可以合并。
 *
 * 模型会犯错，这里只放行「结构上说得通」的组：
 *   · ids 必须都存在、至少 2 条
 *   · 仓库与非仓库不能同组（GitHub 榜单与新闻是两条轨道）
 *   · 组内时间跨度不超过 48h（防止把上个月的旧闻并进今天）
 */
function acceptGroup(group: Event[], byId: Map<string, Event>): boolean {
  if (group.length < 2) return false;
  const repoCount = group.filter(isRepo).length;
  if (repoCount > 0 && repoCount !== group.length) return false;
  const times = group.map(timeOf).filter((t): t is number => t !== null);
  if (times.length >= 2) {
    const span = (Math.max(...times) - Math.min(...times)) / 3_600_000;
    if (span > MAX_SPAN_HOURS) return false;
  }
  // ids 全存在已由调用方保证，这里只做兜底
  return group.every((ev) => byId.has(ev.id));
}

/**
 * 合并一组事件：items 求并集（按 canonicalUrl 去重），主条目取「来源最多」的那个。
 *
 * 为什么不是取分数最高：分数是单条新闻的分，合并后的事件该由「报道它的媒体数量」
 * 说话 —— 三家都报的那条标题更接近事件本身。
 */
function mergeGroup(group: Event[], date: string): Event {
  const rep = [...group].sort((a, b) => b.items.length - a.items.length || b.sourceCount - a.sourceCount)[0]!;
  const seen = new Set(rep.items.map((it) => canonicalUrl(it.url)));
  const items = [...rep.items];
  for (const ev of group) {
    if (ev.id === rep.id) continue;
    for (const it of ev.items) {
      const key = canonicalUrl(it.url);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
  }
  return {
    id: `evt_${date.replace(/-/g, "")}_${rep.id.split("_").pop()}`,
    items,
    sourceCount: new Set(items.map((i) => i.source)).size,
    mergedByTitle: true,
  };
}

/**
 * 入口：返回合并后的事件列表。没有 LLM、调用失败、输出不合法时原样返回。
 */
export async function clusterEvents(events: Event[], date: string): Promise<Event[]> {
  if (events.length < 2) return events;
  if (!hasLLM()) {
    console.log("[cluster] 无 LLM，跳过语义聚类（退回词面合并）");
    return events;
  }

  // 交给模型的：官方源优先，再看报道条数与来源数 —— 官方稿是「事件本体」，
  // 媒体的转述要靠它才能对齐；此阶段还没评分，所以不用分数排。
  const official = (ev: Event): number => (ev.items.some((i) => i.firstHand) ? 1 : 0);
  const ranked = [...events].sort(
    (a, b) =>
      official(b) - official(a) ||
      b.items.length - a.items.length ||
      b.sourceCount - a.sourceCount,
  );
  const head = ranked.slice(0, MAX_INPUT);
  const tail = ranked.slice(MAX_INPUT);
  const byId = new Map(head.map((ev) => [ev.id, ev]));

  let out: ClusterOut;
  try {
    // 8000 预算：这个模型会先长篇思考再输出，1500/3000 都出现过「思考耗尽、
    // 正文为空」的重试（12-10 实测），留给正文的预算必须够一次说完所有组
    out = await chatJSON<ClusterOut>(SYSTEM, promptOf(head), 8000, 0);
  } catch (e) {
    console.warn(
      `[cluster] LLM 聚类失败，沿用词面合并结果：${e instanceof Error ? e.message : String(e)}`,
    );
    return events;
  }

  const groups = Array.isArray(out.groups) ? out.groups : [];
  const merged = new Set<string>();
  const result: Event[] = [];

  for (const g of groups) {
    const ids = (g.ids ?? []).filter((id): id is string => typeof id === "string");
    const group = ids.map((id) => byId.get(id)).filter((ev): ev is Event => Boolean(ev));
    if (new Set(ids).size < 2) continue;
    if (group.some((ev) => merged.has(ev.id))) continue; // 模型偶尔会一条进两组
    if (!acceptGroup(group, byId)) continue;
    const ev = mergeGroup(group, date);
    for (const it of group) merged.add(it.id);
    result.push(ev);
    console.log(
      `[cluster] 合并 ${group.length} 条 → ${ev.id}（${g.why?.slice(0, 40) ?? "同一事件"}）：` +
        `${group.map((e) => e.items[0].title.slice(0, 28)).join(" ≈ ")}`,
    );
  }

  if (merged.size === 0) {
    console.log("[cluster] 模型未发现同一事件的多篇报道");
    return events;
  }

  const kept = head.filter((ev) => !merged.has(ev.id));
  console.log(`[cluster] 事件 ${events.length} → ${kept.length + result.length + tail.length}（并入 ${merged.size} 条）`);
  return [...kept, ...result, ...tail];
}
