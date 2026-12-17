/**
 * AI 模型榜统一采集入口
 *
 * 一条命令跑完所有已注册的采集源，结果直接写进 D1（唯一真源）。
 * 新增采集源只需在 sources/ 下加文件 + 在 SOURCES 里注册，其余逻辑自动复用。
 *
 * 写库口径：采集产物先落到 content/cache/models-pending.json（不入库），
 * 再交给 publish-models 写 D1。仓库里没有 content/models.json —— 那是构建缓存，
 * 由 hydrate-models 从库还原。所以本地想让页面看到新数据，采集后要重新构建。
 *
 * 用法：
 *   pnpm models:collect                    # 全量采集（默认所有源）
 *   pnpm models:collect --dry              # 只打印统计，不写库
 *   pnpm models:collect --source=models-dev        # 只跑指定源
 *   pnpm models:collect --source=openrouter,models-dev
 *   pnpm models:collect --limit=100        # 按厂商轮转抽样
 *   pnpm models:collect --list             # 列出已注册的源
 *   pnpm models:collect --models=a,b,c     # 定向刷新：只更新这几个 slug，其余原样保留
 *   pnpm models:collect --refresh-all      # 全量刷新：更新所有条目，并把源里的新模型补进榜单
 *   pnpm models:collect --discover-only    # 每日发现：只把新模型补进榜单，存量字段一个都不动
 *
 * 定向刷新是后台「线上榜单 → 更新选中」用的：基线取 content/models.json
 * （= 当前线上榜单的 hydrate 产物），源接口本来就只返回全量，所以只是把拉回来的
 * 数据按 slug 覆盖回去，条数、slug、人工中文文案都不动。
 *
 * 全量刷新是后台「一键更新所有 / 抓取新模型」用的：同样以线上榜单为基线，
 * 但不再按 slug 挑选 —— 已有条目全部覆盖客观字段，源里多出来的模型分配 slug
 * 后直接入榜，源里已经下架的条目下榜（跌幅过 10% 视为源波动，保留旧数据）。
 *
 * 采集规则（对所有源一致）：
 *   付费文本模型 · 去重变体 / 日期快照 / 社区微调 · 同模型跨源合并 · 能力分按家族校准
 *
 * 写库前会把英文 desc 翻成中文补进 descZh（前台按 descZh ?? desc 展示），
 * 规则与批量逻辑见 desc-zh.ts；没有 LLM_API_KEY 时自动跳过，前台退回英文原文。
 */
import { execSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  assignSlugs,
  buildOutput,
  dropForeignBrand,
  fetchJson,
  keyOf,
  log,
  mergeRecords,
  OUT_PATH,
  ROOT,
  sampleByProvider,
  toOutputRecords,
  warn,
} from "./core.mjs";
import { slugify } from "./model-rules.mjs";
/* 简介中文化：写库前就地翻 descZh，前台展示口径是 descZh ?? desc */
import { translateModelDescs } from "./desc-zh";

/** 采集产物：入库前的临时落点，.gitignore 已忽略 content/cache/ */
const PENDING_PATH = resolve(ROOT, "content/cache/models-pending.json");
import modelsDev from "./sources/models-dev.mjs";
import openrouter from "./sources/openrouter.mjs";

/** 注册表：priority 越小越权威（同模型冲突时定价以它为准） */
const SOURCES = [openrouter, modelsDev];

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => (args.find((a) => a.startsWith(`--${name}=`)) || "").split("=")[1];

if (flag("list")) {
  warn("collect", "已注册采集源：");
  for (const s of SOURCES) {
    log("collect", `  ${s.id.padEnd(12)} priority=${s.priority}  ${s.label.padEnd(12)} ${s.url}`);
  }
  process.exit(0);
}

