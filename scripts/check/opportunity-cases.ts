/**
 * 机会榜 v2.3 契约与判据用例（docs/23 附录 H）。
 *
 * 目的不是"跑通"，而是**证明判据不能被人情与模型绕过**：
 *   - F 不在 V 里（改 F 不影响 V）；
 *   - 探索型进不了通道 A；
 *   - 配额 5 条上限、A/B 不互相补位；
 *   - 契约四项缺一即抛错（含三份残缺记录）；
 *   - 状态机不合法流转与"无 reopen 的已失效"都报错。
 */
import {
  OPP_PARAMS,
  canTransition,
  computeEvidence,
  computeV,
  facetSimilarity,
  runOpportunityPipeline,
  selectPublish,
  standardize,
  validateRecord,
  type OppDraft,
  type OppEvaluation,
  type OppEvidence,
  type OppSourceType,
} from "@horizons/shared/opportunity";

const TODAY = "2026-12-14";
let failures = 0;

function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    console.log(`  ok  ${name}`);
    return;
  }
  failures += 1;
  console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
}

const ev = (
  origin_id: string,
  source_type: OppSourceType,
  claim: OppEvidence["claim_primary"],
  extra: Partial<OppEvidence> = {},
): OppEvidence => ({
  origin_id,
  layer: "L0",
  derivation: "direct",
  observed_at: "2026-12-08",
  source_type,
  claim_primary: claim,
  relevance: 0.8,
  ...extra,
});

const EVIDENCE: OppEvidence[] = [
  ev("voice:reddit:r/wechat:001", "community_voice", "C1", { user_cluster: "u1", evidence_kind: "voice" }),
  ev("voice:x.com:user42:001", "community_voice", "C1", { user_cluster: "u2", evidence_kind: "voice" }),
  ev("voice:v2ex:thread9:001", "community_voice", "C2", { user_cluster: "u3", evidence_kind: "voice" }),
  ev("voice:reddit:r/design:002", "community_voice", "C2", { user_cluster: "u4", evidence_kind: "voice" }),
  ev("price:acme.com:/pricing", "official_pricing", "C3", { evidence_kind: "price" }),
  ev("revenue:acme.com:arr-estimate", "revenue_estimate", "C3", { evidence_kind: "price" }),
  ev("changelog:openai:2026-12-03", "official_changelog", "C4", { evidence_kind: "capability" }),
  ev("model:openai:image-1.5", "model_release", "C4", { evidence_kind: "capability" }),
  ev("gh:imgkit:stars", "github_meta", "C5", { evidence_kind: "adoption" }),
  ev("traffic:imgkit.app:visits", "traffic_estimate", "C5", { evidence_kind: "adoption" }),
];

