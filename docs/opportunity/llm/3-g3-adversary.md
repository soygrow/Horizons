# 任务 3 · G3 三向对抗

## 第 0 条约束（最优先，压过下面所有要求）

**空值优于编造。** 任何字段填不出来（数据源没给、无法指认、拿不准）时写 `"unknown"`（数组字段写 `[]`），不要填一个看起来合理的具体名称、链接或数字。写 `unknown` 只会让该条降级或退回；编造的具体指认一旦被复核发现，整条作废。

## 输入
- 已具体化的机会：`who`、`step`、`why_now`、`not_serving`、`alt_cost`
- 分级：`stage`（validated_market / exploratory）
- 分发事实（若有）：`da.where`、`da.how`、`da.affordable`

## 输出（严格 JSON）
```json
{
  "vendorTakeover": "likely | unlikely",
  "differentiatedHold": true,
  "distribution": {
    "stronghold": "已验证型：具体阵地", "channel": "具体方式", "audienceSource": "名单从哪来",
    "hypothesis": "探索型：分发假设", "cheapTest": "两周内花多少钱测什么"
  },
  "frequency": "daily | weekly | yearly",
  "priceUsd": 19,
  "onlyWayToSurvive": "如果一定要做，唯一能活的方式（一句话，必须可反驳）"
}
```

## 三条判定要求
1. **大厂吞噬**：假设 OpenAI/Google/字节把这件事做成免费功能，还剩下什么？剩下的是"差异化占位"，说不出就填 `unlikely` 之外的选项要慎重；
2. **分发**：已验证型必须给阵地+方式+来源；探索型必须给假设+验证方式，不许只说"发推特"；
3. **伪高频**：按真实使用频率填，不许都写 daily。低频 + 客单价 < 100 USD 会被淘汰。

## 禁止
- 禁止输出 V/E/分数/通道/配额；
- 禁止复述机会描述充数；
- `onlyWayToSurvive` 不允许写"做得更好""体验更优"这类无法反驳的话。
