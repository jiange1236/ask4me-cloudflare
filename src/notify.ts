import { E2EE_NOTIFICATION_BODY, E2EE_NOTIFICATION_TITLE } from "./e2ee";
import type { AskRequest, ChannelName, NotifyTargets } from "./types";

/**
 * 通知渠道：ServerChan + PushPlus，外加 makeServerChanActionLink。
 *
 * 上游用 serverchan-sdk-golang 发请求、用 apprise 子进程发别家通知。
 * Workers 没有子进程，所以 Apprise 换成 PushPlus（纯 HTTP），ServerChan 用 fetch 直连官方 API。
 * 两个渠道都配了就全量广播，任一成功即视为已通知。
 */

const SERVERCHAN_ENDPOINT = "https://sctapi.ftqq.com";
const PUSHPLUS_ENDPOINT = "https://www.pushplus.plus";

/** pushplus 实名用户上限：标题 100 字、内容 2 万字。 */
const PUSHPLUS_TITLE_MAX = 100;
const PUSHPLUS_CONTENT_MAX = 20_000;

/** 我们的消息体是 Markdown（链接与 ### Actions），必须显式指定，默认的 html 模板会原样显示。 */
const PUSHPLUS_TEMPLATE = "markdown";
const PUSHPLUS_CHANNEL = "wechat";

/** 把 pushplus 的返回码翻成可操作的话，省得用户去翻文档。 */
const PUSHPLUS_CODE_HINTS: Record<number, string> = {
  401: "开放接口未启用或未授权",
  403: "请求 IP 不在白名单",
  888: "积分不足",
  900: "请求次数过多或账号受限，先减少调用再排查",
  903: "用户令牌无效，检查 ASK4ME_PUSHPLUS_TOKEN",
  905: "账号未完成实名认证，pushplus 会拒绝发送",
  999: "服务端校验失败，检查请求内容",
};

export class NotifyConfigError extends Error {}

