---
name: d1-sql-review
description: Review or write any SQL query against Cloudflare D1 / SQLite in this repo — pagination, index column order, aggregation, polling. Load before writing or modifying a query, before adding a table scan, or when D1 quota / "rows read" looks wrong.
---

# D1 / SQLite 查询写法检查

本仓库的数据访问规则全文在 `docs/21-数据访问性能规范.md`。这个 skill 是它的**可执行摘要**：
写或改任何一条 SQL 之前过一遍，能拦住 95% 的额度事故。

## 什么时候必须加载

- 新增或修改 `db.prepare(...)` / `wrangler d1 execute` / Astro 构建期读库的语句
- 新增会返回多行的接口（尤其是后台列表、轮询）
- 看到 D1 报 `7500 exceeded daily row read limit`
- 有人问「为什么读了几十万行只返回 2 行」

## 三句话判定

1. **SQL 里有没有 `LIMIT`？** 没有且可能返回多行 → 不合格。
2. **JS 里有没有 `filter` / `slice` / `sort` / `.length` 作用在查询结果上？** 有 → 这段逻辑该搬进 SQL。
3. **`ORDER BY` 的列，在索引里紧跟在等值列后面吗？** 不是 → `LIMIT` 救不了你，会先读完再排序。

三条里任意一条踩了就停下来改，不要「先跑通」。

## D1 行读口径（判断依据）

- 全表扫描：表里每一行都算，哪怕只匹配 1 行
- 走索引：每个索引条目算 1 行；回表取列再算 1 行 → **`read/returned = 2` 是正常的**
- `ORDER BY` 没吃到索引：必须先读完整个输入再排序，**`LIMIT` 完全不省读**
- 免费额度 5,000,000 行读/天，UTC 0 点（北京 08:00）重置

所以：`WHERE board=? ORDER BY updated_at DESC` 在 `(board, status, updated_at)` 索引上
只能用到 `board`，等于扫完整个 board。

## 硬规则

| # | 规则 |
|---|---|
| R1 | 列表必须 SQL 分页，禁止「全取 + `slice`」 |
| R2 | `WHERE` / `IN` / `LIKE` / 时间范围写进 SQL，不写进 JS |
| R3 | `ORDER BY` 列必须紧跟在索引的等值列之后 |
| R4 | 轮询接口必须有 `since` / `If-None-Match`，未变化时只读 1 行 |
| R5 | 计数用 `COUNT` / `GROUP BY`，不要读行到内存再 `.length` |
| R6 | 单条取用主键点查，不读整榜 |
| R7 | `SELECT` 不选大字段（`card` / `detail` / `html`），列表页尤其 |
| R8 | 查询与索引**同一个提交**，独立编号迁移文件 |
| R9 | 单次行读预算：点查 ≤5、列表页 ≤200、轮询未变 =1 |
| R10 | 大表：`board_items`、`board_listed`、`board_listed_details`、`board_item_details`、`revenue_*` |

## 反模式 → 正确写法

```ts
// ✗ 整榜读出再切片
const all = await db.prepare("SELECT * FROM board_items WHERE board=?").bind(b).all();
return all.results.slice(start, start + 50);

// ✓ 分页下推，只取需要的列
const { results } = await db.prepare(
  "SELECT item_key, status, name, updated_at FROM board_items" +
  " WHERE board=? ORDER BY updated_at DESC LIMIT ? OFFSET ?"
).bind(b, 50, start).all();
```

```ts
// ✗ 为了一个数字读整榜
const ws = await listWorkspace(db, "tools");
return c.json({ enriched: ws.items.filter(t => t.stage === "enriched").length });

// ✓ 覆盖索引上分组计数
const rows = await db.prepare(
  "SELECT status, COUNT(*) n FROM board_items WHERE board=? GROUP BY status"
).bind(b).all();
```

```ts
// ✗ 12 秒轮询每次都把全量重读一遍
setInterval(() => loadStaging(), 12_000);

// ✓ 带 since 短路：没变就只花 1 行
const head = await db.prepare(
  "SELECT updated_at FROM board_items WHERE board=? ORDER BY updated_at DESC LIMIT 1"
).bind(b).first();
if (since >= (head?.updated_at ?? 0)) return c.json({ unchanged: true });
```

## EXPLAIN QUERY PLAN 怎么读

不花额度：`wrangler d1 execute <db> --local --command "EXPLAIN QUERY PLAN <sql>"`。

| 输出 | 含义 |
|---|---|
| `SCAN t` | 全表扫，几乎总是错 |
| `SEARCH t USING INDEX idx (a=? AND b>?)` | 走索引；检查括号里有没有漏列 |
| `SEARCH t USING COVERING INDEX idx` | 最好，连回表都省了 |
| `USE TEMP B-TREE FOR ORDER BY` | 排序没吃到索引，`LIMIT` 无效 |

## 提交前清单

- [ ] 列表有 `LIMIT`，点查有主键条件
- [ ] 没有「整表读 + 内存筛选/切片/计数」
- [ ] `ORDER BY` 有索引支撑、列顺序对
- [ ] 新索引是同提交的独立迁移
- [ ] 轮询有增量
- [ ] 估算过「行读 × 日调用次数」在预算内

## 例外

构建期、离线重算可以全量读，但必须：不在请求路径上、有缓存或产物落盘、
注释写明「为什么必须全量」。构建期若出现大量行读，先查快照是否命中，而不是接受它。