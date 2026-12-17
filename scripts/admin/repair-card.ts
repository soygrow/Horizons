/**
 * 定向修复单张卡片的「简介」与「流量总览」。
 *
 * 为什么单独写一个脚本：这批坏卡 7 条里有 6 条已经**不在候选池 / 内容源里**了
 * （board_items 与 content/aitools.json 都没有它们的行，只活在发布快照 board_listed）。
 * enrich-site 按 domain 找工具，找不到就直接退出；所以孤儿卡只能拿快照里的数据原地补写。
 *
 * 只读卡片自身已有的采集结果（trafficMetrics / channelShares / geo / keywords / seo / aiTraffic），
 * 不触发任何 Apify 采集，成本 = 一次 LLM 调用。
 *
 * 用法：
 *   pnpm exec tsx --env-file=.env.local scripts/admin/repair-card.ts --traffic            # 只看要做哪些
 *   pnpm exec tsx --env-file=.env.local scripts/admin/repair-card.ts --traffic --write
 *   pnpm exec tsx --env-file=.env.local scripts/admin/repair-card.ts --desc --write --domain adzooma.com
 */
import "../fetch/config";
import { DESC_RULES, descProblem } from "../fetch/desc-rules";
import { aiInsightProblem, isPlaceholderDesc, trafficDecryptProblem } from "../fetch/card-rules";
import { chatJSON } from "../fetch/sources/llm";
import { createD1Client } from "./d1-client";

