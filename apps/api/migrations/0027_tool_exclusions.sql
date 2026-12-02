-- 0027 · 工具站黑名单 / 下榜名单
--
-- 两个动作语义不同，共用一张表：
--   blacklisted  明显不是 AI 工具站。采集侧优先于拒绝列表判断：直接跳过，
--                连流量都不买；也不会再被发布回榜单。
--   delisted     人工从线上榜单下掉。采集侧不拦（以后可能重新收录），
--                但发布侧排除，避免下次发布又把它带回来。
--
-- 为什么必须落库而不是删 board_listed 了事：
--   board_listed 是「版本快照」，删掉当前版本的行，下次 publish 从 D1 基线
--   重建时它又会被写回来（基线里还有）。名单是跨版本的长期决定。
--
-- 快照字段（name/url/description/monthly_visits）在拉黑时写入，
-- 后台黑名单列表直接读这张表渲染，不再回查 board_listed。
CREATE TABLE IF NOT EXISTS tool_exclusions (
  board           TEXT NOT NULL DEFAULT 'tools',
  item_key        TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('delisted', 'blacklisted')),
  name            TEXT,
  url             TEXT,
  description     TEXT,
  monthly_visits  INTEGER,
  snapshot_month  TEXT,
  note            TEXT,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (board, item_key)
);

CREATE INDEX IF NOT EXISTS idx_tool_exclusions_kind
  ON tool_exclusions (board, kind, created_at DESC);