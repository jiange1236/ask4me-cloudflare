#!/usr/bin/env node
/**
 * Ask4Me client for Agent Skills — 自建 Cloudflare Workers 版适配。
 *
 * 零依赖，只需 Node 18+（fetch / node:crypto）。
 * 与上游 https://github.com/easychen/skills 的差异（都用 `// Fork note:` 标注）：
 *   1. 没有公共试用服务器：必须显式给 ASK4ME_BASE_URL
 *   2. 没有邀请码 / keygen：服务端只有一个部署者设置的固定 key
 *   3. 不强制自带 ServerChan SendKey：通知渠道配在服务端
 *   4. 不做上游版本检查：装了会把这份适配版覆盖掉
 *   5. 新增 `doctor` 自检
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { preparePayload, decryptResult, deriveKey } from "./e2ee.mjs";

const DEFAULT_BASE_URL = process.env.ASK4ME_BASE_URL || "";
const DEFAULT_EXPIRES = 3600;
const USER_AGENT = "ask4me-skill/0.2.0";
const CONFIG_DIR = join(homedir(), ".config", "ask4me");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

function localVersion() {
  try {
    return readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim();
  } catch {
    return "0.0.0";
  }
}

const LOCAL_VERSION = localVersion();


function usage() {
  process.stderr.write(`Ask4Me client · 自建 Cloudflare Workers 版

Usage:
  node scripts/ask4me.mjs ask   [options]        # 一步到位：创建 + 等结果（会一直挂着）
  node scripts/ask4me.mjs create [options]       # 只创建，立刻返回 request_id 和链接
  node scripts/ask4me.mjs wait --request-id <id> # 等一个已创建请求的结果
  node scripts/ask4me.mjs doctor                 # 自检：环境变量 / 连通性 / key 是否有效
  node scripts/ask4me.mjs test   [options]       # 烟测：ask 的预设版（标题/按钮都填好）
  node scripts/ask4me.mjs version

必填环境变量:
  ASK4ME_BASE_URL   wrangler deploy 打印的地址，例如 https://ask4me.example.com
  ASK4ME_API_KEY    部署者执行 wrangler secret put ASK4ME_API_KEY 时设置的字符串
                    （本版没有试用服务器，也没有邀请码；自动生成的 key 一定 401）

通知渠道（ServerChan / PushPlus）配在服务端，客户端通常不用管。

Options:
  --base-url <url>          default: $ASK4ME_BASE_URL
  --api-key <key>           default: $ASK4ME_API_KEY
  --notify-sendkey <key>    临时覆盖 ServerChan SendKey（可选）
  --title <text>            default: 需要你的确认
  --body <text>             default: 请打开链接查看并提交。
  --mcd <text>              MCD 控件（:::buttons / :::input）
  --mcd-file <path>         从文件读 MCD
  --jsonforms <path>        JSON Forms 规格文件 {schema,uischema,data,submit_label}
  --jsonforms-file <path>   --jsonforms 的别名
  --expires <seconds>       有效期，default: 3600，最小 30
  --e2ee-password <pass>    default: $ASK4ME_E2EE_PASSWORD（可选）
  --no-e2ee                 即使设了口令也不加密
  --request-id <id>         wait 用
  --timeout <seconds>       wait 的等待上限，default: 900
  --quiet                   不往 stderr 打进度
  --json                    兼容参数；输出始终是 JSON
  -h, --help                显示本帮助

Exit codes:
  0 已提交 · 1 配置/HTTP/通知失败 · 2 过期或等待超时

Examples:
  node scripts/ask4me.mjs doctor
  node scripts/ask4me.mjs ask --title "确认发布" --body "是否发布 v1.2.3？" --expires 600
  node scripts/ask4me.mjs ask --title "确认" --mcd $':::buttons\\n- [OK](ok)\\n- [取消](cancel)\\n:::'
  # Agent 工具超时短的时候用两步：先 create 拿链接，再单独 wait
  node scripts/ask4me.mjs create --title "确认" && node scripts/ask4me.mjs wait --request-id <id>
`);
}

function fail(message, code = 1) {
  process.stderr.write(String(message).replace(/\n+$/, "") + "\n");
  process.exit(code);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      out.help = true;
      continue;
    }
    if (arg === "--json") {
      out.json = true;
      continue;
    }
    if (arg === "--quiet") {
      out.quiet = true;
      continue;
    }
    if (arg === "--no-e2ee") {
      out.noE2ee = true;
      continue;
    }
    if (arg === "--no-update-check") {
      out.noUpdateCheck = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
      continue;
    }
    out._.push(arg);
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function* readSSE(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trimStart();
      if (data === "[DONE]") return;
      if (!data) continue;
      try {
        yield JSON.parse(data);
      } catch {
        // Ignore malformed SSE lines.
      }
    }
  }
}

function readTextFile(path, label) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    fail(`${label} 读取失败：${err.message}`);
  }
}

function readJSONFile(path, label) {
  const text = readTextFile(path, label);
  try {
    return JSON.parse(text);
  } catch (err) {
    fail(`${label} 不是合法 JSON：${err.message}`);
  }
}

class HttpError extends Error {
  constructor(status, body) {
    super(`${status} 请求失败：${body || "unknown"}`);
    this.status = status;
    this.body = body || "";
  }
}

function httpError(status, body) {
  // Fork note: 自建版没有 429（无多用户配额），401 只意味着 key 不对。
  if (status === 401) {
    return new Error(
      "401 Unauthorized：ASK4ME_API_KEY 不对。用部署者给你的 key（不是自己编的），别用自动生成的那个。"
    );
  }
  if (status === 403) {
    return new Error("403 Forbidden：交互链接里的 token 无效或已失效（请求通常已过期）。");
  }
  if (status === 410) {
    return new Error("410 Gone：这个请求已过期。重新发一个，并把 --expires 调大。");
  }
  if (status === 503) {
    return new Error("503 服务瞬时不可用（Durable Object 实例切换）。稍等 1 秒重试一次即可。");
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, body || "检查参数");
  }
  return new Error(`${status} 服务端错误：${body || "unknown"}`);
}

function defaultMCD() {
  return ":::buttons\n- [OK](ok)\n- [取消](cancel)\n:::";
}

function defaultPayload(args) {
  const title = (args.title && String(args.title)) || "需要你的确认";
  const body = (args.body && String(args.body)) || "请打开链接查看并提交。";

  const jsonformsPath = args.jsonforms || args["jsonforms-file"];
  const mcdPath = args["mcd-file"];
  if (jsonformsPath && (args.mcd || mcdPath)) {
    fail("--jsonforms 和 --mcd 不能同时使用。");
  }

  const payload = {
    title,
    body,
    notify: {},
    serverchan_action_links: true,
    expires_in_seconds: Number(args.expires || process.env.ASK4ME_EXPIRES || DEFAULT_EXPIRES)
  };

  if (jsonformsPath) {
    const spec = readJSONFile(jsonformsPath, "JSON Forms 文件");
    if (!spec || typeof spec !== "object" || !spec.schema) {
      fail("JSON Forms 文件必须包含 schema。");
    }
    payload.jsonforms = spec;
  } else {
    const mcd = mcdPath ? readTextFile(mcdPath, "MCD 文件") : args.mcd;
    payload.mcd = typeof mcd === "string" && mcd.trim() ? mcd : defaultMCD();
  }

  if (!Number.isFinite(payload.expires_in_seconds) || payload.expires_in_seconds < 30) {
    fail("--expires 必须是 >=30 的秒数。");
  }
  return payload;
}

function loadSavedKey(baseUrl) {
  try {
    const saved = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
    if (saved && saved.base_url === baseUrl && saved.api_key) return String(saved.api_key);
  } catch {}
  return "";
}

function resolveBase(args) {
  const raw = String(args["base-url"] || process.env.ASK4ME_BASE_URL || DEFAULT_BASE_URL).trim();
  // Fork note: 自建版没有公共试用服务器，地址必须显式给。
  if (!raw) {
    fail(
      "缺少 ASK4ME_BASE_URL。\n" +
        "填你的 Worker 地址，例如：export ASK4ME_BASE_URL=\"https://ask4me.example.com\"\n" +
        "（地址在 wrangler deploy 输出里，或自定义域名）"
    );
  }
  const baseUrl = raw.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(baseUrl)) {
    fail("--base-url / ASK4ME_BASE_URL 必须以 http:// 或 https:// 开头。");
  }
  return baseUrl;
}

/**
 * Fork note: 上游在没有 key 时用邀请码自动生成一个并落盘，那是给公共试用服务器用的。
 * 自建部署只有一个固定 key（ASK4ME_API_KEY secret），生成什么都是 401，
 * 所以这里直接失败并告诉用户去哪要 key，不做「假装能跑」的处理。
 */
