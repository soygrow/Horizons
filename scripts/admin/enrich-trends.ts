import "../fetch/config"; // 副作用导入：加载 .env.local
import type { AITrend } from "@horizons/shared";
import { auditTrendFields, hasEnoughTrendData, rowOverall, toRankRow } from "@horizons/shared";
import { collectEvidence } from "../fetch/trends/discovery";
import { enrichKeyword } from "../fetch/trends/enrich";
import { fetchRelatedQueriesOnly } from "../fetch/trends/sources/google-trends";
import {
  buildEnrichedTrend,
  loadDataset,
  loadStaging,
  saveStaging,
  syncStagingToD1,
} from "../fetch/trends/store";
import { arg, hasFlag, msgOf, parseSlugs } from "./cli";

/**
 * 阶段二：只给人工挑中的候选词补内容。
 *
 * 用法：
 *   pnpm trends:enrich                          # 所有未富化的词
 *   pnpm trends:enrich --slugs=a,b,c            # 只富化指定 slug（在榜词刷新也走这里）
 *   pnpm trends:enrich --slugs=a --force        # 未指定 slugs 时连已富化的也重刷
 *   pnpm trends:enrich --dry                    # 只打印不写盘、不联网、不调 LLM
 *
 * 省钱要点：
 * - 证据取自采集时暂存的 pendingEvidence，不重新联网；
 *   只有暂存缺失（老候选池）才补一次 HN/GitHub，这两处免费但慢。
 * - 相关查询优先用词条里已存的（批量采集拿不到，发布前富化时补过），
 *   不足 3 条才去 Google 补，每次 2 个请求。
 * - 数据点不足 14 的词直接跳过：趋势分本就不可信，富化纯属浪费。
 */

/**
 * 逐词门禁只认这几项：模型这一轮没写出来，内容就确实比旧版差。
 *
 * 不含 editorNote（榜单词本来就没有准入批注）、也不含趋势曲线与趋势分解
 * （数据不足的词在进循环前已按 hasEnoughTrendData 筛掉）。
 */
const CORE_FIELDS = new Set(["why", "opportunities", "actions", "evidence", "intentSummary", "intents"]);

/** 坏词率超过这个比例就整批不发布：个别失败可接受，大面积失败说明上游不正常 */
const MAX_BAD_RATE = 0.05;

