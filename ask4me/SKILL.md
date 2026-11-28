---
name: ask4me
description: 用自建的 Ask4Me（Cloudflare Workers 版）让真人确认、选择或填表，并等待结果（Human-in-the-Loop）。需要部署者提供 ASK4ME_BASE_URL 与 ASK4ME_API_KEY；通知渠道由服务端配置。当用户说「问一下我 / 让他确认 / 发个审批 / 收集表单 / 需要人工确认 / 用 Ask4Me」时使用。
tags: [human-in-the-loop, approval, form, notification, e2ee, ask4me]
allowed-tools:
  - Bash
  - Read
  - Write
env_vars:
  - key: ASK4ME_BASE_URL
    required: true
    desc: 你的 Worker 地址，例如 https://ask4me.example.com（wrangler deploy 会打印）
  - key: ASK4ME_API_KEY
    required: true
    desc: 部署时设置的 ASK4ME_API_KEY，向部署者索取；不要依赖自动生成
  - key: ASK4ME_SERVERCHAN_SENDKEY
    required: false
    desc: 可选。只在你想临时指定 ServerChan SendKey 时填；服务端已配好渠道就留空
  - key: ASK4ME_E2EE_PASSWORD
    required: false
    desc: 可选 E2EE 口令；只用于本地加解密，不要写进仓库、日志或通知正文
---

# Ask4Me · 让人工确认 / 选择 / 填表

Ask4Me 是一个 Human-in-the-Loop 服务：你发一个 HTTP 请求，服务把交互链接推到真人的手机，对方点按钮或填表后，**那条挂住的请求立刻返回结果**。

**这是纯客户端 skill。** 服务端是本仓库那份 Cloudflare Workers 部署，需要部署者先给你两个东西：地址和 API Key。

## 0. 先确认环境

```bash
node -v      # 需要 18+
```

脚本零依赖，就在本 skill 目录的 `scripts/ask4me.mjs`。

## 1. 两件必备信息（缺一不可）

| 变量 | 从哪来 |
| --- | --- |
| `ASK4ME_BASE_URL` | 部署者跑完 `wrangler deploy` 后打印的地址，如 `https://ask4me.example.com` |
| `ASK4ME_API_KEY` | 部署者执行 `wrangler secret put ASK4ME_API_KEY` 时设置的字符串 |

```bash
export ASK4ME_BASE_URL="https://ask4me.example.com"
export ASK4ME_API_KEY="部署者给你的 key"
```

> **不要指望脚本自动生成 key。** 自建服务端是一个固定 key 的单租户部署，自动生成的 key 不匹配，会直接 `401 Unauthorized`。
> 如果用户不知道 key，**停下来问部署者**，不要自己编一个。

通知渠道（ServerChan / PushPlus）**在服务端配置**，客户端通常什么都不用填。只有你想临时用别的 SendKey 推一次时，才设 `ASK4ME_SERVERCHAN_SENDKEY`。

## 2. 发第一条请求

```bash
node scripts/ask4me.mjs ask \
  --title "确认发布" \
  --body "请确认是否发布到生产环境。" \
  --expires 600
```

脚本会把 `request_id` 和最终结果 JSON 打到 stdout：

```json
{
  "request_id": "req_xxx",
  "last_event_type": "user.submitted",
  "data": { "action": "ok", "text": "", "payload": null }
}
```

用户在手机上点 OK 后，这条命令才会返回。**`--expires` 要大于你愿意等的时间**，否则会拿到 `request.expired`。

## 3. 按钮 / 审批

```bash
node scripts/ask4me.mjs ask \
  --title "确认发布 v1.2.3" \
  --body "请确认是否发布到生产环境。" \
  --mcd $':::buttons\n- [OK](ok)\n- [取消](cancel)\n:::' \
  --expires 1800
```

## 4. 文字输入

```bash
node scripts/ask4me.mjs ask \
  --title "补充说明" \
  --body "请填写发布备注。" \
  --mcd $':::input name="note" label="备注" submit="提交"\n:::' \
  --expires 1800
```

## 5. JSON Forms 表单

先写一个 JSON 文件（如 `/tmp/form.json`）：