const has = (f: string) => process.argv.includes(f);
const arg = (f: string) => {
  const i = process.argv.indexOf(f);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

type Card = Record<string, any>;

/** 只把判断流量形势真正用得上的字段喂给模型，避免它拿无关字段编故事 */
function trafficDigest(card: Card): string {
  const tm = card.trafficMetrics ?? {};
  // 趋势字段是 `trend`（页面 TrafficTrendChart 用的也是它），不是 trafficHistory
  const trend = Array.isArray(card.trend)
    ? card.trend
        .slice(-6)
        .map((p: any) => ({ 月份: p.month ?? p.date ?? null, 总量: p.total ?? p.visits ?? null, 自然搜索: p.organic ?? null }))
    : null;
  return JSON.stringify(
    {
      工具: card.name ?? "",
      月访问量: tm.monthlyVisits ?? tm.visits ?? null,
      快照月份: tm.snapshotMonth ?? null,
      环比: tm.growth ?? null,
      流量渠道: card.channelShares ?? null,
      主要地域: card.geoDistribution ?? null,
      自然搜索关键词: Array.isArray(card.keywords) ? card.keywords.slice(0, 6) : null,
      SEO页面: card.seo ? { pages: card.seo.pages ?? null, samples: card.seo.samples?.length ?? 0 } : null,
      AI引荐: card.aiTraffic ?? null,
      近6月趋势: trend,
      品类: card.segmentLabel ?? null,
    },
    null,
    1,
  );
}

const SYSTEM_TRAFFIC = `你是网站流量分析师。基于给定的真实采集数据，写一段「流量总览」：它要回答三件事——流量从哪来、用户从哪来、靠什么被搜到。

输出 JSON：
{"overview":"120-200 字的整体判断，说清体量、趋势、结构特征","sections":[{"title":"6-12字小标题","insight":"60-120 字分析","takeaway":"一句话结论，不超过 25 字"},{"title":"…","insight":"…","takeaway":"…"},{"title":"…","insight":"…","takeaway":"…"}]}

硬性约束：
1. sections 必须恰好 3 段，且每段的 title / insight / takeaway 都不能为空。
2. 只使用给定数据。某项为空或未给出时，就写「该项数据未采集到」，**禁止推断、估算、编造数字**。
3. overview 不得为「未采集到」这类一句话敷衍——只要有任何一项数据，就基于它给出可读判断。
4. 不要出现 markdown、不要出现 JSON 之外的任何文字。`;

const SYSTEM_DESC = `你在为工具目录站写中文简介。
${DESC_RULES}

数据里可能已有 aiInsight.intro（已有的人工/AI 解读），务必与之保持一致，不要另起炉灶。
输出 JSON：{"description":"…"}`;

const SYSTEM_INSIGHT = `你在为工具目录站写「AI 分析（叙事）」——读者是想做产品的个人开发者，他们要的是「这门生意值不值得抄、怎么切」。

输出 JSON：
{"question":"一句引导问题，制造悬念，点出这个工具解决的纠结（15-40字，以问号结尾）",
 "intro":"80-160 字：它是什么、用什么姿态切进了哪个赛道",
 "before":"60-120 字：没有它之前，用户是怎么凑合解决的",
 "now":"60-120 字：有了它之后，用户的流程变成了什么样",
 "comparison":"60-120 字：与同类相比，它卖的是「能力」还是「选择权/省事」，差别在哪",
 "audiences":["帮的是谁 1","帮的是谁 2","帮的是谁 3"],
 "hooks":[{"title":"不超过 10 字","desc":"30-60 字，说清这个卖点为什么打动人"}],
 "willingness":{"level":"低|中等|高","score":1,"reason":"40-80 字，说明依据"},
 "confidence":70}

硬性约束：
1. audiences 至少 3 条，hooks 至少 3 条，before / now / comparison 都必须写。
2. **只使用给定事实**。没有给出的数字、定价、用户量、功能一律不许编；没有定价就别在 willingness.reason 里编价格，改说「未见定价信息」。
3. 数据薄（只有简介 + 流量）时，叙事就停在「这是什么品类、谁会用、靠什么打动人」，不要编造增长故事。
4. 不要 markdown，不要 JSON 之外的任何文字。`;

/**
 * 校验 AI 叙事草稿。
 *
 * 与 card-rules.aiInsightProblem 的分工：那个判「线上已经是残次品」，只看 question/intro；
 * 这里判「刚生成的这份能不能用」，要求更严 —— 缺 before/now/hooks 的半截叙事
 * 写进去和原来那三条空壳没有本质区别，只是更难发现。
 */
function insightDraftProblem(ai: Record<string, any> | null | undefined): string | null {
  if (!ai) return "模型没返回 aiInsight";
  const q = String(ai.question ?? "").trim();
  if ([...q].length < 10) return "question 缺失或过短";
  for (const k of ["intro", "before", "now", "comparison"] as const) {
    if (!String(ai[k] ?? "").trim()) return `${k} 为空`;
  }
  const hooks = Array.isArray(ai.hooks) ? ai.hooks.filter((h: any) => h?.title && h?.desc) : [];
  if (hooks.length < 3) return `hooks 只有 ${hooks.length} 条（要求 3 条）`;
  const aud = Array.isArray(ai.audiences) ? ai.audiences.filter((x: any) => String(x ?? "").trim()) : [];
  if (aud.length < 3) return `audiences 只有 ${aud.length} 条（要求 3 条）`;
  if (!ai.willingness?.level) return "缺 willingness.level";
  return null;
}

/** 叙事要用的素材：能拿到的都给它，拿不到的不给 —— 模型看不到就不会编 */
function insightDigest(card: Card): string {
  const pi = card.performanceInsight ?? {};
  return JSON.stringify(
    {
      名称: card.name,
      域名: card.domain ?? null,
      简介: card.description ?? null,
      品类: card.segmentLabel ?? null,
      类型标签: card.featureTags ?? null,
      分类: card.categories ?? null,
      已有判断: pi.entryTag || pi.overview?.what
        ? { 结论: pi.entryTag ?? null, 是什么: pi.overview?.what ?? null, 切入点: pi.wedge ?? null }
        : null,
      流量: {
        月访问: card.trafficMetrics?.monthlyVisits ?? null,
        环比: card.trafficMetrics?.monthlyVisitsGrowth ?? null,
        渠道: card.channelShares ?? null,
        主要地域: card.geoDistribution ?? null,
      },
      关键词: Array.isArray(card.keywords) ? card.keywords.slice(0, 5).map((k: any) => k.keyword ?? k.key) : null,
      定价: card.pricing ?? card.pricingModel ?? null,
      站点: card.siteAudit ? { 页数: card.siteAudit.pageCount ?? null, 字数: card.siteAudit.wordCount ?? null } : null,
      观察: card.observations ?? null,
      其他解读: card.moduleInsights ?? null,
    },
    null,
    1,
  );
}

async function main() {
  const client = createD1Client();
  const write = has("--write");
  const only = arg("--domain");
  const doTraffic = has("--traffic");
  const doDesc = has("--desc");
  const doInsight = has("--insight");
  if (!doTraffic && !doDesc && !doInsight) {
    console.log("用法：--traffic / --desc / --insight 任选，加 --write 落库，--domain 只处理单条");
    return;
  }

  const ver = (
    await client.query<{ version: string }>(
      "SELECT version FROM board_releases WHERE applied=1 ORDER BY created_at DESC LIMIT 1",
      [],
    )
  ).results[0]?.version;
  if (!ver) throw new Error("没有已应用的版本");

  const listed = await client.query<{ item_key: string; card: string | null }>(
    "SELECT item_key, card FROM board_listed WHERE board='tools' AND version=?",
    [ver],
  );

  // 候选池里的同一张卡也要跟着改，否则下次发布把旧内容带回来
  const poolRows = await client.query<{ item_key: string; card: string | null }>(
    "SELECT item_key, card FROM board_items WHERE board='tools' AND card IS NOT NULL",
    [],
  );
  const pool = new Map(poolRows.results.map((r) => [r.item_key, r.card]));

  let touched = 0;
  for (const row of listed.results) {
    if (only && row.item_key !== only) continue;
    if (!row.card) continue;
    let card: Card;
    try {
      card = JSON.parse(row.card) as Card;
    } catch {
      continue;
    }

    const trafficIssue = doTraffic ? trafficDecryptProblem(card.trafficDecrypt) : null;
    const descIssue = doDesc
      ? isPlaceholderDesc(String(card.description ?? ""), card.name, row.item_key)
        ? "占位简介"
        : descProblem(card, String(card.description ?? ""))
      : null;
    // 线上空壳的典型长相：question 留着（还可能被截断）、intro 及其后全空、analyzedAt 却有值
    const insightIssue = doInsight ? aiInsightProblem(card.aiInsight) : null;
    if (!trafficIssue && !descIssue && !insightIssue) continue;

    console.log(
      `\n[repair] ${row.item_key}｜流量：${trafficIssue ?? "ok"}｜简介：${descIssue ?? "ok"}｜叙事：${insightIssue ?? "ok"}`,
    );

    if (trafficIssue) {
      const out = await chatJSON<{ overview?: string; sections?: unknown[] }>(
        SYSTEM_TRAFFIC,
        trafficDigest(card),
        6000,
      );
      const problem = trafficDecryptProblem(out);
      if (problem) {
        console.warn(`[repair] ${row.item_key} 生成仍不合格（${problem}），跳过`);
        continue;
      }
      if (write) card.trafficDecrypt = out;
      console.log(`[repair] 新 overview（${[...String(out.overview)].length} 字）：${String(out.overview).slice(0, 60)}…`);
    }

    if (descIssue) {
      const out = await chatJSON<{ description?: string }>(
        SYSTEM_DESC,
        JSON.stringify(
          {
            域名: row.item_key,
            名称: card.name,
            品类: card.segmentLabel,
            标签: card.featureTags,
            分类: card.categories,
            定价: card.pricing ?? card.pricingModel,
            已有解读: card.aiInsight?.intro ? String(card.aiInsight.intro).slice(0, 400) : null,
            站点: card.siteAudit ? { 字数: card.siteAudit.wordCount, 页数: card.siteAudit.pageCount } : null,
          },
          null,
          1,
        ),
        3000,
      );
      const zh = String(out.description ?? "").trim();
      const problem = zh ? descProblem(card, zh) : "模型没给简介";
      if (problem) {
        console.warn(`[repair] ${row.item_key} 简介不合格（${problem}），跳过`);
        continue;
      }
      if (write) card.description = zh;
      console.log(`[repair] 新简介（${[...zh].length} 字）：${zh}`);
    }

    if (insightIssue) {
      const out = await chatJSON<Record<string, any>>(SYSTEM_INSIGHT, insightDigest(card), 6000);
      const problem = insightDraftProblem(out);
      if (problem) {
        console.warn(`[repair] ${row.item_key} 叙事仍不合格（${problem}），跳过`);
        continue;
      }
      if (write) {
        card.aiInsight = {
          ...out,
          audiences: out.audiences.map((x: any) => String(x).trim()),
          hooks: out.hooks.map((h: any) => ({ title: String(h.title).trim(), desc: String(h.desc).trim() })),
          // 时间戳必须走完整 ISO：历史上这里只写到月份，前端按日期解析，月初在东八区显示成 11-01 08:00
          analyzedAt: new Date().toISOString(),
        };
      }
      console.log(`[repair] 新叙事：${out.question}`);
      console.log(`  intro：${String(out.intro).slice(0, 70)}…`);
      console.log(`  hooks：${out.hooks.map((h: any) => h.title).join(" / ")}`);
    }

    if (!write) continue;

    await client.query("UPDATE board_listed SET card=? WHERE board='tools' AND version=? AND item_key=?", [
      JSON.stringify(card),
      ver,
      row.item_key,
    ]);
    const poolRaw = pool.get(row.item_key);
    if (poolRaw) {
      const poolCard = JSON.parse(poolRaw) as Card;
      if (doTraffic && !trafficDecryptProblem(card.trafficDecrypt)) poolCard.trafficDecrypt = card.trafficDecrypt;
      if (doDesc && card.description) poolCard.description = card.description;
      if (doInsight && !aiInsightProblem(card.aiInsight)) poolCard.aiInsight = card.aiInsight;
      await client.query("UPDATE board_items SET card=?, updated_at=? WHERE board='tools' AND item_key=?", [
        JSON.stringify(poolCard),
        Date.now(),
        row.item_key,
      ]);
      console.log("[repair] 候选池同步更新");
    }
    touched++;
  }

  console.log(`\n[repair] ${write ? `已写入 ${touched} 条` : "dry-run 结束（加 --write 落库）"}`);
}

void main();
