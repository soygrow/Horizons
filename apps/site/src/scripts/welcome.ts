/**
 * 支付成功后的落地页。
 *
 * 只做三件事：同步这一笔 → 短轮询权益 → 给出下一步。
 * 权益的权威来源仍是 webhook；这里只是把「刚付完还没到账」的等待感消掉，
 * 所以同步失败不报错、轮询到点就停，宁可给「稍后再看」也不假装成功。
 */

import { clearPending, readPending } from "../lib/pending-order";

const POLL_ATTEMPTS = 10;
const POLL_GAP_MS = 1500;

type State = "loading" | "success" | "waiting" | "guest" | "idle";

interface Me {
  plan?: string;
  proUntil?: number | null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 结果页与文案同为中文，日期也写成中文，避免 2027-01-11 这种工程格式 */
function formatDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

function render(state: State, proUntil?: number | null) {
  for (const panel of Array.from(document.querySelectorAll<HTMLElement>("[data-panel]"))) {
    panel.hidden = panel.dataset.panel !== state;
  }

  // 页面的 20 秒兜底提示靠 data-state 判断「还停在 loading」，
  // 之前这里没回写，导致已成功的页面也会在 20 秒后挂上「比预期慢」的提示
  const root = document.querySelector<HTMLElement>("[data-welcome]");
  if (root) root.dataset.state = state;

  // 缺日期时保留占位而不是把这一行藏起来：结果页把「方案 / 有效期」并排展示，
  // 藏掉半行会留下孤零零的「有效期至」标签
  const until = document.querySelector<HTMLElement>("[data-welcome-until]");
  if (until) {
    until.textContent = typeof proUntil === "number" && proUntil > 0 ? formatDay(proUntil) : "—";
  }
}

async function loadMe(): Promise<Me | "guest" | null> {
  try {
    const res = await fetch("/api/billing/me", { credentials: "same-origin" });
    if (res.status === 401) return "guest";
    if (!res.ok) return null;
    return (await res.json()) as Me;
  } catch {
    return null;
  }
}

async function sync(transactionId: string) {
  try {
    await fetch("/api/billing/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ transactionId }),
    });
  } catch {
    // 同步失败不阻塞轮询：webhook 到了照样会开通
  }
}

export function initWelcome() {
  void run();
}

async function run() {
  const pending = readPending();
  if (pending) await sync(pending.transactionId);

  for (let i = 0; i < POLL_ATTEMPTS; i += 1) {
    const me = await loadMe();

    if (me === "guest") {
      render("guest");
      return;
    }

    if (me && me.plan === "pro") {
      clearPending();
      render("success", me.proUntil);
      return;
    }

    // 没带 pending：本页大概率是被直接打开，不必在这里干等
    if (!pending && i >= 1) break;

    if (i < POLL_ATTEMPTS - 1) await sleep(POLL_GAP_MS);
  }

  render(pending ? "waiting" : "idle");
}