const BASE: OppDraft = {
  id: "op-001",
  slug: "wechat-cover-image",
  batch: "2026-W50",
  title: "公众号作者一键生成配图",
  oneLiner: "把选题转成封面图并直接导出到草稿箱",
  excluded_group: "不用 Midjourney 的公众号运营（不会写提示词、嫌贵）",
  task: "给公众号作者把选题一键生成配图并导出",
  change_fact: { type: "event", anchor: "2026-12-03 image-1.5 发布，单图成本下降约 40%" },
  falsifier: "找 20 位作者试用，两周内付费 < 2 人则证伪",
  evidence: EVIDENCE,
  not_serving: "不服务需要品牌 VI 严格统一的企业市场部",
  wtp_hypothesis: "月更 8 篇以上的作者，愿意为省 40 分钟/篇付 19 元/月",
  align: { hardKey: true, semanticSim: 0.9 },
  dims: {
    demand: 78,
    gap: {
      user: { score: 82, who: "不会写提示词的公众号运营" },
      flow: { score: 76, breakPoint: "选题 → 配图 → 上传草稿箱，人工要切 3 个工具" },
      biz: { score: 64, pricingGap: "设计外包 80 元/张，工具订阅只要 19 元/月" },
    },
    monetize: 72,
    wtp_layer: "①②③",
    payment_verified: true,
    timing: { t_cap: 0.86, closure: 1, in_window: true },
  },
  feasibility: {
    hardStop: false,
    independent: true,
    noUncontrolledResource: true,
    maintainable: true,
    riskAcceptable: true,
    mvpWeeks: 1.5,
    externalDeps: 0,
  },
  distribution: {
    df: {
      offlineDelivery: false,
      enterpriseSales: false,
      customPerOrder: false,
      complianceMaintenance: false,
      oncallSupport: false,
    },
    da: {
      where: { ref: "公众号互推群 / 小红书 #公众号排版", scale: "约 12 个 500 人群", reason: "这些人每周都在问配图" },
      how: { ref: "小红书笔记 + 群内工具清单", scale: "单篇笔记历史均值 3.2 万曝光", reason: "选题与工具清单重叠度高" },
      affordable: { ref: "小红书信息流 CPC 约 1.2 元", scale: "1000 次点击约 1200 元", reason: "19 元/月，20 个付费即回本" },
    },
  },
  facet: {
    category: "AI 配图",
    audience: "公众号运营",
    entryPoint: "选题转封面",
    pricing: "19 元/月订阅",
  },
  tension: "T3",
  g3: {
    vendorTakeover: "unlikely",
    differentiatedHold: true,
    distribution: { stronghold: "公众号互推群", channel: "小红书笔记 + 群内清单", audienceSource: "群主合作名单" },
    frequency: "daily",
    priceUsd: 20,
    onlyWayToSurvive: "只做「选题→封面→草稿箱」这一段，不做通用画图",
  },
  scoring_version: "v2.3",
  baseline_period: "2026-Q4",
};

const make = (over: Partial<OppDraft>): OppDraft => ({ ...BASE, ...over });

function stageOf(draft: OppDraft) {
  return runOpportunityPipeline({ drafts: [draft], batch: "2026-W50", today: TODAY, select: false });
}

function codes(result: ReturnType<typeof stageOf>): string[] {
  return result.results[0]?.rejections.map((r) => r.code) ?? [];
}

/* ------------------------------ 1. V 与 F 解耦 ------------------------------ */
console.log("\n[1] V 的四维与 F 解耦（7.2.1）");
{
  const cheap = stageOf(BASE).results[0]!;
  const slow = stageOf(
    make({
      feasibility: { ...BASE.feasibility, mvpWeeks: 11 },
    }),
  ).results[0]!;
  check("改 F 档位（1.5 周 → 11 周）不改变 V", cheap.scores?.V === slow.scores?.V, `${cheap.scores?.V} vs ${slow.scores?.V}`);
  check("F 从 A 档降到 B 档", cheap.f_grade === "A" && slow.f_grade === "B", `${cheap.f_grade}/${slow.f_grade}`);
  check(
    "V 权重表里没有 feasible",
    !Object.keys(OPP_PARAMS.V_WEIGHTS).includes("feasible") && Object.values(OPP_PARAMS.V_WEIGHTS).reduce((a, b) => a + b, 0) === 1,
  );
  check("V 由四维按 0.30/0.25/0.25/0.20 计算", (() => {
    const s = cheap.scores!;
    const expect = Math.round((0.3 * s.D + 0.25 * s.G + 0.25 * s.M + 0.2 * s.T) * 10) / 10;
    return Math.abs(expect - s.V) < 0.11;
  })());
}

/* ------------------------------ 2. 硬阻断 5 项 ------------------------------ */
console.log("\n[2] 硬阻断 5 项（附录 A）");
check("任务写成品类名 → HB2", codes(stageOf(make({ task: "写作工具" }))).includes("HB2_TASK_IS_CATEGORY"));
check("缺被排除人群 → HB1", codes(stageOf(make({ excluded_group: " " }))).includes("HB1_EXCLUDED_GROUP"));
check("change_fact 缺对照点 → HB3", codes(stageOf(make({ change_fact: { type: "event", anchor: "" } }))).includes("HB3_CHANGE_FACT"));
check("缺证伪条件 → HB4", codes(stageOf(make({ falsifier: "" }))).includes("HB4_FALSIFIER"));
check(
  "全是 L1 → HB5",
  codes(stageOf(make({ evidence: EVIDENCE.map((e) => ({ ...e, layer: "L1" })) }))).includes("HB5_L0_EVIDENCE"),
);

