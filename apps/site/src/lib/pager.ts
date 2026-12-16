/**
 * 检索态的分页器 HTML。
 *
 * 五个榜共用一份：样式类、页码疏密规则、按钮文案必须一致，否则同样是翻页，
 * 收入榜和 GitHub 榜看起来会不一样。
 *
 * 用处有两个：
 *  - 检索态（数据来自接口）翻页；
 *  - 工具榜 / GitHub 榜 / 收入榜之外那两张没有 /<board>/page/N 静态页的榜
 *    （模型、趋势），首屏分页器也只能由它在构建期渲染出来。
 *
 * 工具榜 / GitHub 榜的无筛选态用的是 Pagination.astro 的真链接分页器 ——
 * 点一下就是换一张静态页，不经过这里。
 */
const btnCls = (active: boolean): string =>
  active
    ? "rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-white"
    : "rounded-lg border border-border bg-surface px-3 py-1.5 text-sm text-ink-secondary transition hover:text-ink";

/**
 * @param page  当前页（1 起）
 * @param total 总页数
 */
export function pagerHtml(page: number, total: number): string {
  if (total <= 1) return "";
  const pages = Array.from({ length: total }, (_, i) => i + 1);
  const visible = pages.filter((p) => p === 1 || p === total || Math.abs(p - page) <= 1);

  let html = `<nav class="flex items-center justify-center gap-1.5">`;
  if (page > 1) html += `<a href="#" data-page="${page - 1}" class="${btnCls(false)}">上一页</a>`;
  visible.forEach((p, i) => {
    const prev = visible[i - 1];
    if (prev && p - prev > 1) html += `<span class="text-ink-muted">…</span>`;
    html += `<a href="#" data-page="${p}" class="${btnCls(p === page)}">${p}</a>`;
  });
  if (page < total) html += `<a href="#" data-page="${page + 1}" class="${btnCls(false)}">下一页</a>`;
  html += `</nav>`;
  return html;
}
