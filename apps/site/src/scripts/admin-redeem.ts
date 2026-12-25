/**
 * 后台「兑换码」页签：生成一批码、看最近列表与统计、快速复制、撤销未使用的码。
 */
import { $, esc, fmtTime, apiGet, apiPost, apiDelete } from "./admin-shared";

interface RedemptionItem {
  id: string;
  code: string | null;
  prefix: string;
  days: number;
  campaign: string;
  note: string | null;
  createdAt: number;
  expiresAt: number;
  status: "unused" | "used" | "expired";
  usedByEmail: string | null;
  usedByName: string | null;
  usedAt: number | null;
}

interface ListResponse {
  items: RedemptionItem[];
  summary: { unused: number; used: number; expired: number };
}

interface GenerateResponse {
  ok: boolean;
  codes: string[];
  meta: { count: number; days: number; expiresAt: number; campaign: string; note: string | null };
}

const STATUS_LABEL: Record<RedemptionItem["status"], string> = {
  unused: "未使用",
  used: "已使用",
  expired: "已过期",
};

const STATUS_CLASS: Record<RedemptionItem["status"], string> = {
  unused: "bg-primary-soft text-primary",
  used: "bg-success-soft text-success",
  expired: "bg-surface-2 text-ink-muted",
};

let bound = false;
let lastBatch: string[] = [];

