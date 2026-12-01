/**
 * 出口自检：pnpm trends:collect --probe（可加 --geo JP）
 *
 * 被限流时日志里只有一句「批量 429」，看不出是「这个 IP 被 Google 挡了」
 * 还是「拿不到 cookie」还是「整个域名不通」。这里按真实采集的顺序
 * 逐个出口走一遍，并把结果拆成四列：
 *
 *   RSS      同域、不挑会话 —— 通了说明域名没被整体拉黑
 *   HTML     explore 页，唯一会被机器人判定拦住的一层（只为发 NID）
 *   API 无cookie / API 有cookie —— 两列一比就知道 HTML 那层能不能跳过
 *
 * 判定看「点」：>0 才算这个出口真能采曲线。
 */
import "../config";
import { exitCount, useExit } from "../proxy";
import { cookieSummary, probeExit, sleep, type ExitProbe } from "./http";

export async function runProbe(geo = "US"): Promise<void> {
  const total = exitCount();
  console.log(`[probe] 出口 ${total} 个（geo=${geo}）· 会话 ${cookieSummary()}`);
  if (total === 1) {
    console.log("[probe] 只有 1 个出口：被限流时只能原地等解封，配 TRENDS_PROXY 才能换 IP");
  }

  const verdicts: ExitProbe[] = [];
  for (let i = 0; i < total; i++) {
    useExit(i);
    const r = await probeExit(geo);
    verdicts.push(r);
    const detail = [
      `RSS ${r.rss || "-"}${r.rssItems ? `(${r.rssItems})` : ""}`,
      `HTML ${r.html || "-"}${r.nid ? "+NID" : ""}`,
      `API无cookie ${r.anon || "-"}`,
      `API有cookie ${r.authed || "-"}`,
      `点 ${r.points}`,
      `${r.ms}ms`,
    ].join(" · ");
    console.log(`[probe] ${r.ok ? "OK " : "BAD"} ${r.exit.padEnd(22)} ${detail} → ${r.note}`);
    if (i < total - 1) await sleep(2000);
  }

  const good = verdicts.filter((v) => v.ok);
  /** 四列摆开之后，结论其实只有几种，直接说出来省掉人工比对 */
  const diagnose = (): void => {
    const anyRss = verdicts.some((v) => v.rssItems > 0);
    const htmlBlocked = verdicts.every((v) => v.html !== 200);
    const anonOk = verdicts.some((v) => v.anon === 200);
    const authedOk = verdicts.some((v) => v.authed === 200);
    if (anyRss && !authedOk && !anonOk) {
      console.log("[probe] 结论：RSS 通、接口不通 —— 被挡的是接口层，不是域名");
    } else if (htmlBlocked && (anonOk || authedOk)) {
      console.log("[probe] 结论：HTML 页被挡但接口可用 —— 可以整段跳过 explore 页，429 路径消失");
    } else if (anyRss && !anonOk && !authedOk && verdicts.some((v) => v.anon === 429)) {
      console.log("[probe] 结论：同一出口下 RSS 通、接口 429 —— 限流按接口判，换出口或等解封");
    }
  };

  console.log("");
  if (good.length > 0) {
    const viaAnon = good.filter((v) => v.via === "anon").map((v) => v.exit);
    console.log(`[probe] 可用出口 ${good.length}/${total}：${good.map((v) => v.exit).join("、")}`);
    if (viaAnon.length > 0) {
      console.log(`[probe] 其中免 cookie 就能采：${viaAnon.join("、")}（HTML 页不必再碰）`);
    }
    if (total === 1) {
      console.log('[probe] 想留冗余就在 .env.local 加：TRENDS_PROXY="direct,http://127.0.0.1:7890"');
    }
    diagnose();
  } else if (verdicts.every((v) => /fetch failed|timeout|ECONN|ENOTFOUND|socket|TLS/i.test(v.note))) {
    console.log("[probe] 出口根本连不上 Google（网络或代理问题），先修网络再谈限流");
  } else {
    console.log("[probe] 没有可用出口：当前 IP 已被 Google 挡住，等 30–60 分钟或换一个住宅 IP");
    diagnose();
  }
  useExit(0);
}