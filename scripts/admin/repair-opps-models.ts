/**
 * 机会榜的模型证据失效检查与修复。
 *
 * 背景（docs/opportunity/README.md 原则 01）：机会证据要能回链到榜单条目。
 * 模型榜每次全量刷新（models-sync），源里下架的模型会从榜上消失，历史机会
 * 的 `evidence.ref` 随之落空 —— artifacts 校验直接中断构建。
 *
 * 这类失效不能靠放宽校验解决，也不该在构建期静默换成另一个模型（证据卡会换掉
 * note 里描述的对象与价格）。按「机会需修订」处理：改 D1 当前版本机会的 detail
 * 与 board_listed.card，换成同厂商同系列的现役模型，并把文本里的旧 slug 与写死
 * 的输入价文案一并改掉。
 *
 * 用法：
 *   pnpm tsx scripts/admin/repair-opps-models.ts --check
 *       只检查（默认不发写）：列出所有失效的模型证据，以及同系列现役候选
 *   pnpm tsx scripts/admin/repair-opps-models.ts \
 *     --map ling-3-0-flash=ling-3-1-flash --price 0.021=0.075 --apply
 *       按映射修订当前版本：detail 与 card 里旧 slug 全量替换、价格文案替换后写回 D1
 *
 * --price 是可选的（格式 old=new，可逗号分隔多项；按「输入价 X 美元每百万」匹配）。
 * 替代模型的价格往往和旧模型不同，修完记得人工核对机会文案里的价格数字，再重新部署。
 */
import { createD1Client, type D1Statement } from "./d1-client";

const APPLY = process.argv.includes("--apply");

interface ModelLite {
  slug: string;
  name?: string;
  provider?: string;
  input?: number | null;
  output?: number | null;
  capability?: number;
  modality?: string;
}

interface Issue {
  opp: string;
  ref: string;
}

function argOf(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`--${name} 缺少参数`);
  return v.trim();
}

function parseMap(raw: string | undefined, label: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const idx = pair.indexOf("=");
    const from = idx > 0 ? pair.slice(0, idx).trim() : "";
    const to = idx > 0 ? pair.slice(idx + 1).trim() : "";
    if (!from || !to) throw new Error(`--${label} 每项必须是 old=new，收到「${pair}」`);
    out.set(from, to);
  }
  return out;
}

function parseDetail(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as { data?: Record<string, unknown> };
  return parsed.data ?? parsed;
}

function modelOf(slug: string, detail: string): ModelLite {
  const data = parseDetail(detail) as {
    name?: string;
    provider?: string;
    price?: { input?: number | null; output?: number | null };
    capability?: number;
    modality?: string;
  };
  return {
    slug,
    name: data.name,
    provider: data.provider,
    input: data.price?.input ?? null,
    output: data.price?.output ?? null,
    capability: data.capability,
    modality: data.modality,
  };
}

function modelLine(m: ModelLite): string {
  const input = m.input == null ? "?" : String(m.input);
  const output = m.output == null ? "?" : String(m.output);
  return `${m.slug}（${m.name ?? m.slug}，${input}/${output} 美元每百万，能力 ${m.capability ?? "?"}，${m.modality ?? "?"}）`;
}

function evidenceOf(data: Record<string, unknown>): { board?: string; ref?: string }[] {
  const ev = data.evidence;
  return Array.isArray(ev) ? (ev as { board?: string; ref?: string }[]) : [];
}

function replaceDeep(x: unknown, fn: (s: string) => string): unknown {
  if (typeof x === "string") return fn(x);
  if (Array.isArray(x)) return x.map((v) => replaceDeep(v, fn));
  if (x && typeof x === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(x)) out[k] = replaceDeep(v, fn);
    return out;
  }
  return x;
}

/** 把 detail 或 card 的 JSON 字符串按映射改写；没变返回原串 */
function transformJson(
  raw: string,
  fn: (s: string) => string,
  unwrapData: boolean,
): string {
  const parsed = JSON.parse(raw) as { data?: unknown } & Record<string, unknown>;
  const target = unwrapData ? (parsed.data ?? parsed) : parsed;
  const next = replaceDeep(target, fn);
  if (JSON.stringify(next) === JSON.stringify(target)) return raw;
  const out = unwrapData && parsed.data ? { ...parsed, data: next } : next;
  const nextStr = JSON.stringify(out);
  return nextStr === raw ? raw : nextStr;
}