function showFormMsg(text: string, bad: boolean): void {
  const msg = $("rd-form-msg");
  msg.textContent = text;
  msg.className = `mt-3 text-xs leading-relaxed ${bad ? "text-danger" : "text-ink-secondary"}`;
  msg.classList.remove("hidden");
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function flashCopied(btn: HTMLButtonElement): void {
  const orig = btn.textContent;
  btn.textContent = "已复制";
  window.setTimeout(() => {
    btn.textContent = orig;
  }, 1200);
}

function copyBtn(code: string): string {
  return `<button type="button" data-copy="${esc(code)}" class="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-ink-secondary transition hover:border-primary hover:text-primary">复制</button>`;
}

function renderBatch(codes: string[]): void {
  const box = $("rd-codes");
  box.innerHTML = codes
    .map(
      (code) => `<div class="flex items-center justify-between gap-2 py-0.5">
        <code class="font-mono text-[11px] text-ink">${esc(code)}</code>
        ${copyBtn(code)}
      </div>`,
    )
    .join("");
}

function renderList(res: ListResponse): void {
  const summary = $("rd-summary");
  summary.textContent = `未使用 ${res.summary.unused} · 已使用 ${res.summary.used} · 已过期 ${res.summary.expired}（下方显示最近 ${res.items.length} 条）`;

  const list = $("rd-list");
  if (!res.items.length) {
    list.innerHTML = `<p class="px-5 py-6 text-xs text-ink-muted">还没有生成过兑换码。</p>`;
    return;
  }

  const rows = res.items
    .map((it) => {
      const badge = `<span class="inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_CLASS[it.status]}">${STATUS_LABEL[it.status]}</span>`;
      const who = it.usedByEmail
        ? `${esc(it.usedByEmail)}${it.usedByName ? `<span class="block text-[10px] text-ink-muted">${esc(it.usedByName)}</span>` : ""}`
        : "—";
      const when = it.usedAt ? `<span class="block text-[10px] text-ink-muted">${fmtTime(it.usedAt)}</span>` : "";
      const note = it.note ? `<span class="block text-[10px] text-ink-muted">${esc(it.note)}</span>` : "";
      const codeCell = it.code
        ? `<div class="flex items-center gap-2">
             <code class="font-mono text-[11px] text-ink">${esc(it.code)}</code>
             ${copyBtn(it.code)}
           </div>`
        : `<span class="font-mono text-[11px] text-ink">${esc(it.prefix)}…</span>
           <span class="block text-[10px] text-ink-muted">旧码未保存明文</span>`;
      const action =
        it.status === "unused"
          ? `<button type="button" data-revoke="${esc(it.id)}" data-prefix="${esc(it.prefix)}" class="rounded border border-border px-2 py-0.5 text-[11px] text-ink-secondary transition hover:border-danger/50 hover:text-danger disabled:opacity-50">撤销</button>`
          : "";
      return `<tr class="border-b border-border/60 last:border-0">
        <td class="px-5 py-2 align-top">${codeCell}<span class="mt-0.5 block font-sans text-[10px] text-ink-muted">${fmtTime(it.createdAt)} 创建</span></td>
        <td class="px-5 py-2 align-top text-ink-secondary">${it.campaign ? esc(it.campaign) : "—"}${note}</td>
        <td class="px-5 py-2 align-top text-ink-secondary">+${it.days} 天</td>
        <td class="px-5 py-2 align-top">${badge}</td>
        <td class="px-5 py-2 align-top text-ink-secondary">${fmtTime(it.expiresAt)}</td>
        <td class="px-5 py-2 align-top text-ink-secondary">${who}${when}</td>
        <td class="px-5 py-2 align-top text-right">${action}</td>
      </tr>`;
    })
    .join("");

  list.innerHTML = `<div class="overflow-x-auto">
    <table class="w-full text-left text-xs">
      <thead class="border-b border-border text-[11px] text-ink-muted">
        <tr>
          <th class="px-5 py-2 font-medium">兑换码</th>
          <th class="px-5 py-2 font-medium">活动 / 备注</th>
          <th class="px-5 py-2 font-medium">时长</th>
          <th class="px-5 py-2 font-medium">状态</th>
          <th class="px-5 py-2 font-medium">码有效期至</th>
          <th class="px-5 py-2 font-medium">兑换人</th>
          <th class="px-5 py-2 font-medium"></th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

async function loadList(): Promise<void> {
  const list = $("rd-list");
  const summary = $("rd-summary");
  try {
    const res = await apiGet<ListResponse>("/redemptions");
    renderList(res);
  } catch (err) {
    summary.textContent = "读取失败";
    list.innerHTML = `<p class="px-5 py-6 text-xs text-danger">${esc(err instanceof Error ? err.message : "读取失败")}</p>`;
  }
}

function bindForm(): void {
  const form = $<HTMLFormElement>("rd-form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $<HTMLButtonElement>("rd-generate");
    const count = Number.parseInt($<HTMLInputElement>("rd-count").value, 10);
    const days = Number.parseInt($<HTMLInputElement>("rd-days").value, 10);
    const expiresDays = Number.parseInt($<HTMLInputElement>("rd-expire").value, 10);
    const campaign = $<HTMLInputElement>("rd-campaign").value.trim().toUpperCase();
    const note = $<HTMLInputElement>("rd-note").value.trim();

    if (!Number.isFinite(count) || count < 1 || count > 100) {
      showFormMsg("数量需在 1–100 之间。", true);
      return;
    }
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      showFormMsg("会员天数需在 1–365 之间。", true);
      return;
    }
    if (!Number.isFinite(expiresDays) || expiresDays < 1 || expiresDays > 90) {
      showFormMsg("码有效期需在 1–90 天之间。", true);
      return;
    }
    if (campaign && !/^[A-Z0-9_-]+$/.test(campaign)) {
      showFormMsg("活动标识只能包含字母、数字、- 和 _。", true);
      return;
    }

    btn.disabled = true;
    btn.textContent = "生成中…";
    try {
      const res = await apiPost<GenerateResponse>("/redemptions", {
        count,
        days,
        expiresDays,
        campaign,
        note,
      });
      lastBatch = res.codes;
      renderBatch(res.codes);
      $("rd-result").hidden = false;
      $("rd-result-note").textContent =
        `共 ${res.meta.count} 个 · 会员 +${res.meta.days} 天 · 码有效期至 ${fmtTime(res.meta.expiresAt)}` +
        `${res.meta.campaign ? ` · 活动 ${res.meta.campaign}` : ""}。完整兑换码也会保留在左侧列表，可随时复制。`;
      showFormMsg(`已生成 ${res.meta.count} 个兑换码。`, false);
      await loadList();
    } catch (err) {
      showFormMsg(err instanceof Error ? err.message : "生成失败，请稍后重试。", true);
    } finally {
      btn.disabled = false;
      btn.textContent = "生成兑换码";
    }
  });
}

function bindCopy(): void {
  $("rd-codes").addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-copy]");
    if (!btn) return;
    const code = btn.dataset.copy || "";
    if (!code) return;
    if (await copyText(code)) flashCopied(btn);
  });

  const btn = $<HTMLButtonElement>("rd-copy");
  btn.addEventListener("click", async () => {
    if (!lastBatch.length) return;
    if (await copyText(lastBatch.join("\n"))) {
      btn.textContent = "已复制";
      window.setTimeout(() => {
        btn.textContent = "复制全部";
      }, 1500);
    }
  });
}

function bindList(): void {
  $("rd-list").addEventListener("click", async (e) => {
    const copy = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-copy]");
    if (copy) {
      const code = copy.dataset.copy || "";
      if (code && (await copyText(code))) flashCopied(copy);
      return;
    }

    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-revoke]");
    if (!btn || btn.disabled) return;
    const id = btn.dataset.revoke || "";
    const prefix = btn.dataset.prefix || "";
    if (!id) return;
    if (!window.confirm(`撤销后 ${prefix}… 立即失效，确认撤销这个兑换码？`)) return;
    btn.disabled = true;
    try {
      await apiDelete(`/redemptions/${encodeURIComponent(id)}`);
      await loadList();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "撤销失败");
      btn.disabled = false;
    }
  });

  $("rd-reload").addEventListener("click", () => {
    void loadList();
  });
}

export function mountAdminRedemptions(): void {
  if (!bound) {
    bound = true;
    bindForm();
    bindCopy();
    bindList();
  }
  void loadList();
}
