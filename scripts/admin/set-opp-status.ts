/**
 * 机会状态流转：把一条已发布记录从 A 态改到 B 态（23 号 12.1 / 12.2）。
 *
 *   pnpm tsx scripts/admin/set-opp-status.ts --slug ai-xxx --to 已失效 \
 *     --reason "平台收紧接口权限，抓取链断" --reopen "开放官方 API 且按次计费"
 *
 *   pnpm tsx scripts/admin/set-opp-status.ts --slug ai-xxx --to 研究中
 *
 * 为什么不做「删除」：下架一条机会等于让读者以为它没存在过。状态是判断的延续——
 * 写清死因与重开条件，一年后还能回答「当初为什么没做」。因此进「已失效」必须
 * 同时给出原因和重开条件，缺一项就拒绝写入，这是本脚本唯一的硬约束。
 *
 * 流程与发布一致：hydrate（D1 → 文件）→ 改这一条 → publish-opps 回写 D1。
 * 状态改完必须重新发布，否则站点还是旧标签。
 */
import "../fetch/config";

import fs from "node:fs";
import path from "node:path";

import { OPP_STATUS_FLOW, canTransition, type OppStatus } from "@horizons/shared/opportunity";

import { hydrateOppsToFile } from "./hydrate-opps";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OPPS_PATH = path.join(ROOT, "content/opportunities.json");
const STATUSES = Object.keys(OPP_STATUS_FLOW) as OppStatus[];

interface OppRecord {
  slug: string;
  status?: string;
  opportunity_status?: string;
  invalid_reason?: string;
  reopen_condition?: string;
  status_updated_at?: string;
  [key: string]: unknown;
}

interface Payload {
  opportunities: OppRecord[];
  [key: string]: unknown;
}

/** 手写参数解析：只有 4 个参数，不值得引一个库 */
function arg(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return "";
  return (process.argv[i + 1] ?? "").trim();
}

function die(code: string, detail: string): never {
  console.error(JSON.stringify({ ok: false, code, detail }, null, 2));
  process.exit(1);
}

async function main(): Promise<void> {
  const slug = arg("slug");
  const to = arg("to") as OppStatus;
  const reason = arg("reason");
  const reopen = arg("reopen");

  if (!slug) die("ARG_MISSING", "缺少 --slug");
  if (!STATUSES.includes(to)) die("ARG_BAD_STATUS", `--to 必须是：${STATUSES.join(" / ")}`);

  /* 文件名是唯一真源，先按 D1 重新落盘，避免在一个陈旧快照上改 */
  const hydrated = await hydrateOppsToFile();
  const payload = JSON.parse(fs.readFileSync(OPPS_PATH, "utf8")) as Payload;
  const opp = payload.opportunities.find((o) => o.slug === slug);
  if (!opp) die("NOT_FOUND", `线上榜单里没有 ${slug}（hydrate 后 ${hydrated} 条）`);

  /*
   * 历史记录没有状态字段。对它们不做「假装从新发现走过来」的流转校验，
   * 只记一条初始化，但仍要过「已失效必须有死因与重开条件」这道闸。
   */
  const from = (opp.status ?? opp.opportunity_status ?? "") as OppStatus | "";
  if (from) {
    if (from === to) die("NOOP", `已经是「${to}」，没有需要改的`);
    const check = canTransition(from, to, {
      invalid_reason: reason || opp.invalid_reason,
      reopen_condition: reopen || opp.reopen_condition,
    });
    if (!check.ok) die(check.code ?? "STATUS_ILLEGAL", check.detail ?? `${from} → ${to} 不被允许`);
  } else if (to === "已失效" && (!reason || !reopen)) {
    die("STATUS_NO_REASON", "进「已失效」必须同时给 --reason 与 --reopen");
  }

  opp.status = to;
  /* 两个命名都写：站点读 status，契约与流水线读 opportunity_status */
  opp.opportunity_status = to;
  opp.status_updated_at = new Date().toISOString();
  if (reason) opp.invalid_reason = reason;
  if (reopen) opp.reopen_condition = reopen;

  fs.writeFileSync(OPPS_PATH, JSON.stringify(payload, null, 2));
  console.log(
    JSON.stringify({ ok: true, slug, from: from || "(未标记)", to, reason: reason || null, reopen: reopen || null }, null, 2),
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
