/**
 * 付费墙产物审计。
 *
 * 为什么要有这个脚本：门禁的正确性一半在 Worker，一半在产物。
 * 只要构建时不小心把全量行写进公开版、或者把筛选脚本带进公开页（它会去请求
 * /data/*.json 全量数据），Worker 写得再对也白搭。这些断言在 CI 里阻塞合并。
 *
 * 覆盖范围：产物层能静态验证的部分。
 * 运行时（状态码、缓存头、身份分发）由 scripts/check/gate-cases.ts + 上线后
 * 手工 curl 覆盖 —— 那部分需要真的起一个 Worker。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLIENT = path.join(ROOT, "apps/site/dist/client");

const BOARD_KEYS = {
  tools: { prefix: "/tools/", pubDir: "tools" },
  revenue: { prefix: "/revenue/", pubDir: "revenue" },
  github: { prefix: "/github/", pubDir: "github" },
  trends: { prefix: "/trends/", pubDir: "trends" },
  models: { prefix: "/models/", pubDir: "models" },
};

/**
 * 各榜「首页前 N」的口径，与 apps/site/src/lib/featured.ts 的 BOARD_ORDER 一致。
 *
 * 为什么这里不直接拿会员版 HTML 的前 N 个链接当基准：会员版页头有「本期速览」
 * 这类指向任意条目的推荐卡，DOM 顺序根本不是名次顺序。所以回落的期望集合必须
 * 从构建数据源自己算 —— 这也让这条断言真正独立于页面模板。
 */
const DATASETS = {
  tools: {
    file: "content/dist/tools/index.json",
    rows: (d) => d,
    key: (r) => r.domain,
    sort: (a, b) => a.rank - b.rank,
  },
  revenue: {
    file: "content/dist/revenue/index.json",
    rows: (d) => d.scale,
    key: (r) => r.domain,
    sort: (a, b) => a.rank - b.rank,
  },
  github: {
    file: "content/dist/github/index.json",
    rows: (d) => d,
    key: (r) => r.fullName,
    sort: (a, b) => a.rank - b.rank,
  },
  trends: {
    file: "content/dist/trends/index.json",
    rows: (d) => d,
    key: (r) => r.slug,
    sort: (a, b) =>
      b.sortOverall - a.sortOverall || b.sortTrend - a.sortTrend || a.slug.localeCompare(b.slug),
  },
  models: {
    file: "content/dist/models/index.json",
    rows: (d) => d,
    key: (r) => r.slug,
    sort: (a, b) => b.score - a.score || a.name.localeCompare(b.name),
  },
};

const failures = [];
const notes = [];

function fail(msg) {
  failures.push(msg);
}
function read(file) {
  return fs.readFileSync(file, "utf8");
}
function exists(file) {
  return fs.existsSync(file);
}

/** 从 HTML 里按榜提取条目 key，保持出现顺序 */
function extractKeys(html, prefix) {
  const out = [];
  const re = new RegExp(`href="${prefix.replace(/\//g, "\\/")}([^"?#]+)"`, "g");
  for (const m of html.matchAll(re)) {
    const key = decodeURIComponent(m[1]).replace(/\/$/, "");
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * 数「叶子页面」：递归找 index.html，跳过 root 自己的 index.html。
 * 单级（tools/tkey/index.html）和两级（github/owner/repo/index.html）都能覆盖。
 */
function countLeafPages(root, dir) {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) n += countLeafPages(root, full);
    else if (entry.name === "index.html" && dir !== root) n += 1;
  }
  return n;
}

/**
 * 未配置精选时的回落条数。
 *
 * 唯一来源是 packages/shared/src/featured.ts 的 FALLBACK_HOME_ROWS（构建期发布
 * 多少条公开详情页、运行期接口放行多少条，都用这一个数）。这里再写一遍数字，
 * 改一处忘一处时审计会拿旧口径去比新产物，报一堆假失败。
 *
 * 站点里的 featured.ts 现在只是 re-export，所以两个位置都找一遍：
 * 老版本仍写在站点里时也能读到，不至于悄悄退回默认值。
 */
