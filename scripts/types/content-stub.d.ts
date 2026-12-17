/**
 * `content/*.json` 的替身，只给 `pnpm check:types`（tsconfig.scripts.json）用。
 *
 * 本地的 aitools.json 有 31MB、github-web.json 22MB，`resolveJsonModule`
 * 会为它们逐个生成字面量类型，tsc 直接 OOM（2GB 堆）。而 scripts 需要的
 * 只是「这个模块有默认导出」这一个事实，字段结构从不参与类型检查 ——
 * 真正的字段校验在 `scripts/check/` 下的几个用例脚本里做。
 */
declare const content: any;
export default content;
