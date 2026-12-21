/**
 * 新采集：按 docs/18-AI工具字段采集方案.md 逐字段采一个网站，验证「方案能不能采全」。
 *
 * 用法：
 *   pnpm exec tsx scripts/field-collect/index.ts --url example.com [--job <后台任务ID>]
 *
 * 设计要点：
 *   1. 与现有采集链路零耦合：不读 content/*.json、不写 aitools、不复用 scripts/fetch 的源封装。
 *      复用封装会把现有逻辑里「某些字段被判定为不可用」的结论带进来，测出来的就不是文档方案了。
 *   2. 每个字段记来源和结局（ok / missing / error）。文档一半字段依赖付费 Actor，
 *      「采不到」本身就是要交付的结论，不能和「没采」混成一个空值。
 *   3. 单源失败不中断整次采集，只影响它负责的字段。
 *   4. 进度写回 D1（field_collect_runs.step），后台和结果页能显示当前在查什么。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { FieldBag, FIELDS, summarize, type FieldResult } from "./fields";
import { loadPricingPage, loadSite, pickPricingUrls, type SiteSnapshot } from "./site";
import { parsePricing } from "./pricing";
import { computeKeywordDensity, parseProfile } from "./text";
import { llmModel } from "../fetch/sources/llm";
import { judgeAiGate, type AiGateResult } from "../fetch/ai-gate";
import {
  commonCrawlEvidence,
  concludeLaunchDate,
  fetchGithubRepo,
  pickRepoFromLinks,
  sslEvidence,
  waybackEvidence,
} from "./history";
import {
  fetchLergassy,
  fetchVortexMode,
  googleSearch,
  hasApify,
  type LergassyItem,
  type SerpPage,
  type SimilarwebItem,
} from "./apify";
import {
  cachedFetch,
  currentPeriod,
  getRaw,
  saveRaw,
  saveTrafficMonths,
  shiftMonth,
} from "../fetch/collect-store";
import {
  applyLergassy,
  applySerpKeywordFields,
  applySerpReleaseDate,
  applyVortexBase,
  latestCollectedMonth,
  normalizeDensity,
  normalizeHistory,
  normalizeWhois,
  pickOfficialDate,
  pickSampleKeywords,
  textOrUndef,
} from "./mapping";
import { readCache, writeCache } from "./cache";
import { putScreenshot, saveRun } from "./store";
import { arg, loadEnvLocal, normalizeUrl, truncate } from "./util";

/**
 * 月度源缓存回包「落后」时的补采等待期。
 *
 * vortex(base_data) 按 period 整月缓存，上游（Similarweb）通常月中才发布上个月的
 * 完整数据：12 月上旬买到「序列只到 10 月」的回包后，整个 12 月都命中缓存不复用。
 * 等过这段窗口（给上游补数的时间）仍落后，就允许重买一次，把回填从「下个月」提前到「本月内」。
 */
const BACKFILL_REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * `cachedFetch` 的 `isStale` 判定：vortex_base 回包序列的「最新有值月份」是否落后于
 * 上个月（period - 1）。落后且记录已超过 BACKFILL_REFRESH_AFTER_MS 时返回 true → 允许重买。
 */
function vortexBaseStale(payload: unknown, fetchedAt: number, period: string): boolean {
  const item = payload as SimilarwebItem;
  const latest = latestCollectedMonth(item.monthlyVisitsDateFormat ?? item.monthlyVisits);
  if (!latest) return false; // 没有月份信息，无法判断，沿用缓存
  if (latest >= shiftMonth(period, -1)) return false; // 已补齐上个月
  return Date.now() - fetchedAt > BACKFILL_REFRESH_AFTER_MS;
}

export interface SourceReport {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
}

/**
 * SERP 缓存形态：按 query 分别记账。
 *
 * 单独定义在 collect_raw.payload 里，而不是把整页结果按域名塞一条 ——
 * 每轮参与查询的词是本轮现抽的，只有按词记录才能做到「查过的词不再付费」。
 */
export interface SerpCache {
  queries: string[];
  pages: SerpPage[];
}

export interface CollectPayload {
  url: string;
  domain: string;
  requestedAt: string;
  collectedAt: string;
  durationMs: number;
  fields: FieldResult[];
  coverage: ReturnType<typeof summarize>;
  screenshots: { desktop: string | null; mobile: string | null };
  sources: SourceReport[];
  raw: Record<string, unknown>;
  /** 本次付费调用估算（Apify 按 domain 计费、SERP 按 query 计费） */
  cost?: CostReport;
  /** 命中缓存时回填：这批值是哪天采的、什么时候失效 */
  cache?: { hit: boolean; collectedAt: string; expiresAt: string };
  /**
   * 买流量前的 AI 相关性判定。
   * not_ai 时本次不调 Similarweb / SERP，字段记 missing 并写明原因，钱不花。
   */
  aiGate?: AiGateResult;
}

export interface CostItem {
  name: string;
  usd: number;
}

