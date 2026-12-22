/**
 * 收入信号榜「增量发现 + 全量计算 + 闸门自动发布」。
 *
 * 三个角色分工（这是整条链路唯一需要记住的一句话）：
 *   1. 增量只负责**发现**：新站上榜了、在榜站的信号变了、批次过期了。
 *   2. 计算永远**全量**：rank / percentile / 分位统计都是批次内的相对量，
 *      只改一行会让后面的名次全部失真；全量重算 523 个站只要 2 分钟，
 *      省这 90 秒的代价是数不偿失。
 *   3. 发布走**闸门**：只有「纯新增」（新工具上榜、其余站一个没变）才自动发；
 *      有站消失或者在榜站信号变了，一律停下来等人看 —— 那两种情况下数值
 *      变动可能来自采集失败或锚点漂移，自动上线等于把故障直接推给读者。
 *
 * 入口：
 *   - .github/workflows/publish-tools.yml（工具榜发布后立刻补录，保证两个榜同步）
 *   - .github/workflows/revenue-auto.yml（每周巡查，兜住「工具榜没发但流量更新了」）
 *
 * 用法：
 *   pnpm exec tsx scripts/admin/revenue-auto.ts --note "工具榜发布后自动补录"
 *   pnpm exec tsx scripts/admin/revenue-auto.ts --dry            # 只算不发
 *   pnpm exec tsx scripts/admin/revenue-auto.ts --deploy         # 发布后重建静态站
 *   pnpm exec tsx scripts/admin/revenue-auto.ts --refresh        # 忽略缓存快照
 */
import { execFileSync } from "node:child_process";
import "../fetch/config"; // 副作用导入：加载 .env.local（GITHUB_TOKEN）

import { createD1Client } from "./d1-client";
import {
  gateDiff,
  runRevenueRecompute,
  type BatchDiff,
  type Client,
  type GateVerdict,
} from "../lib/revenue-build";
import { publishBatch } from "../lib/revenue-publish";
import { sendAlert } from "../lib/alerts";

const DEPLOY_WORKFLOW = "deploy-site.yml";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** 把闸门判定写进批次 stats，后台草稿卡片上能直接看到「为什么没自动发」 */
async function stampAuto(
  client: Client,
  batchId: string,
  auto: Record<string, unknown>,
): Promise<void> {
  const row = await client.query<{ stats: string }>(
    "SELECT stats FROM revenue_batches WHERE id = ?",
    [batchId],
  );
  const stats = JSON.parse(row.results[0]?.stats ?? "{}") as Record<string, unknown>;
  await client.batch([
    {
      sql: "UPDATE revenue_batches SET stats = ? WHERE id = ?",
      params: [JSON.stringify({ ...stats, auto }), batchId],
    },
  ]);
}

function repoSlug(): string | null {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf-8",
    }).trim();
    const at = remote.indexOf("github.com");
    if (at < 0) return null;
    let rest = remote.slice(at + "github.com".length);
    while (rest.startsWith(":") || rest.startsWith("/")) rest = rest.slice(1);
    if (rest.endsWith(".git")) rest = rest.slice(0, -4);
    return rest || null;
  } catch {
    return null;
  }
}

/**
 * 重建静态站。
 *
 * 工具页的收入信号是运行时读库的（/api/revenue/signal），发布后 5 分钟内自动生效；
 * 需要重建的只有 /revenue 那批静态页。所以这个派发是「让静态页跟上」，
 * 不是「让数据生效」。
 */
async function dispatchDeploy(): Promise<string | null> {
  const token = process.env.GITHUB_TOKEN?.trim();
  const repo = repoSlug();
  if (!token || !repo) {
    console.warn("[revenue-auto] 缺少 GITHUB_TOKEN 或仓库名，跳过静态站重建派发");
    return null;
  }

  const res = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${DEPLOY_WORKFLOW}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "horizons-revenue-auto",
      },
      body: JSON.stringify({ ref: "main", inputs: { reason: "收入榜自动发布" } }),
    },
  );

  if (!res.ok) {
    console.warn(
      `[revenue-auto] 重建派发失败（${res.status}）：${(await res.text()).slice(0, 200)}`,
    );
    return null;
  }
  return `https://github.com/${repo}/actions/workflows/${DEPLOY_WORKFLOW}`;
}

