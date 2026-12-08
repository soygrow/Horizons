/**
 * 补发当期详情链接：等页面真的能打开，再单独发一条。
 *
 * 为什么不在速览里带链接：速览（heads.ts）排在落库、发榜之前推送 —— 那两步
 * 会真的失败（D1 日写入额度被采集挤掉过一次），先推送至少保证手机上有当天的
 * 情报。代价是推送那一刻站点还没构建，`/daily/<date>` 是 404，链接点开没内容。
 *
 * 日报是静态页（`getStaticPaths` 只覆盖已经存在的期），所以「404 变成 200」
 * 就是「这一期已经上线」的可靠信号。这里反复探到 200 才发，超时就不发 ——
 * 宁可少一条消息，也不发一条点开是 404 的链接。
 *
 * 用法：
 *   pnpm exec tsx scripts/fetch/daily/detail.ts --date=2026-12-08
 *   pnpm exec tsx scripts/fetch/daily/detail.ts --date=2026-12-08 --dry-run
 *   …--timeout=900 --interval=10   （秒，默认 15 分钟 / 10 秒一次）
 *
 * 没有 DIGEST_WEBHOOK 时静默跳过，与 heads.ts 一致。
 */
import { dateLabel, detailUrl } from "./heads";
import { postText } from "./notify";

const arg = (name: string): string | undefined => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
};

/** 页面是否已上线：200 + 正文含该日期，两者都满足才算数 */
async function isLive(url: string, date: string): Promise<boolean> {
  try {
    // 带随机参数绕过边缘缓存：刚构建完时旧缓存里可能还是那个 404
    const res = await fetch(`${url}?probe=${Date.now()}`, {
      headers: { "Cache-Control": "no-cache" },
    });
    if (!res.ok) return false;
    const html = await res.text();
    return html.includes(date);
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const date = arg("date") ?? new Date().toISOString().slice(0, 10);
  const webhook = arg("webhook") ?? process.env.DIGEST_WEBHOOK;
  const secret = arg("secret") ?? process.env.DIGEST_WEBHOOK_SECRET;
  const timeout = Number(arg("timeout") ?? 900) * 1000;
  const interval = Number(arg("interval") ?? 10) * 1000;
  const url = detailUrl(date);

  if (!webhook) {
    console.log("[detail] 未配置 DIGEST_WEBHOOK，跳过补发");
    return;
  }

  const text = `📄 ${dateLabel(date)}情报已上线\n详情：${url}`;
  const startedAt = Date.now();
  let attempts = 0;

  while (Date.now() - startedAt < timeout) {
    attempts++;
    if (await isLive(url, date)) {
      const waited = Math.round((Date.now() - startedAt) / 1000);
      console.log(`[detail] 页面已上线（第 ${attempts} 次探测，等待 ${waited}s）`);
      if (process.argv.includes("--dry-run")) {
        console.log(`[detail] dry-run，不发送：\n${text}`);
        return;
      }
      await postText(webhook, text, secret);
      console.log("[detail] 已补发详情链接");
      return;
    }
    // 15 分钟会探近百次，逐条打印只剩噪音：每 6 次（约 1 分钟）报一次进度
    if (attempts % 6 === 0) {
      console.log(`[detail] 已等 ${Math.round((Date.now() - startedAt) / 1000)}s，页面仍未上线`);
    }
    await sleep(interval);
  }

  throw new Error(
    `等 ${timeout / 1000}s 后 ${url} 仍未上线，未补发链接（正文已推送，检查 Deploy Site 是否失败）`,
  );
}

// 同 heads.ts：被 import 时只导出，不执行
if (/detail\.tsx?$/.test(process.argv[1] ?? "")) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}