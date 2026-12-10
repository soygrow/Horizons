/**
 * 会员判定：站点 Worker 与 API Worker 共用同一份实现。
 *
 * 为什么必须共用：一旦站点按「有没有 cookie」判、API 按「pro_until」判，
 * 两条口径漂移出来的缝隙就是绕过付费墙的入口。
 *
 * 判定口径（唯一一条）：
 *   会员 = 会话签名有效 && 未过期 && D1 里 pro_until > now
 *
 * 两个刻意为之的例外：
 *
 * 1. **没配 SESSION_SECRET 或没绑 D1 时谁都不拦**（`enforced: false`）。
 *    否则一次漏配 secret 的发布就会把全站锁死，那比漏锁严重得多。
 *    调用方必须写 `if (state.enforced && !state.member) 拦`，不能只看 member。
 * 2. **D1 查询异常时按会员放行**（`reason: "db_error"`）。
 *    这是唯一的 fail-open：宁可让极少数人蹭到一次全量，
 *    也不能让付了钱的用户在 D1 抖动时被挡在自己买的东西外面。
 *
 * 不做的判定：UA / Referer / IP / 地域。只认签名 cookie ——
 * 任何「按 UA 放行爬虫」的写法都等于给伪造 UA 的人开门。
 */

export const SESSION_COOKIE = "hzn_session";

export interface MemberSession {
  id: string;
  email?: string | null;
  name?: string | null;
  avatarUrl?: string | null;
}

export type MemberReason =
  /** 有效会话 + pro_until 未过期 */
  | "member"
  /** 没有 cookie / cookie 里没有会话 */
  | "anonymous"
  /** 签名无效或已过期 */
  | "expired"
  /** 签名有效，但没付过钱或已过期 */
  | "unpaid"
  /** 查库失败，按会员放行（唯一 fail-open） */
  | "db_error"
  /** 没配密钥或没绑库，门禁未启用 */
  | "not_configured";

export interface MemberState {
  member: boolean;
  /** 门禁是否生效。false 时调用方必须放行，否则会把整站锁死 */
  enforced: boolean;
  reason: MemberReason;
  user: MemberSession | null;
  proUntil: number | null;
}

interface MemberDb {
  prepare(sql: string): {
    bind(...values: unknown[]): { first<T = Record<string, unknown>>(): Promise<T | null> };
  };
}

export interface MemberEnv {
  SESSION_SECRET?: string;
  DB?: MemberDb;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/* ------------------------------ cookie / base64 ------------------------------ */

/** 从 Cookie 头里取一个值；同名多次出现时取第一个 */
export function readCookieValue(header: string | null | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

export function base64UrlEncode(input: Uint8Array | ArrayBuffer): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 返回值必须是 `Uint8Array<ArrayBuffer>`：crypto.subtle.verify 不接受 ArrayBufferLike */
function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> | null {
  try {
    const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/* --------------------------------- 会话验签 --------------------------------- */

/**
 * 校验 HS256 会话，返回用户；任何异常都返回 null。
 *
 * 三处必须成立的检查，少任何一处都是伪造入口：
 *  1. header.alg 必须**恰好**是 HS256（否则 alg:none / RS256 混用可绕过签名）
 *  2. 用 crypto.subtle.verify 做常量时间比较（不要自己逐字节比）
 *  3. exp 用服务端时间比对，不看 payload 里的其他时间字段
 */
export async function verifySessionToken(
  token: string,
  secret: string,
  now: number = Date.now(),
): Promise<MemberSession | null> {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts;
  if (!h || !p || !sig) return null;

  const sigBytes = base64UrlDecode(sig);
  if (!sigBytes) return null;
  const headerBytes = base64UrlDecode(h);
  if (!headerBytes) return null;

  let header: { alg?: unknown; typ?: unknown };
  try {
    header = JSON.parse(decoder.decode(headerBytes)) as { alg?: unknown };
  } catch {
    return null;
  }
  if (header.alg !== "HS256") return null;

  let ok = false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    ok = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(`${h}.${p}`));
  } catch {
    return null;
  }
  if (!ok) return null;

  const payloadBytes = base64UrlDecode(p);
  if (!payloadBytes) return null;

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(decoder.decode(payloadBytes)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const exp = typeof payload.exp === "number" ? payload.exp : 0;
  if (!exp || exp * 1000 <= now) return null;
  if (typeof payload.id !== "string" || !payload.id) return null;

  return {
    id: payload.id,
    email: typeof payload.email === "string" ? payload.email : null,
    name: typeof payload.name === "string" ? payload.name : null,
    avatarUrl: typeof payload.avatarUrl === "string" ? payload.avatarUrl : null,
  };
}

/* --------------------------------- 判定入口 --------------------------------- */

const SECRET_MIN_LENGTH = 16;

/**
 * 解析请求身份。任何需要「这个人能不能看全量」的地方都只能调它。
 *
 * @param cookieHeader 原始 Cookie 头（不要传解析后的对象，保持单一入口）
 */
export async function resolveMember(
  cookieHeader: string | null | undefined,
  env: MemberEnv,
  now: number = Date.now(),
): Promise<MemberState> {
  const secret = (env.SESSION_SECRET ?? "").trim();
  const db = env.DB;

  if (!secret || secret.length < SECRET_MIN_LENGTH || !db) {
    return { member: false, enforced: false, reason: "not_configured", user: null, proUntil: null };
  }

  const token = readCookieValue(cookieHeader, SESSION_COOKIE);
  if (!token) {
    return { member: false, enforced: true, reason: "anonymous", user: null, proUntil: null };
  }

  const user = await verifySessionToken(token, secret, now);
  if (!user) {
    return { member: false, enforced: true, reason: "expired", user: null, proUntil: null };
  }

  let proUntil: number | null = null;
  try {
    const row = await db
      .prepare("SELECT pro_until FROM users WHERE id = ?")
      .bind(user.id)
      .first<{ pro_until: number | null }>();
    proUntil = typeof row?.pro_until === "number" ? row.pro_until : null;
  } catch {
    return { member: true, enforced: true, reason: "db_error", user, proUntil: null };
  }

  if (proUntil !== null && proUntil > now) {
    return { member: true, enforced: true, reason: "member", user, proUntil };
  }
  return { member: false, enforced: true, reason: "unpaid", user, proUntil };
}

/** 供日志/埋点用的一行摘要，不含邮箱等个人信息 */
export function describeMember(state: MemberState): string {
  return `${state.reason}${state.enforced ? "" : "(unenforced)"}`;
}