function resolveApiKey(args, baseUrl) {
  const explicit = String(args["api-key"] || process.env.ASK4ME_API_KEY || "").trim();
  if (explicit) return explicit;

  const saved = loadSavedKey(baseUrl);
  if (saved) return saved;

  fail(
    "缺少 ASK4ME_API_KEY。\n" +
      "向部署者索取部署时设置的 key，然后：export ASK4ME_API_KEY=\"...\"\n" +
      "（本版没有试用服务和邀请码，自动生成的 key 一定 401）"
  );
}

function resolveSendkey(args) {
  return String(
    args["notify-sendkey"] ||
      process.env.ASK4ME_SERVERCHAN_SENDKEY ||
      process.env.SERVERCHAN_SENDKEY ||
      ""
  ).trim();
}

function resolveE2EE(args) {
  return args.noE2ee
    ? ""
    : String(args["e2ee-password"] ?? process.env.ASK4ME_E2EE_PASSWORD ?? "");
}

function resolveConfig(args) {
  const baseUrl = resolveBase(args);
  const apiKey = resolveApiKey(args, baseUrl);
  const sendkey = resolveSendkey(args);
  // Fork note: 自建部署可以在服务端配好通知渠道（ServerChan / PushPlus），
  // 所以客户端不再强制要求 SendKey；不传时服务端会用它自己的配置。
  return { baseUrl, apiKey, sendkey, e2eePassword: resolveE2EE(args) };
}

