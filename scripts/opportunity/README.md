# 机会榜 v2.3 运行说明

判据与字段定义见 `docs/23-机会发现与判断体系-v2.md`（附录 A 字段表、14.3 发布契约）；
确定性实现见 `packages/shared/src/opportunity/`（`contract.ts` 是契约，`params.ts` 是全部阈值）；
对外口径见 `docs/opportunity/README.md`。这里只说明**怎么跑**。

## 五条命令

```bash
pnpm opp:run --input scripts/opportunity/sample.json --dry   # 试跑，不落盘
pnpm opp:run --input <candidates.json> --out <result.json>   # 出结果与淘汰理由
pnpm opp:audit                                               # 历史记录对 v2.3 的合规审计
pnpm opp:recompute --report                                  # 历史记录逐条工单：离 v2.3 还差什么
pnpm opp:recompute --draft drafts/<slug>.json                # 人工补判断后升级一条（过判据才写盘）
pnpm check:opp                                               # 契约与判据用例（CI 阻塞）
```

**历史记录不做机械换算**：v1.0 没存 G 的三块指认、WTP 层级、T 的封顶与闭合、L0 覆盖，
拿旧分套新权重只会得到「看起来重算过」的假数据。`--report` 列缺项，`--draft` 校验人工判断，
判据不过就拒绝写入并保持原文件不动。

## 数据从哪来（别改错文件）

站点构建**不读** `content/opportunities.json`，读的是 `content/dist/opportunity/*`（构建产物）。
两者都在 gitignore 里，正确顺序是：

```bash
pnpm data                                                    # hydrate（D1 → content/*.json）+ artifacts
pnpm --filter @horizons/site build                            # 读 content/dist 出页面
```

手改 `content/opportunities.json` 后必须重跑 `artifacts.ts` 才会出现在页面上；
线上真源是 D1 的 `board_listed_details`，改完文件还要 `publish-opps.ts` 回写。

## 输入结构

```jsonc
{
  "batch": "2026-W50",
  "today": "2026-12-14",        // 影响证据新鲜度，必须显式给，保证可复算
  "boardTop10": ["榜单条目标题"],  // G2 判"是否只是复述"
  "history": [                  // 最近 8 周已发布，用于 sim / 同品类去重
    { "slug": "old", "batch": "2026-W46", "published_at": "2026-11-20",
      "facet": { "category": "", "audience": "", "entryPoint": "", "pricing": "" }, "channel": "A" }
  ],
  "llm": {                      // 模型只交结构化结论，不交分数
    "slug-a": { "g0SameEntity": true },
    "slug-b": { "g3": { "vendorTakeover": "unlikely", "differentiatedHold": true,
      "distribution": { "hypothesis": "…", "cheapTest": "…" },
      "frequency": "weekly", "priceUsd": 19, "onlyWayToSurvive": "…" } }
  },
  "drafts": [ /* 见 sample.json */ ]
}
```

`drafts` 的每个字段都有硬性来源要求：`evidence[]` 必须带 `layer`、`origin_id`、`observed_at`，
缺 L0 直接死在硬阻断，不会进入打分。

## 输出怎么读

- **未入选原因**按 `slug` 列出 `{层}-{code}`，这是复盘的主要素材（附录 F 第 4 项要用）。
- **入选清单**给出 `V (D/G/M/T)`、`E`、`F` 档、`stage`、通道。`V` 里没有 F。
- **契约校验**必须为 0；不为 0 时脚本以退出码 1 结束，不允许发布。

## 与模型的分工

引擎只做确定性计算（校验、归一、加权、门槛、配额、契约）。
模型在六个短任务里各交一块结构化字段，prompt 见 `docs/opportunity/llm/`：
灰区归属 → 具体化 → G3 对抗 → 主张归属 → 任务化 → 文案。
**任何一个任务都不允许输出 V/E/分数/通道**，出现即视为越界。

## 生成链路的两层拆分（`generate.ts`）

一次调用同时交「判断」与「成稿」时，输出会撞上 `max_tokens` 天花板：思考吃 1.4–1.6 万、
正文只剩一点，结果是 `finish_reason=length`、正文 0 字，或者写到 `draft` 结束就收尾、
`build/path/outcome/risks` 全缺。所以拆成两层：

1. **判断层**（`judge*`）：只交 `title/oneLiner/evidence/draft`，跑判据引擎，过了才往下走。
2. **成稿层**（`compose*`）：只交 `scoreBasis/solo/money/thesis/build/path/outcome/risks`，
   输入是「已通过的判断 + 被引用的那几条素材」，不重发全量素材。

`scores` 与 `solo.weeks` 不再由模型填：前者从 `draft.dims` 回填，后者等于 `draft.feasibility.mvpWeeks`。

几个开关：

| 变量 / 参数 | 作用 |
| --- | --- |
| `OPPS_JUDGE_THINKING=1` | 打开判断层思考（默认关：开着会烧掉 2.2 万 token 再截断） |
| `OPPS_STRICT=true` 或 `--strict` | 一条失败即中止（默认跳过失败条目继续，结尾汇总跳过原因） |
| `LLM_TIMEOUT_MS` | 单次调用超时，默认 180s（90s 时思考阶段就被掐断） |
