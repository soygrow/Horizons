/**
 * 付费墙的路径判定：纯函数，零依赖。
 *
 * 单独抽出来的唯一理由是「能被测试」。这些判定如果只活在 worker.ts 里，
 * 就只能靠上线后手工 curl 验证；而这里最怕的恰恰是漏掉某个等价写法
 * （/tools/、//TOOLS//index.html、/tools?x=1 …），必须由用例穷举。
 *
 * worker.ts 与 scripts/check/gate-cases.ts 共用同一份，改这里两处同时生效。
 */

/** 五张榜：非会员降级到公开版 */
export const BOARD_ROOTS = ["/tools", "/revenue", "/github", "/trends", "/models"] as const;

/** 整类会员内容：没有公开版，非会员直接锁页 */
export const LOCKED_ROOTS = ["/opportunity", "/daily"] as const;

/**
 * /data 里唯一允许匿名读取的文件。
 * field-health 是字段采集健康度（有没有值、多久没更新），不是榜单内容本身。
 */
export const PUBLIC_DATA = new Set(["/data/field-health.json"]);

export type GateKind = "pub" | "data" | "board" | "locked" | "other";

export interface GateVerdict {
  kind: GateKind;
  /** kind=board/locked 时命中的根路径 */
  root?: string;
  /** kind=data 时是否落在公开白名单 */
  publicData?: boolean;
  /**
   * kind=board 时该路径是不是「列表」（首页或分页）。
   * 列表一律映射到公开版第一页：分页的每一页都能用来重建整张榜。
   */
  list?: boolean;
}

/**
 * 把所有等价写法收敛到同一个字符串。
 *
 * 静态托管对 /tools、/tools/、/tools/index.html、//tools//index.html、
 * /TOOLS 是同一个文件；判定只认 /tools 就等于留了一条绕过。
 */
export function normalizePath(pathname: string): string {
  let p = pathname;
  try {
    p = decodeURIComponent(p);
  } catch {
    /* 畸形编码保持原样，匹配不上自然落锁 */
  }
  p = p.toLowerCase().replace(/\/{2,}/g, "/");
  if (p.endsWith("/index.html")) p = p.slice(0, -"/index.html".length);
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p || "/";
}

export function under(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** 归一化 + 分类，一次给全 */
export function classify(rawPath: string): GateVerdict {
  const path = normalizePath(rawPath);

  if (path === "/pub" || path.startsWith("/pub/")) return { kind: "pub" };

  if (path.startsWith("/data/")) {
    return { kind: "data", publicData: PUBLIC_DATA.has(path) };
  }

  const board = BOARD_ROOTS.find((root) => under(path, root));
  if (board) {
    const rest = path.slice(board.length);
    return { kind: "board", root: board, list: rest === "" || rest.startsWith("/page/") };
  }

  const locked = LOCKED_ROOTS.find((root) => under(path, root));
  if (locked) return { kind: "locked", root: locked };

  return { kind: "other" };
}