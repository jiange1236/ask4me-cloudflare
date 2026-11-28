# ask4me skill（自建 Cloudflare Workers 适配版）

这是 [easychen/skills](https://github.com/easychen/skills) 里 `ask4me` skill 的适配版，
搭配本仓库的 Workers 服务端使用。零依赖，Node 18+。

安装（把 `<you>` 换成你的 GitHub 用户名）：

```bash
npx skills add <you>/ask4me-cloudflare --skill ask4me
```

或者直接把本目录拷到你的 skills 目录里。

## 和上游的差异

上游那个 skill 面向「公共试用服务器 + 客户端自备 ServerChan SendKey」，
放到自建 Workers 上有三处对不上，所以做了最小改动：

| # | 改动 | 原因 |
| --- | --- | --- |
| 1 | `UPDATE_URLS` 置空，不再做上游版本检查 | 上游检查会提示 `npx skills add easychen/skills`，装回来会把这份适配版覆盖掉 |
| 2 | `resolveConfig` / `createOnly` 不再强制要求 SendKey | 自建版的通知渠道配在服务端，客户端不该被迫自带 SendKey |
| 3 | 自动生成 key 时多打一行提示 | 自建服务端是固定 key 的单租户，自动生成的 key 会 401 |

除此之外**没有任何逻辑改动**：重连退避、SSE 断点续传、E2EE、JSON Forms 都是上游原样。

## 和上游同步

上游更新时，重新取 `easychen/skills@main` 的 `ask4me/scripts/ask4me.mjs`，
再把上面三处 patch 重新贴一遍即可。patch 点在文件里都标了 `// Fork note:`。

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `ASK4ME_BASE_URL` | ✅ | 你的 Worker 地址 |
| `ASK4ME_API_KEY` | ✅ | 部署时设置的 key，向部署者索取 |
| `ASK4ME_SERVERCHAN_SENDKEY` | — | 仅需临时指定推送渠道时用 |
| `ASK4ME_E2EE_PASSWORD` | — | E2EE 口令，只留在本地 |

更多用法见 `SKILL.md`。

## 许可

派生自 easychen/skills（MIT）。原始版权归 Ask4Me Contributors，见仓库根目录 `LICENSE`。