export interface CostReport {
  total: number;
  items: CostItem[];
  /** 命中缓存：本次实际花费 0，total 也是 0 */
  cached?: boolean;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * 参考单价（USD/次）。
 *
 * vortex 按 domain 计费（$0.002/模式），lergassy $0.004/domain，SERP $0.0025/query。
 * 只用于估算并把账写进结果，不影响实际扣费。
 */
const PRICE = {
  vortexBase: 0.002,
  vortexAitdk: 0.002,
  lergassy: 0.004,
  serpPerQuery: 0.0025,
  deepseek: 0.001,
} as const;

export interface CollectSiteOptions {
  /** 要采集的网址（http/https 或裸域名，内部会 normalize） */
  url: string;
  /** 任务 ID：写 field_collect_runs 用，缺省生成本地 ID */
  jobId?: string;
  /** 忽略缓存强制重买（默认 false） */
  force?: boolean;
  /** 只跑免费步骤：Playwright + Wayback/CC/CT + GitHub，跳过 vortex/aitdk/SERP/LLM */
  freeOnly?: boolean;
  /** 写 field_collect_runs 与 tmp 结果文件（CLI 用；库调用默认不写） */
  persist?: boolean;
  /** 进度回调，CLI 用来打日志 */
  onStep?: (step: string) => void;
  /**
   * AI 闸门判成 not_ai 时仍然继续买流量。
   *
   * 只该在人工核对过、确认是 AI 站（或要看非 AI 站的流量做对比）时打开，
   * CLI 对应 --allow-non-ai。
   */
  allowNonAi?: boolean;
}

/**
 * 采集单个站点的 73 个字段。
 *
 * 与 CLI 解耦：不读 argv、不 loadEnvLocal、不 process.exit，失败直接抛。
 * 这样 `enrich-site.ts` 可以把它当作纯数据源调用，再由 `applyFields()` 决定
 * 哪些字段写进 AITool —— 采集口径只有这一份，页面数字不会再和采集结果对不上。
 *
 * 缓存分两层：`readCache` 命中（同月已采过）直接返回，本次 $0；
 * `force` 绕过它强制重买。
 */
export async function collectSite(opts: CollectSiteOptions): Promise<CollectPayload> {
  const { url, domain } = normalizeUrl(opts.url);
  const jobId = opts.jobId ?? `local-${Date.now()}`;
  const requestedAt = new Date().toISOString();
  const startedAt = Date.now();
  const persist = opts.persist ?? false;
  const freeOnly = opts.freeOnly ?? false;

  console.log(`[field-collect] job=${jobId} url=${url} domain=${domain}`);

  /*
   * 数据源月更，所以同域名一个月只该买一次：11-03 采的缓存到 12-03 失效。
   * 之前调试两轮 cliputils 各花 $0.02，纯粹是同一份数据买了两遍。
   */
  if (!opts.force) {
    const hit = readCache<CollectPayload>(domain);
    if (hit) {
      console.log(
        `[field-collect] 命中缓存（${hit.collectedAt} 采集，${hit.expiresAt} 失效），跳过全部付费调用；要重采加 --refresh`,
      );
      const payload: CollectPayload = {
        ...hit.payload,
        url,
        domain,
        requestedAt,
        durationMs: 0,
        cost: { total: 0, items: [], cached: true },
        cache: { hit: true, collectedAt: hit.collectedAt, expiresAt: hit.expiresAt },
      };
      if (persist) {
        await saveRun({
          id: jobId,
          url,
          domain,
          status: "success",
          step: "命中缓存（未重复计费）",
          filled: payload.coverage.filled,
          total: payload.coverage.total,
          desktopUrl: payload.screenshots.desktop,
          mobileUrl: payload.screenshots.mobile,
          result: payload,
        });
        const outFile = path.join(os.tmpdir(), "horizons-field-collect", jobId, "result.json");
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, JSON.stringify(payload, null, 2));
        console.log(`[field-collect] 结果文件：${outFile}`);
      }
      console.log(
        `[field-collect] 完成 ${payload.coverage.filled}/${payload.coverage.total}（来自缓存，本次 $0）`,
      );
      return payload;
    }
  }

  const fields = new FieldBag();
  const sources: SourceReport[] = [];
  const raw: Record<string, unknown> = {};
  /** 本次真实发生的付费调用（命中缓存的调用不会走到这里） */
  const costs: CostItem[] = [];
  const addCost = (name: string, usd: number) => costs.push({ name, usd });
  const workDir = path.join(os.tmpdir(), "horizons-field-collect", jobId);
  fs.mkdirSync(workDir, { recursive: true });

  const filledNow = () => FIELDS.filter((f) => fields.has(f.key)).length;

  /** 进度写回；失败只告警 —— 写库失败不该让采集白跑 */
  const markStep = async (step: string) => {
    opts.onStep?.(step);
    console.log(`[field-collect] → ${step}`);
    if (!persist) return;
    await saveRun({ id: jobId, url, domain, status: "running", step, filled: filledNow(), total: FIELDS.length }).catch(
      (e) => console.warn("[field-collect] 进度写入失败（忽略）：", errMsg(e)),
    );
  };

