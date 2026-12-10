/**
 * 站点重建的唯一入口。
 *
 * 站点是构建期固化的：任何「改了配置就要生效」的后台操作，都只能派发一次
 * deploy-site.yml，等新产物上线（约 20 分钟）。这个函数把三件事收敛到一处：
 *
 *   1. 没配 GitHub 凭据 → 返回 false，接口仍然成功（本地/预览环境没有 Actions）；
 *   2. 派发失败 → 吞掉异常，不能让「保存成功」变成 500；
 *   3. 用 waitUntil → 请求立刻返回，不阻塞后台页面。
 *
 * 调用方只在返回值里区分「已提交重建 / 未提交」，不关心失败原因。
 */
import type { Context } from "hono";
import type { Env } from "../env";
import { dispatchWorkflow, ghConfig } from "./github";

const DEPLOY_WORKFLOW = "deploy-site.yml";

export function scheduleDeploy(c: Context<{ Bindings: Env }>, reason: string): boolean {
  const cfg = ghConfig(c.env);
  if (!cfg) return false;
  try {
    c.executionCtx.waitUntil(
      dispatchWorkflow(cfg, DEPLOY_WORKFLOW, { reason }).catch(() => undefined),
    );
    return true;
  } catch {
    /* 本地 node 预览没有 executionCtx，忽略即可 */
    return false;
  }
}