async function main(): Promise<void> {
  const dry = hasFlag("--dry");
  const force = hasFlag("--force");
  /**
   * --refresh-queries：强制重新抓相关查询。
   *
   * 长尾词的演变以季度计，日常复用词条里已存的就够；留这个开关给定期维护，
   * 而不是让每轮重写都打一遍 Google。
   */
  const refreshQueries = hasFlag("--refresh-queries");
  const jobId = arg("--job-id") ?? "-";
  /**
   * --stale-days N：不碰候选池，直接从线上榜单挑「文案该重写」的词。
   *
   * 指标每周刷新三次而文案按同一节奏重写，正文里写死的涨跌幅迟早和页面上的实时数字打架。
   * `N=0` 等于全量：截止时间取「此刻」，所有 `contentUpdatedAt` 都早于它；
   * `N=90` 则只挑三个月没重写过的。
   *
   * 结果写进候选池并附 previousSnapshot（上一版文案），供后台对比与回滚。
   * 全量批次由 rewrite-trends.yml 跑完直接发布，逐词门禁与整批坏词率
   * 在下面把关；人工触发时仍可只走候选池、审核后再发。
   */
  const staleArg = arg("--stale-days");
  const staleDays = staleArg === undefined ? null : Math.max(0, Number(staleArg) || 0);
  /**
   * `--limit all` = 全量。
   *
   * 文案重写要么整批替换、要么不动：只改几十个会让榜单长期停在
   * 「一部分新口径、一部分旧口径」的割裂状态，读者看到的是两套文风。
   */
  const limitArg = arg("--limit");
  const limit = limitArg === "all" ? Number.MAX_SAFE_INTEGER : Math.max(1, Number(limitArg ?? 50));
  /** 并发路数：flash 单词 5–10 秒，串行 367 个要一个多小时，4 路压到 20–30 分钟 */
  const concurrency = Math.max(1, Math.min(8, Number(arg("--concurrency") ?? 4)));
  const staging = loadStaging();

  if (staging.items.length === 0 && staleDays === null) {
    console.log("[enrich] 候选池为空，无需富化");
    return;
  }

  const wanted = parseSlugs();
  let picked: AITrend[];
  if (staleDays !== null) {
    const cutoff = new Date(Date.now() - staleDays * 86400000).toISOString();
    // 缺字段的存量排最前：连「哪版口径写的」都不知道，拖越久越难追
    const candidates = loadDataset()
      .keywords.filter((t) => !t.variantOf)
      .filter((t) => !t.contentUpdatedAt || t.contentUpdatedAt < cutoff)
      .sort((a, b) => String(a.contentUpdatedAt ?? "").localeCompare(String(b.contentUpdatedAt ?? "")));
    picked = candidates.slice(0, limit);
    console.log(
      `[enrich] 旧文案重写：符合条件 ${candidates.length} 个，本次处理 ${picked.length} 个（阈值 ${staleDays} 天，单次上限 ${limit}）`,
    );
    if (picked.length === 0) return;
  } else {
    picked = staging.items.filter((t) => {
      // 后台显式勾选的词一律执行：在榜词刷新内容时它没有 enrichStatus
      if (wanted.size > 0) return wanted.has(t.slug);
      // 否则只补未富化的；--force 才重刷已有内容的词
      return force || Boolean(t.enrichStatus);
    });
    /*
     * 候选池模式的限流：只在**显式**传了 --limit 时生效。
     *
     * 后台手动富化（不传）保持原行为，一次跑完所有未富化词——人点一下就是要它跑完；
     * 每日自动链路传 20，把每天固定的 LLM 花费钉死，池子积压也不会某天突然炸账单。
     * 截断前按排位口径排序：数据充足、综合分高的先富化，积压时先上最值钱的。
     */
    if (wanted.size === 0 && limitArg !== undefined && picked.length > limit) {
      picked = [...picked]
        .sort((a, b) => {
          const ra = toRankRow(a);
          const rb = toRankRow(b);
          const sa = ra.enough ? rowOverall(ra) : -1;
          const sb = rb.enough ? rowOverall(rb) : -1;
          return sb - sa || rb.trend - ra.trend || ra.slug.localeCompare(rb.slug);
        })
        .slice(0, limit);
      console.log(`[enrich] 本轮限流：按排位取前 ${limit} 个候选（其余留池下一轮）`);
    }
  }

  const skipped: { keyword: string; reason: string }[] = [];
  const targets: AITrend[] = [];
  for (const t of picked) {
    if (!hasEnoughTrendData(t)) {
      skipped.push({ keyword: t.keyword, reason: `数据点 ${t.series?.values?.length ?? 0} < 14` });
      continue;
    }
    targets.push(t);
  }

  console.log(
    `[enrich] job=${jobId} ${staleDays !== null ? `来源 榜单旧文案（阈值 ${staleDays} 天）` : `候选 ${staging.items.length} 个`}，待富化 ${targets.length} 个，跳过 ${skipped.length} 个${dry ? "（dry-run）" : ""}`,
  );
  for (const s of skipped) console.warn(`  · 跳过 ${s.keyword}：${s.reason}`);

  if (targets.length === 0) {
    console.log("[enrich] 没有需要富化的词");
    return;
  }

  const next = [...staging.items];
  const failed: { keyword: string; error: string }[] = [];
  const rejected: { keyword: string; reason: string }[] = [];
  let ok = 0;

  /*
   * 并发跑而不是串行。
   *
   * 全量 367 个词串行要一个多小时，任何一次网络抖动都把后面全部顶住；
   * JS 是单线程，`next[idx] = trend` 与 `cursor++` 之间没有 await，
   * 多个 worker 各自写自己的下标，不会互相踩。
   */
  const runOne = async (item: AITrend, seq: number): Promise<void> => {
    const label = `[${seq}/${targets.length}] ${item.keyword}`;
    const cached = staging.pendingEvidence?.[item.slug];
    if (dry) {
      const hasEvidence = Boolean(cached);
      // dry-run 也把长尾情况报出来：够用就不会再打 Google，能事先估算这一轮要发多少请求
      const queries = cached?.relatedQueries?.length ? cached.relatedQueries : (item.relatedQueries ?? []);
      const queryNote = queries.length >= 3 && !refreshQueries ? `长尾 ${queries.length} 条复用` : "长尾需补拉";
      console.log(`${label} 跳过（dry-run，证据${hasEvidence ? "已暂存" : "需补拉"}，${queryNote}）`);
      return;
    }

    try {
      // 证据优先用采集时暂存的：那一轮已经付过联网时间，这里不再重拉
      const evidence = cached?.evidence ?? (await collectEvidence(item.keyword));

      /*
       * 相关查询优先用已有的：全量重写取的是榜单词，没有 pendingEvidence，
       * 按旧逻辑每个词都会去 Google 补一次（explore + relatedsearches 两次请求），
       * 367 个词就是 734 次，和凌晨指标刷新叠在同一条出口上，429 能把半小时拖成几小时。
       * 榜单词条平均已存 8 条真实长尾，直接喂给模型，出稿反而更准。
       */
      let relatedQueries = cached?.relatedQueries?.length
        ? cached.relatedQueries
        : refreshQueries
          ? []
          : (item.relatedQueries ?? []);
      if (relatedQueries.length < 3) {
        const fresh = await fetchRelatedQueriesOnly(item.keyword, item.region);
        if (fresh.length > 0) relatedQueries = [...new Set([...relatedQueries, ...fresh])];
      }

      const enrich = await enrichKeyword({
        keyword: item.keyword,
        series: item.series,
        relatedQueries,
        evidence,
        sources: item.sources,
        ...(item.editorNote
          ? {
              editor: {
                audience: item.editorNote.audience,
                ideaAngle: item.editorNote.entryAngle,
                reason: item.editorNote.whyAccepted,
              },
            }
          : {}),
      });

      const trend = buildEnrichedTrend(
        {
          keyword: item.keyword,
          series: item.series,
          trendParts: item.trendParts,
          status: item.status,
          confidence: item.confidence,
          sources: item.sources,
          ...(item.editorNote ? { editorNote: item.editorNote } : {}),
          region: item.region,
          now: new Date(),
        },
        enrich,
        item,
      );

      /*
       * 逐词门禁：模型偶尔会整段漏写（机会点空、why 缺失），
       * 这种「调用成功但内容更差」的稿子 enrichStatus 识别不出来，只能靠体检拦。
       * 拦下来的词保留旧版、等下一轮再试，不阻塞其他词。
       */
      const core = auditTrendFields(trend).filter(
        (i) => i.level === "empty" && i.fields.some((f) => CORE_FIELDS.has(f)),
      );
      if (core.length > 0) {
        rejected.push({
          keyword: item.keyword,
          reason: core.map((i) => `${i.block}：${i.detail}`).join("；"),
        });
        console.log(`${label} 拒绝（${core[0].block}：${core[0].detail}），保留旧版`);
        return;
      }

      const idx = next.findIndex((t) => t.slug === item.slug);
      if (idx >= 0) next[idx] = trend;
      else next.push(trend);
      // 富化成功后证据已无用（再刷时重拉一次即可），别让候选池无限膨胀
      if (staging.pendingEvidence) delete staging.pendingEvidence[item.slug];

      ok++;
      console.log(
        `${label} ok（相关查询 ${relatedQueries.length} / 证据 ${enrich.evidence.length} / 机会 ${enrich.opportunities.length} / 行动 ${enrich.actions.length}）`,
      );
    } catch (e) {
      const msg = msgOf(e);
      failed.push({ keyword: item.keyword, error: msg });
      const idx = next.findIndex((t) => t.slug === item.slug);
      // 失败留痕：后台能看到「这个词点了富化但没成功」，可以重试
      if (idx >= 0) next[idx] = { ...item, enrichStatus: "failed" };
      console.log(`${label} 失败：${msg.slice(0, 100)}`);
    }
  };

  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
      for (;;) {
        const seq = cursor++;
        const item = targets[seq];
        if (!item) return;
        await runOne(item, seq + 1);
      }
    }),
  );

  if (!dry) {
    const { pendingEvidence, ...rest } = staging;
    const nextStaging = saveStaging({
      ...rest,
      updatedAt: new Date().toISOString(),
      items: next,
      ...(pendingEvidence && Object.keys(pendingEvidence).length > 0
        ? { pendingEvidence }
        : {}),
    });
    await syncStagingToD1(nextStaging);
  }

  console.log(
    `[enrich] 完成：成功 ${ok}，拒绝 ${rejected.length}，失败 ${failed.length}，跳过 ${skipped.length}${dry ? "（dry-run 未写入）" : ""}`,
  );
  for (const r of rejected) console.warn(`  - ${r.keyword}：${r.reason.slice(0, 120)}`);
  for (const f of failed) console.warn(`  × ${f.keyword}：${f.error.slice(0, 120)}`);

  /*
   * 整批门禁：个别词失败可以接受（保留旧版即可），
   * 但坏掉的比例过高说明模型或上游这一轮不正常，整批都不该上线。
   * 退出码非 0 会让 workflow 停在这里，后面的发布步骤不会执行——
   * 全量重写要么整批换、要么一个字不动，不留半新半旧。
   */
  const badRate = (failed.length + rejected.length) / targets.length;
  if (!dry && badRate > MAX_BAD_RATE) {
    console.error(
      `[enrich] 坏词率 ${(badRate * 100).toFixed(1)}% 超过 ${MAX_BAD_RATE * 100}%，本轮放弃发布`,
    );
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error("[enrich] 运行失败：", e);
  process.exit(1);
});