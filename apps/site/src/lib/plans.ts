/**
 * 定价方案配置：改文案、改兜底价、加档位都只改这里。
 *
 * 两点约定：
 * 1. price_id 不在这里，也不在浏览器里——它在服务端环境变量（PADDLE_PRICE_*），
 *    价格数字由 /api/billing/prices 用 Paddle 的价格预览接口算好后下发。
 * 2. price / oncePrice 只是「价格预览失败」时的兜底文案，不要指望它随地区变化。
 *    要加一档就把 PLANS 里再加一条，页面价格卡会自动多出一列。
 */

export type PlanId = "month" | "year";

export interface BillingPlan {
  key: PlanId;
  /** 卡片标题 */
  name: string;
  /** 兜底价（Paddle 预览失败时展示） */
  price: string;
  unit: string;
  oncePrice: string;
  onceUnit: string;
  /** 副标题：人民币参考价 */
  alt: string;
  /** 划线原价，空字符串表示不展示 */
  original: string;
  note: string;
  featured: boolean;
  badge: string;
  community: { text: string; included: boolean };
}

export const PLANS: BillingPlan[] = [
  {
    key: "month",
    name: "Pro 月付",
    price: "$20",
    unit: "/ 月",
    oncePrice: "$23",
    onceUnit: "30 天",
    alt: "中国用户 ¥149 / 月（一次性 ¥169）",
    original: "",
    note: "自动续费，随时可取消",
    featured: false,
    badge: "",
    community: { text: "30 天访问期，不含年付优惠", included: false },
  },
  {
    key: "year",
    name: "Pro 年付",
    price: "$160",
    unit: "/ 年",
    oncePrice: "$180",
    onceUnit: "365 天",
    alt: "中国用户 ¥1,099 / 年（一次性 ¥1,299）",
    original: "$240",
    note: "早期用户价，折合 $13.3 / 月",
    featured: true,
    badge: "省 33%",
    community: { text: "365 天访问期，含订阅期内全部更新", included: true },
  },
];