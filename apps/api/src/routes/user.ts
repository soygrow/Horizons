import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Env } from "../env";
import { verifySession, SESSION_COOKIE } from "../lib/session";
import { countVisible, loadViewer } from "../lib/notices";

export const user = new Hono<{ Bindings: Env }>();

/** 当前登录用户；未登录返回 { user: null } */
user.get("/me", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return c.json({ user: null });
  const session = await verifySession(token, c.env.SESSION_SECRET);
  if (!session) return c.json({ user: null });

  /*
   * 未读数并进这个接口：导航栏本来每个页面就调一次 /api/me，
   * 徽标数据搭车回来，就省掉了每页一次的额外请求。
   *
   * 代价是每页多一次 D1 查询（约 2-4 行读取：users 一行 + 在架通知几行）。
   * 没有可见通知时扫描量接近 0，安静期几乎不花额度。
   *
   * 迁移没跑（新代码配旧库）或库抖动时降级为 0：徽标不显示是小事，
   * 让整个登录态 500 会把导航栏打回「未登录」。
   */
  let notices = { unread: 0, total: 0 };
  try {
    const viewer = await loadViewer(c.env.DB, session.id);
    notices = await countVisible(c.env.DB, session.id, viewer);
  } catch (e) {
    console.warn("[user] notice count failed", e);
  }

  // 用户私有数据，任何一层缓存都不许存
  c.header("cache-control", "no-store");
  return c.json({ user: session, notices });
});
