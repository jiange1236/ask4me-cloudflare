---
name: ask4me
description: 用自建的 Ask4Me（Cloudflare Workers 版）让真人确认、选择或填表，并等回结果（Human-in-the-Loop）。发出去的是一条通知，对方在手机上点按钮/填表后，你挂着的命令立刻返回结构化结果。需要部署者提供 ASK4ME_BASE_URL 与 ASK4ME_API_KEY；通知渠道由服务端配置。当用户说「问一下我」「让他确认」「发个审批」「收集个信息」「需要人工确认」「用 Ask4Me」时使用。
tags: [human-in-the-loop, approval, form, notification, e2ee, ask4me, cloudflare]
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
    desc: 部署时 `wrangler secret put ASK4ME_API_KEY` 设置的字符串，向部署者索取
  - key: ASK4ME_SERVERCHAN_SENDKEY
    required: false
    desc: 可选。只在想临时覆盖服务端渠道时填；服务端已配好就留空
  - key: ASK4ME_E2EE_PASSWORD
    required: false
    desc: 可选 E2EE 口令；只用于本地加解密，不得写进仓库、日志或通知正文
---

# Ask4Me · 让人工确认 / 选择 / 填表

Ask4Me 是一个 Human-in-the-Loop 服务：你发一个请求，服务把交互链接推到真人手机；对方点按钮或填表后，**你挂着的那个请求立刻返回结构化结果**。

**本 skill 是纯客户端。** 服务端是本仓库那份 Cloudflare Workers 部署，你需要部署者给的两样东西：地址和 API Key。

## 0. 30 秒上手

```bash
node scripts/ask4me.mjs doctor                                          # 自检
node scripts/ask4me.mjs ask --title "确认发布" --body "是否发布 v1.2.3？" --expires 600
```

第二条会**一直挂着**，对方在手机上点完才返回。返回长这样：

```json
{
  "request_id": "req_xxx",
  "last_event_type": "user.submitted",
  "data": { "action": "ok", "text": "" }
}
```

## 1. 先确认环境

```bash
node -v    # 需要 18+
```

脚本零依赖（只用 `fetch` / `node:crypto`），就是本 skill 目录下的 `scripts/ask4me.mjs`。

然后跑自检，它会告诉你到底缺什么：

```bash
node scripts/ask4me.mjs doctor
```

```
✔ Node.js ≥ 18          v22.22.2
✔ ASK4ME_BASE_URL 已设置 https://ask4me.example.com
✔ ASK4ME_API_KEY 已设置 已设置（32 字符，不显示）
✔ 地址可达              GET / → HTTP 200
✔ API key 有效          400（预期的请求体校验失败 → 鉴权已通过）
全部通过。
```

自检里的 key 探测**故意发一段畸形 JSON**：鉴权发生在解析之前，所以 `400` 就等于「key 通过了」。它不会创建请求、不会发通知，可以放心反复跑。

## 2. 两件必备信息

| 变量 | 从哪来 | 缺了会怎样 |
| --- | --- | --- |
| `ASK4ME_BASE_URL` | 部署者跑完 `wrangler deploy` 的地址，或自定义域名 | 直接报错退出，并提示变量的写法 |
| `ASK4ME_API_KEY` | 部署者 `wrangler secret put ASK4ME_API_KEY` 设的那个字符串 | 直接报错退出 |

```bash
export ASK4ME_BASE_URL="https://ask4me.example.com"
export ASK4ME_API_KEY="部署者给你的 key"
```

> **不要自己编 key，也不要指望脚本自动生成。** 自建服务端是「一个部署一个固定 key」的单租户形态，上游那套「邀请码自动生成 key」在这里不适用（本版 `keygen` 会直接告诉你去找部署者）。
> 如果用户不知道 key，**停下来问**，不要猜。

通知渠道（ServerChan / PushPlus）**在服务端配置**，客户端通常什么都不用填。只有想临时用别的 SendKey 推这一次时，才传 `--notify-sendkey`。

## 3. 两种等待方式（按工具超时选）

### 3.1 一步到位：`ask`

```bash
node scripts/ask4me.mjs ask \
  --title "确认发布" \
  --body "请确认是否发布到生产环境。" \
  --mcd $':::buttons\n- [确认](ok)\n- [取消](cancel)\n:::' \
  --expires 600
```

`ask` = 创建 + 等结果，全程一个进程。**`--expires` 必须大于你愿意等的时间**，否则拿到 `request.expired`。

### 3.2 超时安全：`create` + `wait`

如果 Agent 的工具调用有硬超时（常见 60–180 秒），而人要过几分钟才回，用这个拆法：

```bash
# 第一步：立刻拿到 id 和链接（几乎不耗时）
node scripts/ask4me.mjs create --title "确认发布" --body "是否发布？" --expires 1800
# -> {"request_id":"req_xxx","interaction_url":"https://.../r/req_xxx/?k=...","mode":"notify"}
```

把 `interaction_url` 直接发给用户（不依赖通知渠道），然后分次等：

```bash
# 第二步：每次只等 120 秒；超时是 exit code 2，可以再等一次
node scripts/ask4me.mjs wait --request-id req_xxx --timeout 120
```

`wait` 可以重复调用，也可以隔几分钟再来一次——它是从事件流回放的，不会漏掉已经发生的结果。

## 4. 控件（MCD）语法

