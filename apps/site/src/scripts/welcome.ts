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

function formatDay(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function render(state: State, proUntil?: number | null) {
  for (const panel of Array.from(document.querySelectorAll<HTMLElement>("[data-panel]"))) {
    panel.hidden = panel.dataset.panel !== state;
  }

  const until = document.querySelector<HTMLElement>("[data-welcome-until]");
  if (until) {
    const text = typeof proUntil === "number" && proUntil > 0 ? formatDay(proUntil) : "";
    until.textContent = text;
    until.hidden = !text;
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