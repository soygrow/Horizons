-- 兑换码：管理员生成、一码一用，兑换后给 users.pro_until 加时长。
--
-- 安全口径：
-- - 库里只存 sha256(规范化后的码)，不存明文；明文只在生成响应里返回一次。
-- - 一码一用靠 UPDATE ... WHERE used_by IS NULL 的条件写 + D1 batch 原子事务保证。
-- - prefix 只存明文前 8 位，后台列表用来辨认是哪一批的码，无法据此还原完整码。

CREATE TABLE IF NOT EXISTS redemption_codes (
  id            TEXT PRIMARY KEY,      -- 随机 UUID，后台列表 / 撤销用
  code_hash     TEXT NOT NULL UNIQUE,  -- sha256(规范化码) 小写十六进制
  prefix        TEXT NOT NULL,         -- 展示用前缀，如 HZN-A3K9
  days          INTEGER NOT NULL,      -- 兑换后增加的会员天数
  campaign      TEXT NOT NULL DEFAULT '', -- 活动 / 批次标识；同用户同活动限兑一次
  note          TEXT,                  -- 后台备注（发给谁、什么活动）
  expires_at    INTEGER NOT NULL,      -- 码本身可兑换截止（epoch ms）
  created_at    INTEGER NOT NULL,      -- epoch ms
  used_by       TEXT,                  -- 兑换用户 users.id；NULL = 未使用
  used_at       INTEGER,
  redemption_id TEXT                   -- 本次兑换的随机 nonce，原子事务关联用
);

CREATE INDEX IF NOT EXISTS idx_redemption_codes_created ON redemption_codes (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_redemption_codes_campaign ON redemption_codes (campaign);
CREATE INDEX IF NOT EXISTS idx_redemption_codes_used_by ON redemption_codes (used_by);

-- 兑换记录：审计 + 「同一用户同一活动只能兑一次」的兜底约束。
-- 用 partial unique index：campaign 为空的活动不做限兑（管理员留空即不限制）。
CREATE TABLE IF NOT EXISTS redemptions (
  id          TEXT PRIMARY KEY,
  code_id     TEXT NOT NULL UNIQUE,   -- 一个码最多对应一条兑换记录
  user_id     TEXT NOT NULL,
  campaign    TEXT NOT NULL DEFAULT '',
  days        INTEGER NOT NULL,
  pro_until   INTEGER NOT NULL,       -- 兑换后的会员到期时间
  ip_hash     TEXT,                   -- sha256(IP)，不存原始 IP
  redeemed_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_redemptions_user_campaign
  ON redemptions (user_id, campaign)
  WHERE campaign <> '';

CREATE INDEX IF NOT EXISTS idx_redemptions_redeemed ON redemptions (redeemed_at DESC);

-- 兑换失败限流：按 ip / user 双维度，窗口内失败达到上限即封锁一段时间。
CREATE TABLE IF NOT EXISTS redeem_limits (
  limit_key     TEXT PRIMARY KEY,      -- 'ip:<sha256>' 或 'user:<id>'
  fails         INTEGER NOT NULL DEFAULT 0,
  window_start  INTEGER NOT NULL,      -- 当前窗口起点（epoch ms）
  blocked_until INTEGER                -- 封锁截止（epoch ms），NULL = 未封锁
);
