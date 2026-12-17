/**
 * 群机器人：文本消息的发送与失败告警（每日情报专用入口）。
 *
 * 发送实现已抽到 `scripts/lib/notify.ts`，因为站点告警走的是**另一个机器人**
 * （加签模式），不能跟这里的关键词模式混在一起。这里只保留三件事：
 *   1. 转发那几个函数，保持 heads.ts 的 import 路径不变；
 *   2. 每日情报的失败告警文案（步骤日志里挑错误行）；
 *   3. CLI 入口。
 *
 * 告警的用法（CI 里由「失败告警」步骤调用）：
 *   pnpm exec tsx scripts/fetch/daily/notify.ts \
 *     --date=2026-12-07 --mode=compose \
 *     --steps="成稿=success 落库=failure" \
 *     --run-url=https://github.com/x/y/actions/runs/1 \
 *     --log-dir=/tmp
 *
 * 各步骤把输出 tee 到 `$LOG_DIR/digest-<步骤名>.log`，这里从失败那一步的日志
 * 尾部挑一行最像错误的内容带出去 —— 手机上看到「D1 每日写入行数已用尽」
 * 比看到「落库失败」有用得多。
 *
 * 注意钉钉若用「自定义关键词」安全设置，告警文本里必须含那个词：
 * 这里固定以「每日情报」开头，与正常速览同一个关键词。
 */
import fs from "node:fs";
import path from "node:path";
import { chunkText, postText, signDingTalk } from "../../lib/notify";

export { chunkText, postText, signDingTalk };

/* ------------------------------- 失败告警 ------------------------------- */

/** 提示语：日志里挑不出错误行时的兜底，别让人只知道「失败了」 */
const STEP_HINTS: Record<string, string> = {
  成稿: "这一步要调 LLM：先看「端点连通性自检」的 http 码，连不上是出口/代理，401 才是 key",
  落库: "写库被拒：常见是 D1 日写入额度用尽（免费计划 10 万行/天，北京 08:00 重置）",
  发榜: "发榜同样要写库：额度用尽或 token 权限不足都会被拒",
  重新生成: "重生成失败多半是 LLM 报错，看日志里的 [llm] 行",
  推送标题速览: "速览推送失败：webhook 地址、加签密钥或网络问题",
};

/** 一眼能认出是错误的那一行（越靠后越新） */
const ERROR_LINE =
  /(错误|失败|超时|用尽|超限|拒绝|Error:|error:|ETIMEDOUT|ECONNREFUSED|401|403|429|5\d{2})/;

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}

/**
 * 失败步骤的日志尾部里挑一行最有信息量的。
 *
 * 堆栈最后一行常常是 `at async main (...)`，读不出所以然，所以从后往前找
 * 第一条像错误的内容；找不到就返回空，交给 STEP_HINTS 兜底。
 */
function reasonOf(logDir: string, step: string): string {
  const file = path.join(logDir, `digest-${step}.log`);
  let lines: string[];
  try {
    lines = fs
      .readFileSync(file, "utf-8")
      .split("\n")
      .map((l) => l.trim().replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, ""))
      .filter(Boolean);
  } catch {
    return "";
  }
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 40; i--) {
    const line = lines[i]!;
    if (!ERROR_LINE.test(line)) continue;
    if (/^\s*at\s/.test(line)) continue;
    return line.length > 200 ? `${line.slice(0, 200)}…` : line;
  }
  return "";
}

async function main(): Promise<void> {
  const webhook = arg("webhook") ?? process.env.DIGEST_WEBHOOK;
  if (!webhook) {
    console.log("未配置 DIGEST_WEBHOOK，跳过失败告警");
    return;
  }

  const date = arg("date") || "（期号未知）";
  const mode = arg("mode") || "all";
  const runUrl = arg("run-url") ?? "";
  const logDir = arg("log-dir") ?? "/tmp";

  // "成稿=success 落库=failure"：只留真正失败的那几步，success/skipped 不出现在告警里
  const failed = (arg("steps") ?? "")
    .split(/\s+/)
    .map((s) => s.split("="))
    .filter(([name, outcome]) => name && outcome && !["success", "skipped", ""].includes(outcome!))
    .map(([name]) => name!);

  const body: string[] = [
    `⚠️ 每日情报 · ${date} 处理失败（${mode}）`,
    "",
    failed.length ? `失败步骤：${failed.join("、")}` : "失败步骤：（未能定位，看日志）",
  ];

  for (const step of failed.length ? failed : [""]) {
    const reason = step ? reasonOf(logDir, step) : "";
    if (reason) {
      body.push(`原因：${reason}`);
      break;
    }
    const hint = STEP_HINTS[step];
    if (hint) {
      body.push(`可能原因：${hint}`);
      break;
    }
  }

  if (runUrl) body.push("", `日志：${runUrl}`);

  await postText(webhook, body.join("\n"), arg("secret") ?? process.env.DIGEST_WEBHOOK_SECRET);
}

// heads.ts 也 import 这个文件拿 postText —— 那里只该拿走函数，不能顺手执行 CLI，
// 否则每次推送速览都会多出一条「失败告警」。所以只有被直接当作入口时才跑 main。
if (/notify\.tsx?$/.test(process.argv[1] ?? "")) {
  main().catch((e) => {
    // 告警自身失败不该把真实的失败原因盖掉，只留一行
    console.error(`发送失败告警时出错：${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}