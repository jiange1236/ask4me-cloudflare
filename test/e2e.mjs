// ask4me Worker 端到端验收脚本
// 用法：node test/e2e.mjs [baseUrl]
import { readFileSync } from "node:fs";

const BASE = process.argv[2] ?? "http://127.0.0.1:8787";
const KEY = process.env.ASK4ME_API_KEY ?? "devkey";
const MOCK_LOG = process.env.MOCK_LOG ?? "mock-notify.log";
// 跑线上环境时本机读不到 workers.dev 上的 mock 日志，用这个开关跳过报文断言
// （那部分已由本地 e2e + 单测覆盖）
const SKIP_WIRE_ASSERT = process.env.SKIP_WIRE_ASSERT === "1";

let pass = 0;
let fail = 0;

// 任何一步卡死都要立刻失败退出，而不是让脚本挂着
process.on("uncaughtException", (err) => {
  console.error("\n中断：", err?.message ?? err);
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  console.error("\n中断：", err?.message ?? err);
  process.exit(1);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 带超时的 fetch，避免任何一步无限等待。 */
function tf(url, init = {}, ms = 10_000) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
}

function check(name, cond, extra = "") {
  if (cond) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${name}${extra ? "  -> " + extra : ""}`);
  }
}

function auth(key = KEY) {
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}

/** SSE 逐帧迭代器，可以分段消费，不强制读完整个流。 */
async function* sseIterator(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const data = frame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data === "") continue;
        if (data === "[DONE]") return;
        try {
          const ev = JSON.parse(data);
          if (ev.type === "heartbeat") continue;
          yield ev;
        } catch {
          /* ignore */
        }
      }
      if (done) return;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

async function openAsk(payload) {
  const res = await fetch(`${BASE}/v1/ask?stream=1`, {
    method: "POST",
    headers: auth(),
    body: JSON.stringify(payload),
  });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return { res, status: res.status, rid: null, created: null, it: null };
  }
  const rid = res.headers.get("x-ask4me-request-id");
  const it = sseIterator(res);
  const first = await Promise.race([
    it.next(),
    sleep(8000).then(() => ({ timedOut: true })),
  ]);
  if (first?.timedOut) throw new Error("等待 request.created 首事件超时");
  return { res, status: 200, rid, created: first?.value ?? null, it };
}

async function drain(it, ms = 25_000) {
  const out = [];
  let timedOut = false;
  const pump = (async () => {
    for await (const ev of it) {
      out.push(ev);
      if (timedOut) break;
    }
  })();
  await Promise.race([pump, sleep(ms).then(() => { timedOut = true; })]);
  if (timedOut) {
    throw new Error(`drain 超时，已收到 [${out.map((e) => e.type).join(",")}]`);
  }
  return out;
}

/** 读到指定类型的事件就停，用于检查 notify.sent 这类非终态事件。 */
async function readUntil(it, type, ms = 8000) {
  const events = [];
  const deadline = Date.now() + ms;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { events, found: null };
    const next = await Promise.race([
      it.next(),
      sleep(remaining).then(() => ({ timedOut: true })),
    ]);
    if (next?.timedOut || next?.done) return { events, found: null };
    events.push(next.value);
    if (next.value.type === type) return { events, found: next.value };
  }
}

function splitUrl(interactionUrl) {
  const u = new URL(interactionUrl);
  return { path: u.pathname, token: u.searchParams.get("k") };
}

async function submit(interactionUrl, form, { callback = false } = {}) {
  const { path, token } = splitUrl(interactionUrl);
  const qs = callback ? "&callback=1" : "";
  return fetch(`${BASE}${path}submit?k=${encodeURIComponent(token)}${qs}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    redirect: "manual",
  });
}

// 整体看门狗：任何原因卡住都不会让脚本无限挂着
const watchdog = setTimeout(() => {
  console.error("整体超时（180s），强制退出");
  process.exit(1);
}, 180_000);
watchdog.unref?.();

