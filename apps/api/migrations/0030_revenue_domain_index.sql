-- 0030 · 收入榜详情页按域名点查
--
-- 背景（D1 insights 实测，2026-12-06）：
--   SELECT board, domain, ... FROM revenue_items WHERE batch_id = ? AND domain = ?
--   跑了 787 次、读了 65.6 万行，占总读行 37% —— 是 D1 的第一大开销。
--
--   索引只有 idx_revenue_board (batch_id, board, rank)，domain 不在里面。
--   于是每次查询只能沿 batch_id 把整批 600 多行扫一遍，只为了拿 1–2 行
--   （详情页要判断「这个站在规模榜还是增长榜，或者两个都在」）。
--
-- 加 (batch_id, domain) 之后：787 × 600 行 → 787 × 2 行。

CREATE INDEX IF NOT EXISTS idx_revenue_domain ON revenue_items (batch_id, domain);