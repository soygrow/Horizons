import type { OppProductStatus, OppStatus } from "./types";

/**
 * 生命周期状态机（12.1 / 12.2）。
 * 关键点：机会状态与产品状态是两个字段，不许合并；
 * 「已验证」只能由外部可核验证据触发，不能由机会状态自动推导。
 */

export const OPP_STATUS_FLOW: Record<OppStatus, readonly OppStatus[]> = {
  新发现: ["研究中", "已失效"],
  研究中: ["待验证", "已失效"],
  待验证: ["可尝试", "已失效"],
  可尝试: ["已验证", "研究中", "已失效"],
  已验证: ["已失效"],
  // 已失效只能经 reopen_condition 的显式检查后回到研究中（12.2）
  已失效: ["研究中"],
};

export const OPP_PRODUCT_FLOW: Record<OppProductStatus, readonly OppProductStatus[]> = {
  未认领: ["开发中"],
  开发中: ["已上线", "已停止"],
  已上线: ["已获得付费用户", "已停止"],
  已获得付费用户: ["已停止"],
  已停止: ["开发中"],
};

export interface OppLifecycleRecord {
  opportunity_status: OppStatus;
  product_status?: OppProductStatus;
  invalid_reason?: string;
  reopen_condition?: string;
}

export interface OppTransitionResult {
  ok: boolean;
  code?: string;
  detail?: string;
}

/** 机会状态流转校验：非法流转直接报错，不允许"先改了再说" */
export function canTransition(from: OppStatus, to: OppStatus, record: Pick<OppLifecycleRecord, "invalid_reason" | "reopen_condition">): OppTransitionResult {
  const allowed = OPP_STATUS_FLOW[from];
  if (!allowed) return { ok: false, code: "STATUS_UNKNOWN", detail: `未知状态 ${String(from)}` };
  if (!allowed.includes(to)) {
    return { ok: false, code: "STATUS_ILLEGAL", detail: `${from} → ${to} 不在允许的流转里` };
  }
  if (to === "已失效" && !record.invalid_reason?.trim()) {
    return { ok: false, code: "STATUS_NO_REASON", detail: "进入已失效必须写 invalid_reason" };
  }
  if (to === "已失效" && !record.reopen_condition?.trim()) {
    return { ok: false, code: "STATUS_NO_REOPEN", detail: "进入已失效必须写 reopen_condition（否则等于永久删除）" };
  }
  return { ok: true };
}

export function canTransitionProduct(from: OppProductStatus, to: OppProductStatus): OppTransitionResult {
  const allowed = OPP_PRODUCT_FLOW[from];
  if (!allowed) return { ok: false, code: "PRODUCT_STATUS_UNKNOWN", detail: `未知状态 ${String(from)}` };
  if (!allowed.includes(to)) {
    return { ok: false, code: "PRODUCT_STATUS_ILLEGAL", detail: `${from} → ${to} 不在允许的流转里` };
  }
  return { ok: true };
}

/** 组合含义（12.2）：四种组合必须能一眼区分，页面文案按这个渲染 */
export function describeCombination(record: OppLifecycleRecord): string {
  const o = record.opportunity_status;
  const p = record.product_status ?? "未认领";
  if (o === "已验证" && (p === "已上线" || p === "已获得付费用户")) return "已跑通：有人做过且收到钱";
  if (o === "已验证" && (p === "未认领" || p === "开发中")) return "值得做但还没人做";
  if (o !== "已验证" && p === "开发中") return "有人在做，但市场条件未完全验证";
  if (o === "已失效" && p === "已获得付费用户") return "历史验证过，现在条件已变";
  return "未验证，也无人推进";
}