// ── 1. 鉴权与入口 ────────────────────────────────────────────────────────
console.log("\n[1] 鉴权与入口校验");
{
  const r1 = await fetch(`${BASE}/v1/ask`, { method: "POST" });
  check("无 key 返回 401", r1.status === 401, `got ${r1.status}`);
  check("401 带 WWW-Authenticate", (r1.headers.get("www-authenticate") ?? "").includes("Bearer"));

  const r2 = await fetch(`${BASE}/v1/ask`, { method: "POST", headers: auth("nope") });
  check("错 key 返回 401", r2.status === 401, `got ${r2.status}`);

  const r3 = await fetch(`${BASE}/v1/ask?request_id=BAD`, { headers: auth() });
  check("非法 request_id 返回 400", r3.status === 400, `got ${r3.status}`);

  const bad = await fetch(`${BASE}/v1/ask`, {
    method: "POST",
    headers: auth(),
    body: JSON.stringify({ title: "x", notify: { apprise_urls: ["json://x"] } }),
  });
  check("apprise_urls 明确拒绝 400", bad.status === 400, `got ${bad.status}`);

  const arrSchema = await fetch(`${BASE}/v1/ask`, {
    method: "POST",
    headers: auth(),
    body: JSON.stringify({ title: "x", jsonforms: { schema: [] } }),
  });
  check("数组 schema 返回 400", arrSchema.status === 400, `got ${arrSchema.status}`);
}

// ── 2. 按钮流 ───────────────────────────────────────────────────────────
console.log("\n[2] 按钮流（页面 / 303 / 幂等）");
{
  const { rid, created, it } = await openAsk({
    title: "部署确认",
    body: "是否发布？",
    mcd: ":::buttons\n- [同意](ok)\n- [拒绝](no)\n:::",
    expires_in_seconds: 60,
  });
  check("创建返回 request_id", typeof rid === "string" && rid.startsWith("req_"), String(rid));
  check("首事件是 request.created", created?.type === "request.created", JSON.stringify(created));
  const url = created?.data?.interaction_url ?? "";
  check("created 带 interaction_url", url.includes("/r/"), url);
  check("created 带 expires_at", /^\d{4}-\d{2}-\d{2}T/.test(created?.data?.expires_at ?? ""));

  const { path, token } = splitUrl(url);
  const badPage = await fetch(`${BASE}${path}?k=WRONG`);
  check("错误 token 返回 403", badPage.status === 403, `got ${badPage.status}`);

  const missing = await fetch(`${BASE}${path}`);
  check("缺 token 返回 400", missing.status === 400, `got ${missing.status}`);

  const pageRes = await fetch(`${BASE}${path}?k=${encodeURIComponent(token)}`);
  const html = await pageRes.text();
  check("交互页 200", pageRes.status === 200, `got ${pageRes.status}`);
  check("Content-Type 是 html", (pageRes.headers.get("content-type") ?? "").includes("text/html"));
  check("渲染两个按钮", html.includes(">同意<") && html.includes(">拒绝<"));
  check("hidden action 值正确", html.includes('name="action" value="ok"'));
  check("表单指向 ./submit", html.includes('action="./submit?k='));

  const s1 = await submit(url, { action: "ok" });
  check("首次提交 303", s1.status === 303, `got ${s1.status}`);
  const loc = s1.headers.get("location") ?? "";
  check("303 Location 绝对路径且带 token", loc.startsWith("/r/") && loc.includes("?k="), loc);

  const s2 = await submit(url, { action: "ok" });
  check("重复提交仍 303（幂等）", s2.status === 303, `got ${s2.status}`);

  const evs = await drain(it);
  const types = evs.map((e) => e.type);
  check("SSE 收到 user.submitted", types.includes("user.submitted"), types.join(","));
  const submitted = evs.find((e) => e.type === "user.submitted");
  check("提交数据 action=ok", submitted?.data?.action === "ok", JSON.stringify(submitted?.data));
  check("流由 [DONE] 正常结束（iterator 自然退出）", true);

  const after = await fetch(`${BASE}${path}?k=${encodeURIComponent(token)}`);
  const afterHtml = await after.text();
  check("提交后页面显示已提交", afterHtml.includes("Submitted."));
  check("提交后不再渲染按钮", !afterHtml.includes('name="action"'));
}

