/**
 * 全站共享的 `/api/me` 结果。
 *
 * 导航栏（昵称头像）和通知铃（未读徽标）都要这份数据。如果各自发一次请求，
 * 每页就多消耗一次 Worker 请求 + 一次 D1 查询 —— 免费额度下这不是可忽略的量。
 * 这里把请求挂在模块级 Promise 上，一次页面加载只打一次，两边 await 同一个结果。
 */

export interface SessionUser {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface NoticeCount {
  unread: number;
  total: number;
}

export interface SessionPayload {
  user: SessionUser | null;
  /** 迁移没跑或库抖动时服务端会省略，前端一律按 0 处理 */
  notices?: NoticeCount;
}

let pending: Promise<SessionPayload> | null = null;

export function getSession(): Promise<SessionPayload> {
  if (!pending) {
    pending = fetch("/api/me", {
      headers: { accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
    })
      .then((res) => (res.ok ? (res.json() as Promise<SessionPayload>) : ({ user: null } as SessionPayload)))
      .catch(() => ({ user: null }) as SessionPayload);
  }
  return pending;
}

/**
 * 强制重取（切回标签页时用）。
 * 只保留「同时发起就复用」的语义，不做时间窗缓存：调用方自己控制频率。
 */
export function refreshSession(): Promise<SessionPayload> {
  pending = null;
  return getSession();
}
