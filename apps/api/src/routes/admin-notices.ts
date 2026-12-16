/**
 * 后台通知管理：发布 / 编辑 / 下架 / 配图上传。
 *
 * 叠在 admin.ts 的登录态与 CSRF 中间件之后，所以这里只做参数校验。
 *
 * 两个刻意的取舍：
 * - **不做草稿版本管理**：改已发布通知的文案就是静默更新，已读的人不会重新变未读。
 *   想提醒用户就新发一条，比引入版本表简单得多。
 * - **配图走 base64 JSON 而不是 multipart**：admin 中间件要求 application/json +
 *   自定义头来防 CSRF，为上传单独放宽一个口子不划算。512KB 的图转 base64 约 700KB，
 *   只有管理员偶尔触发，可接受。
 */
import { Hono } from "hono";
import type { Env } from "../env";
import { backfillDeliveries } from "../lib/notices";
import { noticeImageUrl } from "./notices";

export const adminNotices = new Hono<{ Bindings: Env }>();

/**
 * 迁移没跑的时候 SQL 会报 `no such table`，父级 onError 一律吐 internal_error，
 * 后台只能看到「读取失败」却不知道要去补迁移。这里把这一种错误翻译成人话，
 * 其余异常仍按原样落到父级兜底。
 */
adminNotices.onError((err, c) => {
  const raw = err instanceof Error ? err.message : String(err);
  if (/no such table/i.test(raw)) {
    console.error(`[admin/notices] 缺表：${raw}`);
    return c.json(
      {
        error: "notices_table_missing",
        detail: "数据库还没有 notices 表：先跑迁移 wrangler d1 migrations apply horizons-db --remote",
      },
      503,
    );
  }
  console.error(`[admin/notices] ${c.req.method} ${c.req.path} →`, err instanceof Error ? err.stack : raw);
  return c.json({ error: "internal_error" }, 500);
});

const MAX_TITLE = 60;
const MAX_BODY = 600;
const MAX_TARGETS = 200;
const MAX_IMAGE_BYTES = 512 * 1024;
/** base64 膨胀约 4/3，留一点余量给 dataURL 前缀 */
const MAX_IMAGE_CHARS = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 100;

const IMAGE_KEY_RE = /^notice\/[a-z0-9-]{8,64}\.(png|jpe?g|webp)$/;

type Trigger = "manual" | "on_subscribe";
type Audience = "all" | "pro" | "custom";
type Level = "info" | "important";

interface NoticeDraft {
  trigger: Trigger;
  audience: Audience;
  title: string | null;
  body: string;
  imageKey: string | null;
  linkUrl: string | null;
  level: Level;
  pinned: 0 | 1;
  expiresAt: number | null;
  targets: string[];
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function cleanText(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/\r\n/g, "\n").trim().slice(0, max) : "";
}