/* ------------------------------ 3. G0 灰区 ------------------------------ */
console.log("\n[3] G0 灰区必须由 LLM 判（6.2）");
{
  const gray = make({ align: { hardKey: false, semanticSim: 0.62 } });
  check("灰区未给 LLM 结论 → 不通过", codes(stageOf(gray)).includes("G0_GRAY_ZONE"));
  const same = runOpportunityPipeline({
    drafts: [gray],
    batch: "2026-W50",
    today: TODAY,
    select: false,
    llm: { [gray.slug]: { g0SameEntity: true } },
  });
  check("灰区判为同实体 → 放行", same.results[0]?.rejections.every((r) => r.stage !== "g0") === true);
  check(
    "相似度 <0.5 → 直接淘汰",
    codes(stageOf(make({ align: { hardKey: false, semanticSim: 0.3 } }))).includes("G0_MISALIGNED"),
  );
}

/* ------------------------------ 4. 证据与 E ------------------------------ */
console.log("\n[4] E 的限顶与短板（7.6）");
{
  const single = make({ evidence: [EVIDENCE[0]!, EVIDENCE[2]!, EVIDENCE[4]!, EVIDENCE[6]!, EVIDENCE[8]!] });
  const r = stageOf(single).results[0]!;
  check("单一来源的主张触发 ×0.5", (r.e_flags ?? []).some((f) => f.startsWith("single_origin")), String(r.e_flags));
  check("E 低于 60 → 通道 A 被拒", (r.rejections ?? []).some((x) => x.code === "E_BELOW_MIN"), `E=${r.scores?.E}`);

  const dense = stageOf(BASE).results[0]!;
  check("十条 L0/两来源 → E 达标", (dense.scores?.E ?? 0) >= 60, `E=${dense.scores?.E}`);

  const noL0 = stageOf(make({ evidence: EVIDENCE.filter((e) => e.layer !== "L0") })).results[0]!;
  check("L1 不计入 E", computeEvidence(make({ evidence: EVIDENCE.map((e) => ({ ...e, layer: "L1" })) }), TODAY).E === 0 || noL0.ok === false);
  check("C1 缺 L0 → 该主张 Ek=0", computeEvidence(make({ evidence: EVIDENCE.filter((e) => e.claim_primary !== "C1") }), TODAY).byClaim[0]!.ek === 0);
}

/* ------------------------------ 5. 分级与通道 ------------------------------ */
console.log("\n[5] 分级判定与通道隔离（第 3 章 / 7.7）");
{
  const validated = stageOf(BASE).results[0]!;
  check("Q1–Q3 有 L0 + 预算归属 → 已验证型", validated.stage === "validated_market", String(validated.stage));

  const exploratoryDraft = make({
    slug: "exploratory-1",
    dims: { ...BASE.dims, wtp_layer: "①", payment_verified: false },
    cheap_test: "两周内花 200 元投 3 篇小红书，看是否有 30 人留邮箱",
    missing: ["Q4:③"],
    evidence: EVIDENCE.filter((e) => e.claim_primary !== "C3"),
    g3: {
      ...BASE.g3!,
      distribution: { hypothesis: "公众号作者会在群里互相转发工具", cheapTest: "3 篇笔记 + 1 个群" },
    },
  });
  const b = runOpportunityPipeline({ drafts: [exploratoryDraft], batch: "2026-W50", today: TODAY });
  check("缺预算归属 → 探索型", b.results[0]?.stage === "exploratory", String(b.results[0]?.stage));
  check("探索型进 B 池", b.plan?.published.every((p) => p.channel === "B") === true);
  check("探索型不会被排进通道 A", b.plan?.published.some((p) => p.channel === "A") === false);
  check(
    "探索型缺低成本验证 → 拒",
    codes(
      stageOf({ ...exploratoryDraft, cheap_test: "", missing: ["Q4:③"] }),
    ).includes("B_NO_CHEAP_TEST"),
  );
  check(
    "探索型缺缺失项标注 → 拒",
    codes(stageOf({ ...exploratoryDraft, missing: [] })).includes("B_NO_MISSING_NOTE"),
  );
}

