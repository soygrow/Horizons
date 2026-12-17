/**
 * 群机器人推送（飞书 / 企微 / 钉钉）—— 站主通知的唯一出口。
 *
 * 从 `scripts/fetch/daily/notify.ts` 抽出来，因为「每日情报」和「站点告警」
 * 用的是两个不同机器人：前者靠自定义关键词，后者靠加签。文本消息体完全一致，
 * 差异只在长度上限和鉴权：
 *
 *   - 长度：企微单条 2048 字节（超了必须拆条），钉钉 20000、飞书 30000。
 *   - 鉴权：钉钉「加签」要在 URL 上拼 timestamp + sign，密钥是 `SEC` 开头的
 *     机器人密钥，**不是** access_token。
 *
 * 发送失败一律抛错，由调用方决定是「中断」还是「只 warn」—— 告警通道自己挂了
 * 不该把主流程也带下水，这个判断不能藏在这里。
 */
import { createHmac } from "node:crypto";

/** 按字节切分：企微单条 2048 字节，留出头部与余量 */
export function chunkText(text: string, limit: number): string[] {
  if (Buffer.byteLength(text, "utf-8") <= limit) return [text];
  const out: string[] = [];
  let cur: string[] = [];
  const size = (ls: string[]) => Buffer.byteLength(ls.join("\n"), "utf-8");
  for (const line of text.split("\n")) {
    if (cur.length && size([...cur, line]) > limit) {
      out.push(cur.join("\n"));
      cur = [];
    }
    cur.push(line);
  }
  if (cur.length) out.push(cur.join("\n"));
  return out;
}

/** 是否钉钉机器人（决定要不要加签、按多大切片） */
export function isDingTalk(url: string): boolean {
  return /oapi\.dingtalk\.com/.test(url);
}

/**
 * 钉钉加签：`timestamp + "\n" + secret` 做 HMAC-SHA256，base64 后拼到 URL。
 * 只对钉钉生效；飞书与企微的 webhook 本身带密钥，不需要这一步。
 */
export function signDingTalk(url: string, secret: string): string {
  const timestamp = Date.now();
  const sign = createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64");
  const u = new URL(url);
  u.searchParams.set("timestamp", String(timestamp));
  u.searchParams.set("sign", sign);
  return u.toString();
}

export async function postText(url: string, text: string, secret?: string): Promise<void> {
  const dingtalk = isDingTalk(url);
  const wecom = /qyapi\.weixin\.qq\.com/.test(url);
  // 企微 2048、钉钉 20000、飞书 30000 字节；都留点余量
  const parts = chunkText(text, wecom ? 1900 : dingtalk ? 18000 : 20000);
  const target = dingtalk && secret ? signDingTalk(url, secret) : url;
  for (const [i, part] of parts.entries()) {
    const body = JSON.stringify({ msgtype: "text", text: { content: part } });
    const res = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    const raw = await res.text();
    let errcode: number | undefined;
    try {
      const json = JSON.parse(raw) as { code?: number; errcode?: number };
      errcode = json.errcode ?? json.code;
    } catch {
      // 非 JSON 响应：交给下面的状态码判断
    }
    if (!res.ok || (errcode !== undefined && errcode !== 0)) {
      throw new Error(
        `webhook 返回失败（第 ${i + 1}/${parts.length} 段）：${res.status} ${raw.slice(0, 200)}`,
      );
    }
  }
  console.log(`已推送 ${parts.length} 条消息`);
}