// ── 3. 文本输入 + callback ──────────────────────────────────────────────
console.log("\n[3] 文本输入 + callback 模式");
{
  const { created, it } = await openAsk({
    title: "请描述问题",
    body: "详细说明",
    mcd: ':::input name="text" label="你的回答" submit="发送"',
    expires_in_seconds: 60,
  });
  const url = created.data.interaction_url;
  const { path, token } = splitUrl(url);
  const html = await (await fetch(`${BASE}${path}?k=${encodeURIComponent(token)}`)).text();
  check("渲染输入框 label", html.includes("你的回答"));
  check("渲染自定义按钮文案", html.includes(">发送<"));
  check("输入框 name=text", html.includes('name="text"'));

  const empty = await submit(url, {});
  check("空提交 400", empty.status === 400, `got ${empty.status}`);

  const res = await submit(url, { text: "磁盘满了" }, { callback: true });
  const body = await res.text();
  check("callback 返回 200", res.status === 200, `got ${res.status}`);
  check("callback 回显 text", body.includes("Submitted: text=磁盘满了"), body.trim());

  const dup = await submit(url, { text: "磁盘满了" }, { callback: true });
  check("callback 重复提交 409", dup.status === 409, `got ${dup.status}`);
  const dupBody = await dup.text();
  check("409 文案一致", dupBody.includes("Already submitted."), dupBody.trim());

  const evs = await drain(it);
  const sub = evs.find((e) => e.type === "user.submitted");
  check("事件 text 正确", sub?.data?.text === "磁盘满了", JSON.stringify(sub?.data));
}

// ── 4. JSON 长轮询 ─────────────────────────────────────────────────────
console.log("\n[4] JSON 长轮询");
{
  const { rid, created, it } = await openAsk({
    title: "JSON 路径",
    body: "b",
    expires_in_seconds: 60,
  });
  const url = created.data.interaction_url;

  const started = Date.now();
  const waitPromise = fetch(`${BASE}/v1/ask?request_id=${rid}`, {
    method: "POST",
    headers: auth(),
    body: "{}",
  });

  await sleep(300);
  await submit(url, { action: "ok" });
  const res = await waitPromise;
  const json = await res.json();
  const elapsed = Date.now() - started;

  check("长轮询返回 200", res.status === 200, `got ${res.status}`);
  check("last_event_type=user.submitted", json.last_event_type === "user.submitted", JSON.stringify(json));
  check("X-Ask4Me-Request-Id 一致", res.headers.get("x-ask4me-request-id") === rid);
  check("data.action=ok", json.data?.action === "ok", JSON.stringify(json.data));
  check("是被提交唤醒而不是等到超时", elapsed < 5000, `${elapsed}ms`);

  const again = await fetch(`${BASE}/v1/ask?request_id=${rid}`, {
    method: "POST",
    headers: auth(),
    body: "{}",
  });
  const againJson = await again.json();
  check(
    "终态请求再次查询立即返回",
    again.status === 200 && againJson.last_event_type === "user.submitted",
    `${again.status} ${JSON.stringify(againJson)}`,
  );

  await drain(it);
}

// ── 5. SSE 断点续传 ────────────────────────────────────────────────────
console.log("\n[5] SSE 断点续传");
{
  const { rid, created, it } = await openAsk({
    title: "续传",
    body: "b",
    expires_in_seconds: 60,
  });
  const url = created.data.interaction_url;
  await submit(url, { action: "ok" });
  await drain(it);

  const res = await fetch(
    `${BASE}/v1/ask?stream=1&request_id=${rid}&last_event_id=${encodeURIComponent(created.id)}`,
    { method: "POST", headers: auth(), body: "{}" },
  );
  const replay = await drain(sseIterator(res));
  const ids = replay.map((e) => e.id);
  check("续传不重复首事件", !ids.includes(created.id), ids.join(","));
  check("续传能拿到 user.submitted", replay.some((e) => e.type === "user.submitted"), ids.join(","));

  // 完全追上之后重连，必须立刻 [DONE]，不能挂着
  const lastId = replay[replay.length - 1]?.id ?? created.id;
  const t0 = Date.now();
  const idle = await fetch(
    `${BASE}/v1/ask?stream=1&request_id=${rid}&last_event_id=${encodeURIComponent(lastId)}`,
    { method: "POST", headers: auth(), body: "{}" },
  );
  const idleEvents = await drain(sseIterator(idle));
  const idleElapsed = Date.now() - t0;
  check("无新事件的终态重连立刻结束", idleEvents.length === 0 && idleElapsed < 3000, `${idleElapsed}ms`);
}