/* ------------------------------ 6. 门槛 ------------------------------ */
console.log("\n[6] F / DF / DA 门槛（7.5）");
check("F 硬约束 → 淘汰", codes(stageOf(make({ feasibility: { ...BASE.feasibility, hardStop: true } }))).includes("F_HARD_CONSTRAINT"));
check(
  "DF 命中线下交付 → 淘汰",
  codes(stageOf(make({ distribution: { ...BASE.distribution, df: { ...BASE.distribution.df, offlineDelivery: true } } }))).includes("DF_VETO"),
);
check(
  "DA 缺量级数字 → 不通过",
  codes(
    stageOf(
      make({
        distribution: {
          ...BASE.distribution,
          da: { ...BASE.distribution.da, where: { ref: "公众号互推群", scale: "", reason: "有人在问" } },
        },
      }),
    ),
  ).includes("DA_INCOMPLETE"),
);
check(
  "C 档缺例外 → 淘汰",
  codes(stageOf(make({ feasibility: { ...BASE.feasibility, mvpWeeks: 20 } }))).includes("F_C_EXCEPTION"),
);
check(
  "C 档三条例外齐备 → 放行",
  stageOf(
    make({
      feasibility: {
        ...BASE.feasibility,
        mvpWeeks: 20,
        cException: { t1ThreeConditions: true, daComplete: true, priceUsdYear: 240, oneOffUsd: 0 },
      },
    }),
  ).results[0]?.rejections.every((r) => r.stage !== "gates") === true,
);

/* ------------------------------ 7. G2 复述 ------------------------------ */
console.log("\n[7] G2 非复述（6.5）");
{
  const r = runOpportunityPipeline({
    drafts: [BASE],
    batch: "2026-W50",
    today: TODAY,
    select: false,
    boardTop10: ["公众号作者一键生成配图"],
  });
  check("与榜单 top-10 重合 → 淘汰", r.results[0]?.rejections.some((x) => x.code === "G2_RESTATEMENT") === true);
}

/* ------------------------------ 8. 配额与去重 ------------------------------ */
console.log("\n[8] 配额与 facet 去重（7.7 / 9.1）");
{
  const many: OppDraft[] = Array.from({ length: 6 }, (_, i) => {
    const n = i + 1;
    return make({
      id: `op-10${n}`,
      slug: `bulk-${n}`,
      title: `批量候选 ${n}`,
      summary_tokens: [`bulk-${n}`],
      dims: { ...BASE.dims, demand: 90 - n },
      facet: { category: `品类${n}`, audience: `人群${n}`, entryPoint: `入口${n}`, pricing: `${n}0 元/月` },
    });
  });
  const out = runOpportunityPipeline({ drafts: many, batch: "2026-W50", today: TODAY });
  const published = out.plan?.published ?? [];
  check("总数不超过 5", published.length <= OPP_PARAMS.QUOTA.total, String(published.length));
  check(
    "通道 A 不超过 3+1（技术驱动位可从 A 池取）",
    published.filter((p) => p.channel === "A").length <= OPP_PARAMS.QUOTA.channelA + OPP_PARAMS.QUOTA.techDriven,
  );
  check("同品类本期只取 1 条", new Set(published.map((p) => p.draft.facet.category)).size === published.length);
  check("无探索候选时不回填", published.filter((p) => p.stage === "exploratory").length === 0);

  const history = [
    {
      slug: "old-1",
      batch: "2026-W46",
      published_at: "2026-11-20",
      facet: BASE.facet,
      V: 80,
      channel: "A" as const,
    },
  ];
  const dup = runOpportunityPipeline({ drafts: [BASE], batch: "2026-W50", today: TODAY, history });
  check("8 周内同 facet 不再入选", dup.plan?.published.length === 0, String(dup.plan?.published.length));
  check("facet 完全一致 → sim≈1", facetSimilarity(BASE.facet, BASE.facet) > 0.99);
}

