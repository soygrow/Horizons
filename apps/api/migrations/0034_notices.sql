-- 站内通知：后台发布 + 订阅自动投递
--
-- 两类通知用 trigger 区分，投递方式完全不同：
--   manual       后台点「发布」后按 audience 广播（all / pro / custom），
--                可见性由查询时的受众条件决定，不需要给每个用户写一行。
--   on_subscribe 订阅/买断生效那一刻投递给该用户本人，写一行 notice_deliveries，
--                「订阅后才发」这个语义没法用受众条件表达，只能记账。
--
-- 已读用**水位线**（users.notice_seen_at）而不是逐条已读表：
-- 通知条数极少，未读计算退化成一次小表扫描，省掉一张随用户数×通知数增长的表。
-- 语义是「打开通知面板 = 全部已读」，与「读完后徽标消失」的预期一致。

CREATE TABLE IF NOT EXISTS notices (
  id           TEXT PRIMARY KEY,               -- UUID；订阅自动通知可以有历史多条，各自独立
  trigger      TEXT NOT NULL DEFAULT 'manual', -- manual | on_subscribe
  audience     TEXT NOT NULL DEFAULT 'all',    -- all | pro | custom（仅 manual 使用）
  title        TEXT,                           -- 可空：没有标题时列表只显示正文
  body         TEXT NOT NULL,                  -- 纯文本，前端按纯文本渲染，不解析 Markdown/HTML
  image_key    TEXT,                           -- 可空：R2 对象键 notice/<uuid>.<ext>
  link_url     TEXT,                           -- 可空：二维码扫不动时的兜底入口
  level        TEXT NOT NULL DEFAULT 'info',   -- info | important
  status       TEXT NOT NULL DEFAULT 'draft',  -- draft | published | archived
  pinned       INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER,                        -- 首次发布时刻；下架再上线不重置（避免顺序乱跳）
  expires_at   INTEGER,                        -- 过期自动不可见：群二维码 7 天就会失效
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

-- 列表查询只取已发布，且每次都按 pinned + 时间排序，这条索引覆盖前半段过滤
CREATE INDEX IF NOT EXISTS idx_notices_status_pub
  ON notices (status, published_at);

-- custom 受众的指定用户名单
CREATE TABLE IF NOT EXISTS notice_targets (
  notice_id TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  PRIMARY KEY (notice_id, user_id)
);

-- on_subscribe 的投递台账。主键天然幂等：Paddle 重复投递 webhook 不会重复发
CREATE TABLE IF NOT EXISTS notice_deliveries (
  notice_id    TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  delivered_at INTEGER NOT NULL,
  source       TEXT NOT NULL DEFAULT 'auto',   -- auto（订阅触发）| backfill（后台补给现有 Pro）
  PRIMARY KEY (notice_id, user_id)
);

-- 用户视角查投递记录：按 user_id 反查（未读查询每次页面浏览都会走）
CREATE INDEX IF NOT EXISTS idx_notice_deliveries_user
  ON notice_deliveries (user_id, notice_id);

-- 已读水位线：毫秒时间戳，NULL 表示从未打开过通知面板
ALTER TABLE users ADD COLUMN notice_seen_at INTEGER;