/** 只放行 http(s)：后台填错的协议不该被投递到用户浏览器里 */
function cleanUrl(value: unknown): string | null {
  const raw = typeof value === "string" ? value.trim().slice(0, 500) : "";
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function cleanExpires(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function parseDraft(body: Record<string, unknown>): NoticeDraft | { error: string } {
  const trigger = oneOf<Trigger>(body.trigger, ["manual", "on_subscribe"], "manual");
  const audience = oneOf<Audience>(body.audience, ["all", "pro", "custom"], "all");
  const level = oneOf<Level>(body.level, ["info", "important"], "info");

  const text = cleanText(body.body, MAX_BODY);
  if (!text) return { error: "body_required" };

  const imageRaw = typeof body.imageKey === "string" ? body.imageKey.trim() : "";
  if (imageRaw && !IMAGE_KEY_RE.test(imageRaw)) return { error: "invalid_image" };

  const targets = Array.isArray(body.targets)
    ? [...new Set(body.targets.filter((v): v is string => typeof v === "string" && v.length > 0))].slice(
        0,
        MAX_TARGETS,
      )
    : [];
  // custom 却没选人 = 谁也看不见，宁可报错也别发出一条空通知
  if (trigger === "manual" && audience === "custom" && targets.length === 0) {
    return { error: "targets_required" };
  }

  return {
    trigger,
    // 订阅通知的受众是「订阅者本人」，存 all 只是占位，查询时按 trigger 分支
    audience: trigger === "on_subscribe" ? "all" : audience,
    title: cleanText(body.title, MAX_TITLE) || null,
    body: text,
    imageKey: imageRaw || null,
    linkUrl: cleanUrl(body.linkUrl),
    level,
    pinned: body.pinned === true || body.pinned === 1 ? 1 : 0,
    expiresAt: cleanExpires(body.expiresAt),
    targets: trigger === "manual" && audience === "custom" ? targets : [],
  };
}

/** 名单整体替换：先删后插，放在同一个 batch 里原子生效 */
function replaceTargets(env: Env, noticeId: string, targets: string[]): D1PreparedStatement[] {
  const stmts = [env.DB.prepare("DELETE FROM notice_targets WHERE notice_id = ?").bind(noticeId)];
  for (const userId of targets) {
    stmts.push(
      env.DB.prepare("INSERT OR IGNORE INTO notice_targets (notice_id, user_id) VALUES (?, ?)").bind(
        noticeId,
        userId,
      ),
    );
  }
  return stmts;
}

interface NoticeListRow {
  id: string;
  trigger: string;
  audience: string;
  title: string | null;
  body: string;
  image_key: string | null;
  link_url: string | null;
  level: string;
  status: string;
  pinned: number;
  published_at: number | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  reach: number;
  seen: number;
}

/* --------------------------------- 列表 --------------------------------- */

/**
 * 送达/已读统计。
 *
 * `reach` 是受众规模（订阅类 = 台账行数），`seen` 是水位线已越过本条发布时刻的
 * 用户数 —— 水位线只有账号维度，所以 custom 名单的 seen 会包含名单外的人，
 * 这里只作为「大概有多少人看到了」的参考，不做精确漏斗。
 */
adminNotices.get("/", async (c) => {
  const now = Date.now();
  const res = await c.env.DB.prepare(
    `SELECT n.id, n.trigger, n.audience, n.title, n.body, n.image_key, n.link_url,
            n.level, n.status, n.pinned, n.published_at, n.expires_at,
            n.created_at, n.updated_at,
            CASE
              WHEN n.trigger = 'on_subscribe'
                THEN (SELECT COUNT(*) FROM notice_deliveries d WHERE d.notice_id = n.id)
              WHEN n.audience = 'pro'
                THEN (SELECT COUNT(*) FROM users u WHERE u.pro_until > ?)
              WHEN n.audience = 'custom'
                THEN (SELECT COUNT(*) FROM notice_targets t WHERE t.notice_id = n.id)
              ELSE (SELECT COUNT(*) FROM users)
            END AS reach,
            (SELECT COUNT(*) FROM users u
              WHERE u.notice_seen_at IS NOT NULL
                AND u.notice_seen_at >= COALESCE(n.published_at, n.created_at)) AS seen
       FROM notices n
      ORDER BY n.created_at DESC
      LIMIT 100`,
  )
    .bind(now)
    .all<NoticeListRow>();

  const rows = res.results ?? [];

  // custom 名单：一次查完再分组，避免每条通知一次查询。
  // 同时带 id 与邮箱：编辑时要拿 id 原样存回去，只给邮箱会写坏下一轮的名单。
  const targetsByNotice = new Map<string, Array<{ id: string; email: string | null }>>();
  if (rows.length) {
    const tRes = await c.env.DB.prepare(
      `SELECT t.notice_id, t.user_id, u.email
         FROM notice_targets t
         LEFT JOIN users u ON u.id = t.user_id
        ORDER BY u.email`,
    ).all<{ notice_id: string; user_id: string; email: string | null }>();
    for (const t of tRes.results ?? []) {
      const list = targetsByNotice.get(t.notice_id) ?? [];
      list.push({ id: t.user_id, email: t.email });
      targetsByNotice.set(t.notice_id, list);
    }
  }

  c.header("cache-control", "no-store");
  return c.json({
    items: rows.map((r) => ({
      id: r.id,
      trigger: r.trigger === "on_subscribe" ? "on_subscribe" : "manual",
      audience: r.audience,
      title: r.title,
      body: r.body,
      imageKey: r.image_key,
      imageUrl: noticeImageUrl(r.image_key),
      linkUrl: r.link_url,
      level: r.level === "important" ? "important" : "info",
      status: r.status,
      pinned: r.pinned === 1,
      publishedAt: r.published_at,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      reach: r.reach,
      seen: r.seen,
      targets: targetsByNotice.get(r.id) ?? [],
    })),
  });
});

/* --------------------------------- 新建 --------------------------------- */

adminNotices.post("/", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "invalid_json" }, 400);

  const parsed = parseDraft(body);
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);

  // 订阅自动通知只能有一条在架：新的发布时，旧的自动下架，避免一次订阅收到两份二维码
  const publish = body.publish !== false;
  const now = Date.now();
  const id = crypto.randomUUID();

  const stmts: D1PreparedStatement[] = [];
  if (parsed.trigger === "on_subscribe" && publish) {
    stmts.push(
      c.env.DB.prepare(
        "UPDATE notices SET status = 'archived', updated_at = ? WHERE trigger = 'on_subscribe' AND status = 'published'",
      ).bind(now),
    );
  }
  stmts.push(
    c.env.DB.prepare(
      `INSERT INTO notices
         (id, trigger, audience, title, body, image_key, link_url, level, status,
          pinned, published_at, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      parsed.trigger,
      parsed.audience,
      parsed.title,
      parsed.body,
      parsed.imageKey,
      parsed.linkUrl,
      parsed.level,
      publish ? "published" : "draft",
      parsed.pinned,
      publish ? now : null,
      parsed.expiresAt,
      now,
      now,
    ),
  );
  stmts.push(...replaceTargets(c.env, id, parsed.targets));

  await c.env.DB.batch(stmts);
  return c.json({ ok: true, id });
});

/* --------------------------------- 编辑 --------------------------------- */

adminNotices.put("/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "invalid_json" }, 400);

  const existing = await c.env.DB.prepare("SELECT trigger, status FROM notices WHERE id = ?")
    .bind(id)
    .first<{ trigger: string; status: string }>();
  if (!existing) return c.json({ error: "not_found" }, 404);

  const parsed = parseDraft({ ...body, trigger: existing.trigger });
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);

  const now = Date.now();
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE notices
          SET audience = ?, title = ?, body = ?, image_key = ?, link_url = ?,
              level = ?, pinned = ?, expires_at = ?, updated_at = ?
        WHERE id = ?`,
    ).bind(
      parsed.audience,
      parsed.title,
      parsed.body,
      parsed.imageKey,
      parsed.linkUrl,
      parsed.level,
      parsed.pinned,
      parsed.expiresAt,
      now,
      id,
    ),
    ...replaceTargets(c.env, id, parsed.targets),
  ];

  await c.env.DB.batch(stmts);
  return c.json({ ok: true });
});