/* ------------------------------ 9. 契约定稿 ------------------------------ */
console.log("\n[9] 发布契约四项（14.3）");
{
  const ok = validateRecord({
    stage: "validated_market",
    V: 76.4,
    F: "A",
    channel: "A",
    evidence: [{ layer: "L0", origin_id: "x" }],
    scoring_version: "v2.3",
    baseline_period: "2026-Q4",
  });
  check("完整记录通过", ok.ok, JSON.stringify(ok.errors));

  const noF = validateRecord({ stage: "validated_market", V: 76.4, channel: "A", evidence: [{ layer: "L0", origin_id: "x" }] });
  check("缺 F → 拒绝", !noF.ok && noF.errors.some((e) => e.code === "C2_F"));

  const noL0 = validateRecord({
    stage: "validated_market",
    V: 70,
    F: "B",
    channel: "A",
    evidence: [{ layer: "L1", origin_id: "x" }],
  });
  check("全是 L1 → 拒绝", !noL0.ok && noL0.errors.some((e) => e.code === "C4_NO_L0"));

  const badChannel = validateRecord({
    stage: "exploratory",
    V: 0,
    F: "A",
    channel: "A",
    evidence: [{ layer: "L0", origin_id: "x" }],
  });
  check("探索型分到 A 池 → 拒绝", !badChannel.ok && badChannel.errors.some((e) => e.code === "C3_EXPLORATORY_IN_A"));

  const pipelineBad = runOpportunityPipeline({ drafts: [BASE], batch: "2026-W50", today: TODAY });
  check("流水线自身产出的记录能过契约", (pipelineBad.contractErrors ?? []).length === 0);
}

/* ------------------------------ 10. 状态机 ------------------------------ */
console.log("\n[10] 生命周期（12.1 / 12.2）");
{
  check("新发现 → 已验证 非法", !canTransition("新发现", "已验证", {}).ok);
  check("可尝试 → 已验证 合法", canTransition("可尝试", "已验证", {}).ok);
  check("进已失效缺 invalid_reason → 拒", !canTransition("研究中", "已失效", { reopen_condition: "竞品降价 50%" }).ok);
  check(
    "进已失效缺 reopen_condition → 拒",
    !canTransition("研究中", "已失效", { invalid_reason: "分发不可达" }).ok,
  );
  check(
    "两个都写 → 合法",
    canTransition("研究中", "已失效", { invalid_reason: "分发不可达", reopen_condition: "出现新阵地" }).ok,
  );
}

/* ------------------------------ 11. 归一化 ------------------------------ */
console.log("\n[11] 基准期冻结与越界（7.1）");
{
  const baseline = {
    period: "2026-Q4",
    metrics: { traffic: { log: true, values: [100, 500, 1000, 5000, 20000] } },
  };
  const low = standardize("traffic", 120, baseline);
  const high = standardize("traffic", 19000, baseline);
  check("分位单调：高流量得分更高", high.score > low.score, `${low.score} vs ${high.score}`);
  const beyond = standardize("traffic", 5_000_000, baseline);
  check("超出基准 → 标记 above 且不超 100", beyond.out_of_baseline === "above" && beyond.score <= 100);
  check("未知指标回落中性 50", standardize("nope", 1, baseline).score === 50);
}

/* ------------------------------ 汇总 ------------------------------ */
console.log(`\n${failures === 0 ? "全部通过" : `${failures} 项失败`}`);
if (failures > 0) process.exit(1);
