/**
 * 告警命令行：通道自测 / 每日汇总 / 手动上报。
 *
 * 用法：
 *   pnpm exec tsx scripts/admin/alerts.ts --test            # 发一条测试消息（也写库）
 *   pnpm exec tsx scripts/admin/alerts.ts --flush --dry     # 看今天会推什么，不发
 *   pnpm exec tsx scripts/admin/alerts.ts --flush           # 每日 09:00 由 CI 调用
 *   pnpm exec tsx scripts/admin/alerts.ts --send="标题" --line="第二行"
 *   pnpm exec tsx scripts/admin/alerts.ts --raise=domain.com --kind=site_down --title="首页 404"
 *
 * `--flush` 是唯一有副作用的定时任务：它把攒着的 warn 一次性推出去并记 notified_at。
 * 没有待办时不发消息 —— 「今日无异常」只会让人学会忽略这个通道。
 */
import {
  ADMIN_URL,
  flushAlerts,
  KIND_LABEL,
  raiseAlerts,
  sendAlert,
  type AlertKind,
} from "../lib/alerts";

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}

function has(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main(): Promise<void> {
  const dry = has("dry");

  if (has("test")) {
    const ok = await sendAlert("告警通道自测", [
      `时间：${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
      "收到这条说明 ALERT_WEBHOOK / ALERT_WEBHOOK_SECRET（钉钉加签）配置正确。",
      "",
      `后台待办：${ADMIN_URL}`,
    ]);
    if (!ok) {
      console.error(
        "未发出：检查 ALERT_WEBHOOK 是否配置在**执行这条命令的环境**里（CI 用 GitHub Secrets，本地用 .env.local）",
      );
      process.exitCode = 1;
    }
    return;
  }

  if (has("send")) {
    const line = arg("line");
    const ok = await sendAlert(arg("send") ?? "通知", line ? [line] : []);
    if (!ok) process.exitCode = 1;
    return;
  }

  const raiseKey = arg("raise");
  if (raiseKey) {
    const kind = (arg("kind") ?? "job_failed") as AlertKind;
    const res = await raiseAlerts(
      [
        {
          board: arg("board") ?? "",
          itemKey: raiseKey,
          kind: KIND_LABEL[kind] ? kind : "job_failed",
          level: (arg("level") as "info" | "warn" | "critical") ?? "critical",
          title: arg("title") ?? `${KIND_LABEL[kind] ?? kind}`,
        },
      ],
      { notify: !dry },
    );
    console.log(`[alert] 写入 ${res.written} 条，推送 ${res.notified} 条`);
    return;
  }

  // 默认动作：汇总待办
  const res = await flushAlerts({ dry });
  console.log(`[alert] 待办 ${res.pending} 条，${res.sent ? "已推送" : "未推送"}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