/* ------------------------- 发布 / 下架 / 删除 ------------------------- */

adminNotices.post("/:id/publish", async (c) => {
  const id = c.req.param("id");
  const now = Date.now();
  const row = await c.env.DB.prepare("SELECT trigger, status FROM notices WHERE id = ?")
    .bind(id)
    .first<{ trigger: string; status: string }>();
  if (!row) return c.json({ error: "not_found" }, 404);

  const stmts: D1PreparedStatement[] = [];
  if (row.trigger === "on_subscribe") {
    stmts.push(
      c.env.DB.prepare(
        "UPDATE notices SET status = 'archived', updated_at = ? WHERE trigger = 'on_subscribe' AND status = 'published' AND id <> ?",
      ).bind(now, id),
    );
  }
  // published_at 只写一次：下架再上线不重置，排序与「已读统计」才稳定
  stmts.push(
    c.env.DB.prepare(
      `UPDATE notices
          SET status = 'published', published_at = COALESCE(published_at, ?), updated_at = ?
        WHERE id = ?`,
    ).bind(now, now, id),
  );

  await c.env.DB.batch(stmts);
  return c.json({ ok: true });
});

adminNotices.post("/:id/archive", async (c) => {
  const id = c.req.param("id");
  const res = await c.env.DB.prepare(
    "UPDATE notices SET status = 'archived', updated_at = ? WHERE id = ?",
  )
    .bind(Date.now(), id)
    .run();
  if (!res.meta.changes) return c.json({ error: "not_found" }, 404);
  return c.json({ ok: true });
});