export interface ServerChanResult {
  ok: boolean;
  error?: string;
  output?: string;
}
/** Go 的 url.QueryEscape：空格变 +，仅保留 A-Za-z0-9-_.~。 */
export function goQueryEscape(input: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(input)) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(ch)) {
      out += ch;
    } else if (ch === " ") {
      out += "+";
    } else {
      out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

export async function sendServerChan(
  sendkey: string,
  title: string,
  desp: string,
  endpoint: string = SERVERCHAN_ENDPOINT,
  fetchImpl: typeof fetch = fetch,
): Promise<ServerChanResult> {
  const base = endpoint.replace(/\/+$/, "") || SERVERCHAN_ENDPOINT;
  const url = `${base}/${encodeURIComponent(sendkey)}.send`;
  const body = new URLSearchParams({ title, desp, tags: "ask4me" });

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const raw = await response.text().catch(() => "");
  if (!response.ok) {
    return {
      ok: false,
      error: `serverchan http ${response.status}`,
      output: raw.slice(0, 2000),
    };
  }

  let parsed: { code?: number; message?: string } | null = null;
  try {
    parsed = JSON.parse(raw) as { code?: number; message?: string };
  } catch {
    return { ok: false, error: "serverchan returned non-json response", output: raw.slice(0, 2000) };
  }

  if (parsed && typeof parsed.code === "number" && parsed.code !== 0) {
    return {
      ok: false,
      error: `serverchan code ${parsed.code}: ${parsed.message ?? ""}`,
      output: raw.slice(0, 2000),
    };
  }

  return { ok: true };
}

export interface PushPlusResult {
  ok: boolean;
  shortCode?: string;
  error?: string;
  output?: string;
}

interface PushPlusResponse {
  code?: number;
  msg?: string;
  message?: string;
  data?: unknown;
}

/** 按码点截断，避免把 emoji 的代理对切成半个字符。 */
export function truncateCodePoints(value: string, max: number): string {
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join("");
}

/**
 * PushPlus 发送。
 *
 * 注意 code:200 只代表「服务端已受理」，推送是异步的，不代表已送达；
 * 这里把 data（消息流水号 shortCode）带回去，写进 notify.sent 事件留档。
 */
export async function sendPushPlus(
  token: string,
  title: string,
  content: string,
  endpoint: string = PUSHPLUS_ENDPOINT,
  fetchImpl: typeof fetch = fetch,
): Promise<PushPlusResult> {
  const base = endpoint.replace(/\/+$/, "") || PUSHPLUS_ENDPOINT;
  const url = `${base}/send`;
  const payload = {
    token: token.trim(),
    title: truncateCodePoints(title, PUSHPLUS_TITLE_MAX),
    content: truncateCodePoints(content, PUSHPLUS_CONTENT_MAX),
    template: PUSHPLUS_TEMPLATE,
    channel: PUSHPLUS_CHANNEL,
  };

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const raw = await response.text().catch(() => "");
  if (!response.ok) {
    return { ok: false, error: `pushplus http ${response.status}`, output: raw.slice(0, 2000) };
  }

  let parsed: PushPlusResponse | null = null;
  try {
    parsed = JSON.parse(raw) as PushPlusResponse;
  } catch {
    return { ok: false, error: "pushplus returned non-json response", output: raw.slice(0, 2000) };
  }

  const code = parsed?.code;
  if (code !== 200) {
    const msg = String(parsed?.msg ?? parsed?.message ?? "").trim();
    const hint = typeof code === "number" ? PUSHPLUS_CODE_HINTS[code] : undefined;
    const detail = `pushplus code ${code ?? "?"}: ${msg || "unknown"}${hint ? ` (${hint})` : ""}`;
    return { ok: false, error: detail, output: raw.slice(0, 2000) };
  }

  return { ok: true, shortCode: typeof parsed?.data === "string" ? parsed.data : undefined };
}

/**
 * 解析这次请求要发到哪些渠道。
 * 请求级 notify 里的凭据覆盖环境变量（与上游 resolveNotifyChannel 的优先级一致）。
 */
export function resolveNotifyTargets(
  ar: AskRequest,
  cfg: { serverChanSendKey: string; pushplusToken: string },
): NotifyTargets {
  const appriseUrls = ar.notify?.apprise_urls ?? [];
  if (appriseUrls.length > 0) {
    throw new NotifyConfigError(
      "apprise_urls is not supported in the Workers build; use notify.serverchan_sendkey or notify.pushplus_token",
    );
  }

  const requestSendKey =
    (ar.notify?.serverchan_sendkey ?? "").trim() || (ar.notify?.sendkey ?? "").trim();
  const requestPushPlus = (ar.notify?.pushplus_token ?? "").trim();

  return {
    serverChanSendKey: requestSendKey || cfg.serverChanSendKey,
    pushplusToken: requestPushPlus || cfg.pushplusToken,
  };
}

/** 已配置的渠道列表，空数组表示没有任何可用渠道。 */
export function activeChannels(targets: NotifyTargets): ChannelName[] {
  const channels: ChannelName[] = [];
  if (targets.serverChanSendKey !== "") channels.push("serverchan");
  if (targets.pushplusToken !== "") channels.push("pushplus");
  return channels;
}

/**
 * 按渠道拼正文。
 * actionLinks 是 sccallback:// 深链，只有 ServerChan 的客户端认；PushPlus 走微信，
 * 带上只会显示成点不动的链接，所以直接丢掉。
 */
export function buildChannelMessage(
  channel: ChannelName,
  title: string,
  body: string,
  interactionUrl: string,
  actionLinks: string[],
): { channel: ChannelName; title: string; content: string } {
  let content = body;
  if (channel === "serverchan" && actionLinks.length > 0) {
    content += "\n\n" + "### Actions" + "\n\n" + actionLinks.join("\n") + "\n---\n";
  }
  if (interactionUrl !== "") {
    content += "\n\n" + interactionLinkMarkdown(interactionUrl);
  }
  return { channel, title, content };
}

/**
 * sccallback:// 深链：把交互链接的 /submit 端点包成 ServerChan 客户端可点的动作。
 * 只接受 https，且必须能取到 token —— 与上游判定一致。
 */
export function makeServerChanActionLink(
  interactionUrl: string,
  actionValue: string,
): string | null {
  let u: URL;
  try {
    u = new URL(interactionUrl);
  } catch {
    return null;
  }
  if (u.host === "") return null;
  if (u.protocol.toLowerCase() !== "https:") return null;

  const token = u.searchParams.get("k");
  if (token == null || token.trim() === "") return null;

  const path = u.pathname.replace(/\/$/, "") + "/submit";
  const query = `action=${goQueryEscape(actionValue)}&callback=1&k=${goQueryEscape(token)}`;
  return `sccallback://${u.host}${path}?${query}`;
}

export function sanitizeMarkdownLinkTitle(value: string): string {
  return value.replace(/\r/g, " ").replace(/\n/g, " ").replace(/"/g, "'").trim();
}

export function escapeMarkdownLinkText(value: string): string {
  return value.replace(/\r/g, " ").replace(/\n/g, " ").replace(/\]/g, "\\]").trim();
}

export function interactionLinkMarkdown(interactionUrl: string): string {
  return `[${interactionUrl}](<${interactionUrl}>)`;
}

export { E2EE_NOTIFICATION_BODY, E2EE_NOTIFICATION_TITLE };
