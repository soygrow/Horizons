import { execSync } from "node:child_process";
import { resolve } from "node:path";
import { loadRecentIssues, type RecentIssue } from "../../admin/digest-issues";
import { analyzeEvent, digestSourceOf, hasSubstance, isStubHeadline, type BoardInfo } from "./analyze";
import { clusterEvents } from "./cluster";
import { composeBrief } from "./compose";
import { dedupeFinal } from "./dedupe-final";
import { todayInTimezone } from "./config";
import { mergeEvents } from "./events";
import { buildPick } from "./pick";
import { allocate, isBusiness, scoreEvent, type Allocation, type Scored } from "./score";
import { fetchBodies } from "./sources/body";
import { loadRawDigest, loadStarState, saveDigest, starBoardInfo } from "./store";
import type { Digest, DigestItem, ItemTier, ModuleKey, RawItem, StarState } from "./types";

/**
 * 成稿入口：读 raw/<date>.json → 事件合并 → 评分 → 模块分配 → LLM 深度分析 → 写 <date>.json
 *   pnpm digest:daily                 # 处理今天
 *   pnpm digest:daily --date=2026-10-30
 *   pnpm digest:daily --dry           # 只打印分配，不写文件、不调 LLM
 *   pnpm digest:daily --review        # 额外列出未采用里分数最高的 20 条，用于复盘漏报
 *
 * 成稿的核心从「模板拼两句」升级为「每条事件调 DeepSeek 生成六块深度分析」，
 * 见 analyze.ts。没有 API key 或调用失败时自动降级为模板口径，不会空榜。
 */

const MODULE_NAME: Record<ModuleKey, string> = {
  headline: "今日头条",
  model: "模型与论文",
  github: "GitHub 飙升榜",
  money: "资本动向",
  monetize: "一人生意",
  pick: "今日推荐",
  // 历史栏目：旧期 payload 里仍有这两个 key，重建旧期时日志要认得
  tools: "开源速递（旧）",
  action: "立即行动（旧）",
};

const tierOf = (key: ModuleKey): ItemTier => (key === "headline" ? "headline" : "brief");

function argValue(name: string): string | undefined {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : undefined;
}

/**
 * 这个仓库在往期采样里的痕迹，决定标题尾巴写什么。
 *
 * 12-12 实测：Orca、dsh-Go 在 12-10 就在榜上（17.1 万 / 4.3 万），今天再上榜
 * 仍写「新进榜」—— 那个词原本只是「没拿到昨日基线」的兜底，被读者读成
 * 「此前没见过」。采样历史每天都记，比日报更全（日报每期只收录 5 个仓库）。
 */
function boardOf(state: StarState, repo: string, at: string): BoardInfo | null {
  if (!repo) return null;
  const info = starBoardInfo(state[repo], at);
  return info ? { lastDate: info.lastDate, lastStars: info.lastStars, streakDays: info.streakDays } : null;
}

/** 往期已发布条目的摘要行，交给成稿终审判「这条是不是旧闻重发」 */
function recentLinesOf(history: RecentIssue[]): Array<{ date: string; lines: string[] }> {
  const label: Record<string, string> = {
    headline: "头条",
    model: "模型",
    github: "仓库",
    money: "资本",
    monetize: "一人生意",
    pick: "今日推荐",
  };
  return history.map((iss) => ({
    date: iss.date,
    lines: iss.items
      .slice(0, 24)
      .map((i) => `${label[i.module] ?? i.module}｜${(i.headline || i.title).slice(0, 60)}`),
  }));
}

/** 未采用的原因：先给结构性否决，再给分数与配额，避免把「配额满」误读成「不重要」 */
function dropReason(s: Scored): string {
  if (!s.onTopic) return "超出受众范围（AI / 技术 / 独立开发 / 科技产业）";
  if (s.evidence === "rumor") return "未证实（未达高热度或未验证配额已满）";
  if (s.ev.items[0].repeat) return "旧闻，此前已出现过";
  if (s.score < 45) return `分数 ${s.score} < 45`;
  return "分数够但模块配额已满 / 类别未命中";
}

