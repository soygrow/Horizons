-- Paddle 客户镜像 + 订阅计划变更明细（见 docs/15-Paddle订阅落地方案.md）
--
-- customers 只解决一件事：拿 ctm_... 反查「这是哪个站内用户」。
-- 之前只有 users.paddle_customer_id 单向映射，客服拿一个 Paddle 客户去查库只能靠邮箱模糊匹配，
-- 邮箱改过就断链。这里以 ctm_ 为主键落一份镜像，webhook 的 customer.created/updated 负责维护。
--
-- scheduled_change_*：区分「期末取消（还没生效）」与「已取消」。
-- Paddle 在期末取消时 status 仍是 active，只带 scheduled_change.action=cancel，
-- 权益必须继续给到期末，不能因为看到 cancel 就收回。

CREATE TABLE IF NOT EXISTS customers (
  customer_id TEXT PRIMARY KEY,      -- ctm_...
  user_id     TEXT,                  -- users.id；能从 custom_data 或邮箱解析出来就写上
  email       TEXT NOT NULL,
  name        TEXT,
  created_at  INTEGER NOT NULL,      -- epoch ms（Paddle created_at，缺失则取落地时间）
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_customers_user ON customers (user_id);
CREATE INDEX IF NOT EXISTS idx_customers_email ON customers (email);

ALTER TABLE subscriptions ADD COLUMN scheduled_change_action TEXT;  -- cancel | pause | resume | NULL
ALTER TABLE subscriptions ADD COLUMN scheduled_change_at INTEGER;   -- 计划生效时刻（epoch ms）