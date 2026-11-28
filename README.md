# ask4me on Cloudflare Workers

把 [easychen/ask4me](https://github.com/easychen/ask4me)（极简 Human-in-the-Loop：一个同步请求挂住等人回答）原生重写到 Cloudflare Workers 上。

- **Durable Object per request**：`request_id` 对应一个 DO，创建 / 等待 / 提交 / 过期都收敛到同一个对象
- **DO SQLite**：`requests / tokens / answers / events` 四张表与上游完全一致
- **Worker 只做路由与鉴权**，`/static/*` 交给 Static Assets，不消耗 Worker CPU
- **通知渠道：ServerChan + PushPlus**（Apprise 需要子进程，Workers 跑不了，已由 PushPlus 顶替）
- 前端 `ui/` 一行未改：仍是 esbuild 打出来的两个 IIFE bundle

## 为什么不能直接用上游镜像

上游是 Go 单二进制，三条硬阻塞：

| 阻塞点 | 原因 |
| --- | --- |
| `net.Listen` + `http.Server` | Workers 没有 socket 监听，`GOOS=js/wasm` 产物也跑不了 `net/http` 服务端 |
| `modernc.org/sqlite` + `.db` 文件 | Workers 无文件系统，无 mmap / syscall |
| `exec.Command(apprise)` | Workers 无子进程 |
| 内存 pub/sub + goroutine timer | isolate 内存不跨请求共享，没有后台 goroutine |

## 架构

```
curl / sdk-js ──▶ Worker (src/index.ts) ──▶ RequestRoom DO ──▶ DO SQLite
浏览器 ─────────▶  /v1/ask  /r/{id}/*        （同一 request_id 同一个 DO）
                   /static/* → Static Assets（不经 Worker）
```

关键设计取舍都写在 `src/room.ts` 的注释里，这里只列结论：

1. **真相源是 SQLite，内存 waiter 只是加速器。** 每次醒来都以库里的 status 为准。
2. **每 15s 摸一次存储。** DO 有个已知问题：事件长时间不访问存储时，实例可能已不是当前实例，submit 会被路由到新实例，老实例的 waiter 永远等不到 → 客户端静默 hang。定期 `SELECT` 会把这种情况立刻变成可见的 503。
3. **alarm 只改库状态，不用来唤醒 waiter**（跨实例无效），并靠 `updated_at + 保留期` 区分「过期闹钟」和「清理闹钟」。
4. **SSE 用 `controller.enqueue` 而不是 TransformStream 的 `writer.write`**：后者有背压，客户端读得慢时会永久阻塞，终态事件发不出去。
5. **终态之后不再追加非终态事件**：否则从终态事件 `last_event_id` 续传的客户端会重新收到一条非终态事件然后挂着。
6. **通知是广播语义**：配了几个渠道就发几个，`Promise.allSettled` 并发，任一成功即 `notify.sent`，全失败才 `notify.failed`。

## 部署

```bash
npm install
npm --prefix ui install && npm --prefix ui run build   # 生成 ui/dist/*.bundle.js
npm run build:ui                                        # 拷到 public/static

npx wrangler login
npx wrangler secret put ASK4ME_API_KEY                  # 必填，客户端用它调用
npx wrangler secret put ASK4ME_SERVERCHAN_SENDKEY       # 可选
npx wrangler secret put ASK4ME_PUSHPLUS_TOKEN           # 可选，两个渠道可同时配

npx wrangler deploy
```

部署成功后终端会打印 `https://ask4me.<你的子域>.workers.dev`。把这个地址和 `ASK4ME_API_KEY` 一起交给调用方（对应 skill 的 `ASK4ME_BASE_URL`）。

**想用自定义域名**：解开 `wrangler.jsonc` 里被注释的 `routes`，改成自己的域名再 deploy：

```jsonc
"workers_dev": true,
"routes": [{ "pattern": "ask4me.example.com", "custom_domain": true }],
```

必须写进配置 —— 用 `wrangler deploy --domain` 临时挂的域名，会在下次 deploy 时被摘掉。

`wrangler.jsonc` 里另外两处关键配置：

- `assets.run_worker_first = ["/v1/*", "/r/*"]` —— 不加的话 `POST /r/{id}/submit`（navigation 请求）可能被静态资源层吃掉；
- `migrations[].new_sqlite_classes` —— Free 计划只支持 SQLite 后端的 DO，必须用这个字段。

> **凭据只走 `wrangler secret put`。** `.dev.vars`、`public/static/`、`mock-notify.log` 都已在 `.gitignore` 里；不要把手里的 token 写进仓库。

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ASK4ME_API_KEY` | 必填 | 单 key。支持 `Authorization: Bearer <key>`，GET 也接受 `?key=` |
| `ASK4ME_API_KEYS` | 空 | 逗号分隔的额外 key（小圈子共用），与主 key 等价 |
| `ASK4ME_SERVERCHAN_SENDKEY` | 空 | ServerChan SendKey。与 PushPlus 可同时配置（广播） |
| `ASK4ME_PUSHPLUS_TOKEN` | 空 | PushPlus 用户令牌（32 位）。固定 `template=markdown`、`channel=wechat` |
| `ASK4ME_SERVERCHAN_ENDPOINT` | `https://sctapi.ftqq.com` | 仅本地 mock / 自建代理用 |
| `ASK4ME_PUSHPLUS_ENDPOINT` | `https://www.pushplus.plus` | 仅本地 mock / 自建代理用 |
| `ASK4ME_DEFAULT_EXPIRES_IN_SECONDS` | 3600 | 请求未指定时的等待时长 |
| `ASK4ME_MAX_EXPIRES_IN_SECONDS` | 7200 | 上限。上游允许 86400，但一个 24h 请求会吃掉 Free 计划 83% 的 DO duration 额度 |
| `ASK4ME_SSE_HEARTBEAT_INTERVAL_SECONDS` | 15 | SSE 心跳 |
| `ASK4ME_SSE_MAX_CONNECTION_SECONDS` | 60 | 单条 SSE 连接的寿命，到点正常关闭，SDK 会带 `last_event_id` 自动重连。设 0 表示不限 |
| `ASK4ME_MAX_WAIT_SECONDS` | 0 | JSON 长轮询单次最多挂多久。0 = 一直等到过期。非 0 时超时会返回 `202` |
| `ASK4ME_RETENTION_HOURS` | 24 | 终态后多久清空该 DO 的数据（只删行，不删表） |
| `ASK4ME_E2EE_ENABLED` | false | 请求级 opt-in；服务端全程不接触明文与口令 |
| `ASK4ME_E2EE_KDF_ITERATIONS` | 310000 | 100000–1000000 |
| `ASK4ME_BASE_URL` | 空 | 不填则用请求自身的 origin |

## PushPlus 注意事项

按 [官方接口文档](https://www.pushplus.plus/doc/guide/api.html)（V1.18）适配，几个和直觉不一样的地方：

- **`code:200` 只代表「服务端已受理」**，推送是异步的，不代表已送达。所以 `notify.sent` 的语义定为「至少一个渠道已受理」，响应里的消息流水号（shortCode）会记进事件：
  ```json
  {"channel":"serverchan","results":[{"channel":"serverchan","ok":true},
   {"channel":"pushplus","ok":true,"short_code":"3cbc5eab19fe512e80677540fbde332a"}]}
  ```
  要确认最终送达需要接 `callbackUrl` 回调，本实现没做（会引入一个公开端点与幂等状态机）。
- **固定 `template=markdown`**：我们的消息体是 Markdown（`[链接](url)`、`### Actions`），PushPlus 默认的 `html` 模板会把它原样显示出来。
- **「相同内容 1 小时限 3 条」这个限制天然被规避**：每条消息都带唯一的 `/r/{request_id}/?k=` 交互链接，内容永远不会重复。**如果你把交互链接去掉，刷新几次就会撞上这个限制。**
- **长度上限**：标题 100 字、内容 2 万字（会员分别为 200 / 10 万）。标题按码点截断，不会把 emoji 切成半个。
- **频率上限**：5 次/分钟、200 次/天（实名用户）。一次 ask 只发一条，扇出到多渠道也不会额外占用额度。
- **`sccallback://` 深链只在 ServerChan 分支拼**：微信里点不动这种 scheme，PushPlus 的消息只带普通交互链接。
- 错误码会被翻成可操作的话：`903` 令牌无效、`900` 请求过多/账号受限、`905` 未实名、`888` 积分不足、`401/403` 开放接口未授权或 IP 未在白名单。

## 与原版的差异

- **Apprise 渠道换成 PushPlus**：Apprise 需要子进程，Workers 跑不了；PushPlus 是纯 HTTP，覆盖微信公众号/企业微信/邮件等同类场景。请求里带 `apprise_urls` 仍会直接返回 400 并说明替代方案，不会静默丢消息。
- **通知是广播语义**：同时配了 ServerChan 和 PushPlus 就都发，任一成功即 `notify.sent`（上游是单渠道优先）。请求级 `notify` 里的凭据覆盖环境变量。
- **多用户配额 / 每 IP 限流不做**：那套逻辑依赖跨 `request_id` 的 `COUNT` 查询，在「一请求一 DO」下天然做不到。需要的话应该另接 D1 做统计，不要放热路径。
- **expires 上限默认 7200s**（见上表）。
- **SSE 连接默认 60s 一轮**：客户端无感（`sdk-js` 自带指数退避重连），但缩短了孤儿实例的暴露窗口。
- **不再支持 YAML / dotenv 配置文件**：Workers 用 vars + secrets。
- **无跨请求的 admin 列表页**：DO 只能看见自己的数据。

API 端点、参数名、事件 JSON 结构、状态值、`X-Ask4Me-Request-Id` 头全部保持不变，`sdk-js` / `ask4me-cli` 可以直接用。

## 本地开发与测试

```bash
# 1) 起一个假的通知服务（同时扮演 ServerChan 与 PushPlus，可选）
node scripts/mock-notify.mjs

# 2) .dev.vars 里配好 ASK4ME_API_KEY 与两个 ENDPOINT=http://127.0.0.1:8788
npm run dev

# 3) 单元测试（含上游 e2ee 测试向量的真实解密、PushPlus 响应映射与截断）
npm test

# 4) 端到端验收（81 项断言：鉴权、页面、提交、幂等、长轮询、SSE 续传、过期、
#    多渠道广播、部分失败、全失败、JSONForms）
node test/e2e.mjs
```

`test/e2e.mjs` 会真正跑完「创建 → 打开页面 → 提交 → 原请求返回」的完整链路，包括 callback 模式、重复提交幂等、SSE 断点续传；通知部分会断言 mock 收到的 PushPlus 报文确实是 `template=markdown` / `channel=wechat`。

## 成本与已知限制

Free 计划的 Durable Object 额度（每天 UTC 0 点重置）：

| 项 | 免费额度 | 本方案占用 |
| --- | --- | --- |
| Duration | 13,000 GB-s | 挂起 1 小时 = 3600 × 0.125GB = **450 GB-s**，约 28.9 挂起小时/天 |
| SQL rows read | 5,000,000 | 每次请求数十行 |
| SQL rows written | 100,000 | 每次请求约 6–10 行 |
| Requests | 100,000 | 远够 |

超出额度不是降级，而是**该类型操作直接报错**。所以默认把 `expires_in_seconds` 压到 7200s：

- 个人自用完全够；
- 想跑 24h 的等待，升 Workers Paid（$5/月，40 万 GB-s），或把前端改成 WebSocket + Hibernation（休眠期不计 duration，但要改 `sdk-js` 和页面）。

另外两点在文档里也说明一下：

- **DO 被驱逐 / 重新部署时挂起的连接会断**。上游重启也会断，不算回归；区别是这里的等待循环会在下一次存储访问时明确返回 503 而不是静默挂着。
- **客户端断开不会自动取消 DO 里的请求**（DO 看到的调用方是前端 Worker）。SSE 会在下一次写帧失败时收摊，JSON 长轮询则要等到过期，这条路径的成本上限就是 `expires_in_seconds`。

## 配套的客户端 skill

`ask4me/` 目录是一个 [Agent Skill](https://www.skills.sh)，让 AI Agent 直接调用你的部署：
「问一下我 / 让他确认 / 发个审批 / 收集表单」这类需求，Agent 会发请求、等你手机点按钮、再拿结果继续干活。

```bash
npx skills add jiange1236/ask4me-cloudflare --skill ask4me
```

装完只需两个变量：

```bash
export ASK4ME_BASE_URL="https://ask4me.<你的子域>.workers.dev"
export ASK4ME_API_KEY="<部署时设置的 key>"
```

先跑自检确认这两样都对得上：

```bash
node ask4me/scripts/ask4me.mjs doctor
```

Agent 侧有两种等待方式：`ask`（一步到位，会一直挂着）和 `create` + `wait`（工具超时短时用，先拿链接再分次等）。
控件语法、JSON Forms、E2EE、排错表都在 [`ask4me/SKILL.md`](ask4me/SKILL.md)；
不想用 Node 就用 [`ask4me/references/http-api.md`](ask4me/references/http-api.md) 里的裸 `curl`。

它是上游 [easychen/skills](https://github.com/easychen/skills) 的适配版，改动五处（去试用服务器、去邀请码/keygen、缺 key 直接报错、SendKey 不再强制、去上游版本检查）+ 新增 `doctor`。
差异与同步方式见 [`ask4me/README.md`](ask4me/README.md)。

## 目录

```
src/index.ts    Worker 入口：鉴权、路由、转发给 DO
src/room.ts     RequestRoom Durable Object（核心）
src/store.ts    DO SQLite 访问层
src/schema.ts   建表（含 events 索引，SSE 回放必须走索引）
src/page.ts     交互页 HTML（逐行移植上游 pageTpl）
src/mcd.ts      MCD 指令解析（::: buttons / ::: input）
src/e2ee.ts     仅校验 KDF 参数与 token 形态，不接触明文
src/notify.ts   ServerChan + PushPlus 发送、渠道解析、sccallback 深链
src/ids.ts      base32 ID / token / sha256

scripts/build-ui.mjs     把 ui/dist 拷到 public/static
scripts/mock-notify.mjs  本地假通知服务（同时扮演 ServerChan 与 PushPlus）
test/unit.test.ts        纯函数单测（含上游 e2ee 测试向量）
test/pushplus.test.ts    PushPlus 响应映射与截断
test/e2e.mjs             端到端验收（81 项断言）

ask4me/                  配套客户端 skill
  SKILL.md               agent 读的说明书
  references/http-api.md 裸 HTTP 等价写法（不用 Node）
  scripts/ask4me.mjs     客户端本体（含 doctor 自检）
  scripts/e2ee.mjs       E2EE 编解码
ui/                      上游前端源码，构建成两个 IIFE bundle
```

## License

MIT。服务端移植自 [easychen/ask4me](https://github.com/easychen/ask4me)，
`ask4me/` 派生自 [easychen/skills](https://github.com/easychen/skills)，均为 MIT，
原始版权见 `LICENSE`。
