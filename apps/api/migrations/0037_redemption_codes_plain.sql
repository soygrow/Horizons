-- 后台列表需要查看并复制完整兑换码：
-- 0036 只存 sha256 与前缀，明文离开生成响应后无法再看。
-- 这里补一列明文（展示形式 HZN-XXXX-XXXX-XXXX-XXXX）；
-- 老数据该列为 NULL，列表继续显示前缀。码一码一用且有有效期，列表仅在管理员登录后的后台可见。
ALTER TABLE redemption_codes ADD COLUMN code TEXT;
