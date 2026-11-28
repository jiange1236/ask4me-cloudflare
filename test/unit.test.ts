import { describe, expect, it } from "vitest";
import { base32Encode, genId, genToken, isValidRequestId, sha256Hex, timingSafeEqualString } from "../src/ids";
import { parseMcd } from "../src/mcd";
import {
  E2eeError,
  E2EE_NOTIFICATION_BODY,
  E2EE_NOTIFICATION_TITLE,
  e2eeActive,
  isE2eeToken,
  isSecureBaseUrl,
  normalizeE2ee,
  normalizeE2eeConfig,
  notificationBody,
  notificationTitle,
  type E2eeConfig,
} from "../src/e2ee";
import { parseBool } from "../src/types";
import { renderPage } from "../src/page";
import type { PageData } from "../src/types";

/**
 * 沿用上游 e2ee_test.go 的测试向量：
 * password = "correct horse battery staple"
 * salt     = 000102...0f
 * nonce    = 000102...0b
 * AAD      = "ask4me-e2ee-v1"
 * 用它同时验证「服务端只校验不接触明文」和「前端 WebCrypto 能解开」。
 */
const VECTOR_SALT = "AAECAwQFBgcICQoLDA0ODw";
const VECTOR_TOKEN =
  "enc:v1:AAECAwQFBgcICQoLShTpgXdxErUQILyQ_bp44flBr_TuPYPM7mRWF9xPV_CzoL6ODmd3";
const VECTOR_PASSWORD = "correct horse battery staple";
const VECTOR_PLAINTEXT = "Ask4Me E2EE test vector";
const VECTOR_AAD = "ask4me-e2ee-v1";
const DEFAULT_ITERATIONS = 310_000;

const b64url = (v: string) => new Uint8Array(Buffer.from(v, "base64url"));

const enabledCfg: E2eeConfig = {
  enabled: true,
  kdfIterations: DEFAULT_ITERATIONS,
  encryptAnswersDefault: true,
};

