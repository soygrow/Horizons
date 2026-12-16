import { OPP_PARAMS } from "./params";
import type {
  OppDaInput,
  OppDfInput,
  OppDimensionInput,
  OppFGrade,
  OppFeasibility,
  OppGapInput,
} from "./types";

/** 数值夹取，保留 1 位小数（卡片展示精度） */
export const r1 = (x: number): number => Math.round(x * 10) / 10;
const clamp100 = (x: number): number => Math.min(100, Math.max(0, x));

/**
 * G 三维（7.3）：用户缺口 0.35 / 流程缺口 0.40 / 供给缺口 0.25。
 * 写不出「被排除的是谁 / 断在哪个动作 / 哪个做法更贵」的子维记 0——
 * 这一条是 G 不许模型凑分的唯一执行手段。
 */
export function computeGap(gap: OppGapInput): { G: number; parts: { user: number; flow: number; biz: number }; zeroed: string[] } {
  const zeroed: string[] = [];
  const user = gap.user && gap.user.who.trim() ? clamp100(gap.user.score) : 0;
  const flow = gap.flow && gap.flow.breakPoint.trim() ? clamp100(gap.flow.score) : 0;
  const biz = gap.biz && gap.biz.pricingGap.trim() ? clamp100(gap.biz.score) : 0;
  if (user === 0) zeroed.push("user");
  if (flow === 0) zeroed.push("flow");
  if (biz === 0) zeroed.push("biz");

  const w = OPP_PARAMS.G_WEIGHTS;
  return { G: r1(w.user * user + w.flow * flow + w.biz * biz), parts: { user, flow, biz }, zeroed };
}

/**
 * M 商业化（7.2.3）：按 wtp_layer 限顶 → 免费替代命中打乘数 → 支付渠道未验证再打折。
 * 只有定价页的证据最多到 ①（55 分），不会被当成"已验证付费"。
 */
export function computeMonetize(dim: OppDimensionInput): { M: number; flags: string[] } {
  const flags: string[] = [];
  const cap = OPP_PARAMS.M_CAP[dim.wtp_layer] ?? 0;
  let M = Math.min(clamp100(dim.monetize), cap);
  if (dim.wtp_layer === "none") flags.push("wtp_none_M0");
  if (clamp100(dim.monetize) > cap) flags.push(`wtp_cap_${cap}`);

  for (const hit of dim.free_alternative_hits ?? []) {
    M *= OPP_PARAMS.M_FREE_ALT[hit] ?? 1;
    flags.push(`free_alt_${hit}`);
  }
  if (dim.payment_verified === false) {
    M *= OPP_PARAMS.M_UNVERIFIED_PAYMENT;
    flags.push("payment_unverified_x0.85");
  }
  return { M: r1(M), flags };
}

/**
 * T 时机（7.4）：T = 100 × T_cap × 闭合 × 窗口权重。
 * 闭合=0 时 T 直接 0——能力变了但没闭合任何任务缺口的，不算时机。
 */
export function computeTiming(t: OppDimensionInput["timing"]): { T: number; flags: string[] } {
  const flags: string[] = [];
  const tCap = Math.min(1, Math.max(0, t.t_cap));
  if (t.closure === 0) {
    flags.push("closure_none_T0");
    return { T: 0, flags };
  }
  const window = t.in_window ? OPP_PARAMS.T_WINDOW.inside : OPP_PARAMS.T_WINDOW.outside;
  if (!t.in_window) flags.push("outside_window_x0.7");
  return { T: r1(100 * tCap * t.closure * window), flags };
}

/**
 * V 综合分（7.2）：V = 0.30D + 0.25G + 0.25M + 0.20T。
 * F 不在此函数里，也不在权重表里——它只是门槛，不参与加权（7.2.1）。
 */
export function computeV(parts: { D: number; G: number; M: number; T: number }): number {
  const w = OPP_PARAMS.V_WEIGHTS;
  return r1(
    w.demand * clamp100(parts.D) +
      w.gap * clamp100(parts.G) +
      w.monetize * clamp100(parts.M) +
      w.timing * clamp100(parts.T),
  );
}