const FALLBACK_ROWS = (() => {
  const candidates = ["packages/shared/src/featured.ts", "apps/site/src/lib/featured.ts"];
  for (const rel of candidates) {
    const file = path.join(ROOT, rel);
    const hit = exists(file) ? read(file).match(/FALLBACK_HOME_ROWS\s*=\s*(\d+)/) : null;
    if (hit) return Number(hit[1]);
  }
  return 10;
})();

/** 某榜按页面口径的前 N 个 key（构建数据源里算，不读 HTML） */
function headKeys(board, n) {
  const cfg = DATASETS[board];
  const file = path.join(ROOT, cfg.file);
  if (!exists(file)) return null;
  const rows = cfg.rows(JSON.parse(read(file)));
  return [...rows].sort(cfg.sort).slice(0, n).map(cfg.key);
}

/**
 * 某榜按名次排好的全部 key。
 *
 * 与渲染层 `resolveFeatured` 的 `sortByRank` 同口径：公开版的展示顺序是名次，
 * 不是 `featured.json` 里存的配置数组顺序 —— 配置顺序只是上次勾选的残留，
 * 榜单重算后必然与名次脱钩。
 */
function rankOrderKeys(board) {
  const cfg = DATASETS[board];
  const file = path.join(ROOT, cfg.file);
  if (!exists(file)) return null;
  const rows = cfg.rows(JSON.parse(read(file)));
  return [...rows].sort((a, b) => a.rank - b.rank).map(cfg.key);
}

/** 某榜数据源里的全部 key：公开版的条目必须真的存在于此 */
function sourceKeys(board) {
  const cfg = DATASETS[board];
  const file = path.join(ROOT, cfg.file);
  if (!exists(file)) return null;
  const rows = cfg.rows(JSON.parse(read(file)));
  return new Set(rows.map(cfg.key));
}

