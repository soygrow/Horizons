#!/usr/bin/env node
/**
 * SQL 查询计划守卫。
 *
 * 背景（2026-12-03 的一次事故）：
 *   后台每 12 秒轮询一次待审队列，服务端每次都 `SELECT ... FROM board_items
 *   WHERE board = ? ORDER BY updated_at DESC` 把整榜 1000+ 行（每行 1–3KB）读出来，
 *   在 JS 里 filter 完再切片。一天 4000 多次 → 单个查询 9.4M 行读，
 *   直接把 D1 免费版每天 500 万行的读额度打穿，线上榜单整页空掉。
 *
 * 事故的根因不是「SQL 写错」，而是**没人能在改代码时知道一条 SQL 会不会全表扫**。
 * 这个脚本把「查询计划」变成可以断言的东西：本地内存库里灌一遍迁移，
 * 对关键查询跑 EXPLAIN QUERY PLAN ——
 *
 *   - 出现 `SCAN <大表>`（全表扫描）→ 失败
 *   - 出现 `USE TEMP B-TREE FOR ORDER BY`（读全量再排序）→ 失败
 *
 * 不连远程 D1、不消耗任何额度，秒级完成，可以直接挂 CI。
 *
 * 用法：
 *   node scripts/check/sql-plan.mjs
 *   node scripts/check/sql-plan.mjs --verbose
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  console.error("需要 Node ≥ 22.5（内置 node:sqlite），当前 " + process.version);
  process.exit(2);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = join(root, "apps/api/migrations");
const verbose = process.argv.includes("--verbose");

/** 大表：扫一次就是几万行读取，必须走索引 */
const BIG_TABLES = ["board_items", "board_listed", "board_listed_details", "board_item_details"];

/**
 * 关键查询清单：改 SQL 时同步改这里。
 * 每条都对应一个真实调用点，注释写明「为什么必须走索引」。
 */
const QUERIES = [
  {
    name: "后台队列 · 首屏一页（新索引的核心用例）",
    sql: `SELECT item_key, status, kind, name, url, cats, judge, card, updated_at
            FROM board_items WHERE board = 'tools'
           ORDER BY updated_at DESC LIMIT 50`,
    expectIndex: "idx_items_board_updated",
  },
  {
    name: "后台队列 · 按档位分页",
    sql: `SELECT item_key, status, kind, name, url, cats, judge, card, updated_at
            FROM board_items
           WHERE board = 'tools' AND status IN ('enriched','publishing')
           ORDER BY updated_at DESC LIMIT 50 OFFSET 100`,
  },
  {
    name: "轮询短路 · 取最后落库时间",
    sql: `SELECT updated_at FROM board_items WHERE board = 'tools'
           ORDER BY updated_at DESC LIMIT 1`,
    expectIndex: "idx_items_board_updated",
  },
  {
    name: "后台计数 · 按 kind/status 分组",
    sql: `SELECT kind, status, COUNT(*) FROM board_items WHERE board = 'tools'
           GROUP BY kind, status`,
    expectIndex: "idx_items_kind",
  },
  {
    name: "单条详情 · 点查",
    sql: `SELECT item_key, status, kind, name, url, cats, judge, card, updated_at
            FROM board_items WHERE board = 'tools' AND item_key = 'jasper.ai'`,
  },
  {
    name: "构建期 · 导出榜单与详情",
    sql: `SELECT l.item_key, l.rank, d.detail
            FROM board_listed l
            LEFT JOIN board_listed_details d
              ON d.version = l.version AND d.board = l.board AND d.item_key = l.item_key
           WHERE l.version = '2026-11-10T12:00' AND l.board = 'tools'
           ORDER BY l.rank LIMIT 500`,
    expectIndex: "idx_listed_rank",
  },
  {
    name: "构建期 · 读取当前线上快照",
    sql: `SELECT item_key, rank, score, tier, name, url, cats, card
            FROM board_listed WHERE version = '2026-11-10T12:00' AND board = 'tools'
           ORDER BY rank`,
    expectIndex: "idx_listed_rank",
  },
];

function loadSchema(db) {
  const files = readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const skipped = [];
  for (const file of files) {
    const raw = readFileSync(join(MIGRATIONS, file), "utf8");
    // 去掉注释行再按分号切；迁移里没有字符串内含分号的写法
    const body = raw
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    for (const stmt of body.split(";")) {
      const sql = stmt.trim();
      if (!sql) continue;
      try {
        db.exec(sql);
      } catch (e) {
        // D1 专属语法（如 STRICT / 虚拟表）在本地 SQLite 上跑不了，跳过即可：
        // 守卫关心的是 board_items 这类普通表上的索引，跳过不影响结论
        skipped.push(`${file}: ${String(e.message).split("\n")[0].slice(0, 80)}`);
      }
    }
  }
  return { files: files.length, skipped };
}

function plan(db, sql) {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
  return rows.map((r) => String(r.detail ?? "")).join(" | ");
}

function main() {
  const db = new DatabaseSync(":memory:");
  const { files, skipped } = loadSchema(db);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);

  if (!tables.includes("board_items")) {
    console.error("✗ 本地库没建出 board_items，迁移可能整体失败");
    process.exit(1);
  }

  let failed = 0;
  console.log(`迁移 ${files} 个文件已灌入内存库，检查 ${QUERIES.length} 条关键查询\n`);

  for (const q of QUERIES) {
    let detail = "";
    try {
      detail = plan(db, q.sql);
    } catch (e) {
      console.log(`✗ ${q.name}\n    无法生成计划：${e.message}\n`);
      failed += 1;
      continue;
    }

    const problems = [];
    for (const table of BIG_TABLES) {
      if (new RegExp(`\\bSCAN ${table}\\b`).test(detail)) {
        problems.push(`全表扫描 ${table}`);
      }
    }
    if (/USE TEMP B-TREE FOR ORDER BY/.test(detail)) {
      problems.push("排序要建临时 B 树（说明 ORDER BY 没吃到索引顺序）");
    }
    if (q.expectIndex && !detail.includes(q.expectIndex)) {
      problems.push(`没有走预期索引 ${q.expectIndex}`);
    }

    if (problems.length > 0) {
      failed += 1;
      console.log(`✗ ${q.name}\n    ${problems.join("；")}\n    计划：${detail}\n`);
    } else {
      console.log(`✓ ${q.name}`);
      if (verbose) console.log(`    ${detail}`);
    }
  }

  if (skipped.length > 0 && verbose) {
    console.log(`\n跳过的迁移语句（D1 专属语法，共 ${skipped.length} 条）：`);
    for (const s of skipped.slice(0, 10)) console.log(`  · ${s}`);
  }

  if (failed > 0) {
    console.error(`\n✗ ${failed} 条查询没有走索引，请补索引或改写 SQL 后再提交。`);
    process.exit(1);
  }
  console.log("\n✓ 全部关键查询都走了索引");
}

main();