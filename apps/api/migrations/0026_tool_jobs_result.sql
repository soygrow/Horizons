-- 任务逐条结果（目前只有拒绝池重查在写）
--
-- 为什么不用 summary：summary 存的是「最后一行 JSON 摘要」，只有计数
-- （放回 3 / 仍不合格 6 / 异常 1）。后台要逐条显示状态，就必须知道
-- **哪几个域名**属于哪一类，否则只能整批显示一个总数，用户提交完仍然
-- 看不见自己勾的那几行到底怎么了。
--
-- 结构：{"revived":["a.com"],"still":["b.com"],"broken":[],"at":"2026-12-01T..."}
ALTER TABLE tool_jobs ADD COLUMN result TEXT;