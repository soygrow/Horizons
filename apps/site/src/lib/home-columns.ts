/**
 * 首页与公开版共用的榜单列头。
 *
 * 为什么单独放一个文件：首页板块和公开版列表页渲染的是同一批「紧凑行」
 * （RepoRowCompact / TrendRowCompact / ModelRowCompact），表头必须和行同源，
 * 否则两处各写一份，改列序时必有一处忘了改 —— 表头与行就错位了。
 *
 * 唯一的例外是工具榜：它另有一个 10 列的列表页表头（多一列「上线时间」），
 * 和紧凑行的 9 列不能互相套用，所以那套仍在 ToolListHead 里，别混进来。
 *
 * align 必须与对应行组件里的单元格同一种对齐；cls 必须与行内单元格的显隐一致。
 */
import { HEAD_CENTER, HEAD_LEFT, HEAD_RIGHT } from "./table-styles";

export interface BoardColumn {
  label: string;
  /** 悬停说明：字段含义 / 口径 */
  hint?: string;
  /** 列头对齐：与行内单元格必须成对 */
  align?: string;
  /** 列头额外类名，需与行内单元格的显隐保持一致 */
  cls?: string;
}

/**
 * 工具榜：名次 · 工具 · 描述 · 流量趋势 · 分类 · 月访问量 · 环比增长 · 自然搜索 · 全球排名
 *
 * 9 列，对应 TOOL_HOME_GRID；列表页的 ToolListHead 是 10 列（多「上线时间」），
 * 两者不能互换，加了列记得同步改行组件。
 */
export const TOOL_HOME_COLUMNS: BoardColumn[] = [
  { label: "#", align: HEAD_LEFT },
  { label: "工具", align: HEAD_LEFT },
  { label: "描述", align: HEAD_LEFT },
  { label: "流量趋势", align: HEAD_CENTER },
  { label: "分类", align: HEAD_CENTER },
  { label: "月访问量", hint: "SimilarWeb 月访问量", align: HEAD_RIGHT },
  { label: "环比增长", hint: "相对上月的访问量变化", align: HEAD_RIGHT },
  { label: "自然搜索", hint: "来自自然搜索的月访问量", align: HEAD_RIGHT },
  { label: "全球排名", hint: "SimilarWeb 全球排名，越小越靠前", align: HEAD_RIGHT },
];

/** GitHub 榜：名次 · 项目 · 语言 · 标签 · 周均增速 · 星标 · 难度 · 综合得分 */
export const REPO_HOME_COLUMNS: BoardColumn[] = [
  { label: "#", align: HEAD_LEFT },
  { label: "项目", align: HEAD_LEFT },
  { label: "语言", align: HEAD_LEFT },
  { label: "标签", hint: "仓库解决的 AI 用途分类", align: HEAD_CENTER },
  {
    label: "周均增速",
    hint: "平均每周新增星标（全周期均值）；上线不足一周的项目显示日均",
    align: HEAD_RIGHT,
  },
  { label: "星标", hint: "当前累计星标数", align: HEAD_RIGHT },
  {
    label: "难度",
    hint: "做成产品的上手门槛：低 = 基本直接可用，高 = 需要较多改造",
    align: HEAD_LEFT,
  },
  {
    label: "综合得分",
    hint: "热度 15 + 增长 15 + 可开发性 20 + 商业化 30 + 活跃度 10 + 落地门槛 10",
    align: HEAD_RIGHT,
  },
];

/** 趋势词榜：名次 · 趋势词/理由 · 类别 · 增长 · 机会 · 综合得分 */
export const TREND_HOME_COLUMNS: BoardColumn[] = [
  { label: "#", align: HEAD_LEFT },
  { label: "趋势词 / 为什么值得关注", align: HEAD_LEFT },
  { label: "类别", align: HEAD_LEFT },
  { label: "增长（近 7 天）", hint: "近 7 天搜索量变化", align: HEAD_RIGHT },
  { label: "可能的机会", hint: "这个词背后已经被验证的需求方向", align: HEAD_CENTER },
  { label: "综合得分", hint: "增长 60% + 机会 40%", align: HEAD_RIGHT },
];

/** 模型榜：名次 · 图标 · 模型 · 描述 · 模态 · 上下文 · 输入价 · 输出价 · 性价比 · 得分 */
export const MODEL_HOME_COLUMNS: BoardColumn[] = [
  { label: "#", align: HEAD_LEFT },
  { label: "", align: HEAD_LEFT },
  { label: "模型", align: HEAD_LEFT },
  { label: "描述", hint: "厂商官方模型页简介", align: HEAD_LEFT },
  { label: "模态", align: HEAD_LEFT },
  { label: "上下文", hint: "上下文窗口（tokens）", align: HEAD_RIGHT },
  { label: "输入价", hint: "每百万 token 输入价格（USD）", align: HEAD_RIGHT },
  { label: "输出价", hint: "每百万 token 输出价格（USD）", align: HEAD_RIGHT },
  { label: "性价比", hint: "能力与价格的相对值（0–100）", align: HEAD_RIGHT },
  { label: "得分", hint: "能力 90% + 性价比 10%", align: HEAD_RIGHT },
];

/** 收入榜：名次 · 图标 · 工具 · 描述 · 收入信号 · 月访问 · 近 3 个月信号 · 收款 */
export const REVENUE_HOME_COLUMNS: BoardColumn[] = [
  { label: "#", align: HEAD_LEFT },
  { label: "", align: HEAD_LEFT },
  { label: "工具", align: HEAD_LEFT },
  { label: "描述", align: HEAD_LEFT },
  { label: "收入信号", hint: "收入的相对大小，不是金额", align: HEAD_RIGHT },
  { label: "月访问", hint: "SimilarWeb 月访问量", align: HEAD_RIGHT },
  {
    label: "近 3 个月收入信号",
    hint: "近 3 个月收入信号走势与变化",
    align: HEAD_RIGHT,
  },
  { label: "收款", hint: "官网公开可见的收款入口", align: HEAD_RIGHT },
];