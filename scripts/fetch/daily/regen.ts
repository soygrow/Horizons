import { analyzeEvent, digestSourceOf } from "./analyze";
import { composeBrief } from "./compose";
import { todayInTimezone } from "./config";
import { mergeEvents } from "./events";
import {
  allocate,
  isActionable,
  isCapitalEvent,
  isMonetizeCandidate,
  scoreEvent,
  type Scored,
} from "./score";
import { fetchBodies } from "./sources/body";
import { loadRawDigest } from "./store";
import type { Digest, DigestItem, ItemTier, ModuleKey, RawItem } from "./types";
import { createD1Client, d1Configured } from "../../admin/d1-client";
import { saveDigestIssue } from "../../admin/digest-issues";

/**
 * 重新生成一期的部分条目：
 *   --ids  evt_xxx,evt_yyy   重新分析这几条（覆盖原内容，其余条不动）
 *   --count 3                补采 3 条（从 raw 里挑当前一期没有的高分事件，追加进来）
 *
 * 只在后台「情报生成」里用：预览后觉得某条不行 → 废弃或重新生成这条；
 * 条数不够 → 补采 N 条。改动只落 digest_issues（不重新发榜），
 * 发不发榜是「发布本期」那一步的事。
 *
 * 用法：
 *   pnpm tsx scripts/fetch/daily/regen.ts --date 2026-11-27 --ids evt_20261127_01
 *   pnpm tsx scripts/fetch/daily/regen.ts --date 2026-11-27 --count 3
 */

function argValue(name: string): string | undefined {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : undefined;
}

function tierOf(key: ModuleKey): ItemTier {
  return key === "headline" ? "headline" : "brief";
}

/**
 * 补采时给新事件定模块：复用 allocate 的判断口径（简化版）。
 *
 * 顺序与 score.allocate 对齐：仓库先进「GitHub 飙升榜」；有模型/论文特征且
 * 带数字的进「模型与论文」；都不沾的落回 github 栏（补采场景里绝大多数是仓库）——
 * 宁可落到有硬指标的栏目，也不塞进头条冒充今日大事。
 */
function moduleOf(s: Scored): ModuleKey {
  if (isCapitalEvent(s)) return "money";
  // 与 allocate 同一口径：首发榜来源算「一人生意」，不靠标题关键词
  if (isMonetizeCandidate(s)) return "monetize";
  const primary = s.ev.items[0];
  if (primary.source === "github") return "github";
  if (s.category === "open_source" || s.category === "ai_agent" || s.category === "ai_coding") {
    return "github";
  }
  if (s.category === "model_release") return "model";
  if (isActionable(s)) return "action";
  return "github";
}

function signalsOf(primary: RawItem): Record<string, number> {
  const sig = primary.signals;
  const out: Record<string, number> = {};
  if (sig.points !== undefined) out.points = sig.points;
  if (sig.comments !== undefined) out.comments = sig.comments;
  if (sig.stars !== undefined) out.stars = sig.stars;
  if (sig.starDelta !== undefined) out.starDelta = sig.starDelta;
  if (sig.starToday !== undefined) out.starToday = sig.starToday;
  if (sig.starPerDay !== undefined) out.starPerDay = sig.starPerDay;
  if (sig.visits !== undefined) out.visits = sig.visits;
  if (sig.mom !== undefined) out.mom = sig.mom;
  return out;
}

/** 抓正文 + 深度分析，组装成一条新 DigestItem；返回 null 表示这条不该登榜 */
async function analyzeItem(
  s: Scored,
  key: ModuleKey,
  bodies: Map<string, { status: string; text: string | null }>,
  peers: Array<{ title: string; url: string; label: string }>,
): Promise<DigestItem | null> {
  const primary = s.ev.items[0];
  const content = bodies.get(s.ev.id)?.status === "ok" ? bodies.get(s.ev.id)!.text : null;
  const analysis = await analyzeEvent({
    event: s.ev,
    category: s.category,
    tier: tierOf(key),
    module: key,
    content,
    peers: peers.filter((p) => p.url !== primary.url),
  });
  // 重生成走的是「立即行动」时同样要过终审；无可执行动作返回 null 由调用方丢弃
  if (key === "action" && !analysis.actionable) return null;
  return {
    id: s.ev.id,
    status: "drafted",
    evidence: s.evidence,
    tier: tierOf(key),
    headline: analysis.headline,
    title: primary.title,
    detail: analysis.detail,
    related: analysis.related,
    why: analysis.why,
    sources: s.ev.items.map(digestSourceOf),
    images: analysis.images,
    category: s.category,
    score: s.score,
    heat: s.heat,
    firstSeenAt: primary.firstSeenAt,
    signals: signalsOf(primary),
    ...(content ? { content: content.slice(0, 2000) } : {}),
  };
}