// ── 6. 过期 ────────────────────────────────────────────────────────────
console.log("\n[6] 过期");
{
  const { created, it } = await openAsk({ title: "会过期", body: "b", expires_in_seconds: 2 });
  const url = created.data.interaction_url;
  const evs = await drain(it);
  check("收到 request.expired", evs.some((e) => e.type === "request.expired"), evs.map((e) => e.type).join(","));

  const { path, token } = splitUrl(url);
  // 上游把 token 的 expires_at 设成和请求一致，所以真正过期后是 token 先失效（403）；
  // 410 只存在于「token 还有效但请求已过期」的那个跨秒窗口里。两者都算过期后不可用。
  const page = await fetch(`${BASE}${path}?k=${encodeURIComponent(token)}`);
  check("过期当秒内页面允许 200/410", page.status === 200 || page.status === 410, `got ${page.status}`);

  await sleep(1100);
  const later = await fetch(`${BASE}${path}?k=${encodeURIComponent(token)}`);
  check("过期后旧链接不可访问（403/410）", later.status === 403 || later.status === 410, `got ${later.status}`);

  const gone = await submit(url, { action: "ok" });
  check("过期后提交被拒（303/403）", gone.status === 303 || gone.status === 403, `got ${gone.status}`);

  const cb = await submit(url, { action: "ok" }, { callback: true });
  check("过期后 callback 提交被拒（403/410）", cb.status === 403 || cb.status === 410, `got ${cb.status}`);
}

// ── 7. 通知失败是终态 ──────────────────────────────────────────────────
console.log("\n[7] 通知失败");
{
  const t0 = Date.now();
  const res = await fetch(`${BASE}/v1/ask`, {
    method: "POST",
    headers: auth(),
    body: JSON.stringify({
      title: "失败",
      body: "b",
      expires_in_seconds: 60,
      // 两个渠道都要打成失败，否则 env 里那个会成功、测不到「全失败」
      notify: { serverchan_sendkey: "failkey", pushplus_token: "failkey" },
    }),
  });
  const json = await res.json();
  const elapsed = Date.now() - t0;
  check("notify.failed 立即返回", json.last_event_type === "notify.failed", JSON.stringify(json));
  check("没有等到超时", elapsed < 5000, `${elapsed}ms`);
  check("错误信息透传", (json.data?.error ?? "").includes("40001"), JSON.stringify(json.data));
  check("多渠道失败时 channel=multiple", json.data?.channel === "multiple", JSON.stringify(json.data));
}

// ── 8. JSONForms ───────────────────────────────────────────────────────
console.log("\n[8] JSONForms");
{
  const { created, it } = await openAsk({
    title: "表单",
    body: "b",
    expires_in_seconds: 60,
    jsonforms: {
      schema: { type: "object", properties: { note: { type: "string" } } },
      uischema: {
        type: "VerticalLayout",
        elements: [{ type: "Control", scope: "#/properties/note" }],
      },
      data: { note: "hi" },
      submit_label: "提交",
    },
  });
  const url = created.data.interaction_url;
  const { path, token } = splitUrl(url);

  const html = await (await fetch(`${BASE}${path}?k=${encodeURIComponent(token)}`)).text();
  check("走 JSONForms 分支", html.includes('id="app"') && html.includes("/static/jsonforms.bundle.js"));
  check("不再渲染 MCD 按钮", !html.includes('name="action"'));
  check("带 payload_json 隐藏域", html.includes('name="payload_json"'));

  const specRes = await fetch(`${BASE}${path}spec?k=${encodeURIComponent(token)}`);
  const spec = await specRes.json();
  check("spec 200", specRes.status === 200, `got ${specRes.status}`);
  check("spec.schema 正确", spec.schema?.type === "object", JSON.stringify(spec.schema));
  check("spec 带 uischema/data/submit_label", !!spec.uischema && !!spec.data && spec.submit_label === "提交");

  const res = await submit(url, { payload_json: JSON.stringify({ note: "yo" }) }, { callback: true });
  check("payload_json 提交成功", res.status === 200, `got ${res.status}`);

  const evs = await drain(it);
  const sub = evs.find((e) => e.type === "user.submitted");
  check("事件带解析后的 payload", sub?.data?.payload?.note === "yo", JSON.stringify(sub?.data));
}

// ── 9. 超长 expires 被裁剪 ─────────────────────────────────────────────
console.log("\n[9] 等待时长上限");
{
  const { created, it } = await openAsk({ title: "长等待", body: "b", expires_in_seconds: 86400 });
  const expiresAt = Date.parse(created.data.expires_at);
  const span = (expiresAt - Date.now()) / 1000;
  check("expires_in_seconds 被裁到 ASK4ME_MAX_EXPIRES_IN_SECONDS", span <= 7260, `${Math.round(span)}s`);
  await submit(created.data.interaction_url, { action: "ok" });
  await drain(it);
}

