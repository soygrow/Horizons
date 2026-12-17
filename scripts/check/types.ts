/**
 * 类型自检：只挡「名字根本不存在」这一类错误。
 *
 * 背景：脚本用 tsx 跑，走 esbuild 剥类型，**不做任何检查**。于是
 * `relaxF is not defined`、`BATCH_RE is not defined` 这种一进热路径就抛的
 * 错误，要等到真实生成时炸出来才知道 —— 一条机会要 3 次判断 + 2 次成稿，
 * 十几分钟起步，还白烧 token。
 *
 * 为什么不全量卡：tsconfig.scripts.json 下还有 60 多个严格度问题（content
 * JSON 结构过宽、D1 helper 返回类型过窄等），它们不影响运行。全量卡会让
 * 这个闸门从第一天就红着，等于没有。先挡住会让脚本直接崩的几类：
 *
 *   TS2304 找不到名字        → xxx is not defined
 *   TS2552 名字相似但不存在
 *   TS2305 模块没有这个导出
 *   TS2307 模块找不到
 *   TS2459 模块声明了但没导出
 *   TS2584 缺少 DOM 全局（document/window）
 *
 * 其余错误照常看得到（打印出来但不阻塞），修干净后再收紧。
 */
import { spawnSync } from "node:child_process";

const FATAL = /TS(2304|2552|2305|2307|2459|2584)\b/;

const tsc = spawnSync(
  process.execPath,
  [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.scripts.json", "--pretty", "false"],
  { encoding: "utf8", cwd: new URL("../..", import.meta.url).pathname },
);

const out = `${tsc.stdout ?? ""}${tsc.stderr ?? ""}`;
const lines = out.split("\n").filter((l) => l.includes("error TS"));
const fatal = lines.filter((l) => FATAL.test(l));

if (fatal.length) {
  console.error(`[types] 存在会让脚本运行时直接抛错的引用问题（${fatal.length} 处）：\n`);
  for (const l of fatal) console.error(`  ${l.trim()}`);
  console.error("\n这类错误 tsx 不会报，跑到那行才炸；改完再提交。");
  process.exit(1);
}

const soft = lines.length - fatal.length;
console.log(
  soft > 0
    ? `[types] 无未定义引用（另有 ${soft} 处类型严格度问题，不影响运行）`
    : "[types] 无未定义引用",
);
