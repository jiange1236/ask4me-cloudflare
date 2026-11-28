import { describe, expect, it } from "vitest";
import {
  NotifyConfigError,
  activeChannels,
  buildChannelMessage,
  resolveNotifyTargets,
  sendPushPlus,
  truncateCodePoints,
} from "../src/notify";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function fakeFetch(body: unknown, opts: { status?: number; raw?: string } = {}) {
  const calls: FetchCall[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const text = opts.raw !== undefined ? opts.raw : JSON.stringify(body);
    return new Response(text, { status: opts.status ?? 200 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const PUSHPLUS_OK = { code: 200, msg: "请求成功", data: "3cbc5eab19fe512e80677540fbde332a" };
const ENDPOINT = "https://pp.test";

function sentBody(call: FetchCall): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

describe("sendPushPlus", () => {
  it("code:200 视为已受理，并带回 shortCode", async () => {
    const { impl, calls } = fakeFetch(PUSHPLUS_OK);
    const result = await sendPushPlus("tok123", "标题", "正文", ENDPOINT, impl);

    expect(result.ok).toBe(true);
    expect(result.shortCode).toBe(PUSHPLUS_OK.data);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${ENDPOINT}/send`);
    expect(calls[0].init.method).toBe("POST");
    expect((calls[0].init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/json",
    );
  });

  it("请求体固定 markdown 模板 + wechat 渠道", async () => {
    const { impl, calls } = fakeFetch(PUSHPLUS_OK);
    await sendPushPlus("tok123", "标题", "正文", ENDPOINT, impl);

    expect(sentBody(calls[0])).toMatchObject({
      token: "tok123",
      title: "标题",
      content: "正文",
      template: "markdown",
      channel: "wechat",
    });
  });

  it("code:903 无效令牌给出可操作提示", async () => {
    const { impl } = fakeFetch({ code: 903, msg: "无效的用户令牌", data: null });
    const result = await sendPushPlus("bad", "t", "c", ENDPOINT, impl);

    expect(result.ok).toBe(false);
    expect(result.error).toContain("903");
    expect(result.error).toContain("令牌");
  });

  it("code:900 提示已达调用上限", async () => {
    const { impl } = fakeFetch({ code: 900, msg: "请求次数过多", data: null });
    const result = await sendPushPlus("tok", "t", "c", ENDPOINT, impl);

    expect(result.ok).toBe(false);
    expect(result.error).toContain("900");
    expect(result.error).toContain("请求次数过多");
  });

  it("code:905 提示未实名", async () => {
    const { impl } = fakeFetch({ code: 905, msg: "账号未实名" });
    const result = await sendPushPlus("tok", "t", "c", ENDPOINT, impl);

    expect(result.ok).toBe(false);
    expect(result.error).toContain("实名");
  });

  it("非 JSON 响应", async () => {
    const { impl } = fakeFetch(null, { raw: "<html>502</html>" });
    const result = await sendPushPlus("tok", "t", "c", ENDPOINT, impl);

    expect(result.ok).toBe(false);
    expect(result.error).toContain("non-json");
    expect(result.output).toContain("<html>");
  });

  it("HTTP 非 2xx", async () => {
    const { impl } = fakeFetch(null, { status: 500, raw: "boom" });
    const result = await sendPushPlus("tok", "t", "c", ENDPOINT, impl);

    expect(result.ok).toBe(false);
    expect(result.error).toContain("500");
  });

  it("网络异常会被捕获成错误串", async () => {
    const impl = (async () => {
      throw new Error("connect timeout");
    }) as unknown as typeof fetch;
    const result = await sendPushPlus("tok", "t", "c", ENDPOINT, impl);

    expect(result.ok).toBe(false);
    expect(result.error).toContain("connect timeout");
  });

  it("端点尾部斜杠不影响拼接", async () => {
    const { impl, calls } = fakeFetch(PUSHPLUS_OK);
    await sendPushPlus("tok", "t", "c", `${ENDPOINT}/`, impl);
    expect(calls[0].url).toBe(`${ENDPOINT}/send`);
  });
});

describe("truncateCodePoints", () => {
  it("按码点截断，不会切出半个 emoji", () => {
    const cut = truncateCodePoints("😀".repeat(150), 100);

    expect(Array.from(cut)).toHaveLength(100);
    expect(cut).toBe("😀".repeat(100));
    expect(cut).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it("中文按字计数", () => {
    expect(truncateCodePoints("字".repeat(150), 100)).toBe("字".repeat(100));
  });

  it("未超长时原样返回", () => {
    expect(truncateCodePoints("短标题", 100)).toBe("短标题");
  });

  it("标题 100 字、内容 2 万字上限落到请求体", async () => {
    const { impl, calls } = fakeFetch(PUSHPLUS_OK);
    await sendPushPlus("tok", "😀".repeat(150), "a".repeat(25_000), ENDPOINT, impl);

    const body = sentBody(calls[0]);
    expect(Array.from(String(body.title))).toHaveLength(100);
    expect(String(body.content)).toHaveLength(20_000);
  });
});

describe("渠道解析", () => {
  const cfg = { serverChanSendKey: "env-sc", pushplusToken: "env-pp" };

  it("请求级凭据覆盖环境变量", () => {
    const targets = resolveNotifyTargets(
      {
        title: "",
        body: "",
        mcd: "",
        notify: { serverchan_sendkey: "req-sc", pushplus_token: "req-pp" },
      },
      cfg,
    );
    expect(targets).toEqual({ serverChanSendKey: "req-sc", pushplusToken: "req-pp" });
  });

  it("请求里只给 pushplus 时 serverchan 回落环境变量", () => {
    const targets = resolveNotifyTargets(
      { title: "", body: "", mcd: "", notify: { pushplus_token: "req-pp" } },
      cfg,
    );
    expect(targets).toEqual({ serverChanSendKey: "env-sc", pushplusToken: "req-pp" });
  });

  it("sendkey 是 serverchan_sendkey 的别名", () => {
    const targets = resolveNotifyTargets(
      { title: "", body: "", mcd: "", notify: { sendkey: "alias" } },
      { serverChanSendKey: "", pushplusToken: "" },
    );
    expect(targets.serverChanSendKey).toBe("alias");
  });

  it("两边都没配时没有可用渠道", () => {
    const targets = resolveNotifyTargets(
      { title: "", body: "", mcd: "" },
      { serverChanSendKey: "", pushplusToken: "" },
    );
    expect(activeChannels(targets)).toEqual([]);
  });

  it("apprise_urls 明确拒绝", () => {
    expect(() =>
      resolveNotifyTargets(
        { title: "", body: "", mcd: "", notify: { apprise_urls: ["json://x"] } },
        cfg,
      ),
    ).toThrow(NotifyConfigError);
  });

  it("渠道顺序固定 serverchan → pushplus", () => {
    expect(activeChannels({ serverChanSendKey: "a", pushplusToken: "b" })).toEqual([
      "serverchan",
      "pushplus",
    ]);
    expect(activeChannels({ serverChanSendKey: "a", pushplusToken: "" })).toEqual(["serverchan"]);
    expect(activeChannels({ serverChanSendKey: "", pushplusToken: "b" })).toEqual(["pushplus"]);
  });
});

describe("按渠道拼正文", () => {
  const url = "https://ask.example.com/r/req_x/?k=TOK";
  const actions = ["- [同意](sccallback://ask.example.com/r/req_x/submit?action=ok)"];

  it("ServerChan 带 sccallback 动作链接", () => {
    const msg = buildChannelMessage("serverchan", "t", "正文", url, actions);
    expect(msg.content).toContain("### Actions");
    expect(msg.content).toContain("sccallback://");
    expect(msg.content).toContain(url);
  });

  it("PushPlus 丢掉 sccallback 深链（微信里点不动）", () => {
    const msg = buildChannelMessage("pushplus", "t", "正文", url, actions);
    expect(msg.content).not.toContain("sccallback");
    expect(msg.content).not.toContain("### Actions");
    expect(msg.content).toContain(url);
  });

  it("没有动作链接时两边内容一致", () => {
    const sc = buildChannelMessage("serverchan", "t", "正文", url, []);
    const pp = buildChannelMessage("pushplus", "t", "正文", url, []);
    expect(sc.content).toBe(pp.content);
  });
});