/** 复盘用：列出未采用里分数最高的一批，核对是否漏报 */
function printDropped(scored: Scored[], allocation: Allocation, top: number): void {
  const used = new Set<string>();
  for (const m of allocation.modules) for (const s of m.items) used.add(s.ev.id);

  const unused = scored
    .filter((s) => !used.has(s.ev.id))
    .sort((a, b) => b.score - a.score)
    .slice(0, top);

  console.log(`\n未采用中最高的 ${unused.length} 条（复盘漏报，按分数降序）：`);
  unused.forEach((s, i) => {
    const primary = s.ev.items[0];
    console.log(
      `${String(i + 1).padStart(2)}. ${String(s.score).padStart(3)} 分 · ${primary.source.padEnd(10)} · ${s.category.padEnd(14)} · ${dropReason(s)}`,
    );
    console.log(`    ${primary.title.slice(0, 90)}`);
    console.log(`    ${primary.url}`);
  });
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
  // 工具站流量（今日推荐）：月访问与环比，页面上要显示
  if (sig.visits !== undefined) out.visits = sig.visits;
  if (sig.mom !== undefined) out.mom = sig.mom;
  return out;
}

async function main(): Promise<void> {
  const date = argValue("--date") ?? todayInTimezone();
  const dry = process.argv.includes("--dry");

  const raw = loadRawDigest(date);
  if (!raw) {
    console.error(`找不到 content/digest/raw/${date}.json，先运行 pnpm fetch:daily`);
    process.exit(1);
  }

  // 两道合并：先按词面（链接 / 标题相似，events.ts），再过一道语义聚类。
  // 同一事件的多篇报道经常是「官方英文 + 媒体改写 + 中文转述」，词面几乎无交集，
  // 只有语义能判 —— 12-10 的「OpenAI 暴力干预」三条、「Gemini Minis」四条
  // 都是这样漏掉的。语义聚类失败会原样返回，不影响成稿。
  const eventBuckets = mergeEvents(raw.items, date);
  const events = await clusterEvents(eventBuckets, date);
  // 以「采集完成时刻」作为评分基准，保证 dry-run / 补采旧期时的新鲜度不因
  // 运行日（Date.now）漂移 —— 否则三天后重跑，昨天的新闻 novelty 全掉成 3 分。
  //
  // 注意：不能用 Date.now() 作 reduce 初值 —— Math.max(今天, 采集时刻) 在回放
  // 历史日期时永远等于今天，采集时刻就被吞掉了。必须从 0 起算，找不到有效时间
  // 才退回 Date.now()。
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
  // 时效闸门同样以采集时刻为准：重出旧期时，否则头条池会被整池判成「超过 24h」
  const allocation = allocate(scored, { now });

  console.log(`\n成稿 ${date}｜原始 ${raw.items.length} 条 → 事件 ${events.length} 个`);
  const borderline = events.filter((e) => e.mergedByTitle);
  console.log(
    `合并：按链接 ${events.length - borderline.length} 组，按标题相似 ${borderline.length} 组（需人工复核）`,
  );

  let total = 0;
  for (const m of allocation.modules) {
    total += m.items.length;
    console.log(`\n${MODULE_NAME[m.key]}（${m.items.length}）`);
    for (const s of m.items) {
      const flag =
        s.evidence === "verified" ? "验" :
        s.evidence === "corroborated" ? "互" :
        s.evidence === "reported" ? "转" : "闻";
      const src = s.ev.items[0].source.padEnd(10);
      const signal = isBusiness(s) ? "商业" : "";
      console.log(
        `  [${flag}] ${String(s.score).padStart(3)} 分 · 热度 ${s.heat} · ${src} ${s.ev.items[0].title.slice(0, 54)} ${signal}`,
      );
    }
  }

  console.log(
    `\n采用 ${total} 条，未采用 ${allocation.dropped} 条（分数不足 / 今日重复 / 超出受众范围 ${allocation.offTopic} 条）`,
  );
  if (process.argv.includes("--review")) {
    const n = Number(argValue("--review") ?? 20) || 20;
    printDropped(scored, allocation, n);
  }
  if (borderline.length > 0) {
    console.log("\n待人工复核的标题合并：");
    for (const e of borderline) {
      console.log(`  - ${e.items.map((i) => `[${i.source}] ${i.title}`).join("  ≈  ")}`);
    }
  }
  if (allocation.retrospective.length > 0) {
    console.log(
      `\n头条挡下的回顾稿 ${allocation.retrospective.length} 条（今天发的、讲的是一周/一月前的事）：`,
    );
    for (const s of allocation.retrospective) {
      console.log(`  - ${s.ev.items[0].title.slice(0, 70)}`);
    }
  }

  // 正文抓取：只抓入选的 RSS 条目（github 用 description、HN 是讨论页不抓），
  // 抓不到静默降级，成稿退回 feed 摘要；--dry 不联网。
  const targets = allocation.modules.flatMap((m) =>
    m.items
      .filter((s) => s.ev.items[0].source === "rss")
      .map((s) => ({ id: s.ev.id, url: s.ev.items[0].url })),
  );
  const bodies = dry ? undefined : await fetchBodies(targets);
  if (bodies && targets.length > 0) {
    const fetched = [...bodies.values()].filter((b) => b.status === "ok").length;
    console.log(`\n正文抓取：${fetched}/${targets.length} 条成功（失败静默降级）`);
  }

  // 「相关信息」候选池：当天其它高分的非传闻事件，供 LLM 挑选同类/竞品/生态关联
  const peers = scored
    .filter((s) => s.onTopic && s.evidence !== "rumor")
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
    .map((s) => {
      const p = s.ev.items[0];
      return { id: s.ev.id, peer: { title: p.title, url: p.url, label: digestSourceOf(p).label } };
    });

  if (dry) {
    console.log("\n[dry] 未写文件、未调 LLM。");
    return;
  }

  // 逐条深度分析：串行调用，避免短时间内打爆 DeepSeek 限流。
  const modules: Array<{ key: ModuleKey; items: DigestItem[] }> = [];
  // 往期已发布条目，交给成稿终审拦「换个媒体重写一遍」的旧闻
  const history = await loadRecentIssues({ before: date, days: 5 });
  if (history.length > 0) {
    console.log(`\n往期参考：${history.map((h) => `${h.date.slice(5)}(${h.items.length})`).join(" ")}`);
  }
  const starState = loadStarState();
  const nowIso = new Date().toISOString();
  for (const m of allocation.modules) {
    const items: DigestItem[] = [];
    for (const s of m.items) {
      const primary = s.ev.items[0];
      const content = bodies?.get(s.ev.id)?.status === "ok" ? bodies!.get(s.ev.id)!.text : null;
      const analysis = await analyzeEvent({
        event: s.ev,
        category: s.category,
        tier: tierOf(m.key),
        module: m.key,
        content,
        peers: peers.filter((p) => p.id !== s.ev.id).map((p) => p.peer),
        board: m.key === "github" ? boardOf(starState, primary.sourceItemId, nowIso) : null,
      });
      items.push({
        id: s.ev.id,
        status: "drafted",
        evidence: s.evidence,
        tier: tierOf(m.key),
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
      });
      console.log(`  ✓ ${m.key}/${s.ev.id}：${analysis.headline.slice(0, 48)}`);
    }
    /**
     * 成稿体检（最后一道）：analyze 已经在生成时拦过一次，这里防的是「降级稿兜不住」
     * 与其它路径写进来的残稿 —— 标题只有两三个字（「韩国」）、正文空壳的，一律不进栏目。
     *
     * 摆在终审之前：一条读不懂的稿子如果先过了查重，还会把它占的席位挤掉一条正常的，
     * 白搭一次判断。
     */
    for (const item of [...items]) {
      const why = typeof item.why === "string" ? null : (item.why ?? null);
      const broken =
        isStubHeadline(item.headline) ||
        !why ||
        !hasSubstance(item.detail, why);
      if (broken) {
        console.warn(
          `  ✗ ${m.key}/${item.id}：成稿不完整（标题「${item.headline.slice(0, 20)}」），移出栏目`,
        );
        items.splice(items.indexOf(item), 1);
      }
    }
    // 「模型与论文」的硬门槛：成稿必须读得到可核对的指标（参数量 / 跑分 /
    // 上下文 / 价格）。池子已按原文数字筛过一遍，但改写时仍可能把数字丢掉 ——
    // 这里补最后一道：没有 keyData 的条目不进栏目，宁可少一条，
    // 也不给读者一句无法验证的厂商宣传语。
    if (m.key === "model") {
      for (const item of [...items]) {
        if (item.detail.keyData.length === 0) {
          console.warn(`  ✗ model/${item.id}：成稿未给出关键数据，移出栏目`);
          items.splice(items.indexOf(item), 1);
        }
      }
    }
    // 全被剔除就整栏不发：「模型与论文」宁可缺席，也不拿一条没有数字的稿子凑数
    if (items.length === 0 && m.key !== "headline") {
      console.log(`  ✗ ${m.key}：今日无合格条目，栏目隐藏`);
      continue;
    }
    modules.push({ key: m.key, items });
  }

  // 今日推荐：取自工具榜（成品工具站），不进事件池竞争，固定第 5 位。
  // 没有合格候选就整栏不发 —— 拿大厂产品或目录站凑数比空着更糟。
  const pick = await buildPick({ date });
  if (pick.item) {
    modules.push({ key: "pick", items: [pick.item] });
    console.log(`  ✓ pick：${pick.note}`);
  } else {
    console.log(`  ✗ pick：${pick.note}`);
  }

  // 成稿终审：这一栏里有没有同一件事写了两遍。事件层已经并过一轮，
// 但原始标题跨语言/措辞各异，总会漏几条；到成稿阶段标题已是统一的中文写法，
// 让模型按「读者会不会觉得重复」再判一次，比在原始数据上抠判据准。
  const deduped = await dedupeFinal(modules, { recent: recentLinesOf(history) });
  // 终审把某栏删空时整栏不发：站点侧 publishedDigest 也按这条口径过滤
  for (const m of deduped) {
    if (m.items.length === 0) console.log(`  ✗ ${m.key}：终审后无条目，栏目隐藏`);
  }
  const finalized = deduped.filter((m) => m.items.length > 0);
  const published = finalized.reduce((n, m) => n + m.items.length, 0);
  const verified = finalized.reduce(
    (n, m) => n + m.items.filter((i) => i.evidence !== "rumor").length,
    0,
  );
  const digest: Digest = {
    date,
    generatedAt: new Date().toISOString(),
    stats: {
      candidates: raw.items.length,
      merged: events.length,
      verified,
      published,
    },
    brief: composeBrief(finalized),
    modules: finalized,
    sourceHealth: raw.sources,
  };

  // 发布前闸门：不通过不拦截，但要打印出来，人工确认后才能上线
  const warnings: string[] = [];
  const ids = new Set<string>();
  for (const m of digest.modules) {
    for (const item of m.items) {
      if (ids.has(item.id)) warnings.push(`重复事件：${item.id} 出现在多个模块`);
      ids.add(item.id);
      if (!item.sources.some((s) => s.url.startsWith("http"))) {
        warnings.push(`缺可访问链接：${item.headline.slice(0, 40)}`);
      }
      if (item.evidence === "rumor") {
        warnings.push(`未验证内容（页面已标注）：${item.headline.slice(0, 40)}`);
      } else if (item.evidence === "reported") {
        warnings.push(`单一来源转述（页面已标注）：${item.headline.slice(0, 40)}`);
      }
    }
  }
  for (const s of allocation.shortfall) {
    warnings.push(`${MODULE_NAME[s.key]}只凑到 ${s.got}/${s.want} 条，当天信号不足`);
  }
  if (total < 10) warnings.push(`本期仅 ${total} 条，低于 10 条下限（不凑数，照实发）`);
  console.log(
    warnings.length === 0
      ? `\n闸门：全部通过（${published} 条，无重复、链接齐全，风险条目均已标注）`
      : `\n闸门：${warnings.length} 条提示\n  - ${warnings.join("\n  - ")}`,
  );

  const file = saveDigest(digest);
  console.log(`\n写入：${file}`);
  if (digest.brief) {
    console.log(`\n本期总结：${digest.brief.lead}`);
    for (const p of digest.brief.points) console.log(`  · ${p}`);
  }

  /*
   * 同步 D1 只落库、不发榜。
   * 后台的流程是「生成 → 预览 → 发布」：生成阶段只写 digest_issues，
   * 预览期手改的文案在 payload 里，发布时不再重新成稿。
   */
  try {
    execSync(`pnpm tsx scripts/admin/publish-digest.ts --date ${digest.date} --issues-only`, {
      cwd: resolve(import.meta.dirname, "../../.."),
      stdio: "inherit",
    });
  } catch {
    console.log("\n[警告] D1 同步失败（digest），文件已写入，站点不受影响");
  }
  console.log(
    `统计：候选 ${digest.stats.candidates} · 事件 ${digest.stats.merged} · 已核验 ${digest.stats.verified} · 采用 ${digest.stats.published}\n`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
