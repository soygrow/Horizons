// 后端环境类型：D1 绑定 + Secret（对应 wrangler.jsonc 与 .dev.vars）

export interface Env {
  /** D1 数据库（users 表） */
  DB: D1Database;
  /**
   * 私有 R2 桶（horizons-archive），截图与通知配图都在里面。
   * 可选：本地/预览环境没绑桶时，读图接口回 404、上传接口回 503，而不是整站报错。
   */
  ARCHIVE?: R2Bucket;
  /** 前端站点地址，用于登录回调后跳转，如 https://horizons.tools */
  APP_URL: string;
  /** 会话 JWT 签名密钥（256-bit 随机） */
  SESSION_SECRET: string;
  /** Google OAuth 客户端凭据 */
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** Google OAuth 回调地址，如 https://horizons.tools/api/auth/google/callback */
  GOOGLE_REDIRECT_URI: string;
  /** Product Hunt OAuth 客户端凭据（换 token 用） */
  PH_API_KEY: string;
  PH_API_SECRET: string;

  /**
   * Paddle 环境：sandbox | production。
   * 必填且必须显式配置——漏配或写错会让计费链路直接报错，而不是静默回落 sandbox。
   */
  PADDLE_ENV: "sandbox" | "production";
  /** Paddle API key（sandbox 前缀 pdl_sdbx_，live 前缀 pdl_live_） */
  PADDLE_API_KEY: string;
  /** Webhook 通知目标的 secret（pdl_ntfset_...），注意不是 API key */
  PADDLE_WEBHOOK_SECRET: string;
  /**
   * Paddle.js 的 client-side token（test_... / live_...）。
   * 配了就用 overlay 结算（不离开站点），没配则退化为跳转 checkout.url。
   * 这个 token 本来就是给浏览器用的，可以下发到前端。
   */
  PADDLE_CLIENT_TOKEN?: string;

  /**
   * 订阅价格 ID（pri_...，周期型），按币种分开：
   * - USD 面向海外客户（卡 / PayPal / Apple Pay / Google Pay）
   * - CNY 面向中国客户（支付宝要求「CNY 定价商品 + 中国地址」才会在结算页出现）
   * CNY 两个可以不配，此时中国客户会看到美元价格、并只能用卡/PayPal。
   */
  PADDLE_PRICE_MONTH_USD: string;
  PADDLE_PRICE_YEAR_USD: string;
  PADDLE_PRICE_MONTH_CNY?: string;
  PADDLE_PRICE_YEAR_CNY?: string;

  /**
   * 一次性（非续费）价格 ID，必须是非循环 price：
   * 用户付一次得到 30 / 365 天权益，不产生订阅、不会自动扣款。
   * 全部可选；没配就只在页面展示「自动续费」，下单时自动落回订阅价。
   */
  PADDLE_PRICE_MONTH_ONCE_USD?: string;
  PADDLE_PRICE_YEAR_ONCE_USD?: string;
  PADDLE_PRICE_MONTH_ONCE_CNY?: string;
  PADDLE_PRICE_YEAR_ONCE_CNY?: string;

  /**
   * 后台管理账号（只有站主本人，不对外注册）。
   * 两个都通过 `wrangler secret put` 写入，不要放进 wrangler.jsonc 的 vars：
   * - ADMIN_USERNAME：用户名
   * - ADMIN_PASSWORD_HASH：PBKDF2-SHA256 哈希（`pbkdf2$sha256$迭代次数$salt$hash`），
   *   用 `node apps/api/scripts/admin-password.mjs` 生成，明文密码不入库、不入仓库。
   */
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD_HASH?: string;

  /**
   * 工具榜后台的 GitHub 集成（可选，不配则后台只读、按钮给出配置指引）。
   * - GITHUB_TOKEN：fine-grained PAT，权限 contents:read/write + actions:read/write，
   *   用于读 content/*.json、触发 fetch-tools / publish-tools 两个 workflow、查询运行状态。
   * - GITHUB_REPO：owner/repo，如 `yourname/horizons`。
   */
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
}