/**
 * 只在真的传了 SendKey 时才写 notify：空串发过去虽然服务端会回落到自己的配置，
 * 但请求体里出现 `{serverchan_sendkey: ""}` 容易让人误读成「显式关掉了渠道」。
 */
function applyNotify(payload, sendkey) {
  payload.notify = sendkey ? { serverchan_sendkey: sendkey } : {};
  return payload;
}

async function runAsk(args) {
  const { baseUrl, apiKey, sendkey, e2eePassword } = resolveConfig(args);
  const quiet = Boolean(args.quiet);
  const info = (message) => {
    if (!quiet) process.stderr.write(message.replace(/\n+$/, "") + "\n");
  };

  let payload = applyNotify(defaultPayload(args), sendkey);

  let e2eeKey = null;
  if (e2eePassword) {
    const prepared = preparePayload(payload, e2eePassword);
    payload = prepared.payload;
    e2eeKey = prepared.key;
    info("已启用端到端加密（E2EE）；口令不会被发送到服务端。");
  }

  const controller = new AbortController();
  const timeoutMs = (payload.expires_in_seconds + 30) * 1000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let requestId = null;
  let lastEventId = null;
  let interactionURL = null;
  let attempts = 0;

  try {
    while (true) {
      const url = new URL(`${baseUrl}/v1/ask`);
      url.searchParams.set("stream", "true");
      if (requestId) url.searchParams.set("request_id", requestId);
      if (lastEventId) url.searchParams.set("last_event_id", lastEventId);

      const response = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": USER_AGENT
        },
        body: requestId ? null : JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw httpError(response.status, text);
      }
      if (!requestId) {
        requestId = response.headers.get("x-ask4me-request-id") || null;
      }

      for await (const ev of readSSE(response)) {
        if (!ev || typeof ev !== "object") continue;
        if (ev.id) lastEventId = ev.id;
        if (ev.request_id && !requestId) requestId = ev.request_id;

        if (ev.type === "request.created") {
          interactionURL = ev.data?.interaction_url || interactionURL;
          info(`请求已创建：${requestId || ev.request_id || "unknown"}`);
          if (interactionURL) info(`打开链接或查看通知：${interactionURL}`);
          continue;
        }

        if (ev.type === "notify.sent") {
          info("通知已发送，等待对方提交...");
          continue;
        }

        if (ev.type === "notify.failed") {
          const message = ev.data?.error || "unknown";
          process.stderr.write(`通知发送失败：${message}\n`);
          if (interactionURL) {
            process.stderr.write(`仍可手动打开链接：${interactionURL}\n`);
          }
          const out = {
            request_id: requestId,
            last_event_type: "notify.failed",
            data: ev.data || {},
            interaction_url: interactionURL
          };
          process.stdout.write(JSON.stringify(out, null, 2) + "\n");
          process.exitCode = 1;
          return;
        }

        if (ev.type === "user.submitted") {
          let data = ev.data || {};
          if (e2eeKey) {
            try {
              data = decryptResult(data, e2eeKey);
            } catch (err) {
              throw new Error(`回答解密失败：${err.message}`);
            }
          }
          const out = {
            request_id: requestId,
            last_event_type: "user.submitted",
            data
          };
          process.stdout.write(JSON.stringify(out, null, 2) + "\n");
          process.exitCode = 0;
          return;
        }

        if (ev.type === "request.expired") {
          process.stderr.write("请求已过期，对方没有提交。\n");
          const out = {
            request_id: requestId,
            last_event_type: "request.expired",
            data: ev.data || {},
            interaction_url: interactionURL
          };
          process.stdout.write(JSON.stringify(out, null, 2) + "\n");
          process.exitCode = 2;
          return;
        }
      }

      if (attempts++ >= 3) {
        throw new Error("SSE 连接中断，重试次数用尽。");
      }
      await sleep(500);
    }
  } catch (err) {
    if (err && err.name === "AbortError") {
      process.stderr.write("等待超时。\n");
      process.exitCode = 2;
    } else {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
    }
    if (interactionURL) {
      process.stderr.write(`链接：${interactionURL}\n`);
    }
  } finally {
    clearTimeout(timer);
  }
}


