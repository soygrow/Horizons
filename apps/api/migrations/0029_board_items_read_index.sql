-- 0029 · 给「按 board 取最新一页」补一条能顺着走的索引
--
-- 问题（2026-12-03 D1 洞察里 9.4M rows read 的那条 SQL）：
--   SELECT ... FROM board_items WHERE board = ? ORDER BY updated_at DESC
-- 已有索引只有 idx_items_status (board, status, updated_at DESC)：
-- 前导列能卡住 board，但第二列是 status，ORDER BY updated_at 用不上它，
-- SQLite 只能把该 board 的全部索引条目走一遍，再建临时 B 树排序，
-- 然后**逐行回表**取 card（1–3KB）。1133 行的工作区 → 每次约 2265 行读。
--
-- 补 (board, updated_at DESC) 之后：
--   1. ORDER BY 的结果顺序就是索引顺序，不再有 temp B-tree
--   2. 带 LIMIT 的分页可以扫到 limit 行就停（不回表、不扫完）
--   3. `WHERE board = ? ORDER BY updated_at DESC LIMIT 1`（取「这一榜最后改过的时间」）
--      退化成索引尾部一次点查，1 行
--
-- 写入侧代价：board_items 每个榜每次采集/富化写入多维护一条索引。
-- 免费版 10 万 rows_written/天，tools 榜一次采集 500 行 → 多 500 行写，可接受。

CREATE INDEX IF NOT EXISTS idx_items_board_updated
  ON board_items (board, updated_at DESC);