function main() {
  if (!exists(CLIENT)) {
    fail(`产物目录不存在：${CLIENT}（先跑 pnpm build）`);
    return;
  }

  const featuredPath = path.join(ROOT, "content/featured.json");
  const featured = exists(featuredPath) ? JSON.parse(read(featuredPath)) : { boards: {} };

  // 1. 公开版目录必须存在，且老的 __pub 命名不能残留
  if (exists(path.join(CLIENT, "__pub"))) {
    fail("dist/client/__pub 仍然存在：公开版目录应为 pub（Astro 会忽略 _ 开头的页面目录）");
  }

  for (const [board, cfg] of Object.entries(BOARD_KEYS)) {
    const pubFile = path.join(CLIENT, "pub", cfg.pubDir, "index.html");
    const fullFile = path.join(CLIENT, cfg.pubDir, "index.html");

    if (!exists(pubFile)) {
      fail(`缺少公开版：pub/${cfg.pubDir}/index.html`);
      continue;
    }
    if (!exists(fullFile)) {
      fail(`缺少会员版：${cfg.pubDir}/index.html`);
      continue;
    }

    const pubHtml = read(pubFile);
    const fullHtml = read(fullFile);
    const pubKeys = extractKeys(pubHtml, cfg.prefix);
    const fullKeys = extractKeys(fullHtml, cfg.prefix);

    const rule = featured.boards?.[board];
    const items = rule?.items ?? [];
    // 与 normalizeFeaturedConfig 同一口径：缺 on 视为开
    const featuredOn = rule?.on !== false;
    const source = sourceKeys(board);

    /*
     * 精选里可能有已经下榜的条目（后台选完、榜单重算后掉出）。
     *
     * 渲染层 resolveFeatured 的处理是「跳过 + 打 warning」，页面照发；审计却按
     * items.length 数行，于是一次榜单重算就让整站构建卡在「17 ≠ 18」上，
     * 而人要做的只是去后台把那条清掉 —— 用错的闸门挡住了对的事。
     * 所以期望值按「精选 ∩ 当前数据源」算，与渲染口径保持一致。
     */
    const liveItems = source ? items.filter((k) => source.has(k)) : items;
    const goneItems = source ? items.filter((k) => !source.has(k)) : [];
    if (goneItems.length) {
      console.warn(
        `[paywall] ${board} 有 ${goneItems.length} 条精选已不在当前榜单，公开版会跳过：` +
          `${goneItems.slice(0, 10).join(", ")}${goneItems.length > 10 ? " …" : ""}` +
          `（后台首页精选里清掉即可，不阻塞发布）`,
      );
    }
    if (featuredOn && items.length > 0 && liveItems.length === 0) {
      fail(
        `pub/${board} 精选 ${items.length} 条全部不在当前榜单：` +
          `榜单数据源与精选主键对不上，页面会退化成「精选更新中」`,
      );
    }

    // 回落条数取自构建数据源；数据源缺失时退回 HTML 计数（此时第 3 项会单独报错）
    const fallbackHead = featuredOn && items.length === 0 ? headKeys(board, FALLBACK_ROWS) : null;
    const expected = !featuredOn
      ? 0
      : items.length > 0
        ? liveItems.length
        : (fallbackHead?.length ?? Math.min(FALLBACK_ROWS, fullKeys.length));

    // 2. 公开版行数必须等于精选数（未配置时是回落的前 FALLBACK_ROWS 名）
    if (pubKeys.length !== expected) {
      fail(
        `pub/${board} 行数 ${pubKeys.length}，期望 ${expected}（精选 ${items.length} 条` +
          `${goneItems.length ? `，已下榜 ${goneItems.length} 条` : ""}）`,
      );
    }

    // 3. 配置了精选时：公开版只能出现配置内的 key，且顺序必须是名次顺序
    if (featuredOn && items.length > 0) {
      const idx = pubKeys.map((k) => items.indexOf(k));
      if (idx.some((i) => i < 0)) {
        const extra = pubKeys.filter((k) => !items.includes(k));
        fail(`pub/${board} 出现了不在精选里的条目：${extra.join(", ")}`);
      }
      /*
       * 顺序口径是名次，不是配置数组顺序。
       *
       * 这条断言原来要求「与配置顺序一致」，等于把「按配置里的旧顺序渲染」的
       * bug 锁成了契约：榜单重算后名次变了，页面照配置顺序排，审计还判通过。
       * 现在渲染层由 resolveFeatured 统一按名次排，这里校验同一个口径。
       */
      const byRank = rankOrderKeys(board);
      if (byRank) {
        const want = byRank.filter((k) => items.includes(k));
        const got = pubKeys.filter((k) => items.includes(k));
        if (got.join(",") !== want.join(",")) {
          fail(`pub/${board} 顺序不是名次顺序（应按 rank 递增）`);
        }
      }
    } else if (featuredOn) {
      // 未配置：公开版应是「按页面口径」的前 N 名
      const head = fallbackHead;
      if (!head) {
        fail(`pub/${board} 找不到构建数据源：${DATASETS[board].file}`);
      } else if (pubKeys.join(",") !== head.join(",")) {
        fail(`pub/${board} 回落集合与榜前 ${expected} 名不一致`);
        const beyond = pubKeys.filter((k) => !head.includes(k));
        if (beyond.length) fail(`pub/${board} 越过了前 ${expected} 名：${beyond.join(", ")}`);
      }
    }

    // 4. 公开版的条目必须真实存在于本榜数据源，且条数不多于会员版首屏。
    //
    //    这里刻意不再要求「pubKeys ⊆ 会员版首屏 HTML 的 key」：公开版由后台的
    //    首页精选驱动，精选可以是任意名次的条目（比如第 121 名），而会员版榜单页
    //    首屏只按名次取前 22 条，两者本来就不是子集关系 —— 拿首屏当基准等于
    //    禁止把 22 名以外的条目配进精选，这不是付费墙要防的事。
    //    真正要防的是「凭空造行」和「公开版比会员版还全」。
    if (source) {
      const bogus = pubKeys.filter((k) => !source.has(k));
      if (bogus.length) fail(`pub/${board} 含数据源里不存在的 key：${bogus.join(", ")}`);
    }
    if (pubKeys.length > fullKeys.length) {
      fail(
        `pub/${board} 公开 ${pubKeys.length} 条，多于会员版首屏 ${fullKeys.length} 条：` +
          `精选条数超过了会员版的展示位，减少精选或同步扩大会员版首屏`,
      );
    }

    // 5. 公开页不能引筛选/搜索脚本 —— 它们会去拉 /data/*.json 全量数据
    if (pubHtml.includes("/data/")) {
      fail(`pub/${board} 引用了 /data/ 资源（筛选脚本会把全量数据拉回浏览器）`);
    }
    if (/tool-filter|repo-filter|trend-filter|model-filter|revenue-filter/.test(pubHtml)) {
      fail(`pub/${board} 引入了筛选脚本`);
    }

    // 5b. 公开列表页要带表头，但检索栏只能是「画出来的」外观。
    //
    //     表头缺了通常是渲染路径断了（列头与紧凑行共用 *_HOME_GRID，两者一起改）；
    //     出现真实控件则是锁法错了：控件即使 disabled 也在 DOM 里，Tab 能聚焦、
    //     样式能被改掉，应该压根不生成 —— 见 LockedFilterBar。
    if (!pubHtml.includes("hidden lg:grid items-center")) {
      fail(`pub/${board} 列表页缺少表头（BoardHead / 首页列头）`);
    }
    if (/<(input|select|form)\b/i.test(pubHtml)) {
      fail(`pub/${board} 列表页出现真实表单控件：检索栏必须是只读外观`);
    }

    // 6. 公开页要能被索引：robots 与 canonical 都指向公开路径
    const robots = (pubHtml.match(/name="robots" content="([^"]+)"/) || [])[1] ?? "";
    if (!robots.includes("index")) fail(`pub/${board} robots 不是 index：${robots}`);
    const canonical = (pubHtml.match(/rel="canonical" href="([^"]+)"/) || [])[1] ?? "";
    if (!canonical.endsWith(`/${cfg.pubDir}`)) {
      fail(`pub/${board} canonical 不指向 /${cfg.pubDir}：${canonical}`);
    }

    // 7. 公开详情页数量 = 该榜公开行数
    // 注意：详情页路径层级按榜不同 —— GitHub 是 owner/repo 两级，
    // 其余是一级 key。所以只数「叶子 index.html」并排除榜单自身的 index.html。
    const detailDir = path.join(CLIENT, "pub", cfg.pubDir);
    const detailCount = countLeafPages(detailDir, detailDir);
    if (detailCount !== pubKeys.length) {
      fail(`pub/${board} 详情页 ${detailCount} 个，期望 ${pubKeys.length} 个`);
    }

    notes.push(`${board}: 公开 ${pubKeys.length} / 会员首页 ${fullKeys.length}`);
  }

  // 8. 全量 JSON 必须存在（它就是必须被 Worker 锁住的东西，缺了说明路径改名了）
  const dataDir = path.join(CLIENT, "data");
  if (!exists(dataDir)) {
    fail("dist/client/data 不存在：全量数据源缺失，门禁断言失去意义");
  } else {
    const jsons = fs.readdirSync(dataDir).filter((f) => f.endsWith(".json"));
    notes.push(`data 全量 JSON ${jsons.length} 个（含 field-health 白名单）`);
    if (!jsons.includes("field-health.json")) {
      fail("data/field-health.json 缺失：它在白名单里，缺了会被误 403");
    }
  }

  // 9. 锁页必须存在且不含被锁内容
  const lockFile = path.join(CLIENT, "membership/index.html");
  if (!exists(lockFile)) {
    fail("缺少锁页：membership/index.html（缺失时 Worker 只能退化成 403）");
  } else {
    const lockHtml = read(lockFile);
    if (!lockHtml.includes("会员")) fail("锁页内容不含会员说明");
    if (lockHtml.includes("/data/")) fail("锁页引用了 /data/ 资源");
  }

  // 10. 整类会员内容必须存在会员版（否则会员也看不到）
  for (const locked of ["opportunity", "daily"]) {
    if (!exists(path.join(CLIENT, locked, "index.html"))) {
      fail(`缺少会员版 ${locked}/index.html`);
    }
  }

  // 10b. 两张专用锁页：pub/daily 与 pub/opportunity。
  //
  //      它们不是公开版（公开版给的是精选条目，见第 1 段），而是「同一份页头 + 订阅提醒」
  //      的锁页产物：只由 Worker 取用、直连 404、不进 sitemap、不索引。
  //      「pub/<x> 存在」对五张榜意味着漏内容，对这两类意味着门禁没把人踢出语境 ——
  //      判定必须分开写，不能一句话概括。
  const oppLock = path.join(CLIENT, "pub", "opportunity", "index.html");
  if (!exists(oppLock)) {
    fail("缺少 pub/opportunity/index.html：非会员访问 /opportunity 会退化成通用墙或 403");
  } else {
    const html = read(oppLock);
    if (html.includes("/data/")) fail("pub/opportunity 引用了 /data/ 资源");
    /*
     * 正文泄漏最直接的特征：指向机会详情页的**链接**，锁页里一个都不该有。
     *
     * 只认 href，不认裸路径 —— 原则区块会把 policyDoc 渲染成
     * 「完整原则见仓库 docs/opportunity/README.md」，那是文档路径不是条目，
     * 裸路径正则会把它当成详情链接，构建直接红。
     */
    if (/href=["']\/opportunity\/[a-z0-9]/i.test(html)) {
      fail("pub/opportunity 出现了机会详情链接：本期条目漏到锁页了");
    }
    // 归档页同样被锁，做成按钮就是一个「点了没反应」的死链
    if (html.includes('href="/opportunity/archive"')) {
      fail("pub/opportunity 把 /opportunity/archive 做成了链接：点过去还是同一张锁页");
    }
    if (!html.includes("历史机会归档")) fail("pub/opportunity 缺少归档入口的位置说明");
    if (!html.includes("收录原则")) fail("pub/opportunity 缺少收录原则：锁页只剩一句「买吧」");
    if (/<(input|select|form)\b/i.test(html)) fail("pub/opportunity 出现真实表单控件");
    if (!/data-lock-login[^>]*\bhidden\b/.test(html)) {
      fail("pub/opportunity 的登录入口没有默认隐藏：已登录读者会被问「已有账号？」");
    }
    // 速览的四项数字对本页是公开的（量级，不是条目内容），但会员版的归档入口
    // 不能顺手带进来：archive 同样被锁，链接过去只会得到同一张锁页
    if (!html.includes("会员可见")) fail("pub/opportunity 缺少会员范围的标注");
  }

  const dailyLock = path.join(CLIENT, "pub", "daily", "index.html");
  if (!exists(dailyLock)) {
    fail("缺少 pub/daily/index.html：非会员访问 /daily 会退化成 403");
  } else {
    const html = read(dailyLock);
    if (!html.includes("会员")) fail("pub/daily 不含订阅提醒文案");
    // 栏目说明是锁页的核心说服力：标题 + 至少一个真实栏目名都要在
    if (!html.includes("六个栏目")) fail("pub/daily 缺少「每日情报有什么内容」的栏目说明");
    if (!html.includes("资本动向") || !html.includes("今日推荐")) fail("pub/daily 的六个栏目没渲染出来");
    if (html.includes("/data/")) fail("pub/daily 引用了 /data/ 资源");
    // 情报正文只在会员版详情页上带版本戳，锁页出现它就意味着内容漏了
    if (html.includes("data-digest-rev")) fail("pub/daily 出现了情报正文（data-digest-rev）");
    if (/<(input|select|form)\b/i.test(html)) fail("pub/daily 出现真实表单控件");
    // 登录入口必须默认隐藏，由前端按 /api/me 决定露「去登录」还是「换个账号」：
    // 静态产物不认人，直接渲染出来就会让已登录的读者以为自己没登上
    if (!/data-lock-login[^>]*\bhidden\b/.test(html)) {
      fail("pub/daily 的登录入口没有默认隐藏：已登录读者会被问「已有账号？」");
    }
    if (!/data-lock-note[^>]*\bhidden\b/.test(html)) {
      fail("pub/daily 的登录态提示没有默认隐藏：未登录读者会被按上一个账号");
    }
  }

  // 11. sitemap 不能收录公开版投递目录
  const sitemap = path.join(CLIENT, "sitemap.xml");
  if (exists(sitemap) && read(sitemap).includes("/pub/")) {
    fail("sitemap.xml 收录了 /pub/*：公开版只能以 /tools 等公开路径被索引");
  }

  console.info(notes.join("\n"));
  if (failures.length) {
    console.error(`\n✗ 付费墙产物审计失败 ${failures.length} 项：`);
    for (const f of failures) console.error(`  · ${f}`);
    process.exit(1);
  }
  console.info("✓ 付费墙产物审计通过");
}

main();