describe("ids", () => {
  it("base32 无填充编码与 Go 一致", () => {
    // Go: base32.StdEncoding.WithPadding(NoPadding) on 16 zero bytes
    expect(base32Encode(new Uint8Array(16))).toBe("AAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(base32Encode(new Uint8Array(32))).toBe("A".repeat(52));
  });

  it("genId 是小写 base32 加前缀", () => {
    const id = genId("req_");
    expect(id).toMatch(/^req_[a-z2-7]{26}$/);
    expect(genId("evt_")).toMatch(/^evt_[a-z2-7]{26}$/);
    expect(genId("req_")).not.toBe(genId("req_"));
  });

  it("genToken 是大写 base32 52 位", () => {
    expect(genToken()).toMatch(/^[A-Z2-7]{52}$/);
  });

  it("sha256Hex 输出小写十六进制", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("timingSafeEqualString 只比较等长内容", () => {
    expect(timingSafeEqualString("key", "key")).toBe(true);
    expect(timingSafeEqualString("key", "kex")).toBe(false);
    expect(timingSafeEqualString("key", "keyy")).toBe(false);
    expect(timingSafeEqualString("", "")).toBe(true);
  });

  it("isValidRequestId 与 Go 的字符集一致", () => {
    expect(isValidRequestId("req_abc123")).toBe(true);
    expect(isValidRequestId("req_")).toBe(true);
    expect(isValidRequestId("")).toBe(false);
    expect(isValidRequestId("REQ_abc")).toBe(false);
    expect(isValidRequestId("req_ABC")).toBe(false);
    expect(isValidRequestId("req_a-b")).toBe(false);
    expect(isValidRequestId("req_" + "a".repeat(200))).toBe(false);
    expect(isValidRequestId("  req_abc  ")).toBe(true);
  });
});

describe("parseBool", () => {
  it("接受 Go 的同一组真值", () => {
    for (const v of ["1", "t", "true", "TRUE", "y", "yes", "on", " true "]) {
      expect(parseBool(v)).toBe(true);
    }
    for (const v of ["", "0", "f", "false", "n", "no", "off", "maybe", null, undefined]) {
      expect(parseBool(v)).toBe(false);
    }
  });
});

describe("parseMcd", () => {
  it("解析 buttons 区块", () => {
    const spec = parseMcd(":::buttons\n- [同意](ok)\n- [拒绝](no)\n:::");
    expect(spec.buttons).toEqual([
      { label: "同意", value: "ok" },
      { label: "拒绝", value: "no" },
    ]);
    expect(spec.input).toBeNull();
  });

  it("跳过空 label 或空 value", () => {
    const spec = parseMcd(":::buttons\n- [](ok)\n- [x]()\n- [好坏](yes)\n:::");
    expect(spec.buttons).toEqual([{ label: "好坏", value: "yes" }]);
  });

  it("空 body 时按钮为空", () => {
    expect(parseMcd("").buttons).toEqual([]);
    expect(parseMcd("just text").buttons).toEqual([]);
  });

  it("解析 input 的属性", () => {
    const spec = parseMcd(':::input name="msg" label="你的回答" submit="发送"');
    expect(spec.input).toEqual({ name: "msg", label: "你的回答", submit: "发送" });
  });

  it("input 缺省值", () => {
    expect(parseMcd(":::input").input).toEqual({ name: "text", label: "Text", submit: "Send" });
  });

  it("忽略空的属性值", () => {
    expect(parseMcd(':::input label="" name="x"').input).toEqual({
      name: "x",
      label: "Text",
      submit: "Send",
    });
  });
});

describe("e2ee 校验", () => {
  it("测试向量能被前端算法解开（服务端不接触明文）", async () => {
    const salt = b64url(VECTOR_SALT);
    expect(salt.length).toBe(16);

    const raw = b64url(VECTOR_TOKEN.slice("enc:v1:".length));
    expect(raw.length).toBeGreaterThanOrEqual(28);

    const baseKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(VECTOR_PASSWORD),
      "PBKDF2",
      false,
      ["deriveKey"],
    );
    const aesKey = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations: DEFAULT_ITERATIONS, hash: "SHA-256" },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: raw.subarray(0, 12),
        additionalData: new TextEncoder().encode(VECTOR_AAD),
      },
      aesKey,
      raw.subarray(12),
    );
    expect(new TextDecoder().decode(plaintext)).toBe(VECTOR_PLAINTEXT);
  });

  it("isE2eeToken 只认 enc:v1 且长度足够的 token", () => {
    expect(isE2eeToken(VECTOR_TOKEN)).toBe(true);
    for (const v of ["", "plain", "enc:v1:", "enc:v1:abc", "enc:v1:!!!!!!!!"]) {
      expect(isE2eeToken(v)).toBe(false);
    }
  });

  it("normalizeE2ee 填充缺省值", () => {
    const ar = { title: "", body: VECTOR_TOKEN, mcd: "", e2ee: { enabled: true, salt: VECTOR_SALT } };
    const spec = normalizeE2ee(enabledCfg, ar);
    expect(spec?.iterations).toBe(DEFAULT_ITERATIONS);
    expect(spec?.answers).toBe(true);
    expect(e2eeActive(enabledCfg, { ...ar, e2ee: spec })).toBe(true);
  });

  it("缺 salt 报错", () => {
    expect(() =>
      normalizeE2ee(enabledCfg, { title: "", body: VECTOR_TOKEN, mcd: "", e2ee: { enabled: true } }),
    ).toThrow(/e2ee.salt is required/);
  });

  it("salt 长度不对报错", () => {
    expect(() =>
      normalizeE2ee(enabledCfg, {
        title: "",
        body: VECTOR_TOKEN,
        mcd: "",
        e2ee: { enabled: true, salt: "AAAA" },
      }),
    ).toThrow(/16 bytes/);
  });

  it("body 不是 enc:v1 token 报错", () => {
    expect(() =>
      normalizeE2ee(enabledCfg, {
        title: "",
        body: "plaintext",
        mcd: "",
        e2ee: { enabled: true, salt: VECTOR_SALT },
      }),
    ).toThrow(/enc:v1 token/);
  });

  it("iterations 越界报错", () => {
    expect(() =>
      normalizeE2ee(enabledCfg, {
        title: "",
        body: VECTOR_TOKEN,
        mcd: "",
        e2ee: { enabled: true, salt: VECTOR_SALT, iterations: 10 },
      }),
    ).toThrow(/iterations must be between/);
  });

  it("服务端关闭时显式要求加密要报错，但明文请求照常放行", () => {
    const off: E2eeConfig = { enabled: false, kdfIterations: DEFAULT_ITERATIONS, encryptAnswersDefault: true };
    expect(() =>
      normalizeE2ee(off, {
        title: "",
        body: VECTOR_TOKEN,
        mcd: "",
        e2ee: { enabled: true, salt: VECTOR_SALT },
      }),
    ).toThrow(E2eeError);

    const plain = { title: "", body: "plaintext", mcd: "" };
    expect(normalizeE2ee(off, plain)).toBeNull();
    expect(e2eeActive(off, plain)).toBe(false);
  });

  it("KDF 迭代次数缺省与越界", () => {
    const cfg = normalizeE2eeConfig({ enabled: true, kdfIterations: 0, encryptAnswersDefault: true });
    expect(cfg.kdfIterations).toBe(DEFAULT_ITERATIONS);
    expect(() =>
      normalizeE2eeConfig({ enabled: true, kdfIterations: 10, encryptAnswersDefault: true }),
    ).toThrow(E2eeError);
    expect(() =>
      normalizeE2eeConfig({ enabled: true, kdfIterations: 9_999_999, encryptAnswersDefault: true }),
    ).toThrow(E2eeError);
  });

  it("加密请求的通知文案被替换", () => {
    const ar = { title: VECTOR_TOKEN, body: VECTOR_TOKEN, mcd: "", e2ee: { enabled: true, salt: VECTOR_SALT } };
    expect(notificationTitle(enabledCfg, ar)).toBe(E2EE_NOTIFICATION_TITLE);
    expect(notificationBody(enabledCfg, ar)).toBe(E2EE_NOTIFICATION_BODY);

    const plainTitle = { ...ar, title: "Approval" };
    expect(notificationTitle(enabledCfg, plainTitle)).toBe("Approval");
  });

  it("isSecureBaseUrl 只放行 https 与本地 http", () => {
    expect(isSecureBaseUrl("https://ask.example.com")).toBe(true);
    expect(isSecureBaseUrl("http://localhost:8787")).toBe(true);
    expect(isSecureBaseUrl("http://127.0.0.1:8787")).toBe(true);
    expect(isSecureBaseUrl("http://[::1]:8787")).toBe(true);
    expect(isSecureBaseUrl("http://ask.example.com")).toBe(false);
    expect(isSecureBaseUrl("ftp://x")).toBe(false);
    expect(isSecureBaseUrl("not a url")).toBe(false);
  });
});