async function createOnce({ baseUrl, apiKey, payload }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const url = new URL(`${baseUrl}/v1/ask`);
    url.searchParams.set("stream", "true");
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": USER_AGENT
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw httpError(response.status, text);
    }
    let requestId = response.headers.get("x-ask4me-request-id") || null;
    for await (const ev of readSSE(response)) {
      if (ev.request_id && !requestId) requestId = ev.request_id;
      if (ev.type === "request.created") {
        const result = {
          request_id: requestId || ev.request_id,
          interaction_url: ev.data?.interaction_url,
          e2ee: ev.data?.e2ee
        };
        controller.abort();
        return result;
      }
      if (ev.type === "notify.failed") {
        throw new Error(`通知发送失败：${ev.data?.error || "unknown"}`);
      }
    }
    throw new Error("创建请求时连接提前结束。");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 只创建、不等结果，立刻打印 {request_id, interaction_url}。
 * 用于「Agent 工具超时比人的回答时间短」的场景：先 create 拿链接，再单独 wait。
 */
async function createOnly(args) {
  const baseUrl = resolveBase(args);
  const apiKey = resolveApiKey(args, baseUrl);
  const sendkey = resolveSendkey(args);
  const e2eePassword = resolveE2EE(args);
  const quiet = Boolean(args.quiet);

  let payload = applyNotify(defaultPayload(args), sendkey);

  let e2eeMeta = null;
  if (e2eePassword) {
    const prepared = preparePayload(payload, e2eePassword);
    payload = prepared.payload;
    e2eeMeta = payload.e2ee;
    if (!quiet) {
      process.stderr.write("已启用端到端加密（E2EE）；口令不会被发送到服务端。\n");
    }
  }

  const result = await createOnce({ baseUrl, apiKey, payload });
  const out = {
    request_id: result.request_id,
    interaction_url: result.interaction_url,
    mode: "notify"
  };
  if (e2eeMeta) out.e2ee = e2eeMeta;
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");

  if (!quiet) {
    process.stderr.write(
      "已创建请求（通知渠道由服务端决定）。也可以把 interaction_url 直接发给用户。\n"
    );
    process.stderr.write("用户提交后，运行 wait --request-id <request_id> 取结果。\n");
  }
}