async function main(): Promise<void> {
  const client = createD1Client();

  const verRes = await client.query<{ val: string }>(
    "SELECT val FROM app_config WHERE key = 'config.current_version'",
    [],
  );
  const ver = verRes.results[0]?.val;
  if (!ver) throw new Error("库里没有 config.current_version");

  const modelRows = (
    await client.query<{ slug: string; detail: string }>(
      "SELECT item_key AS slug, detail FROM board_listed_details WHERE version = ? AND board = 'models'",
      [ver],
    )
  ).results;
  const models = new Map<string, ModelLite>();
  for (const r of modelRows) models.set(r.slug, modelOf(r.slug, r.detail));

  const oppRows = (
    await client.query<{ slug: string; detail: string }>(
      "SELECT item_key AS slug, detail FROM board_listed_details WHERE version = ? AND board = 'opps'",
      [ver],
    )
  ).results;
  const cardRows = (
    await client.query<{ slug: string; card: string | null }>(
      "SELECT item_key AS slug, card FROM board_listed WHERE version = ? AND board = 'opps'",
      [ver],
    )
  ).results;
  const cards = new Map(cardRows.map((r) => [r.slug, r.card]));

  const issues: Issue[] = [];
  for (const r of oppRows) {
    for (const e of evidenceOf(parseDetail(r.detail))) {
      if (e.board === "models" && typeof e.ref === "string" && e.ref && !models.has(e.ref)) {
        issues.push({ opp: r.slug, ref: e.ref });
      }
    }
  }

  console.log(
    `[模型证据] 版本 ${ver}｜机会 ${oppRows.length} 条｜模型 ${modelRows.length} 个｜失效模型证据 ${issues.length} 条`,
  );
  if (issues.length === 0) return;

  /* 同系列现役候选：旧 slug 第一段 + 旧模型 provider */
  for (const issue of issues) {
    const old = (
      await client.query<{ version: string; detail: string }>(
        "SELECT version, detail FROM board_listed_details WHERE board = 'models' AND item_key = ? ORDER BY version DESC LIMIT 1",
        [issue.ref],
      )
    ).results[0];
    const oldModel = old ? modelOf(issue.ref, old.detail) : undefined;
    const prefix = issue.ref.split("-")[0]?.toLowerCase() ?? "";
    const candidates = [...models.values()]
      .filter((m) => {
        if (oldModel?.provider && m.provider && m.provider !== oldModel.provider) return false;
        return prefix && m.slug.toLowerCase().startsWith(`${prefix}-`);
      })
      .sort((a, b) => (b.capability ?? 0) - (a.capability ?? 0));

    console.log(
      `  ${issue.opp} → models/${issue.ref}${oldModel ? `（旧模型 ${modelLine(oldModel)}）` : ""}`,
    );
    if (candidates.length) {
      console.log("    同系列现役候选：");
      for (const m of candidates.slice(0, 6)) console.log(`      - ${modelLine(m)}`);
    } else {
      console.log("    同系列没有现役候选，请人工选一个能力相近的模型");
    }
  }

  const slugMaps = parseMap(argOf("map"), "map");
  const priceMaps = parseMap(argOf("price"), "price");

  if (slugMaps.size === 0) {
    console.log("修复：--map old=new（可逗号分隔多个），可选 --price oldInput=newInput，加 --apply 写回 D1");
    process.exitCode = 1;
    return;
  }

  for (const [from, to] of slugMaps) {
    if (!models.has(to)) {
      throw new Error(`替代模型 ${to}（来自 ${from}）不在当前版本 ${ver} 的模型榜里，不能重定向`);
    }
    if (models.has(from)) {
      console.warn(`[模型证据] ${from} 还在模型榜里：${from} → ${to}${APPLY ? "（仍会执行）" : ""}`);
    }
  }

  const counter = { slug: 0, price: 0 };
  const fn = (s: string): string => {
    let out = s;
    for (const [from, to] of slugMaps) {
      if (out.includes(from)) {
        counter.slug += 1;
        out = out.split(from).join(to);
      }
    }
    for (const [from, to] of priceMaps) {
      const needle = `输入价 ${from} 美元每百万`;
      if (out.includes(needle)) {
        counter.price += 1;
        out = out.split(needle).join(`输入价 ${to} 美元每百万`);
      }
    }
    return out;
  };

  const stmts: D1Statement[] = [];
  const touched: string[] = [];
  for (const r of oppRows) {
    const nextDetail = transformJson(r.detail, fn, true);
    if (nextDetail !== r.detail) {
      stmts.push({
        sql: "UPDATE board_listed_details SET detail = ?, bytes = ? WHERE version = ? AND board = 'opps' AND item_key = ?",
        params: [nextDetail, Buffer.byteLength(nextDetail, "utf8"), ver, r.slug],
      });
      touched.push(r.slug);
    }
    const card = cards.get(r.slug);
    if (card) {
      const nextCard = transformJson(card, fn, false);
      if (nextCard !== card) {
        stmts.push({
          sql: "UPDATE board_listed SET card = ? WHERE version = ? AND board = 'opps' AND item_key = ?",
          params: [nextCard, ver, r.slug],
        });
      }
    }
  }

  console.log(
    `[模型证据] 命中机会 ${touched.length} 条（${touched.join("、") || "无"}）；slug 替换 ${counter.slug} 处、价格文案替换 ${counter.price} 处`,
  );
  if (priceMaps.size > 0 && counter.price === 0) {
    console.warn("[模型证据] 给了 --price 但没命中任何「输入价 X 美元每百万」文案，请人工核对");
  }

  if (!APPLY) {
    console.log("[模型证据] dry-run，未写 D1。确认无误后加 --apply。");
    process.exitCode = 1;
    return;
  }
  if (stmts.length === 0) {
    console.warn("[模型证据] 没有可写回的变更");
    return;
  }

  const verCheck = await client.query<{ val: string }>(
    "SELECT val FROM app_config WHERE key = 'config.current_version'",
    [],
  );
  if (verCheck.results[0]?.val !== ver) {
    throw new Error(`当前版本在修复过程中变了：${ver} → ${verCheck.results[0]?.val}`);
  }

  await client.batch(stmts);
  console.log(`[模型证据] 已写回 D1（${stmts.length} 条 UPDATE）。重新部署后构建会按新数据校验。`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