describe("交互页渲染", () => {
  const base: PageData = {
    title: "标题",
    body: "正文",
    buttons: [],
    input: null,
    done: false,
    token: "TOKEN123",
    requestId: "req_x",
    jsonForms: false,
    e2ee: false,
    e2eeSalt: "",
    e2eeIterations: 0,
    e2eeAnswers: false,
  };

  it("普通页面渲染标题与正文", () => {
    const html = renderPage(base);
    expect(html).toContain("<title>标题</title>");
    expect(html).toContain('<pre id="body">正文</pre>');
    expect(html).not.toContain('<div id="e2ee-unlock">');
    expect(html).not.toContain("jsonforms.bundle.js");
    expect(html).not.toContain("e2ee.bundle.js");
  });

  it("HTML 转义：标题里的标签不能逃逸", () => {
    const html = renderPage({ ...base, title: '<script>alert(1)</script>' });
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)");
  });

  it("按钮渲染成独立表单并转义属性", () => {
    const html = renderPage({
      ...base,
      buttons: [{ label: '同意 "引号"', value: "ok'quote" }],
    });
    expect(html).toContain('action="./submit?k=TOKEN123"');
    expect(html).toContain('name="action" value="ok&#39;quote"');
    expect(html).toContain("&#34;引号&#34;");
  });

  it("token 进 query 前做 URL 编码", () => {
    const html = renderPage({ ...base, token: "A B&C" });
    expect(html).toContain("k=A%20B%26C");
  });

  it("文本输入表单", () => {
    const html = renderPage({
      ...base,
      input: { name: "text", label: "你的回答", submit: "发送" },
    });
    expect(html).toContain("<label>你的回答</label>");
    expect(html).toContain(">发送<");
    expect(html).toContain('class="submit-form"');
  });

  it("已提交时显示结果且不再给表单", () => {
    const html = renderPage({ ...base, done: true });
    expect(html).toContain("Submitted.");
    expect(html).not.toContain('name="action"');
  });

  it("E2EE 页面：先锁住内容并加载解密 bundle", () => {
    const html = renderPage({
      ...base,
      e2ee: true,
      e2eeSalt: VECTOR_SALT,
      e2eeIterations: 310000,
      e2eeAnswers: true,
      body: VECTOR_TOKEN,
    });
    expect(html).toContain('id="e2ee-unlock"');
    expect(html).toContain('<div id="secure" style="display:none">');
    expect(html).toContain("此消息已加密");
    expect(html).toContain('src="/static/e2ee.bundle.js"');
    expect(html).toContain("var E2EE = true");
    expect(html).toContain("var E2EE_ANSWERS = true");
    expect(html).toContain(`var E2EE_SALT = "${VECTOR_SALT}"`);
    expect(html).toContain("var E2EE_ITERATIONS = 310000");
  });

  it("E2EE salt 里的危险字符会被转义，不会打断内联脚本", () => {
    const html = renderPage({ ...base, e2ee: true, e2eeSalt: '</script><img>' });
    expect(html).not.toContain("</script><img>");
    expect(html).toContain("\u003c");
  });

  it("JSONForms 页面走 app 容器并带隐藏 payload 域", () => {
    const html = renderPage({ ...base, jsonForms: true });
    expect(html).toContain('<div id="app">Loading...</div>');
    expect(html).toContain('src="/static/jsonforms.bundle.js"');
    expect(html).toContain('name="payload_json"');
    expect(html).toContain('id="submitForm"');
    expect(html).not.toContain('name="action"');
  });
});
