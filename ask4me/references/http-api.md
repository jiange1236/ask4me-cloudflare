# 裸 HTTP 协议（不用 Node 脚本）

`scripts/ask4me.mjs` 只是把这几个请求包了一层。要在别的语言里接、或者用 `curl` 手工测，用下面这些等价写法就够了。

约定：

```bash
BASE="https://ask4me.example.com"     # 你的 Worker 地址
KEY="部署者给的 ASK4ME_API_KEY"
AUTH="Authorization: Bearer $KEY"
JSON="Content-Type: application/json"
```

所有 `/v1/*` 请求都要带 `Authorization: Bearer <key>`。`/r/*` 是人打开的交互页，用 URL 里的 `k`（token）鉴权，不需要 API key。

---

## 1. 创建并阻塞等结果（最简）

不带 `?stream=1` 时，`POST /v1/ask` 返回的是**一个 JSON**，而且要等到终态才返回——HTTP 层面就是一个长轮询。

```bash
curl -sS -m 600 -X POST "$BASE/v1/ask" -H "$AUTH" -H "$JSON" -d '{
  "title": "确认发布",
  "body": "是否发布 v1.2.3？",
  "mcd": ":::buttons\n- [确认](ok)\n- [取消](cancel)\n:::",
  "expires_in_seconds": 600
}'
```

返回：

```json
{
  "request_id": "req_xxx",
  "last_event_type": "user.submitted",
  "last_event_id": "evt_xxx",
  "data": { "action": "ok", "text": "" }
}
```

**缺点**：响应头和 body 都要等到最后才吐出，所以你**拿不到 request_id 去发给别人**。要「先拿到链接」就必须走 SSE。

## 2. 创建但不阻塞（SSE，拿到链接就走）

```bash
curl -sS -N --max-time 5 -X POST "$BASE/v1/ask?stream=1" -H "$AUTH" -H "$JSON" -d '{
  "title": "确认发布",
  "body": "是否发布？",
  "expires_in_seconds": 1800
}'
```

输出是 `text/event-stream`，每行 `data: {json}`：

```
data: {"id":"evt_xxx","type":"request.created","time":"...","request_id":"req_xxx","data":{"interaction_url":"https://.../r/req_xxx/?k=TOKEN","expires_at":"..."}}

data: {"id":"evt_yyy","type":"notify.sent","time":"...","request_id":"req_xxx","data":{"channel":"pushplus","results":[{"channel":"pushplus","ok":true,"short_code":"..."}]}}
```

`: request.created` 里就带着 `interaction_url`（**这就是访问凭证，别外传**）。拿到后直接挂断（`--max-time`）即可，服务端会继续等。

## 3. 等一个已创建的请求

```bash
curl -sS -N -m 300 -X POST "$BASE/v1/ask?stream=1&request_id=req_xxx" -H "$AUTH"
```

- 会先把**已经发生的事件**全部回放一遍，再继续推新的（所以随时接入都不会漏结果）。
- 断线续传：加 `&last_event_id=evt_yyy`，只推它之后的事件。
- 终态事件之后紧跟一行 `data: [DONE]`。

## 4. 模拟人提交（测试用）

```bash
# 按钮
curl -sS -X POST "$BASE/r/req_xxx/submit?k=TOKEN&callback=1" -d 'action=ok'
#   -> 200 Submitted: action=ok

# 文本框
curl -sS -X POST "$BASE/r/req_xxx/submit?k=TOKEN&callback=1" -d 'text=磁盘满了'

# JSON Forms
curl -sS -X POST "$BASE/r/req_xxx/submit?k=TOKEN&callback=1" \
  --data-urlencode 'payload_json={"name":"张三","age":18}'
```

不带 `callback=1` 时是浏览器表单路径：成功返回 `303` 跳回交互页，重复提交也是 `303`，过期是 `410`。

## 5. 打开交互页

```bash
curl -sS "$BASE/r/req_xxx/?k=TOKEN"          # 200 HTML；过期 410；token 不对 403
```

## 6. 请求体字段

| 字段 | 说明 |
| --- | --- |
| `title` | 通知标题，空则 `Ask4Me` |
| `body` | 正文（Markdown），空则 `Please respond.` |
| `mcd` | 控件指令，见下 |
| `jsonforms` | `{schema, uischema, data, submit_label}`，与 `mcd` 互斥 |
| `expires_in_seconds` | 有效期，超出服务端上限会被**静默裁剪** |
| `serverchan_action_links` | `true` 时在 ServerChan 消息里加 `sccallback://` 一键按钮（仅 ServerChan 客户端认） |
| `notify.serverchan_sendkey` / `notify.pushplus_token` | 临时覆盖渠道凭据（空串等于不覆盖） |
| `notify.apprise_urls` | 本版不支持，传了直接 400 |
| `e2ee` | 见 `src/e2ee.ts` 的形态；服务端只校验参数、不接触明文 |

MCD 语法（`::: buttons` 与结束行都是裸 `:::`）：

```
::: buttons
- [确认](ok)
- [取消](cancel)
:::

::: input name="note" label="备注" submit="提交"
```

## 7. 事件与状态

事件 `type`：`request.created`、`notify.sent`、`notify.failed`、`user.page_loaded`、`user.submitted`、`request.expired`，外加心跳 `heartbeat`。

终态事件只有三个：`user.submitted` / `request.expired` / `notify.failed`。收到任一终态后服务端会补一行 `data: [DONE]`。

状态值：`created` → `delivered` → `submitted` / `expired` / `notify_failed`。

## 8. 常见状态码

| 码 | 含义 |
| --- | --- |
| 400 | 参数问题（JSON 解析失败、`apprise_urls`、E2EE 未开启、空提交） |
| 401 | API key 不对（仅 `/v1/*`） |
| 403 | `k` 里的 token 不对或已失效 |
| 405 | 方法不对（submit 只接受 POST） |
| 409 | `callback=1` 下重复提交 |
| 410 | 请求已过期 |
| 503 | Durable Object 实例切换的瞬时错误，带 `Retry-After`，重试即可 |
