import { Hono } from "hono";
import type { Env } from "./env";
import { auth } from "./routes/auth";
import { user } from "./routes/user";
import { ph } from "./routes/ph";
import { opportunity } from "./routes/opportunity";
import { favorites } from "./routes/favorites";
import { redemptions } from "./routes/redemptions";
import { billing } from "./routes/billing";
import { track } from "./routes/track";
import { admin } from "./routes/admin";
import { notices, noticeImages } from "./routes/notices";
import { publicBoards } from "./routes/boards";
import { fcPublic } from "./routes/fc";
import { icon } from "./routes/icon";
import { revenueSignal } from "./routes/revenue";
import { runScheduledDaily } from "./scheduled";

const app = new Hono<{ Bindings: Env }>();

app.route("/api/auth", auth);
app.route("/api/billing", billing);
app.route("/api/track", track);
app.route("/api/ph", ph);
// 后台管理独立挂载，必须排在 `/api` 通配挂载之前
app.route("/api/admin", admin);
// 榜单公开只读接口：只返回当前生效版本，不暴露历史与写入
app.route("/api/boards", publicBoards);
// 新采集结果页的只读接口：id 是随机 UUID，不需要后台登录态（理由见 routes/fc.ts）
app.route("/api/fc", fcPublic);
// 站点图标代理：读者侧只请求本站，避免第三方图标服务在大陆不可达
app.route("/api/icon", icon);
// 收入信号：AI 工具详情页是静态页，靠这条接口补当前批次的信号与近 3 个月历史
app.route("/api/revenue", revenueSignal);
// 顺序无关：/doing/counts 与 /:slug/doing 不会互相吞掉（前者无 :slug 段）
app.route("/api/opportunity", opportunity);
app.route("/api/favorites", favorites);
// 兑换码：用户输入推广赠送的码，兑换后延长 Pro（管理端生成在 /api/admin/redemptions）
app.route("/api/redemptions", redemptions);
// 站内通知：未读数并在 /api/me 里，这里只处理「点开面板」和配图
app.route("/api/notices", notices);
app.route("/api/notice-img", noticeImages);
app.route("/api", user);

app.get("/health", (c) => c.json({ ok: true, service: "horizons-api" }));

/**
 * 统一兜底：未捕获异常写一行日志（`wrangler tail` 可见），
 * 但响应里只给 general error，不把堆栈/SQL/绑定信息吐给客户端。
 */
app.onError((err, c) => {
  console.error(`[api] ${c.req.method} ${c.req.path} →`, err instanceof Error ? err.stack : String(err));
  return c.json({ error: "internal_error" }, 500);
});

export default {
  fetch: app.fetch,
  // 定时任务：CF Cron 到点后只派发 GitHub 的 daily workflow（见 scheduled.ts），
  // 生成逻辑仍由 .github/workflows/daily.yml 单一实现，定时与手动共用一套。
  scheduled: async (_controller: ScheduledController, env: Env): Promise<void> => {
    await runScheduledDaily(env);
  },
};