async function waitOnly(args) {
  const baseUrl = resolveBase(args);
  const apiKey = resolveApiKey(args, baseUrl);
  const e2eePassword = resolveE2EE(args);
  const quiet = Boolean(args.quiet);
  const requestId = String(args["request-id"] || args._[1] || "").trim();
  if (!requestId) {
    fail("用法：node scripts/ask4me.mjs wait --request-id <request_id>");
  }
  const timeoutSec = Number(args.timeout || process.env.ASK4ME_WAIT_TIMEOUT || 900);
  if (!Number.isFinite(timeoutSec) || timeoutSec < 10) {
    fail("--timeout 必须是 >=10 的秒数。");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (timeoutSec + 30) * 1000);
  let e2eeKey = null;
  let attempts = 0;

  if (!quiet) {
    process.stderr.write(`等待 ${requestId} 的提交结果...\n`);
  }

  try {
    while (true) {
      const url = new URL(`${baseUrl}/v1/ask`);
      url.searchParams.set("stream", "true");
      url.searchParams.set("request_id", requestId);

      const response = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": USER_AGENT
        },
        body: null,
        signal: controller.signal
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw httpError(response.status, text);
      }

      for await (const ev of readSSE(response)) {
        if (ev.type === "request.created") {
          const meta = ev.data?.e2ee;
          if (meta && e2eePassword && !e2eeKey) {
            e2eeKey = deriveKey(e2eePassword, meta.salt, meta.iterations);
          }
          continue;
        }
        if (ev.type === "notify.sent" || ev.type === "notify.failed" || ev.type === "notify.skipped") {
          continue;
        }
        if (ev.type === "user.submitted") {
          let data = ev.data || {};
          if (e2eeKey) {
            try {
              data = decryptResult(data, e2eeKey);
            } catch (err) {
              throw new Error(`回答解密失败：${err.message}`);
            }
          }
          const out = {
            request_id: requestId,
            last_event_type: "user.submitted",
            data
          };
          process.stdout.write(JSON.stringify(out, null, 2) + "\n");
          process.exitCode = 0;
          return;
        }
        if (ev.type === "request.expired") {
          process.stderr.write("请求已过期，用户没有提交。\n");
          process.stdout.write(
            JSON.stringify(
              { request_id: requestId, last_event_type: "request.expired", data: {} },
              null,
              2
            ) + "\n"
          );
          process.exitCode = 2;
          return;
        }
      }

      if (attempts++ >= 3) {
        throw new Error("SSE 连接中断，重试次数用尽。");
      }
      await sleep(500);
    }
  } catch (err) {
    if (err && err.name === "AbortError") {
      process.stderr.write("等待超时。\n");
      process.exitCode = 2;
    } else {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fork note: 上游的 keygen 是给公共试用服务器生成邀请码 key 的。
 * 自建版没有这回事，直接说清楚，免得用户拿着假 key 去撞 401。
 */
function keygen() {
  fail(
    "本版没有 keygen。\n" +
      "自建服务端只有一个固定 key：部署者执行 `wrangler secret put ASK4ME_API_KEY` 时设置的那个。\n" +
      "向部署者索取后：export ASK4ME_API_KEY=\"...\""
  );
}

/** 自检：查环境变量、连通性、key 是否有效。探测本身不创建请求、不发通知。 */
async function doctor() {
  const rows = [];
  const add = (name, ok, detail = "", hint = "") => rows.push({ name, ok, detail, hint });

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add("Node.js ≥ 18", nodeMajor >= 18, process.version);

  const baseUrl = String(process.env.ASK4ME_BASE_URL || "").trim().replace(/\/+$/, "");
  add(
    "ASK4ME_BASE_URL 已设置",
    baseUrl !== "",
    baseUrl || "（空）",
    'export ASK4ME_BASE_URL="https://你的-worker地址"'
  );

  let apiKey = String(process.env.ASK4ME_API_KEY || "").trim();
  if (!apiKey && baseUrl) apiKey = loadSavedKey(baseUrl);
  add(
    "ASK4ME_API_KEY 已设置",
    apiKey !== "",
    apiKey ? `已设置（${apiKey.length} 字符，不显示）` : "（空）",
    '向部署者索取后 export ASK4ME_API_KEY="..."'
  );

  let reachable = false;
  let reachDetail = "跳过（地址未设置）";
  if (baseUrl) {
    try {
      const res = await fetch(`${baseUrl}/`, {
        method: "GET",
        redirect: "manual",
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(10_000)
      });
      reachable = true;
      reachDetail = `GET / → HTTP ${res.status}`;
    } catch (err) {
      reachDetail = `连接失败：${err?.cause?.code || err?.message || err}`;
    }
  }
  add(
    "地址可达",
    reachable,
    reachDetail,
    "检查拼写 / 域名是否挂上 / 本机网络（*.workers.dev 在部分网络下会被 RST，换自定义域名）"
  );

  if (reachable && apiKey) {
    // 故意发畸形 JSON：鉴权在解析之前，所以 400 就说明 key 过了，且不会建请求。
    try {
      const res = await fetch(`${baseUrl}/v1/ask`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": USER_AGENT
        },
        body: "{",
        signal: AbortSignal.timeout(10_000)
      });
      const st = res.status;
      if (st === 400) {
        add("API key 有效", true, "400（预期的请求体校验失败 → 鉴权已通过）");
      } else if (st === 401) {
        add("API key 有效", false, "401 unauthorized", "key 不对，向部署者重新索取");
      } else if (st === 500) {
        add(
          "API key 有效",
          false,
          "500 — 服务端没配 ASK4ME_API_KEY",
          "让部署者执行：wrangler secret put ASK4ME_API_KEY"
        );
      } else {
        add("API key 有效", st >= 200 && st < 300, `HTTP ${st}`);
      }
    } catch (err) {
      add("API key 有效", false, `探测失败：${err?.message || err}`);
    }
  } else {
    add("API key 有效", false, "跳过（地址不可达或 key 未设置）");
  }

  // 中文字符占两列，padEnd 会算错，自己按显示宽度对齐
  const width = (text) =>
    [...String(text)].reduce(
      (n, ch) =>
        n +
        (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(
          ch
        )
          ? 2
          : 1),
      0
    );
  for (const row of rows) {
    const mark = row.ok ? "✔" : "✘";
    const pad = " ".repeat(Math.max(1, 22 - width(row.name)));
    process.stdout.write(`${mark} ${row.name}${pad}${row.detail}\n`);
    if (!row.ok && row.hint) process.stdout.write(`  ↳ ${row.hint}\n`);
  }

  const failed = rows.filter((row) => !row.ok);
  if (failed.length === 0) {
    process.stdout.write(
      "\n全部通过。下一步：node scripts/ask4me.mjs ask --title \"连通性测试\" --expires 120\n"
    );
    return;
  }
  process.stdout.write(`\n${failed.length} 项未通过，先修上面带 ↳ 的提示。\n`);
  process.exitCode = 1;
}

async function main() {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 18) {
    fail(`需要 Node.js 18+，当前是 ${process.version}。`);
  }

  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  const command = args._[0] || "ask";
  if (command === "version") {
    process.stdout.write(LOCAL_VERSION + "\n");
    return;
  }
  if (command === "doctor") {
    await doctor();
    return;
  }
  if (command === "keygen") {
    keygen();
    return;
  }
  if (command === "create") {
    await createOnly(args);
    return;
  }
  if (command === "wait") {
    await waitOnly(args);
    return;
  }
  if (command === "ask" || command === "test") {
    if (command === "test") {
      args.title = args.title || "Ask4Me 配置测试";
      args.body = args.body || "收到请点 OK，确认 Ask4Me 链路正常。";
      if (!args.mcd && !args["mcd-file"] && !args.jsonforms && !args["jsonforms-file"]) {
        args.mcd = defaultMCD();
      }
    }
    await runAsk(args);
    return;
  }
  usage();
  process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write(`${err?.message || err}\n`);
  process.exitCode = 1;
});