function describe(diff: BatchDiff): string {
  return (
    `新增 ${diff.addedCount}` +
    (diff.addedCount ? `（${diff.added.slice(0, 5).join("、")}${diff.addedCount > 5 ? "…" : ""}）` : "") +
    ` · 下架 ${diff.droppedCount} · 信号变动 ${diff.changedCount} · ` +
    `突变 ${diff.spikeCount} · 中位 ${diff.p50.from} → ${diff.p50.to}`
  );
}

async function main() {
  const dry = hasFlag("dry");
  const client = createD1Client();
  // 发布结果推送。dry 本地调试不发；未配 webhook 时 sendAlert 静默跳过、不抛错。
  const notify = async (title: string, lines: string[]) => {
    if (dry) return;
    await sendAlert(title, lines);
  };

  const result = await runRevenueRecompute({
    client,
    note: arg("note") ?? "自动补录",
    refresh: hasFlag("refresh"),
  });

  console.log(`[revenue-auto] 差异：${describe(result.diff)}`);

  const verdict: GateVerdict = gateDiff(result.diff);
  const auto = {
    at: new Date().toISOString(),
    by: "revenue-auto",
    publish: verdict.publish,
    ok: verdict.ok,
    reasons: verdict.reasons,
    diff: {
      added: result.diff.addedCount,
      dropped: result.diff.droppedCount,
      changed: result.diff.changedCount,
      spikes: result.diff.spikeCount,
      p50Delta: result.diff.p50.delta,
    },
  };

  // 没有差异：不动线上批次，也不留垃圾草稿提示
  if (!verdict.publish) {
    await stampAuto(client, result.id, { ...auto, skipped: true });
    console.log("[revenue-auto] 与线上无差异，跳过发布");
    return;
  }

  if (!verdict.ok) {
    await stampAuto(client, result.id, { ...auto, blocked: true });
    console.log(
      "[revenue-auto] 闸门拦下，草稿保留待人工确认：\n  " +
        verdict.reasons.join("\n  ") +
        `\n  确认后发布：pnpm exec tsx scripts/admin/revenue-publish.ts --batch ${result.id}`,
    );
    await notify("⚠️ 收入榜未自动发布（闸门拦下，待人工确认）", [
      describe(result.diff),
      ...verdict.reasons.map((r) => `· ${r}`),
      `草稿：${result.id}`,
      `确认后发布：pnpm exec tsx scripts/admin/revenue-publish.ts --batch ${result.id}`,
    ]);
    return;
  }

  if (dry) {
    console.log(`[revenue-auto] --dry：本可自动发布草稿 ${result.id}，未执行`);
    return;
  }

  const published = await publishBatch(client, {
    batchId: result.id,
    stamp: { auto: { ...auto, published: true } },
  });

  if (!published.published) {
    console.log(`[revenue-auto] ${published.reason ?? "未发布"}`);
    await notify("❌ 收入榜自动发布失败", [
      published.reason ?? "未知原因",
      `草稿：${result.id}`,
    ]);
    return;
  }

  console.log(
    `[revenue-auto] 已自动发布 ${published.id} · 规模榜 ${published.scale} · 增长榜 ${published.growth}`,
  );

  await notify("✅ 收入榜已自动发布", [
    `批次 ${published.id}`,
    `规模榜 ${published.scale} · 增长榜 ${published.growth}`,
    describe(result.diff),
  ]);

  if (hasFlag("deploy")) {
    const url = await dispatchDeploy();
    if (url) console.log(`[revenue-auto] 已派发静态站重建：${url}`);
  }
}

main().catch(async (e) => {
  console.error(e);
  await sendAlert("❌ 收入榜自动补录失败", [
    e instanceof Error ? e.message : String(e),
  ]);
  process.exit(1);
});