async function readFromD1(date: string): Promise<Digest | null> {
  if (!d1Configured()) return null;
  const res = await createD1Client().query<{ payload: string }>(
    "SELECT payload FROM digest_issues WHERE date = ?",
    [date],
  );
  const row = res.results[0];
  if (!row) return null;
  try {
    return JSON.parse(row.payload) as Digest;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const date = argValue("--date") ?? todayInTimezone();
  const ids = (argValue("--ids") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const count = Number(argValue("--count") ?? 0) || 0;
  if (ids.length === 0 && count <= 0) {
    console.error("regen 需要 --ids（逗号分隔的事件 id）或 --count（补采条数）");
    process.exit(1);
  }

  const raw = loadRawDigest(date);
  if (!raw) {
    console.error(`找不到 content/digest/raw/${date}.json，先运行 pnpm fetch:daily`);
    process.exit(1);
  }

  const current = await readFromD1(date);
  const events = mergeEvents(raw.items, date);
  // 见 build.ts：不能用 Date.now() 作 reduce 初值，否则回放历史日期时
  // 采集时刻会被今天吞掉，新鲜度全部归零。
  let now = 0;
  for (const i of raw.items) {
    const t = Date.parse(i.fetchedAt ?? "");
    if (!Number.isNaN(t) && t > now) now = t;
  }
  if (now === 0) now = Date.now();
  const scored: Scored[] = events.map((ev) => {
    const rank = Math.max(...ev.items.map((i) => i.signals.rank ?? 0));
    return scoreEvent(ev, rank, now);
  });

  // 当前一期已有的条目 id（用于「补采」避开重复）
  const currentIds = new Set(
    (current?.modules ?? []).flatMap((m) => m.items).map((i) => i.id),
  );

  // 确定要重新分析的事件
  const targets: Array<{ s: Scored; key: ModuleKey }> = [];
  const byId = new Map(scored.map((s) => [s.ev.id, s]));

  if (ids.length > 0) {
    for (const id of ids) {
      const s = byId.get(id);
      if (!s) {
        console.warn(`[regen] 找不到事件 ${id}，跳过`);
        continue;
      }
      // 保留它原来所在的模块（如果 current 里有）；否则按模块推断
      const prevKey = (current?.modules ?? []).find((m) => m.items.some((i) => i.id === id))?.key;
      targets.push({ s, key: prevKey ?? moduleOf(s) });
    }
  } else {
    // 补采：从高分、非传闻、不在当前一期里的事件里挑
    const fresh = scored
      .filter(
        (s) => s.onTopic && s.evidence !== "rumor" && !s.ev.items[0].repeat && s.score >= 45 && !currentIds.has(s.ev.id),
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, count);
    for (const s of fresh) targets.push({ s, key: moduleOf(s) });
  }

  if (targets.length === 0) {
    console.log("[regen] 没有可重新生成的事件（可能都已在期里，或 raw 里没有更多达标候选）");
    return;
  }

  console.log(`[regen] ${date}：重新分析 ${targets.length} 条`);

  // 抓正文（RSS 目标）+ 深度分析
  const bodyTargets = targets
    .filter((t) => t.s.ev.items[0].source === "rss")
    .map((t) => ({ id: t.s.ev.id, url: t.s.ev.items[0].url }));
  const bodies = await fetchBodies(bodyTargets);

  const peers = scored
    .filter((s) => s.onTopic && s.evidence !== "rumor")
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
    .map((s) => {
      const p = s.ev.items[0];
      return { title: p.title, url: p.url, label: digestSourceOf(p).label };
    });

  const freshItems: DigestItem[] = [];
  for (const t of targets) {
    const item = await analyzeItem(t.s, t.key, bodies, peers);
    if (!item) {
      console.log(`  ✗ ${t.key}/${t.s.ev.id}：无可执行动作，不登榜`);
      continue;
    }
    freshItems.push(item);
    console.log(`  ✓ ${t.key}/${item.id}：${item.headline.slice(0, 48)}`);
  }

  // 合并回 modules：替换同 id 的旧条，追加新条
  const freshById = new Map(freshItems.map((i) => [i.id, i]));
  const modules = (current?.modules ?? []).map((m) => ({
    key: m.key,
    items: m.items.map((i) => freshById.get(i.id) ?? i),
  }));

  // 追加「模块里还没有」的新条
  const knownIds = new Set(modules.flatMap((m) => m.items).map((i) => i.id));
  for (const item of freshItems) {
    if (knownIds.has(item.id)) continue;
    const key = targets.find((t) => t.s.ev.id === item.id)?.key ?? "github";
    let mod = modules.find((m) => m.key === key);
    if (!mod) {
      mod = { key, items: [] };
      modules.push(mod);
    }
    mod.items.push(item);
    knownIds.add(item.id);
  }

  // 各模块内按分数降序，头条在最前
  // 不含 pick：它由 build 单独插到第 5 位（见 pick.ts），放进排序表会被挪到末尾
const ORDER: ModuleKey[] = ["headline", "model", "github", "money", "monetize", "tools", "action"];
  modules.sort((a, b) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key));
  for (const m of modules) m.items.sort((a, b) => b.score - a.score);

  const digest: Digest = {
    date,
    generatedAt: new Date().toISOString(),
    stats: current?.stats ?? { candidates: raw.items.length, merged: events.length, verified: 0, published: 0 },
    brief: composeBrief(modules),
    modules: modules.filter((m) => m.items.length > 0),
    sourceHealth: current?.sourceHealth ?? raw.sources,
  };

  const ok = await saveDigestIssue(digest);
  console.log(
    ok
      ? `[regen] 已写回 digest_issues（${date}，共 ${digest.modules.reduce((n, m) => n + m.items.length, 0)} 条）`
      : `[regen] 写回 digest_issues 失败：页面仍是旧内容`,
  );
  // 重生成的全部价值就在这次写入：没写进去还报成功，等于让人以为页面已经变了
  if (!ok) process.exitCode = 1;
  if (digest.brief) {
    console.log(`本期总结：${digest.brief.lead}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
