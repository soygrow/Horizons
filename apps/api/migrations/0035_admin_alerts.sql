-- 站主告警：榜单条目 / 站点健康 / 发布异常，全部落到这一张表。
--
-- 为什么需要它：`board_listed` 没有「下榜」状态列，不在表里就等于下榜，
-- 于是「本期采集缺失」被静默翻译成「下榜」（bonscape.com 那次 1180 → 1179）。
-- 现在自动化只负责**标记 + 提醒**，摘掉条目必须由人在后台点。
--
-- UNIQUE(board, item_key, kind) 是核心：巡检每天跑、发布每期跑，同一件事
-- 不能一天堆一条。重复命中只更新 last_seen_at 并把 hits + 1，
-- hits 本身就是「连续多少天/多少期还在」的证据，不需要另存历史。
--
-- status 的四个值语义：
--   pending   等人决定（顶栏红点只数这个）
--   kept      人工点「保留」，30 天内同类不再提醒
--   ignored   人工点「忽略」，永久不再提醒（除非状态变化重新插入）
--   delisted  人工点「确认下榜」，条目已从 board_listed 摘除
CREATE TABLE IF NOT EXISTS admin_alerts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  board         TEXT NOT NULL DEFAULT '',   -- tools / github / featured / ''（全局）
  item_key      TEXT NOT NULL,              -- 域名 / owner-repo / 版本号
  kind          TEXT NOT NULL,              -- data_missing|site_down|repo_gone|featured_gone|drop_request|board_shrink|job_failed|quota
  level         TEXT NOT NULL DEFAULT 'warn', -- info | warn | critical
  title         TEXT NOT NULL,
  detail        TEXT,                        -- 证据 JSON：HTTP 码、上次访问量、上次名次…
  status        TEXT NOT NULL DEFAULT 'pending',
  hits          INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  -- 上次推送到手机的时刻。critical 立即发，warn 攒到每日汇总，靠这一列去重
  notified_at   INTEGER,
  resolved_at   INTEGER,
  resolved_by   TEXT,
  UNIQUE (board, item_key, kind)
);

-- 后台列表：固定按「未处理 + 级别 + 最近出现」过滤排序
CREATE INDEX IF NOT EXISTS idx_admin_alerts_status
  ON admin_alerts (status, level, last_seen_at DESC);

-- 每日汇总只取还没推送过的 pending 行
CREATE INDEX IF NOT EXISTS idx_admin_alerts_unnotified
  ON admin_alerts (status, notified_at);
