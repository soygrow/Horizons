/**
 * 用户侧通知接口：读列表、标记已读、读配图。
 *
 * 未读数不在这里拿 —— 它并进了 `/api/me`，因为导航栏本来每个页面就调一次，
 * 这样徽标数据零额外请求（见 routes/user.ts）。本文件只在**点开面板**时被调用。
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Env } from "../env";
import type { SessionUser } from "@horizons/shared";
import { SESSION_COOKIE, verifySession } from "../lib/session";
import { DEFAULT_LIST_LIMIT, listVisibleNotices, loadViewer, markSeen } from "../lib/notices";

export const notices = new Hono<{ Bindings: Env }>();

async function currentUser(c: Context<{ Bindings: Env }>): Promise<SessionUser | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  return verifySession(token, c.env.SESSION_SECRET);
}

/** 配图地址：key 存在库里，URL 只暴露文件名 */
export function noticeImageUrl(key: string | null): string | null {
  if (!key) return null;
  const file = key.startsWith("notice/") ? key.slice("notice/".length) : key;
  return `/api/notice-img/${file}`;
}

/**
 * 已登录用户的通知列表。
 *
 * 返回的 `unread` 是**标记已读之前**算出来的：前端先渲染「哪些是新的」，
 * 再调 /seen 把徽标清掉，这样用户能看到刚才哪几条是未读。
 */
notices.get("/", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "unauthorized" }, 401);

  const viewer = await loadViewer(c.env.DB, user.id);
  const rows = await listVisibleNotices(c.env.DB, user.id, viewer, DEFAULT_LIST_LIMIT);
  const unread = rows.filter((r) => r.at > viewer.seenAt).length;

  c.header("cache-control", "no-store");
  return c.json({
    items: rows.map((r) => ({
      id: r.id,
      title: r.title,
      body: r.body,
      imageUrl: noticeImageUrl(r.imageKey),
      linkUrl: r.linkUrl,
      level: r.level,
      pinned: r.pinned,
      // 水位线语义下「读没读」由 at 与 seen_at 比较得出，前端只用来画圆点
      read: r.at <= viewer.seenAt,
      at: r.at,
    })),
    unread,
  });
});

/**
 * 标记已读（水位线推进到此刻）。
 *
 * 幂等且只前进：重复点击、两个标签页同时打开都不会把水位线往回拨。
 */
notices.post("/seen", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "unauthorized" }, 401);

  const now = Date.now();
  await markSeen(c.env.DB, user.id, now);
  return c.json({ ok: true, seenAt: now });
});

/* ------------------------------- 配图读取 ------------------------------- */

/** 只接受上传接口自己写进去的形态，杜绝路径穿越（`..` / 斜杠一律不匹配） */
const IMAGE_FILE_RE = /^[a-z0-9-]{8,64}\.(png|jpe?g|webp)$/i;

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/**
 * 通知配图是公开可读的（群二维码本来就是给所有人扫的），
 * 但 URL 里是不可猜的随机文件名，且不进任何索引，不需要登录态。
 */
export const noticeImages = new Hono<{ Bindings: Env }>();

noticeImages.get("/:file", async (c) => {
  const file = c.req.param("file") ?? "";
  if (!IMAGE_FILE_RE.test(file)) return c.json({ error: "not_found" }, 404);

  const bucket = c.env.ARCHIVE;
  if (!bucket) return c.json({ error: "not_found" }, 404);

  const object = await bucket.get(`notice/${file}`);
  if (!object) return c.json({ error: "not_found" }, 404);

  const ext = (file.split(".").pop() ?? "").toLowerCase();
  return new Response(c.req.method === "HEAD" ? null : object.body, {
    headers: {
      "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream",
      etag: object.httpEtag,
      // 文件名带随机 id，内容永不覆写：换图就是换 key
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
});
