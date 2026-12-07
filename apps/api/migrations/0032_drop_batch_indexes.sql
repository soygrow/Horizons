-- 0032 · 去掉只为「机会榜批次筛选」建的两条索引
--
-- 起因：D1 免费额度按「行写入」计，而写一行要连带维护表上**每一个**索引
-- （官方的口径是索引另算一行）。board_items 上有 5 个索引，写 1 行 = 6 行配额；
-- 2026-12-07 一天用掉 95,492 行、把 10 万/天用尽，页面停了一整天。
--
-- 这两条索引只服务「按 batch 过滤/分组」，而 batch 只出现在机会榜：
--   board_items 里 board='opps' 的行只有 20 条；
--   board_listed 里按 (version, board) 收窄后也只剩几十条。
-- 去掉索引后这两处查询退化成几十行的扫描 —— 读配额 500 万/天，当前才用 76 万，
-- 完全吃得住；换回来的是每次写 board_items / board_listed 少 1/6 的写配额。
--
-- 若将来机会榜的条目涨到几千条、批次的查询变慢，再按需加回来（加之前先确认
-- 写配额是否还紧张）。

DROP INDEX IF EXISTS idx_items_batch;
DROP INDEX IF EXISTS idx_listed_batch;