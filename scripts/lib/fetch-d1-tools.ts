/** 子进程入口：从 D1 拉最新工具榜并写入缓存。失败时非零退出，由调用方决定是否兜底。 */
import { fetchToolsFromD1 } from "./d1-tools";

fetchToolsFromD1()
  .then((s) => {
    console.log(`[tools] 已缓存 D1 ${s.version} · ${s.tools.length} 个工具`);
  })
  .catch((e) => {
    console.error(`[tools] 拉取失败：${(e as Error).message}`);
    process.exit(1);
  });