/* ------------------------------ 独立门槛 ------------------------------ */

/**
 * F 技术可行（7.5.1）：先四问，再看工期分档；C 档需要三条例外同时成立。
 *
 * `allowCWithoutException` 是「保底模式」：只放宽最后那道「三条例外必须同时成立」。
 * 前面两道不放宽 —— `hardStop`（硬约束）与四问（能不能独立做完）是事实判断，
 * 放宽等于让做不出来的机会上线；三条例外只是商业规模的汇总，C 档允许「分数一般
 * 但事实扎实」。默认关闭，只有每日自动流水线在 0 条通过时才打开。
 */
export function evaluateF(
  f: OppFeasibility,
  options: { allowCWithoutException?: boolean } = {},
): {
  ok: boolean;
  grade: OppFGrade;
  code?: string;
  detail?: string;
} {
  if (f.hardStop) return { ok: false, grade: "C", code: "F_HARD_CONSTRAINT", detail: "命中任一硬约束" };
  const failed: string[] = [];
  if (!f.independent) failed.push("能否独立实现");
  if (!f.noUncontrolledResource) failed.push("是否依赖不可控资源");
  if (!f.maintainable) failed.push("是否需要持续维护");
  if (!f.riskAcceptable) failed.push("风险是否可接受");
  if (failed.length) {
    return { ok: false, grade: "C", code: "F_FOUR_QUESTIONS", detail: failed.join(" / ") };
  }

  if (f.mvpWeeks <= OPP_PARAMS.F_WEEKS.A) return { ok: true, grade: "A" };
  if (f.mvpWeeks <= OPP_PARAMS.F_WEEKS.B && f.externalDeps === 0) return { ok: true, grade: "B" };

  const ex = f.cException;
  const exceptionOk = Boolean(
    ex &&
      ex.t1ThreeConditions &&
      ex.daComplete &&
      (ex.priceUsdYear >= OPP_PARAMS.C_EXCEPTION.priceUsdYear || ex.oneOffUsd >= OPP_PARAMS.C_EXCEPTION.oneOffUsd),
  );
  if (exceptionOk || options.allowCWithoutException) return { ok: true, grade: "C" };
  return { ok: false, grade: "C", code: "F_C_EXCEPTION", detail: "C 档三条例外未同时成立" };
}

/** DF 经营可行（7.5.2）：五项否决清单，命中任一即 DF_min 不通过 */
export function evaluateDF(df: OppDfInput): { ok: boolean; hits: string[] } {
  const hits: string[] = [];
  if (df.offlineDelivery) hits.push("需线下交付");
  if (df.enterpriseSales) hits.push("需一对一企业销售");
  if (df.customPerOrder) hits.push("每单定制");
  if (df.complianceMaintenance) hits.push("需持续合规维护");
  if (df.oncallSupport) hits.push("需 7×24 运维");
  return { ok: hits.length === 0, hits };
}

/** DA 分销可达（7.5.4）：三项都要有具体指认，缺项不打勾、不给平均值 */
export function evaluateDA(da: OppDaInput): { ok: boolean; missing: string[]; vague: string[] } {
  const missing: string[] = [];
  const vague: string[] = [];
  const check = (label: string, item: OppDaInput["where"]): void => {
    if (!item) {
      missing.push(label);
      return;
    }
    if (!item.ref.trim()) missing.push(`${label}(缺具体名称/网址)`);
    else if (!item.scale.trim()) vague.push(`${label}(缺量级数字)`);
    else if (!item.reason.trim()) vague.push(`${label}(缺可反驳理由)`);
  };
  check("①用户在哪里", da.where);
  check("②如何触达", da.how);
  check("③是否触达得起", da.affordable);
  return { ok: missing.length === 0 && vague.length === 0, missing, vague };
}
