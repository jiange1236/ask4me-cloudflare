# ask4me skill（自建 Cloudflare Workers 适配版）

[Ask4Me](../README.md) 的配套客户端 skill。零依赖，Node 18+。

**它是纯客户端**：服务端用本仓库部署，客户端只负责「发请求 / 等结果」两条命令。

## 安装

直接从本仓库装（把 owner 换成你自己的 GitHub 账号，如果你 fork 了）：

```bash
npx skills add jiange1236/ask4me-cloudflare --skill ask4me
```

或者手动拷到 agent 的 skills 目录：

```bash
git clone https://github.com/jiange1236/ask4me-cloudflare
cp -r ask4me-cloudflare/ask4me ~/.workbuddy/skills/ask4me     # 目录位置按你的 agent 而定
```

装完先自检：

```bash
node ~/.workbuddy/skills/ask4me/scripts/ask4me.mjs doctor
```

## 三个必备变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `ASK4ME_BASE_URL` | ✅ | 你的 Worker 地址（`wrangler deploy` 打印的，或自定义域名） |
| `ASK4ME_API_KEY` | ✅ | 部署时 `wrangler secret put ASK4ME_API_KEY` 设置的那个字符串 |
| `ASK4ME_SERVERCHAN_SENDKEY` | — | 仅当想临时覆盖服务端渠道时用 |
| `ASK4ME_E2EE_PASSWORD` | — | E2EE 口令，只留在本地 |

## 目录

```
SKILL.md                agent 读的说明书（用法、控件语法、排错、安全红线）
references/http-api.md  不用 Node 的裸 HTTP 等价写法
scripts/ask4me.mjs      客户端本体
scripts/e2ee.mjs        E2EE 编解码（上游原样）
VERSION                 版本号，ask4me.mjs version 会读它
```

## 和上游的差异

派生自 [easychen/skills](https://github.com/easychen/skills) 的 `ask4me` skill。上游面向「公共试用服务器 + 客户端自备 ServerChan SendKey」，套到自建 Workers 上有五处对不上，改动都在代码里标了 `// Fork note:`：

| # | 改动 | 原因 |
| --- | --- | --- |
| 1 | 删除公共试用服务器（`ask.app.ft07.com`）与试用提示 | 自建版没有这个地址，留着只会让人误填 |
| 2 | 删除邀请码 / `keygen` | 自建是「一个部署一个固定 key」，自动生成的 key 一定 401；现在 `keygen` 会明确告诉你去问部署者 |
| 3 | 缺 key 时直接报错退出 | 上游会「自动生成一个并落盘」，那是假装能跑；这里直接说清楚要什么 |
| 4 | 不再强制要求 ServerChan SendKey | 通知渠道配在服务端（`ASK4ME_SERVERCHAN_SENDKEY` / `ASK4ME_PUSHPLUS_TOKEN`），客户端不该被迫自带 |
| 5 | 删除上游版本检查 | 上游会提示 `npx skills add easychen/skills`，装回来会把这份适配版**覆盖掉** |

另外**新增**了两样（上游没有）：

- `doctor` 子命令：查环境变量、地址可达性、key 是否有效。探测方式是故意发一段畸形 JSON——鉴权在解析之前，所以 `400` 就等于「key 通过了」，**不创建请求、不发通知**，可以反复跑。
- `references/http-api.md`：裸 `curl` 等价写法，给不想跑 Node 的场景。

除此之外没有逻辑改动：SSE 断点续传、重连退避、E2EE、JSON Forms 都是上游原样。

## 和上游同步

上游更新时，重新取 `easychen/skills@main` 的 `ask4me/scripts/ask4me.mjs`，再把上面 5 处 patch 贴回去。patch 点都标了 `// Fork note:`，搜这个关键字就能定位。

## 版本

`0.2.0` —— 相对上游 1.3.3 的自建适配版；改动记录见上表。

## 许可

派生自 easychen/skills（MIT）。原始版权归 Ask4Me Contributors，见仓库根目录 `LICENSE`。
