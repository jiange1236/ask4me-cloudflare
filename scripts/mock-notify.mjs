// 本地假通知服务，同时扮演 ServerChan 和 PushPlus，用来验证
// 「创建 → 通知 → 挂起 → 提交 → 返回」全链路。真实环境不需要它。
//
//   POST /{key}.send   扮演 ServerChan（表单 title/desp）
//   POST /send         扮演 PushPlus（JSON token/title/content/template/channel）
//
// key/token 里带 fail 即模拟失败，用来测「全失败 → notify.failed」。
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";

const port = Number(process.env.MOCK_PORT ?? 8788);
const logFile = process.env.MOCK_LOG ?? "mock-notify.log";

function shortCode() {
  let out = "";
  for (let i = 0; i < 32; i++) out += "0123456789abcdef"[Math.floor(Math.random() * 16)];
  return out;
}

function record(entry) {
  appendFileSync(logFile, JSON.stringify(entry) + "\n");
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const path = req.url ?? "";
    const base = { at: new Date().toISOString(), method: req.method, url: path };

    const json = (payload) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    };

    // PushPlus
    if (path === "/send" || path.startsWith("/send?")) {
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        record({ ...base, channel: "pushplus", error: "invalid json body" });
        return json({ code: 999, msg: "请求内容不合法", data: null });
      }
      record({
        ...base,
        channel: "pushplus",
        template: parsed.template,
        push_channel: parsed.channel,
        title: parsed.title,
        content: parsed.content,
        token: parsed.token,
      });
      console.log("[mock-notify] pushplus", parsed.title);

      if (String(parsed.token ?? "").includes("fail")) {
        return json({ code: 903, msg: "无效的用户令牌", data: null });
      }
      return json({ code: 200, msg: "请求成功", data: shortCode() });
    }

    // ServerChan
    const form = new URLSearchParams(body);
    record({
      ...base,
      channel: "serverchan",
      title: form.get("title"),
      desp: form.get("desp"),
      tags: form.get("tags"),
    });
    console.log("[mock-notify] serverchan", form.get("title"));

    if (path.includes("fail")) {
      return json({ code: 40001, message: "bad sendkey" });
    }
    return json({ code: 0, message: "", data: { pushid: "mock", readkey: "mock" } });
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[mock-notify] listening on http://127.0.0.1:${port}, log -> ${logFile}`);
  console.log("[mock-notify] ServerChan: POST /{key}.send   PushPlus: POST /send");
});