const DRY = flag("dry");
const LIMIT = Number(value("limit") || 0);
const wanted = (value("source") || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
/** 定向刷新的 slug 列表；空数组表示全量采集 */
const TARGETS = (value("models") || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const sources = wanted.length ? SOURCES.filter((s) => wanted.includes(s.id)) : SOURCES;
if (!sources.length) {
  warn("collect", `没有匹配的采集源：${wanted.join(",")}，用 --list 查看`);
  process.exit(1);
}

// ---------- 1. 各源独立采集（单源失败不影响其他源） ----------
const buckets = {};
const metas = [];
for (const source of sources) {
  try {
    const started = Date.now();
    const collected = await source.collect({ fetchJson, log, warn });
    // 统一规则：品牌归属与 Provider 不符的镜像条目一律丢弃
    const { records, dropped } = dropForeignBrand(collected);
    buckets[source.id] = records;
    metas.push({ id: source.id, label: source.label, url: source.url, priority: source.priority });
    log(
      source.id,
      `候选 ${records.length} 个${dropped.length ? `（剔除他人模型 ${dropped.length}）` : ""}，耗时 ${Date.now() - started}ms`,
    );
  } catch (err) {
    warn(source.id, `采集失败，跳过：${err.message}`);
  }
}
if (!metas.length) {
  warn("collect", "所有采集源都失败，线上榜单保持不变");
  process.exit(1);
}

// ---------- 2. 跨源合并 + 去重 ----------
const { records: merged, stats } = mergeRecords(metas, buckets);

/**
 * 落盘 + 同步 D1。
 *
 * 默认增量（只写变化行）；加 --full 才建完整版本（可回滚）——
 * 与其它榜同一个口径：改几个条目不该付出重写全榜的代价。
 */
function writeAndSync(out, { patch }) {
  mkdirSync(dirname(PENDING_PATH), { recursive: true });
  writeFileSync(PENDING_PATH, `${JSON.stringify(out, null, 2)}\n`);

  /*
   * 模型榜只写库：产物不进仓库，所以「写盘成功、写库失败」= 这次采集白跑。
   * 仍然只告警不抛错，让采集源自己的报告能完整打完，但文案要说清后果。
   */
  try {
    execSync(
      `pnpm tsx scripts/admin/publish-models.ts --input "${PENDING_PATH}"${patch ? "" : " --full"}`,
      {
        // 必须是仓库根：用 OUT_PATH 往上推容易多退一级，退到仓库外面去了，
        // 而这里的失败又只打一行告警，等于永远静默失败
        cwd: ROOT,
        stdio: "inherit",
      },
    );
  } catch (e) {
    warn(
      "collect",
      `D1 写入失败（models）：这次采集结果没进库，线上与站点仍是上一版。${e.message}`,
    );
    /*
     * CI 里必须硬失败：否则 workflow 会照常触发部署，任务显示成功、页面还是旧数据，
     * 是最难查的一类「静默失败」。本地跑只告警，方便继续看采集报告。
     */
    if (process.env.GITHUB_ACTIONS) throw e;
  }
}

/**
 * 写库前把英文简介翻成中文（就地补 descZh）。
 *
 * dry 不调 LLM：试跑不该花 token，也不该因为没配 key 就中断。
 * 翻译失败只记一条汇总：简介是锦上添花，不能让整次采集跟着失败。
 */
async function translateZh(models) {
  if (DRY) {
    log("collect", "（dry，跳过简介中文化）");
    return;
  }
  const { translated, failed } = await translateModelDescs(models);
  if (translated || failed) {
    log(
      "collect",
      `简介中文化：新译 ${translated} 条${failed ? `，失败 ${failed} 条（下轮会重试）` : ""}`,
    );
  }
}

/*
 * ---------- 3a. 定向刷新：只覆盖选中的模型，其余一个字段都不动 ----------
 *
 * 源接口本来就只返回全量，所以先把全量拉回来，再按 slug 回填。三条底线：
 *   1. 条数不变 —— 选中的模型在源里查不到时保留旧数据，只记一条 warn；
 *   2. slug 不变 —— 不重跑 assignSlugs，否则名次与站内链接会整体换掉；
 *   3. 人工产物不覆盖 —— descZh / strengths / useCases 是翻译与人工补的，
 *      只覆盖采集得到的客观字段。
 */
/*
 * 发布流水：只记「真正上榜」的变动，前端「今日速览」与「上新」筛选都只认它。
 *
 * 为什么不把时间戳写到模型行上：模型行会被整版重写（patch 只写变化行），
 * 行上的时间戳会随「最后一次刷新」漂移，而「上新」问的是「什么时候上的榜」。
 * 流水是 append-only 的，存量刷新改不掉历史。
 *
 * 保留 60 条：够覆盖近 7 天窗口再往前翻好几周，文件也不会被撑大。
 */
const BOARD_LOG_LIMIT = 60;

function boardLogEntry(row) {
  return { slug: row.slug, name: row.name, provider: row.provider };
}

function appendBoardLog(prev, { entered, exited, priceChanged }) {
  const log = Array.isArray(prev?.boardLog) ? prev.boardLog : [];
  /* 三项全空 = 这次发布只是存量字段刷新，不占一条流水 */
  if (!entered.length && !exited.length && !priceChanged.length) return log;
  return [...log, { at: new Date().toISOString(), entered, exited, priceChanged }].slice(-BOARD_LOG_LIMIT);
}

/** 分配一个不与现有 slug 冲突的名字；定向刷新不重排 slug，只有这里会造新 slug */
function allocateSlug(rec, used) {
  const base = slugify(rec._idTail || "") || slugify(rec.name) || slugify(rec.provider) || "model";
  const slug = used.has(base) ? slugify(`${rec.provider}-${rec._idTail || rec.name}`) || base : base;
  let i = 2;
  let unique = slug;
  while (used.has(unique)) unique = `${base}-${i++}`;
  return unique;
}

/** 输入价（USD / 1M tokens）；源里缺价时返回 null，便于区分「调价」和「没数据」 */
function inputPriceOf(model) {
  const v = model?.price?.input;
  return typeof v === "number" ? v : null;
}

/** 把本次是否有可发布变更告诉 GitHub Actions，供 workflow 决定要不要部署 */
function reportChanged(changed) {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed ? "true" : "false"}\n`);
  }
}

const OVERRIDE_KEYS = [
  "name",
  "provider",
  "modality",
  "tags",
  "open",
  "license",
  "context",
  "maxOutput",
  "params",
  "price",
  "freeTier",
  "capability",
  "knowledgeCutoff",
  "releasedAt",
  "desc",
];

if (TARGETS.length > 0) {
  let prev;
  try {
    prev = JSON.parse(readFileSync(OUT_PATH, "utf-8"));
  } catch {
    warn(
      "collect",
      "没有 content/models.json（当前线上榜单的构建缓存），定向刷新无从覆盖；先跑 pnpm hydrate:models",
    );
    process.exit(1);
  }

  const bySlug = new Map((prev.models ?? []).map((m) => [m.slug, m]));
  const fresh = new Map(merged.map((r) => [keyOf(r.provider, r.name), r]));

  const changed = [];
  const missing = [];
  const unknown = [];

  for (const slug of new Set(TARGETS)) {
    const old = bySlug.get(slug);
    if (!old) {
      unknown.push(slug);
      continue;
    }
    const rec = fresh.get(keyOf(old.provider, old.name));
    if (!rec) {
      missing.push(slug);
      continue;
    }
    const next = { ...old };
    for (const key of OVERRIDE_KEYS) {
      if (rec[key] !== undefined) next[key] = rec[key];
    }
    if (JSON.stringify(next) !== JSON.stringify(old)) changed.push(slug);
    bySlug.set(slug, next);
  }

  const models = [...bySlug.values()].sort(
    (a, b) => b.capability - a.capability || (b.releasedAt ?? "").localeCompare(a.releasedAt ?? ""),
  );
  const outTarget = { ...prev, mode: "live", updatedAt: new Date().toISOString().slice(0, 10), models };

  log(
    "collect",
    `定向刷新 ${new Set(TARGETS).size} 个：有变化 ${changed.length} 个` +
      (changed.length ? `（${changed.slice(0, 8).join(", ")}${changed.length > 8 ? " …" : ""}）` : ""),
  );
  if (missing.length) warn("collect", `源里已查不到，保留旧数据：${missing.join(", ")}`);
  if (unknown.length) warn("collect", `不在当前榜单里，已忽略：${unknown.join(", ")}`);

  await translateZh(models);
  if (DRY) log("collect", "（dry，未写盘）");
  else writeAndSync(outTarget, { patch: true });

  process.exit(0);
}

/*
 * ---------- 3b. 全量刷新：更新所有条目 + 抓取新模型 ----------
 *
 * 后台「一键更新所有」和「抓取新模型」都走这里。和定向刷新同一套底线：
 *   1. 已有条目：只覆盖采集得到的客观字段，slug 与人工补的文案不动；
 *   2. 源里新出现的模型：分配一个不冲突的 slug 后直接入榜（这是「抓新模型」
 *      唯一的口子 —— 定向刷新只认已存在的 slug，新模型永远进不来）；
 *   3. 源里已经下架的条目：正常下榜，但跌幅超过 10% 时按「源波动」处理、
 *      保留旧数据 —— 线上被删一半模型，基本是采集只跑通了一部分。
 *
 * 没有基线（新库 / 首次采集）时退化成首次全量采集，由下面第 3 段处理。
 */
if (flag("refresh-all")) {
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(OUT_PATH, "utf-8"));
  } catch {
    prev = null;
  }

  const baseline = Array.isArray(prev?.models) ? prev.models : [];
  if (baseline.length === 0) {
    warn("collect", "没有可用的线上基线，全量刷新按首次全量采集处理");
  } else {
    const used = new Set(baseline.map((m) => m.slug));
    const fresh = new Map(merged.map((r) => [keyOf(r.provider, r.name), r]));

    let updated = 0;
    const staleRows = [];
    const priceChanged = [];
    const models = baseline.map((m) => {
      const rec = fresh.get(keyOf(m.provider, m.name));
      if (!rec) {
        staleRows.push(m);
        return m;
      }
      const next = { ...m };
      for (const key of OVERRIDE_KEYS) {
        if (rec[key] !== undefined) next[key] = rec[key];
      }
      if (JSON.stringify(next) !== JSON.stringify(m)) updated++;

      /* 调价单列：它是「今日速览」里每天唯一高频变动的指标 */
      const before = inputPriceOf(m);
      const after = inputPriceOf(next);
      if (before !== after) priceChanged.push({ slug: next.slug, from: before, to: after });
      return next;
    });

    const known = new Set(baseline.map((m) => keyOf(m.provider, m.name)));
    const added = [];
    for (const rec of merged) {
      if (known.has(keyOf(rec.provider, rec.name))) continue;

      const slug = allocateSlug(rec, used);
      used.add(slug);

      const row = toOutputRecords([{ ...rec, slug }])[0];
      models.push(row);
      added.push(row);
    }

    /*
     * 下榜安全阀与 patchBoard 一致（不低于基线的 90%）：
     * 跌太狠更像源接口只返回了一部分，这时候保旧数据比“显得干净”重要。
     */
    const afterDrop = models.length - staleRows.length;
    const canDrop = afterDrop >= baseline.length * 0.9;
    const staleSlugs = new Set(staleRows.map((m) => m.slug));
    const kept = canDrop ? models.filter((m) => !staleSlugs.has(m.slug)) : models;

    kept.sort(
      (a, b) => b.capability - a.capability || (b.releasedAt ?? "").localeCompare(a.releasedAt ?? ""),
    );

    /* 文件头（来源统计 / 文案说明）用这次的采集结果，条目用上面合并后的整榜 */
    const { models: _ignored, ...header } = buildOutput({ records: [], metas, stats });
    const outAll = {
      ...prev,
      ...header,
      mode: "live",
      /* 流水随 meta 一起进库，hydrate 再整体还原：D1 里始终有一份完整历史 */
      boardLog: appendBoardLog(prev, {
        entered: added.map(boardLogEntry),
        exited: canDrop ? staleRows.map((m) => m.slug) : [],
        priceChanged,
      }),
      models: kept,
    };

    log(
      "collect",
      `全量刷新：基线 ${baseline.length} 条，更新 ${updated} 条，新增 ${added.length} 条，调价 ${priceChanged.length} 条` +
        (added.length
          ? `（${added
              .slice(0, 8)
              .map((m) => `${m.provider}/${m.name}`)
              .join(", ")}${added.length > 8 ? " …" : ""}）`
          : ""),
    );
    if (staleRows.length) {
      if (canDrop) log("collect", `源里已下架 ${staleRows.length} 条，本次一并下榜`);
      else {
        warn(
          "collect",
          `源里少了 ${staleRows.length} 条（跌幅超过 10%，疑似源只返回了一部分），本次保留线上旧数据`,
        );
      }
    }

    await translateZh(kept);
    if (DRY) log("collect", "（dry，未写盘）");
    else {
      reportChanged(true);
      writeAndSync(outAll, { patch: true });
    }

    process.exit(0);
  }
}

/*
 * ---------- 3c. 每日发现：只补新模型，存量字段一个都不动 ----------
 *
 * 与全量刷新的分工：存量客观字段（价格 / 上下文 / 能力）一周刷三次就够，
 * 每日任务只负责「新模型当天能被搜到」。所以这里只做两件事：新增入榜、记流水。
 * 不下架 —— 下架留给全量刷新，那里才有 90% 的源波动安全阀。
 *
 * 一个新增都没有时直接退出，不写盘也不发布：跨天发布必然新建版本
 * （366 条 × 3 张表），而这一天的榜单其实一个字都没变，白烧写入额度。
 */
if (flag("discover-only")) {
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(OUT_PATH, "utf-8"));
  } catch {
    prev = null;
  }

  const baseline = Array.isArray(prev?.models) ? prev.models : [];
  if (baseline.length === 0) {
    warn("collect", "没有可用的线上基线，「只发现」无从比对；先跑一次全量采集");
    process.exit(1);
  }

  const known = new Set(baseline.map((m) => keyOf(m.provider, m.name)));
  const used = new Set(baseline.map((m) => m.slug));
  const added = [];
  const models = [...baseline];

  for (const rec of merged) {
    if (known.has(keyOf(rec.provider, rec.name))) continue;
    const slug = allocateSlug(rec, used);
    used.add(slug);
    const row = toOutputRecords([{ ...rec, slug }])[0];
    models.push(row);
    added.push(row);
  }

  if (added.length === 0) {
    log("collect", "发现 0 个新模型，本次不写库（存量刷新交给周一/三/五的全量任务）");
    reportChanged(false);
    process.exit(0);
  }

  models.sort(
    (a, b) => b.capability - a.capability || (b.releasedAt ?? "").localeCompare(a.releasedAt ?? ""),
  );

  const { models: _ignored, ...header } = buildOutput({ records: [], metas, stats });
  const out = {
    ...prev,
    ...header,
    mode: "live",
    boardLog: appendBoardLog(prev, {
      entered: added.map(boardLogEntry),
      exited: [],
      priceChanged: [],
    }),
    models,
  };

  log(
    "collect",
    `每日发现：新增 ${added.length} 个模型（${added
      .slice(0, 8)
      .map((m) => `${m.provider}/${m.name}`)
      .join(", ")}${added.length > 8 ? " …" : ""}）`,
  );

  if (DRY) log("collect", "（dry，未写盘、不翻译）");
  else {
    /* 只翻新增的：存量简介早就有中文，重译一遍纯粹烧 token */
    await translateZh(added);
    reportChanged(true);
    writeAndSync(out, { patch: true });
  }

  process.exit(0);
}

// ---------- 3. 排序、抽样、slug ----------
merged.sort((a, b) => b.capability - a.capability || (b.releasedAt ?? "").localeCompare(a.releasedAt ?? ""));
const picked = sampleByProvider(merged, LIMIT);
assignSlugs(picked);

const out = buildOutput({ records: picked, metas, stats });

// ---------- 4. 落盘 ----------
await translateZh(out.models);
if (!DRY) writeAndSync(out, { patch: !process.argv.includes("--full") });

// ---------- 5. 报告 ----------
const kb = (DRY ? Buffer.byteLength(JSON.stringify(out)) : statSync(PENDING_PATH).size) / 1024;
const byProvider = {};
for (const m of out.models) byProvider[m.provider] = (byProvider[m.provider] ?? 0) + 1;
const prices = out.models.map((m) => m.price.input).filter((x) => typeof x === "number");
const withDesc = out.models.filter((m) => m.desc).length;

for (const meta of metas) {
  const st = stats.get(meta.id);
  log(meta.id, `入选 ${st.used} · 与高优先级源合并 ${st.skipped}`);
}
log(
  "collect",
  `合计 ${out.models.length} 个 · 厂商 ${Object.keys(byProvider).length} · 开源 ${out.models.filter((m) => m.open).length} · 有官方简介 ${withDesc} · ${kb.toFixed(0)}KB${DRY ? "（dry，未写盘）" : ""}`,
);
if (prices.length) {
  log("collect", `输入价范围 $${Math.min(...prices)}–$${Math.max(...prices)} /1M`);
}
log(
  "collect",
  "Top5：" + out.models.slice(0, 5).map((m) => `${m.name}(${m.capability})`).join(" / "),
);
log(
  "collect",
  "厂商分布：" +
    Object.entries(byProvider)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 18)
      .map(([k, v]) => `${k} ${v}`)
      .join(" · "),
);