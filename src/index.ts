import { loadConfig, type AppConfig, type Env } from "./config";
import { genId, isValidRequestId, timingSafeEqualString } from "./ids";
import { HEADER_ACTION, HEADER_BASE, HEADER_RID, HEADER_RESUME } from "./room";

export { RequestRoom } from "./room";

/** 与上游 io.LimitReader(r.Body, 1<<20) 对齐；超长直接截断，让 JSON 解析失败变成 400。 */
const MAX_BODY_BYTES = 1 << 20;

function text(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(message + "\n", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...headers },
  });
}

function unauthorized(): Response {
  return text(401, "unauthorized", { "WWW-Authenticate": 'Bearer realm="ask4me"' });
}

/** Go 的 extractAPIKey：Bearer 优先；GET 允许 ?key=（比 POST 兼容 curl 用法）。 */
function extractApiKey(request: Request, url: URL): string {
  const auth = request.headers.get("Authorization") ?? "";
  if (auth.startsWith("Bearer ")) {
    const key = auth.slice("Bearer ".length).trim();
    if (key !== "") return key;
  }
  if (request.method === "GET") {
    const key = (url.searchParams.get("key") ?? "").trim();
    if (key !== "") return key;
  }
  return "";
}

function authenticate(request: Request, url: URL, cfg: AppConfig): Response | null {
  if (cfg.apiKeys.length === 0) {
    return text(500, "ASK4ME_API_KEY is not configured on this Worker");
  }
  const key = extractApiKey(request, url);
  if (key === "") return unauthorized();
  const matched = cfg.apiKeys.some((candidate) => timingSafeEqualString(key, candidate));
  return matched ? null : unauthorized();
}

async function readBody(request: Request): Promise<string> {
  const bytes = new Uint8Array(await request.arrayBuffer());
  const sliced = bytes.byteLength > MAX_BODY_BYTES ? bytes.subarray(0, MAX_BODY_BYTES) : bytes;
  return new TextDecoder().decode(sliced);
}

function forward(
  env: Env,
  request: Request,
  url: URL,
  cfg: AppConfig,
  action: string,
  rid: string,
  resume: boolean,
  body: string | undefined,
): Promise<Response> {
  const target = new URL(`https://ask4me.internal/${action}`);
  // 保留原始 query：stream / request_id / last_event_id / k / callback / action 都在里面
  target.search = url.search;

  const headers = new Headers();
  headers.set(HEADER_ACTION, action);
  headers.set(HEADER_RID, rid);
  headers.set(HEADER_BASE, cfg.baseUrlOverride || url.origin);
  if (resume) headers.set(HEADER_RESUME, "1");

  const contentType = request.headers.get("Content-Type");
  if (contentType) headers.set("Content-Type", contentType);

  const init: RequestInit = { method: request.method, headers };
  if (body !== undefined) init.body = body;
  // 关键：Worker -> DO 的 fetch 默认会跟随重定向。submit 正常路径返回 303，
  // 一旦被跟随，客户端拿到的就是跟随后的 GET 结果（405），而不是重定向本身。
  init.redirect = "manual";

  const stub = env.REQUEST_ROOM.get(env.REQUEST_ROOM.idFromName(rid));
  return stub.fetch(new Request(target.toString(), init));
}

async function handleAsk(request: Request, url: URL, env: Env): Promise<Response> {
  const cfg = loadConfig(env);

  const denied = authenticate(request, url, cfg);
  if (denied) return denied;

  let rid = (url.searchParams.get("request_id") ?? "").trim();
  const resume = rid !== "";
  if (resume && !isValidRequestId(rid)) return text(400, "invalid request_id");
  if (!resume) rid = genId("req_");

  const needsBody = request.method !== "GET" && request.method !== "HEAD";
  const body = needsBody ? await readBody(request) : undefined;

  return forward(env, request, url, cfg, "ask", rid, resume, body);
}

async function handleUser(request: Request, url: URL, env: Env): Promise<Response> {
  // url.pathname 形如 /r/{id}/ 、/r/{id}/spec 、/r/{id}/submit
  const rest = url.pathname.slice("/r/".length);
  const slash = rest.indexOf("/");
  const rid = slash === -1 ? rest : rest.slice(0, slash);
  const tail = slash === -1 ? "" : rest.slice(slash + 1);

  if (rid === "") return text(404, "404 page not found");

  const action = tail === "spec" ? "spec" : tail === "submit" ? "submit" : "page";
  const cfg = loadConfig(env);
  const body = request.method === "POST" ? await readBody(request) : undefined;

  return forward(env, request, url, cfg, action, rid, false, body);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/v1/ask") return handleAsk(request, url, env);
    if (path === "/r" || path.startsWith("/r/")) return handleUser(request, url, env);

    // /static/* 正常情况下由 Static Assets 直接命中，不会走到这里
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return text(404, "404 page not found");
  },
};