正文是 Markdown，控件用 `:::` 指令块，跟正文无关。

**按钮**（`value` 就是回来时的 `data.action`）：

```bash
--mcd $':::buttons\n- [确认](ok)\n- [拒绝](no)\n- [稍后](later)\n:::'
```

**文本输入**（回来时在 `data.text`）：

```bash
--mcd '::: input name="note" label="备注" submit="提交"'
```

也可以写进文件用 `--mcd-file ./mcd.txt`；不传 `--mcd` 时默认是「OK / 取消」两个按钮。

## 5. JSON Forms 表单

需要一个 JSON 文件，包含 `schema`（必须）、`uischema`、`data`、`submit_label`：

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
node scripts/ask4me.mjs ask --title "填写信息" --jsonforms ./form.json --expires 1800
```

提交后 `data.payload` 就是表单值。`--jsonforms` 与 `--mcd` 互斥。

## 6. 读结果

`user.submitted` 的 `data` 只有三个可能字段：

| 字段 | 来源 |
| --- | --- |
| `action` | 按了哪个按钮的 `value` |
| `text` | 文本框内容 |
| `payload` | JSON Forms 的表单值（对象） |

退出码：`0` 已提交 · `1` 配置/HTTP/通知失败 · `2` 过期或等待超时。

**按退出码分支，不要靠猜**：

- `0` → 用 `data.action` / `text` / `payload` 回答用户。
- `2` → 对方没在有效期内作答。**如实说「还没收到回复」，不要伪造答案，也不要自动连发。**
- `1` → 看 stderr 的报错；必要时跑 `doctor`。

## 7. 可选：端到端加密（E2EE）

服务端必须已开启 `ASK4ME_E2EE_ENABLED=true`，否则 400。

```bash
node scripts/ask4me.mjs ask --title "..." --body "..." --e2ee-password "一个足够长的口令"
```

- 口令只在本地参与 PBKDF2 派生，**不会发给服务端**；服务端只存密文和盐。
- 打开页面的人要**另外**被告知口令，**不要写进通知正文**。
- 口令丢了数据不可恢复。

## 8. 排错

| 现象 | 处理 |
| --- | --- |
| 启动就报「缺少 ASK4ME_BASE_URL / ASK4ME_API_KEY」 | 按提示 export；key 向部署者要，别自己编 |
| `401 Unauthorized` | key 不对。跑 `doctor` 确认，然后向部署者重新索取 |
| `400 apprise_urls is not supported` | 本版不支持 Apprise，用 ServerChan 或 PushPlus |
| `400 e2ee is disabled on this server` | 服务端没开 E2EE，去掉 `--e2ee-password` |
| `notify.failed` | 服务端一个渠道都没配，或凭据失效/被限流。链接仍然有效，可以直接发给用户；同时让部署者查 secret |
| 页面 `410 Gone` / 提交 `403` | 请求已过期。重发并调大 `--expires` |
| `request.expired` | 对方没在有效期内作答。问用户是否重发，**不要自动连发** |
| `503` + `Retry-After` | Durable Object 实例切换的瞬时错误，重试一次 |
| 命令被工具超时杀掉 | 改用 `create` + 反复 `wait --timeout 120`（见 3.2） |
| 收不到推送但 `notify.sent` | PushPlus 的 `code:200` 只代表「已受理」，投递是异步的；服务端事件里有 `short_code` 可查 |
| `doctor` 显示地址不可达 | 检查拼写；`*.workers.dev` 在部分网络会被 TLS 重置，让部署者挂自定义域名 |

## 9. 安全红线

- 不把 `ASK4ME_API_KEY`、`ASK4ME_SERVERCHAN_SENDKEY`、`ASK4ME_E2EE_PASSWORD` 写进仓库、提交、日志或公开回答。
- E2EE 口令不进通知正文，另行传递。
- **交互链接本身就是凭证**（URL 带 token），不要贴到公开群组 / issue / 日志。
- 一次只发一个请求，不循环轰炸。
- 用户拒绝或超时未答时，如实说明并停止等待，**绝不伪造结果**。

## 10. 对用户怎么说

发完一句就够：

> 已经把确认请求推到你手机了（也可以直接点这个链接：<interaction_url>），点一下按钮我这边就继续。

不要把 key、SendKey、E2EE 口令或完整链接发到公开频道。

## 11. 本版服务端事实

- **单租户**：一个部署一个 `ASK4ME_API_KEY`；没有邀请码，没有多用户配额，**没有 429**。
- **通知渠道在服务端配**（`ASK4ME_SERVERCHAN_SENDKEY` / `ASK4ME_PUSHPLUS_TOKEN`）。都配了就**广播**，任一成功即视为已通知；全失败才是 `notify.failed`。
- **一个 request 一个 Durable Object**，状态在 DO 的 SQLite 里；终态后默认 24 小时清理。
- 有效期上限由 `ASK4ME_MAX_EXPIRES_IN_SECONDS` 限制（默认 7200 秒），超出会被**静默裁剪**到上限。
- E2EE 是按请求 opt-in，服务端只存密文与盐。
- 协议与上游一致：`GET/POST /v1/ask`、`/r/{id}/`、`/r/{id}/submit`，事件名和状态值都没变。

不想用 Node、或者要在别的语言里接，看 `references/http-api.md`（裸 HTTP 等价写法）。
