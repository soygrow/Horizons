-- 0028 · 收入信号榜的批次式数据层
--
-- 为什么不复用 board_listed / config.current_version：
--   全局版本指针是「所有榜共用一个 version」。收入榜每天都能重算，
--   一旦推进版本号，aitools / trends / github 在新版本下没有行，
--   站点当场空榜。要共用就得每次发布把另外几千行整表复制一遍（约 7.6 千行写入），
--   为一张派生榜付这个代价不值。
--
-- 所以收入榜自带一套「批次」：重算产出一个 draft 批次，预览读 draft，
-- 发布只切一个指针。和 AI 工具榜的操作流程一致（重算 → 预览 → 发布），
-- 但物理上隔离，发布收入榜永远不会影响其他榜。
--
-- 三张表：
--   ① revenue_batches  批次（草稿 / 已发布 / 已归档）
--   ② revenue_items    每批次每榜每站一行，card 存页面要的全部字段
--   ③ tool_payments    收款渠道检测结果（独立于批次，抓一次复用很久）

CREATE TABLE IF NOT EXISTS revenue_batches (
  id           TEXT PRIMARY KEY,          -- 2026-12-03T10:15:00（UTC 秒）
  status       TEXT NOT NULL,             -- draft | published | archived | failed
  stats        TEXT NOT NULL DEFAULT '{}',-- JSON：条数、信号分位、数据源版本
  note         TEXT,
  actor        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  published_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_revenue_batches_status ON revenue_batches (status, created_at DESC);

CREATE TABLE IF NOT EXISTS revenue_items (
  batch_id  TEXT NOT NULL,
  board     TEXT NOT NULL,                -- scale | growth
  domain    TEXT NOT NULL,
  rank      INTEGER NOT NULL,
  signal    INTEGER NOT NULL,
  tier      TEXT NOT NULL,
  name      TEXT NOT NULL,
  category  TEXT,
  card      TEXT NOT NULL,                -- JSON：列表与详情共用的展示字段
  PRIMARY KEY (batch_id, board, domain)
);
-- 列表页永远是「一个批次 + 一个榜 + 按名次」，索引前缀必须是这两列
CREATE INDEX IF NOT EXISTS idx_revenue_board ON revenue_items (batch_id, board, rank);

-- 收款渠道：抓官网首页与定价页，正则匹配支付服务商脚本
--   providers   JSON string[]，如 ["Stripe"]
--   checkout    self-serve（有公开收银台）| sales-led（只有咨询/预约）| unknown
--   evidence    命中的脚本/链接片段，后台排查用，不上页面
CREATE TABLE IF NOT EXISTS tool_payments (
  domain     TEXT PRIMARY KEY,
  providers  TEXT NOT NULL DEFAULT '[]',
  checkout   TEXT NOT NULL DEFAULT 'unknown',
  evidence   TEXT,
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tool_payments_checked ON tool_payments (checked_at);