adminNotices.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const res = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM notice_targets WHERE notice_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM notice_deliveries WHERE notice_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM notices WHERE id = ?").bind(id),
  ]);
  const deleted = res[2]?.meta.changes ?? 0;
  if (!deleted) return c.json({ error: "not_found" }, 404);
  // R2 里的配图不删：key 是随机的、单张只有几十 KB，删错图比留垃圾更麻烦
  return c.json({ ok: true });
});

/** 补给现有 Pro 用户：二维码不必等下一个新人进来才有人扫 */
adminNotices.post("/:id/backfill", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT trigger, status FROM notices WHERE id = ?")
    .bind(id)
    .first<{ trigger: string; status: string }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  if (row.trigger !== "on_subscribe") return c.json({ error: "not_subscribe_notice" }, 400);
  if (row.status !== "published") return c.json({ error: "not_published" }, 400);

  const added = await backfillDeliveries(c.env, id);
  return c.json({ ok: true, added });
});

/* -------------------------------- 配图 -------------------------------- */

/** 按文件头判断真实类型，不信任前端报的 mime */
function detectImageExt(bytes: Uint8Array): "png" | "jpg" | "webp" | null {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "png";
  }
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (
    bytes.length > 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return "webp";
  }
  return null;
}

function base64ToBytes(input: string): Uint8Array | null {
  try {
    const binary = atob(input);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * 上传配图：{ data: "base64 或 dataURL" } → { key, url }
 *
 * 大小上限 512KB：群二维码普遍只有几十 KB，超过这个数基本是截图没裁。
 */
adminNotices.post("/image", async (c) => {
  if (!c.env.ARCHIVE) return c.json({ error: "storage_not_configured" }, 503);

  const body = (await c.req.json().catch(() => null)) as { data?: unknown } | null;
  const raw = typeof body?.data === "string" ? body.data : "";
  if (!raw) return c.json({ error: "image_required" }, 400);
  if (raw.length > MAX_IMAGE_CHARS) return c.json({ error: "image_too_large" }, 413);

  // 允许 dataURL，前端用 FileReader 读出来就是这个形态
  const base64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
  const bytes = base64ToBytes(base64);
  if (!bytes || bytes.length < 100) return c.json({ error: "invalid_image" }, 400);
  if (bytes.length > MAX_IMAGE_BYTES) return c.json({ error: "image_too_large" }, 413);

  const ext = detectImageExt(bytes);
  if (!ext) return c.json({ error: "unsupported_image" }, 415);

  const key = `notice/${crypto.randomUUID()}.${ext}`;
  const contentType = ext === "png" ? "image/png" : ext === "jpg" ? "image/jpeg" : "image/webp";

  await c.env.ARCHIVE.put(key, bytes, { httpMetadata: { contentType } });

  return c.json({ ok: true, key, url: noticeImageUrl(key) });
});