```json
{
  "schema": {
    "type": "object",
    "properties": {
      "name": { "type": "string", "minLength": 1 },
      "age": { "type": "integer", "minimum": 0 }
    },
    "required": ["name"]
  },
  "uischema": {
    "type": "VerticalLayout",
    "elements": [
      { "type": "Control", "scope": "#/properties/name" },
      { "type": "Control", "scope": "#/properties/age" }
    ]
  },
  "data": { "age": 18 },
  "submit_label": "提交"
}
```

```bash
node scripts/ask4me.mjs ask \
  --title "填写信息" \
  --body "请填写后提交。" \
  --jsonforms /tmp/form.json \
  --expires 1800
```

提交后 `data.payload` 就是表单值。

## 6. 可选：端到端加密（E2EE）

服务端必须已开启 `ASK4ME_E2EE_ENABLED=true`，否则会返回 400。

```bash
export ASK4ME_E2EE_PASSWORD="一个足够长的口令"
node scripts/ask4me.mjs ask --title "..." --body "..." --e2ee-password "$ASK4ME_E2EE_PASSWORD"
```

- 口令只在本地参与 PBKDF2 派生，**不会发给服务端**；服务端只存密文和盐。
- 打开页面的人要**另外**被告知口令，不能放在通知正文里。
- 忘记口令数据不可恢复。

## 7. 排错

| 现象 | 原因与处理 |
| --- | --- |
| `401 Unauthorized` | key 不对。用部署者给的 `ASK4ME_API_KEY`；不要用自动生成的 |
| `400 apprise_urls is not supported` | 本版不支持 Apprise，改用 ServerChan 或 PushPlus |
| `400 e2ee is disabled on this server` | 服务端没开 E2EE |
| `notify.failed` | 服务端一个渠道都没配，或渠道凭据失效/被限流。让部署者检查 secret |
| 点按钮后 `403 forbidden` | 请求已过期（默认 1 小时），或链接被截断。重发并调大 `--expires` |
| 页面 `410 expired` | 同上，已过期 |
| `request.expired` | 用户没在有效期内作答。问用户是否重发，**不要自动连发** |
| 命令被 Agent 超时 | 把 `--expires` 调小（120/300），或先确认用户在线 |
| `503` + `Retry-After` | Durable Object 实例切换的瞬时错误，重试一次即可 |
| 收不到推送但 `notify.sent` | PushPlus 的 `code:200` 只代表「已受理」，异步投递可能延迟；看服务端事件里的 `short_code` |

## 8. 安全红线

- 不把 `ASK4ME_API_KEY`、`ASK4ME_SERVERCHAN_SENDKEY`、`ASK4ME_E2EE_PASSWORD` 写进仓库、提交、日志或公开回答。
- 不把 E2EE 口令放进通知正文，口令必须另行传递。
- 一次只发一个请求，不要循环轰炸用户。
- **交互链接本身就是访问凭证**（URL 里带 token），不要贴到公开群组或 issue。
- 用户拒绝或长时间不回复时，如实说明并停止等待，**不要伪造结果**。

## 9. 本版服务端事实

- **单租户**：一个部署一个 `ASK4ME_API_KEY`。没有邀请码、没有多用户配额、没有 `429`。
- **通知渠道在服务端配**（`ASK4ME_SERVERCHAN_SENDKEY` / `ASK4ME_PUSHPLUS_TOKEN`），都配了就广播，任一成功即算通知成功。请求里也可以带 `notify` 覆盖或追加。
- **一个 request 一个 Durable Object**，状态存在 DO 的 SQLite 里；终态后默认 24 小时清理。
- 有效时长上限由 `ASK4ME_MAX_EXPIRES_IN_SECONDS` 限制（默认 7200 秒），超过会被**静默裁剪**到上限。
- E2EE 是按请求 opt-in；服务端只存密文与盐。
- 协议与上游一致：`GET/POST /v1/ask`、`/r/{id}/`、`/r/{id}/submit`，事件与状态值都没变。

## 10. 对用户怎么说

发完请求后，一句话就够：

> 已经把确认请求推到你手机了，点一下按钮（或打开链接提交），我这边会等你的结果。

不要把 key、SendKey、E2EE 口令或完整交互链接发到公开频道。
