-- 0031 · tool_jobs 按「类型 + 状态」找在跑的作业
--
-- 背景（D1 insights 实测，2026-12-06）：
--   SELECT created_at FROM tool_jobs
--    WHERE kind='publish' AND status IN ('queued','running')
--    ORDER BY created_at DESC LIMIT 1
--
--   publish 82 次 + enrich 75 次 = 157 次，每次 SCAN 194 行返回 0–1 行
--   （打开后台工作台就要跑一次，用来判断流水线是否卡死）。
--
--   表现有索引只有 idx_tool_jobs_created (created_at DESC)，kind / status
--   只能逐行过滤，等于全表扫。
--
-- 加 (kind, status, created_at DESC) 之后：157 × 194 行 → 157 × 0–2 行，
-- 并且 ORDER BY created_at DESC 直接吃索引，不再需要排序。

CREATE INDEX IF NOT EXISTS idx_tool_jobs_kind_status
  ON tool_jobs (kind, status, created_at DESC);