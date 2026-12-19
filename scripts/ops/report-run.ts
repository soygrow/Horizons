/**
 * 定时任务运行简报：每个 workflow 的最后一步调用一次，成败都发一条钉钉。
 *
 * 为什么是「一任务一报」而不是每天一条总汇总：
 *   汇总消息里失败的任务和成功的长得一样，得逐条对着看才知道哪个要重跑；
 *   而任务之间隔几小时，早上跑完的模型榜没必要等到晚上才一起报。
 *
 * 三条硬规矩：
 *   1. **绝不抛错**。简报是旁路，发不出去也要让任务保持原本的结论
 *      （调用方还加了 continue-on-error，双保险）。
 *   2. **没配 ALERT_WEBHOOK 就静默跳过**，本地跑不报错。
 *   3. **数字拿不到就不写**。宁可少一行，也不写「新增 0」误导人。
 *
 * 用法（workflow 里，放在最后一个步骤之后）：
 *   pnpm exec tsx scripts/ops/report-run.ts \
 *     --task="趋势词全链路" --status="${{ job.status }}" \
 *     --run-id="${{ github.run_id }}" \
 *     --json="$SUMMARY" --json-map="incoming=新增;boardAfter=在榜"
 *
 * 参数：
 *   --task      中文任务名，出现在消息标题
 *   --status    success / failure / cancelled，传 ${{ job.status }}
 *   --run-id    可选，用来算耗时和拼日志链接
 *   --metrics   "新增=8;在榜=383"，直接给的指标
 *   --json      可选，某步骤输出的 JSON（如 publish 的 summary）
 *   --json-map  "incoming=新增;boardAfter=在榜"，从 --json 里挑字段
 *   --online    yes(默认) / no(未自动发布) / none(只读任务)，决定结论句
 *   --note      可选，一句话结论（覆盖自动结论）
 *   --dry       只打印，不发送
 */
import { sendAlert } from "../lib/alerts";

/** 状态图标；未知状态用 ⚠️，不猜 */
const ICON: Record<string, string> = {
  success: "✅",
  failure: "❌",
  cancelled: "⏹",
  skipped: "⏭",
};

const LABEL: Record<string, string> = {
  success: "成功",
  failure: "失败",
  cancelled: "已取消",
  skipped: "未执行",
};

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}

function has(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** "incoming=新增;boardAfter=在榜" → [["新增", "8"], ...]，取不到的字段直接丢掉 */
function pairs(raw: string | undefined): [string, string][] {
  if (!raw) return [];
  return raw
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const at = part.indexOf("=");
      return at < 0
        ? ([part, ""] as [string, string])
        : ([part.slice(0, at).trim(), part.slice(at + 1).trim()] as [string, string]);
    })
    .filter(([, v]) => v !== "");
}

/** 从一段 JSON 里按 --json-map 挑出数字 */
function pickFromJson(json: string | undefined, map: string | undefined): [string, string][] {
  if (!json || !map) return [];
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return [];
  }
  return pairs(map).flatMap(([field, label]) => {
    const v = data[field];
    if (typeof v === "number") return [[label, String(v)] as [string, string]];
    if (typeof v === "boolean") return [[label, v ? "是" : "否"] as [string, string]];
    if (typeof v === "string" && v) return [[label, v] as [string, string]];
    return [];
  });
}

/** 6 分 12 秒 / 1 小时 43 分 */
function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

/**
 * 用 run 的时间戳算耗时。拿不到就返回空 —— 任务已经跑完了，
 * 简报不该因为一次 API 抖动少一行就整体失败。
 */
async function runDurationMs(runId: string | undefined, token: string | undefined): Promise<number> {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!runId || !token || !repo) return 0;
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${runId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "horizons-report",
      },
    });
    if (!res.ok) return 0;
    const j = (await res.json()) as { run_started_at?: string; updated_at?: string };
    if (!j.run_started_at || !j.updated_at) return 0;
    return Date.parse(j.updated_at) - Date.parse(j.run_started_at);
  } catch {
    return 0;
  }
}

/**
 * 自动结论：只说「该不该重跑」，产出数字由上面那行单独承担。
 *
 * online 必须显式区分，不然会把「闸门拦下、等人确认」说成「已上线」：
 *   yes  → 正常发布上线
 *   no   → 跑了但没发（fetch-github 门禁没过、revenue 闸门拦住）
 *   none → 只读任务，本来就不改数据（链接巡检）
 */
function verdict(status: string, hasMetrics: boolean, online: string): string {
  if (status === "failure") return "执行失败，需要重跑；日志见下。";
  if (status === "cancelled") return "运行被取消，本轮没有产出。";
  if (status === "skipped") return "本次未执行（条件不满足）。";
  if (online === "no") return "本轮已完成，但没自动发布，等人工确认。";
  if (online === "none") return "本轮已完成，只做巡检，未改数据。";
  return hasMetrics ? "本轮已完成，数据已上线。" : "本轮已完成。";
}

async function main(): Promise<void> {
  const task = arg("task") ?? "定时任务";
  const status = (arg("status") ?? "unknown").toLowerCase();
  const runId = arg("run-id") ?? process.env.GITHUB_RUN_ID;
  const dry = has("dry");

  const metrics = [...pickFromJson(arg("json"), arg("json-map")), ...pairs(arg("metrics"))];

  const elapsed = fmtDuration(await runDurationMs(runId, process.env.GITHUB_TOKEN));

  const title = `${ICON[status] ?? "⚠️"} ${task}${elapsed ? ` · ${elapsed}` : ""}`;
  const lines: string[] = [];

  if (metrics.length) lines.push(metrics.map(([k, v]) => `${k} ${v}`).join(" · "));

  lines.push(`结论：${arg("note") ?? verdict(status, metrics.length > 0, arg("online") ?? "yes")}`);

  const repo = process.env.GITHUB_REPOSITORY;
  if (status !== "success" && repo && runId) {
    lines.push(`日志：https://github.com/${repo}/actions/runs/${runId}`);
  }

  if (dry) {
    console.log(`[report] ${title}\n${lines.join("\n")}`);
    return;
  }

  const ok = await sendAlert(`${title} · ${LABEL[status] ?? status}`, lines);
  if (!ok) {
    // 没配 webhook 或发送失败：只留一行记录，不改任务结论
    console.log(`[report] 简报未发出（${task} / ${status}）`);
  }
}

main().catch((e) => {
  // 简报出问题绝不能把任务标成失败
  console.warn(`[report] 生成简报失败：${e instanceof Error ? e.message : e}`);
});
