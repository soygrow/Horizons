/**
 * 锁页 CTA 区的登录态：默认两个都不显示，按 /api/me 二选一。
 *
 * 为什么默认藏起来而不是默认露出再去改：已经登录的人看到「已有账号？去登录」，
 * 会以为登录没生效 —— 藏起来再露，最坏情况是少一个次要入口，不会说错话。
 * 请求失败（网络问题、接口挂了）就两个都不显示，保持沉默，不猜。
 *
 * 判定口径：`/api/me` 只验会话、不看 pro_until，但「能走到锁页」这件事本身
 * 已经说明这个会话没有会员权益（有的话 Worker 不会给锁页）；返回 null
 * （没登录或会话过期）时，「去登录」本来就是对的。
 *
 * 与 nav-auth 同一套做法，区别只在 nav 是「登录 → 头像」，这里是「去登录 → 换个账号」。
 */

interface SessionUser {
  id: string;
  email: string;
}

export function initLockCta() {
  const loginLink = document.querySelector("[data-lock-login]");
  const note = document.querySelector("[data-lock-note]");
  const who = document.querySelector("[data-lock-user]");
  if (!loginLink && !note) return;

  fetch("/api/me", { headers: { accept: "application/json" }, credentials: "same-origin" })
    .then((res) => (res.ok ? (res.json() as Promise<{ user: SessionUser | null }>) : null))
    .then((data) => {
      if (!data) return;
      if (!data.user) {
        loginLink?.removeAttribute("hidden");
        return;
      }
      if (who) who.textContent = data.user.email;
      note?.removeAttribute("hidden");
    })
    .catch(() => {
      /* 同前：拿不到登录态就保持沉默 */
    });
}