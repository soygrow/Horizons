import type { Env } from "./env";
import { dispatchWorkflow, ghConfig } from "./lib/github";

const DAILY_WORKFLOW = "daily.yml";

/**
 * Cloudflare Cron Triggers 的定时入口：每天到点后，派发 GitHub 的 daily workflow（all 模式）。
 *
 * 这里**只做「到点触发」**，不重写采集 / 成稿 / 落库 / 发榜逻辑 —— 那些仍是
 * `.github/workflows/daily.yml` 里的唯一实现。手动（后台按钮）与定时（CF Cron）
 * 最终跑的是同一个 workflow 文件，只是 mode 不同：
 *   - 定时 all              ：采集 → 成稿 → 落库 → 发榜 → push 原文 → 触发站点构建
 *   - 手动 compose / publish：后台「生成 → 预览 → 发布」三步
 * 两条链路共享同一份生成逻辑，天然一致，不会分叉。
 */
export async function runScheduledDaily(env: Env): Promise<void> {
  const cfg = ghConfig(env);
  if (!cfg) {
    // 缺 GITHUB_TOKEN / GITHUB_REPO 时无法派发；console.error 让 `wrangler tail` 能看到
    console.error("[cron:daily] 未配置 GITHUB_TOKEN / GITHUB_REPO，跳过派发");
    return;
  }

  try {
    const run = await dispatchWorkflow(cfg, DAILY_WORKFLOW, { mode: "all" });
    console.log(`[cron:daily] 已派发 all → run #${run.id}`);
  } catch (e) {
    console.error(`[cron:daily] 派发 daily workflow 失败:`, e instanceof Error ? e.message : String(e));
    // 抛错让 CF 把这次 cron 调用标记为失败，dashboard / 日志里能直接看到
    throw e;
  }
}