  /** 单源执行器：失败记进 sources 不抛，返回 null */
  const track = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    const t0 = Date.now();
    try {
      const out = await fn();
      sources.push({ name, ok: true, ms: Date.now() - t0 });
      return out;
    } catch (e) {
      const error = errMsg(e);
      console.warn(`[field-collect] ${name} 失败：${error}`);
      sources.push({ name, ok: false, ms: Date.now() - t0, error });
      return null;
    }
  };

  await markStep("启动浏览器");
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
  });

  let snapshot: SiteSnapshot | null = null;
  let desktopShot: string | null = null;
  let mobileShot: string | null = null;
  /** 第 2 步的 LLM 字段抽取结果：闸门要复用里面的语义判断，所以提到 try 外层 */
  let profile: Awaited<ReturnType<typeof parseProfile>> | null = null;
  /** 买流量前的 AI 相关性结论，写进 payload 供页面展示 */
  let aiGate: AiGateResult | null = null;

  try {
    /* -------------------- 1. 官网：基础字段 + PC/手机截图 -------------------- */
    await markStep("打开官网并截图（PC / 手机）");
    // 不走 track：loadSite 自己吞异常并以 error 返回，track 会记成 ok:true ，
    // 于是 sources 里会出现同名的一条 ok 加一条 failed，排查时误导得很。
    const siteT0 = Date.now();
    let siteRes: Awaited<ReturnType<typeof loadSite>> | null = null;
    let siteError = "";
    try {
      siteRes = await loadSite(browser, url, { screenshotDir: workDir, domain });
      siteError = siteRes.error ?? "";
    } catch (e) {
      siteError = errMsg(e);
    }
    sources.push({
      name: "目标网站（Playwright）",
      ok: !!siteRes?.snapshot,
      ms: Date.now() - siteT0,
      error: siteRes?.snapshot ? undefined : siteError || "官网无法访问",
    });

    if (siteRes?.snapshot) {
      snapshot = siteRes.snapshot;
      const s = snapshot;

      fields.set("name", s.siteName || s.title || null, { actualSource: "目标网站 og:site_name / title" });
      fields.set("description", truncate(s.description, 400) || null, { actualSource: "目标网站 meta description" });
      fields.set("domain", domain, { actualSource: "URL 解析" });
      fields.set("favicon", s.favicon || `https://www.google.com/s2/favicons?domain=${domain}&sz=64`, {
        actualSource: s.favicon ? "目标网站 link[rel*=icon]" : "Google favicon 服务（页面无 icon 标签）",
      });

      if (s.httpStatus >= 200 && s.httpStatus < 400) {
        fields.setNumber("http_status", s.httpStatus, { actualSource: "首次 HTTP 响应" });
      } else {
        fields.fail("http_status", `HTTP ${s.httpStatus}`);
      }
      if (s.lang) fields.set("language", s.lang, { actualSource: "html[lang]" });
      else fields.missing("language", "html 标签没有 lang 属性");

      // 官网 JSON-LD 里的发布日是最强证据，先占位（SERP 只补空）
      const official = pickOfficialDate(s.publishedDates);
      if (official) {
        fields.set("release_date", official, {
          actualSource: "官网 JSON-LD / meta datePublished",
          note: `原始值：${s.publishedDates.slice(0, 3).join(" | ")}`,
        });
      }

      raw.site = {
        finalUrl: s.finalUrl,
        httpStatus: s.httpStatus,
        title: s.title,
        description: s.description,
        lang: s.lang,
        headings: s.headings.slice(0, 6),
        publishedDates: s.publishedDates.slice(0, 5),
        linkCount: s.links.length,
      };
    } else {
      const error = siteError || "官网无法访问";
      for (const key of ["name", "description", "favicon", "language"]) fields.fail(key, `官网打不开：${error}`);
      fields.fail("http_status", error);
      fields.set("domain", domain, { actualSource: "URL 解析" });
    }

    /* ------------------------------ 截图上传 R2 ------------------------------ */
    await markStep("上传截图到 R2");
    const shots: [string, string | undefined][] = [
      ["desktop", siteRes?.shots.desktop],
      ["mobile", siteRes?.shots.mobile],
    ];
    for (const [kind, file] of shots) {
      if (!file || !fs.existsSync(file)) continue;
      // key 必须平铺：站点 Worker 的 /screenshots/* 只按平铺 key 取图
      const uploaded = await track(`R2 上传（${kind}）`, () =>
        putScreenshot(file, `fieldcollect-${domain}-${kind}.png`),
      );
      if (uploaded) {
        if (kind === "desktop") desktopShot = uploaded;
        else mobileShot = uploaded;
      }
    }

    /* -------------------- 2. 分类 / 核心功能 / 目标用户 -------------------- */
    await markStep("解析 AI 分类 / 核心功能 / 目标用户");
    if (snapshot) {
      const snap = snapshot;
      // 免费模式跳过 LLM：parseProfile 会退化为关键词规则，仍能给出占位分类
      profile = freeOnly
        ? null
        : await track("DeepSeek 字段抽取", () =>
            parseProfile({
              title: snap.siteName || snap.title,
              description: snap.description,
              headings: snap.headings,
              text: snap.text,
            }),
          );
      if (profile) {
        if (profile.source === "deepseek") addCost("LLM 字段抽取", PRICE.deepseek);
        const src =
          profile.source === "deepseek" ? `模型抽取（${llmModel()}）` : "关键词规则（无 LLM）";
        fields.set("category", profile.category, { actualSource: src, note: profile.note });
        fields.set("features", profile.features, { actualSource: src, note: profile.note });
        fields.set("target_audience", profile.targetAudience, { actualSource: src, note: profile.note });
        raw.profile = profile;
      }
    } else {
      for (const key of ["category", "features", "target_audience"]) fields.missing(key, "官网打不开，无法解析内容");
    }

    /* ------------------------------ 3. 定价页 ------------------------------ */
    await markStep("抓取定价页并解析");
    if (snapshot) {
      const snap = snapshot;
      const pricingUrls = pickPricingUrls(snap, domain);
      const page = await track("定价页抓取", () => loadPricingPage(browser, pricingUrls));
      if (page && page.text.trim()) {
        const parsed = parsePricing(page.text, page.url);
        const src = `Pricing 页 ${page.url}`;
        fields.set("pricing_model", parsed.model, { actualSource: src, note: parsed.note });
        fields.set("has_free_plan", parsed.hasFreePlan === true, {
          display: parsed.hasFreePlan === true ? "是" : "否",
          actualSource: src,
          note: parsed.hasFreePlan === true ? undefined : "定价页正文未出现 Free 套餐",
        });
        fields.set("has_free_trial", parsed.hasFreeTrial === true, {
          display: parsed.hasFreeTrial === true ? "是" : "否",
          actualSource: src,
          note: parsed.hasFreeTrial === true ? undefined : "定价页正文未出现 trial 字样",
        });
        fields.setNumber("starting_price", parsed.startingPrice, {
          actualSource: src,
          note: parsed.samples.length ? `页面价格样本：${parsed.samples.join(" / ")}` : parsed.note,
        });
        fields.set("currency", parsed.currency, { actualSource: src });
        raw.pricing = { url: page.url, parsed };
      } else {
        const why = page?.error ?? "未找到定价页";
        for (const key of ["pricing_model", "has_free_plan", "has_free_trial", "starting_price", "currency"]) {
          fields.fail(key, `定价页抓取失败：${why}`);
        }
      }

      fields.set("has_api", snap.apiHint, {
        display: snap.apiHint ? "是" : "否",
        actualSource: "官网链接与文案识别",
        note: snap.apiHint ? undefined : "首页未出现 api/docs/developer 相关链接",
      });
    } else {
      for (const key of ["pricing_model", "has_free_plan", "has_free_trial", "starting_price", "currency", "has_api"]) {
        fields.missing(key, "官网打不开");
      }
    }

    /* ---------------------------- 4. GitHub 仓库 ---------------------------- */
    await markStep("识别 GitHub 仓库并取指标");
    const repoName = snapshot ? pickRepoFromLinks(snapshot.links) : null;
    if (repoName) {
      const repo = await track("GitHub REST API", () => fetchGithubRepo(repoName));
      if (repo && !repo.error) {
        fields.set("github_repo", repo.htmlUrl, { actualSource: "GitHub REST API" });
        fields.set("has_open_source", true, { display: "是", actualSource: "官网链接识别 + GitHub API" });
        fields.setNumber("github_stars", repo.stars, { actualSource: "GitHub REST API" });
        fields.setNumber("github_forks", repo.forks, { actualSource: "GitHub REST API" });
        fields.set("github_pushed_at", repo.pushedAt ?? null, { actualSource: "GitHub REST API" });
        fields.set("github_created_at", repo.createdAt ?? null, { actualSource: "GitHub REST API" });
        raw.github = repo;
      } else {
        const error = repo?.error ?? "GitHub API 无返回";
        for (const key of ["github_stars", "github_forks", "github_pushed_at", "github_created_at"]) {
          fields.fail(key, error);
        }
        fields.set("github_repo", `https://github.com/${repoName}`, { actualSource: "官网链接识别" });
        fields.set("has_open_source", true, { display: "是", actualSource: "官网链接识别" });
      }
    } else if (snapshot) {
      // 找不到仓库链接不等于闭源，填「否」但把依据写清楚
      fields.set("has_open_source", false, {
        display: "否",
        actualSource: "官网链接识别",
        note: "首页未发现 github.com 仓库链接（可能开源但未链接）",
      });
      for (const key of ["github_repo", "github_stars", "github_forks", "github_pushed_at", "github_created_at"]) {
        fields.missing(key, "首页未发现 GitHub 仓库链接");
      }
    } else {
      // 官网没打开：连首页链接都没拿到，断言「不开源」是错的结论
      for (const key of ["has_open_source", "github_repo", "github_stars", "github_forks", "github_pushed_at", "github_created_at"]) {
        fields.missing(key, "官网打不开，无法识别是否开源 / 仓库链接");
      }
    }

    /* ------------------------- 5. 上线时间证据链 ------------------------- */
    await markStep("查询上线时间证据（Wayback / Common Crawl / CT 日志）");
    const [wayback, crawl, ssl] = await Promise.all([
      track("Wayback CDX", () => waybackEvidence(domain)),
      track("Common Crawl Index", () => commonCrawlEvidence(domain)),
      track("证书透明度日志", () => sslEvidence(domain)),
    ]);

    if (wayback?.timestamp) {
      fields.set("wayback_first_timestamp", wayback.timestamp, { actualSource: "Wayback CDX" });
      fields.set("wayback_first_url", wayback.url ?? null, { actualSource: "Wayback CDX" });
      fields.set("wayback_first_status", wayback.okStatuscode ?? wayback.statuscode ?? null, {
        actualSource: "Wayback CDX",
        note: wayback.okTimestamp ? `首个 200 快照：${wayback.okTimestamp}` : "取最早快照的 HTTP 状态",
      });
    } else {
      for (const key of ["wayback_first_timestamp", "wayback_first_url", "wayback_first_status"]) {
        fields.missing(key, wayback?.error ?? "无存档记录");
      }
    }

    if (crawl?.timestamp) {
      fields.set("commoncrawl_first_timestamp", crawl.timestamp, {
        actualSource: "Common Crawl Index",
        note: crawl.crawl ? `首次出现在 ${crawl.crawl}` : undefined,
      });
    } else {
      fields.missing("commoncrawl_first_timestamp", crawl?.error ?? "无抓取记录");
    }

    if (ssl?.notBefore) {
      fields.set("ssl_first_seen", ssl.notBefore, {
        actualSource: ssl.source === "crt.live" ? "crt.live API" : "crt.sh（crt.live 无公开 JSON 接口）",
        note: ssl.issuer ? `签发者：${ssl.issuer}` : undefined,
      });
    } else {
      fields.missing("ssl_first_seen", ssl?.error ?? "无证书记录");
    }
    raw.launchEvidence = { wayback, crawl, ssl };

    /* ------------------ 5.5 AI 相关性闸门（买流量之前） ------------------ */
    /*
     * 放在这里的原因：下面一步的 vortex / SERP 是整条链路里唯一按域名计费的调用
     * （约 $0.006~$0.01/站）。非 AI 站不该进榜，更不该为它买流量。
     * 判据全部来自已经免费拿到的材料，不额外调用、不额外花钱。
     * 拿不准时一律放行（unsure），只有明确的非 AI 品类才拦，避免误杀真产品。
     */
    aiGate = judgeAiGate({
      name: textOrUndef(fields.get("name")),
      description: textOrUndef(fields.get("description")),
      headings: snapshot?.headings,
      category: textOrUndef(fields.get("category")),
      features: textOrUndef(fields.get("features")),
      text: snapshot?.text,
      llm: profile ? { isAi: profile.isAi, reason: profile.aiReason } : null,
    });
    raw.aiGate = aiGate;
    if (aiGate.verdict === "not_ai") {
      console.log(`[field-collect] AI 闸门：${aiGate.summary}`);
      for (const r of aiGate.reasons) console.log(`[field-collect]   · ${r}`);
    }
    const blockedByGate = aiGate.verdict === "not_ai" && !opts.allowNonAi;

    /* ------------------ 6. Similarweb（三种模式 + 备选源） ------------------ */
    const sampleKeywords: string[] = [];
    if (freeOnly) {
      await markStep("免费模式，跳过 Similarweb / SERP");
      for (const key of ["monthly_visits", "keyword_rank", "top10_count", "top20_count"]) {
        fields.missing(key, "免费模式未购买 Similarweb / SERP");
      }
    } else if (blockedByGate) {
      await markStep("AI 闸门未通过，跳过 Similarweb / SERP（未产生费用）");
      for (const key of [
        "monthly_visits",
        "keyword_rank",
        "top10_count",
        "top20_count",
        "domain_registered_at",
      ]) {
        fields.missing(key, `AI 相关性闸门未通过：${aiGate.summary}`);
      }
      sources.push({
        name: "Apify（已跳过：非 AI 相关）",
        ok: false,
        ms: 0,
        error: aiGate.summary,
      });
    } else if (!hasApify()) {
      await markStep("未配置 APIFY_TOKEN，跳过 Similarweb / SERP");
      sources.push({ name: "Apify", ok: false, ms: 0, error: "未配置 APIFY_TOKEN" });
    } else {
      /*
       * 只买两次 vortex，且串行：
       *   base_data —— AI 流量 6 项 + 渠道 9 项的唯一来源，不能省
       *   aitdk     —— 词频 + WHOIS 注册日（后者用于校正上线时间），不能省
       * similar_sites 模式已砍：cliputils 实测两源都返回空数组，
       * 有值的大站也能让 lergassy 的 similarSites 兜底，$0.002 省掉。
       */
      await markStep("Similarweb base_data");
      /*
       * 先查 collect_raw：准入阶段已经为这个域名买过当月快照的话，这里直接复用，$0。
       * 「同一个域名全生命周期只买一次」就落在这一个调用上 ——
       * 富化、重判、后台手动再跑，都走同一条路径。
       */
      const period = currentPeriod();
      const base = await track("Similarweb base_data", async () => {
        const out = await cachedFetch<SimilarwebItem>(
          domain,
          "vortex_base",
          period,
          async () => {
            const r = await fetchVortexMode(domain, "base_data");
            return {
              payload: r.item,
              error: r.error,
              costUsd: r.item ? PRICE.vortexBase : 0,
            };
          },
          { via: "enrich", isStale: (p, t) => vortexBaseStale(p, t, period) },
        );
        return { item: out.payload, error: out.error, cached: out.cached, costUsd: out.costUsd };
      });
      if (base?.item) {
        applyVortexBase(fields, base.item, "Similarweb base_data（vortex）");
        raw.similarwebBase = base.item;
        if (!base.cached) addCost("vortex base_data", base.costUsd || PRICE.vortexBase);
        else sources.push({ name: "vortex base_data（命中 collect_raw，$0）", ok: true, ms: 0 });

        // 月度序列按月累积：vortex 一次给 3 个月，页面要 6 个月，缺月补 0
        const hist = normalizeHistory(
          base.item.monthlyVisitsDateFormat ?? base.item.monthlyVisits,
        );
        if (hist.length) {
          await saveTrafficMonths(domain, hist, {
            snapshotDate: new Date().toISOString().slice(0, 10),
          }).catch(() => {
            /* 落库失败不阻塞采集：字段已经采到，页面退化为只有 3 个月 */
          });
        }
      } else if (base?.error) {
        sources.push({ name: "Similarweb base_data 明细", ok: false, ms: 0, error: base.error });
      }

      await markStep("Similarweb aitdk（词频 + WHOIS 注册日）");
      /*
       * aitdk 也走 collect_raw：WHOIS 注册日不会变、词频一个月才动一次，
       * 以前却是「每跑一次富化就重买一次」（$0.002）—— 后台点几次「更新」、
       * 或一次月内多轮触发，就重复扣几次。非月度源按域名全局唯一，一个站只买一次。
       */
      const aitdk = await track("Similarweb aitdk", async () => {
        const out = await cachedFetch<SimilarwebItem>(
          domain,
          "vortex_aitdk",
          "",
          async () => {
            const r = await fetchVortexMode(domain, "aitdk");
            return {
              payload: r.item,
              error: r.error,
              costUsd: r.item ? PRICE.vortexAitdk : 0,
            };
          },
          { via: "enrich" },
        );
        return { item: out.payload, error: out.error, cached: out.cached, costUsd: out.costUsd };
      });
      if (aitdk?.item) {
        if (aitdk.cached) {
          sources.push({ name: "vortex aitdk（命中 collect_raw，$0）", ok: true, ms: 0 });
        } else {
          addCost("vortex aitdk", aitdk.costUsd || PRICE.vortexAitdk);
        }
        const dens = normalizeDensity(aitdk.item);
        if (dens.items.length) {
          fields.set("keyword_density", dens.items, {
            display: dens.items.slice(0, 8).map((d) => `${d.term} ${d.density}%`).join("；"),
            actualSource: "Similarweb aitdk（vortex）",
          });
        }
        if (dens.totalWords) {
          fields.setNumber("keyword_density_total_words", dens.totalWords, {
            actualSource: "Similarweb aitdk（vortex）",
          });
        }

        const whois = normalizeWhois(aitdk.item);
        if (whois?.registeredAt) {
          fields.set("domain_registered_at", whois.registeredAt, {
            display: whois.registeredAt.slice(0, 10),
            actualSource: "Similarweb aitdk（WHOIS）",
            note: [
              whois.registrar ? `注册商：${whois.registrar}` : "",
              whois.expiresAt ? `到期：${whois.expiresAt.slice(0, 10)}` : "",
              whois.nameServers.length ? `NS：${whois.nameServers.slice(0, 2).join(" / ")}` : "",
            ]
              .filter(Boolean)
              .join("；") || undefined,
          });
        } else {
          fields.missing("domain_registered_at", "WHOIS 未返回注册日（隐私保护或该域名无 WHOIS）");
        }
        raw.whois = whois;
        raw.aitdk = aitdk.item;
      } else {
        fields.missing("domain_registered_at", aitdk?.error ?? "aitdk 无数据");
        if (aitdk?.error) sources.push({ name: "Similarweb aitdk 明细", ok: false, ms: 0, error: aitdk.error });
      }

      /*
       * 备选源按需：base_data 整体失败、或流量组只填到一半时才买（$0.004）。
       * 它和 base_data 数值重叠、口径还不同（cliputils 8 月：320 vs 5365），
       * 无条件跑等于买两份并污染历史曲线。
       */
      const trafficFilled = FIELDS.filter((f) => f.group === "traffic" && fields.has(f.key)).length;
      const needFallback = !base?.item || trafficFilled < 6;
      if (needFallback) {
        await markStep(`备选源 lergassy（${!base?.item ? "base_data 失败" : `流量组仅 ${trafficFilled}/12`}）`);
        const fallback = await track("lergassy Similarweb", async () => {
          // 备选源同样落 collect_raw：只有 base_data 缺数时才买，买了就该一次付清
          const out = await cachedFetch<LergassyItem>(
            domain,
            "lergassy",
            "",
            async () => {
              const r = await fetchLergassy(domain);
              return { payload: r.item, error: r.error, costUsd: r.item ? PRICE.lergassy : 0 };
            },
            { via: "enrich" },
          );
          return { item: out.payload, error: out.error, cached: out.cached, costUsd: out.costUsd };
        });
        if (fallback?.item) {
          applyLergassy(fields, fallback.item);
          raw.lergassy = fallback.item;
          if (fallback.cached) {
            sources.push({ name: "lergassy（命中 collect_raw，$0）", ok: true, ms: 0 });
          } else {
            addCost("lergassy Similarweb", fallback.costUsd || PRICE.lergassy);
          }
        } else if (fallback?.error) {
          sources.push({ name: "lergassy 明细", ok: false, ms: 0, error: fallback.error });
        }
      } else {
        sources.push({ name: "lergassy Similarweb（已跳过：base_data 流量组完整）", ok: true, ms: 0 });
      }
    }

    /* ---------------------- 7. 关键词密度（本地兜底） ---------------------- */
    if (!fields.has("keyword_density") && snapshot) {
      const dens = computeKeywordDensity(snapshot.text);
      if (dens.items.length) {
        fields.set("keyword_density", dens.items, {
          display: dens.items.slice(0, 8).map((d) => `${d.term} ${d.density}%`).join("；"),
          actualSource: "本地分词（首页正文，替代 AITDK）",
          note: "aitdk 模式无数据，按英文单词 + 中文 2-gram 本地统计，口径与 Similarweb 不完全一致",
        });
      }
      if (dens.totalWords) {
        fields.setNumber("keyword_density_total_words", dens.totalWords, { actualSource: "本地分词（首页正文）" });
      }
      raw.keywordDensity = dens;
    }

    /* --------------------------- 8. Google SERP --------------------------- */
    /*
     * 一次 run 带多个 query 只收一次启动费，但每条 query 仍单算 $0.0025，
     * 所以只留真有信息量的：
     *   关键词排名 2 条（品牌词已过滤：查自己排第几没有意义）
     *   发布日 1 条：仅当 release_date 仍空、且注册日/证书都没有时补
     */
    await markStep("Google 搜索（关键词排名 / 发布日）");
    const hasLaunchBound = !!textOrUndef(fields.get("domain_registered_at")) || !!textOrUndef(fields.get("ssl_first_seen"));
    const needLaunchQuery = !fields.has("release_date") && !hasLaunchBound;
    sampleKeywords.push(
      ...pickSampleKeywords(fields, 2, { domain, siteName: snapshot?.siteName || snapshot?.title }),
    );
    const launchQuery = needLaunchQuery ? `${snapshot?.siteName || snapshot?.title || domain} launch date` : "";
    const queries = [...sampleKeywords, launchQuery].filter((q) => q && q.trim());

    if (!freeOnly && !blockedByGate && hasApify() && queries.length) {
      /*
       * SERP 缓存按 **query 粒度**，不是按域名整体命中。
       *
       * 每轮参与查询的词是本轮现抽的（`pickSampleKeywords`），集合会变；按域名
       * 整体命中会漏掉新词，按域名整体不命中又会把老词重买一遍。所以：
       * 命中过的词直接复用，只为本轮新增的词付费，新结果并回缓存供下次使用。
       * 按月过期（与 vortex_base 一致）：排名会变，不能一直吃旧结果。
       */
      const serpPeriod = currentPeriod();
      const cachedSerp = await getRaw<SerpCache>(domain, "serp", serpPeriod);
      const cache = cachedSerp?.ok ? cachedSerp.payload : null;
      const norm = (s: string) => s.trim().toLowerCase();
      const covered = new Set((cache?.queries ?? []).map(norm));
      const need = queries.filter((q) => !covered.has(norm(q)));
      const wanted = new Set(queries.map(norm));
      let pages: SerpPage[] = (cache?.pages ?? []).filter((p) => {
        const q = typeof p.searchQuery === "string" ? p.searchQuery : (p.searchQuery?.term ?? "");
        return wanted.has(norm(q));
      });
      let serpError: string | undefined;
      let bought = 0;

      if (need.length) {
        const serp = await track("Google Search Scraper", () => googleSearch(need, { countryCode: "us" }));
        const fresh: SerpPage[] = serp?.pages ?? [];
        serpError = serp?.error;
        if (fresh.length) {
          bought = need.length;
          pages = [...pages, ...fresh];
          await saveRaw<SerpCache>({
            domain,
            source: "serp",
            period: serpPeriod,
            ok: true,
            payload: { queries: [...new Set([...(cache?.queries ?? []), ...need])], pages: [...(cache?.pages ?? []), ...fresh] },
            error: null,
            costUsd: Math.round(bought * PRICE.serpPerQuery * 10_000) / 10_000,
            via: "enrich",
          });
        }
      } else {
        sources.push({ name: `Google SERP（命中 collect_raw，${queries.length} query $0）`, ok: true, ms: 0 });
      }

      if (pages.length) {
        // 只有真买了才记这一笔（命中缓存 / 401 / 限额失败都不算成本）
        if (bought) {
          addCost(`Serp ${bought} query`, Math.round(bought * PRICE.serpPerQuery * 10_000) / 10_000);
        }
        raw.serp = pages.map((p) => ({
          query: typeof p.searchQuery === "string" ? p.searchQuery : (p.searchQuery?.term ?? ""),
          results: (p.organicResults ?? []).slice(0, 5).map((r) => ({ position: r.position, url: r.url, date: r.date })),
        }));
        applySerpKeywordFields(fields, pages, domain);
        // 官网 JSON-LD 已经给出发布日时不再用 SERP 覆盖
        if (launchQuery && !fields.has("release_date")) applySerpReleaseDate(fields, pages, launchQuery, domain);
      } else if (serpError) {
        sources.push({ name: "Google Search 明细", ok: false, ms: 0, error: serpError });
      }
    } else if (blockedByGate) {
      for (const key of ["keyword_rank", "serp_title", "serp_url", "top10_count", "top20_count"]) {
        fields.missing(key, `AI 相关性闸门未通过：${aiGate?.summary ?? "非 AI 相关"}`);
      }
    } else if (!hasApify()) {
      for (const key of ["keyword_rank", "serp_title", "serp_url", "top10_count", "top20_count", "release_date"]) {
        fields.missing(key, "未配置 APIFY_TOKEN");
      }
    }

    /* ------------------------- 9. 上线日期推算 ------------------------- */
    await markStep("推算上线日期与可信度");
    const launch = concludeLaunchDate({
      releaseDate: textOrUndef(fields.get("release_date")),
      githubCreatedAt: textOrUndef(fields.get("github_created_at")),
      domainRegisteredAt: textOrUndef(fields.get("domain_registered_at")),
      waybackTimestamp: textOrUndef(fields.get("wayback_first_timestamp")),
      // 只有 200 快照才算「页面确实存在」的上界，301 那条是域名解析
      waybackOkTimestamp: wayback?.okTimestamp,
      commonCrawlTimestamp: textOrUndef(fields.get("commoncrawl_first_timestamp")),
      sslFirstSeen: textOrUndef(fields.get("ssl_first_seen")),
    });
    fields.set("launch_date", launch.date, { actualSource: "多来源综合推算", note: launch.note });
    fields.set("launch_confidence", launch.confidence, {
      display: `${launch.confidence}（${launch.score}/100）`,
      actualSource: "多来源综合推算",
      note: launch.note,
    });
    raw.launch = launch;

    /* ---------------------------- 10. 汇总落库 ---------------------------- */
    await markStep("汇总写入结果");
    const results = fields.toResults();
    const coverage = summarize(results);
    const collectedAt = new Date().toISOString();
    const payload: CollectPayload = {
      url,
      domain,
      requestedAt,
      collectedAt,
      durationMs: Date.now() - startedAt,
      fields: results,
      coverage,
      screenshots: { desktop: desktopShot, mobile: mobileShot },
      sources,
      raw,
      cost: { total: Math.round(costs.reduce((sum, c) => sum + c.usd, 0) * 10_000) / 10_000, items: costs },
      aiGate: aiGate ?? undefined,
    };

    /*
     * 非 AI 站不写月度缓存：缓存的是 73 个字段的一片空，
     * 人工核对后加 --allow-non-ai 重采时会被它挡住，白白多等一轮。
     */
    if (aiGate?.verdict === "not_ai") {
      console.warn(`[field-collect] AI 闸门拦下：${aiGate.summary}`);
      console.warn("[field-collect] 已跳过流量与 SERP 付费调用；确认是 AI 站可用 --allow-non-ai 重采");
    }

    /*
     * 落到 .cache/field-collect/<domain>.json，下次同域名在本月内直接复用，不再付费。
     * 但只有「采到一半以上」才写：本次 token 失效只采到 21/73，
     * 这种半残结果一旦缓存到 12-03，这个域名一个月内都不会再重采。
     *
     * freeOnly 一律不写：免费字段本身就过半，写进去会让这个域名整个月都命中
     * 一份没有流量数据的缓存，之后带付费的正常采集也会被它挡住。
     */
    if (freeOnly) {
      console.log("[field-collect] 免费模式，不写月度缓存（避免挡住后续付费采集）");
    } else if (aiGate?.verdict === "not_ai") {
      console.log("[field-collect] AI 闸门未通过，不写月度缓存（避免挡住人工复核后的重采）");
    } else if (coverage.filled >= Math.ceil(coverage.total * 0.5)) {
      const entry = writeCache(domain, payload);
      payload.cache = { hit: false, collectedAt, expiresAt: entry.expiresAt };
    } else {
      console.warn(
        `[field-collect] 覆盖率 ${coverage.filled}/${coverage.total} 偏低，本次不写缓存（下次仍会重采）`,
      );
    }

    if (persist) {
      await saveRun({
        id: jobId,
        url,
        domain,
        status: "success",
        step: "采集完成",
        filled: coverage.filled,
        total: coverage.total,
        desktopUrl: desktopShot,
        mobileUrl: mobileShot,
        result: payload,
      });

      // 本地跑时也落一份文件，方便直接 diff 字段
      const outFile = path.join(workDir, "result.json");
      fs.writeFileSync(outFile, JSON.stringify(payload, null, 2));
      console.log(`[field-collect] 结果文件：${outFile}`);
    }

    console.log(`[field-collect] 完成 ${coverage.filled}/${coverage.total}（缺失 ${coverage.missing}，失败 ${coverage.error}）`);
    for (const g of coverage.groups) console.log(`  ${g.name}: ${g.filled}/${g.total}`);
    console.log(
      `[field-collect] 本次付费估算 $${payload.cost?.total ?? 0}（${costs.map((c) => `${c.name} $${c.usd}`).join("；") || "无"}）`,
    );
    if (coverage.groups.some((g) => g.filled === 0)) {
      const empty = coverage.groups.filter((g) => g.filled === 0).map((g) => g.name);
      console.warn(`[field-collect] 注意：以下分组一个字段都没采到 —— ${empty.join("、")}`);
    }
    return payload;
  } catch (e) {
    if (persist) {
      await failRun(jobId, url, domain, fields, sources, raw, requestedAt, startedAt, errMsg(e), desktopShot, mobileShot);
    }
    throw e;
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * 异常中断时的收尾。
 *
 * 已经采到的字段照样写库（status=failure + error），而不是留一个空行：
 * 「采到 40 个字段之后崩了」和「一个字段没采到」对定位问题是两件事。
 */
async function failRun(
  jobId: string,
  url: string,
  domain: string,
  fields: FieldBag,
  sources: SourceReport[],
  raw: Record<string, unknown>,
  requestedAt: string,
  startedAt: number,
  message: string,
  desktopShot: string | null,
  mobileShot: string | null,
): Promise<void> {
  console.error("[field-collect] 采集失败：", message);
  const results = fields.toResults();
  const coverage = summarize(results);
  await saveRun({
    id: jobId,
    url,
    domain,
    status: "failure",
    step: "采集中断",
    filled: coverage.filled,
    total: coverage.total,
    desktopUrl: desktopShot,
    mobileUrl: mobileShot,
    result: {
      url,
      domain,
      requestedAt,
      collectedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      fields: results,
      coverage,
      screenshots: { desktop: desktopShot, mobile: mobileShot },
      sources,
      raw,
    } satisfies CollectPayload,
    error: message,
  }).catch((e) => console.error("[field-collect] 失败结果也写不进去：", errMsg(e)));
}

/** CLI 入口：只做参数解析，采集逻辑全在 collectSite 里 */
async function main(): Promise<void> {
  loadEnvLocal();
  await collectSite({
    url: arg("url"),
    jobId: arg("job") || `local-${Date.now()}`,
    force: process.argv.includes("--refresh"),
    freeOnly: process.argv.includes("--free-only"),
    // 人工核对后确认是 AI 站，才放行非 AI 判定继续买流量
    allowNonAi: process.argv.includes("--allow-non-ai"),
    persist: true,
  });
}

/*
 * 只有被直接执行时才跑 CLI。
 *
 * 这个文件同时是库（`collectSite`）：`enrich-site.ts` 会 import 它，
 * 如果顶层无条件调 main()，import 的那一刻就会拿空 argv 去采集并 exit 1。
 */
const invokedPath = (process.argv[1] ?? "").replace(/\\/g, "/");
if (invokedPath.endsWith("field-collect/index.ts") || invokedPath.endsWith("field-collect/index.js")) {
  main().catch((e) => {
    // normalizeUrl 阶段就挂了（比如输入不是网址）时走这里：没有 jobId 可写，直接失败退出
    console.error("[field-collect] 启动失败：", errMsg(e));
    process.exitCode = 1;
  });
}