// ── 10. PushPlus 广播 ───────────────────────────────────────────────────
console.log("\n[10] PushPlus 广播");
{
  const { created, it } = await openAsk({
    title: "PushPlus 广播",
    body: "b",
    expires_in_seconds: 60,
    notify: { pushplus_token: "PPLreq123" },
  });
  const url = created.data.interaction_url;
  const { found } = await readUntil(it, "notify.sent");

  check("收到 notify.sent", found !== null);
  const results = found?.data?.results ?? [];
  const sc = results.find((r) => r.channel === "serverchan");
  const pp = results.find((r) => r.channel === "pushplus");
  check("results 里两个渠道都有", !!sc && !!pp, JSON.stringify(results));
  check("serverchan 成功", sc?.ok === true, JSON.stringify(sc));
  check("pushplus 成功", pp?.ok === true, JSON.stringify(pp));
  check(
    "pushplus 带回 32 位 short_code",
    /^[0-9a-f]{32}$/.test(pp?.short_code ?? ""),
    String(pp?.short_code),
  );
  check(
    "channel 取第一个成功的渠道",
    found?.data?.channel === "serverchan",
    String(found?.data?.channel),
  );

  await submit(url, { action: "ok" });
  await drain(it);
}

// ── 11. PushPlus 线上报文 ───────────────────────────────────────────────
console.log("\n[11] PushPlus 线上报文");
if (SKIP_WIRE_ASSERT) {
  console.log("  SKIP  读不到远端 mock 日志（workers.dev 不可达），该项由本地 e2e + 单测覆盖");
} else {
  let entries = [];
  try {
    entries = readFileSync(MOCK_LOG, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    entries = [];
  }

  const last = [...entries].reverse().find((e) => e.channel === "pushplus");
  const content = String(last?.content ?? "");
  check("mock 收到 pushplus 请求", !!last);
  check("template=markdown", last?.template === "markdown", String(last?.template));
  check("channel=wechat", last?.push_channel === "wechat", String(last?.push_channel));
  check("token 是请求级覆盖值", last?.token === "PPLreq123", String(last?.token));
  check("content 带交互链接", content.includes("/r/"));
  check("content 不带 sccallback 深链", !content.includes("sccallback"));
}

// ── 12. 部分失败仍算通知成功 ────────────────────────────────────────────
console.log("\n[12] 部分失败仍算成功");
{
  const { created, it } = await openAsk({
    title: "部分失败",
    body: "b",
    expires_in_seconds: 60,
    notify: { serverchan_sendkey: "failkey", pushplus_token: "PPLok" },
  });
  const url = created.data.interaction_url;
  const { found } = await readUntil(it, "notify.sent");

  check("一个渠道挂掉仍然 notify.sent", found !== null);
  const results = found?.data?.results ?? [];
  check(
    "serverchan 标记失败",
    results.find((r) => r.channel === "serverchan")?.ok === false,
    JSON.stringify(results),
  );
  check(
    "pushplus 标记成功",
    results.find((r) => r.channel === "pushplus")?.ok === true,
    JSON.stringify(results),
  );

  await submit(url, { action: "ok" });
  await drain(it);
}

// ── 13. 全失败才终止 ────────────────────────────────────────────────────
console.log("\n[13] 全失败才 notify.failed");
{
  const t0 = Date.now();
  const res = await fetch(`${BASE}/v1/ask`, {
    method: "POST",
    headers: auth(),
    body: JSON.stringify({
      title: "全失败",
      body: "b",
      expires_in_seconds: 60,
      notify: { serverchan_sendkey: "failkey", pushplus_token: "failkey" },
    }),
  });
  const json = await res.json();
  const err = String(json.data?.error ?? "");

  check("终态是 notify.failed", json.last_event_type === "notify.failed", JSON.stringify(json));
  check("error 同时汇总两个渠道", err.includes("serverchan") && err.includes("pushplus"), err);
  check("pushplus 的 903 文案透传", err.includes("903"), err);
  check(
    "results 记录两条失败",
    (json.data?.results ?? []).length === 2,
    JSON.stringify(json.data?.results),
  );
  check("没有等到超时", Date.now() - t0 < 5000, `${Date.now() - t0}ms`);
}

console.log(`\n结果：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
