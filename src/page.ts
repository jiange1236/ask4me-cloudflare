import type { PageData } from "./types";

/**
 * 逐行移植 Go 的 pageTpl（html/template）。所有插值都经过显式转义：
 *   - 文本/属性上下文 → esc()
 *   - 内联 <script> 里的字符串字面量 → jsStr()
 *   - URL query → encodeURIComponent()
 */

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&#34;";
      default:
        return "&#39;";
    }
  });
}

/** 用于 <script> 内部的字符串字面量：JSON 转义 + 断掉 </script> 逃逸。 */
function jsStr(value: string): string {
  return JSON.stringify(value).slice(1, -1).replace(/</g, "\\u003c");
}

const STYLE = `
    body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:32px auto;padding:0 16px;}
    pre{white-space:pre-wrap;word-break:break-word;background:#f6f8fa;padding:12px;border-radius:8px;}
    .row{margin-top:16px;}
    button{padding:10px 14px;border-radius:10px;border:1px solid #d0d7de;background:#fff;cursor:pointer;margin:6px 6px 0 0;}
    button:hover{background:#f6f8fa;}
    input[type="text"]{width:100%;padding:10px;border:1px solid #d0d7de;border-radius:10px;}
    #app label{display:block;margin:12px 0 6px;font-weight:600;}
    #app input,#app select,#app textarea{width:100%;padding:10px;border:1px solid #d0d7de;border-radius:10px;box-sizing:border-box;}
    #app input[type="checkbox"],#app input[type="radio"]{width:auto;padding:0;border-radius:0;}
    .ok{padding:12px;border:1px solid #2da44e;border-radius:10px;background:#dafbe1;}
    .err{padding:12px;border:1px solid #d1242f;border-radius:10px;background:#ffebe9;color:#24292f;}
    #e2ee-unlock{margin-top:16px;padding:14px;border:1px solid #d0d7de;border-radius:10px;background:#f6f8fa;}
    #e2ee-unlock input[type="password"]{width:100%;padding:10px;border:1px solid #d0d7de;border-radius:10px;box-sizing:border-box;}
    #e2ee-unlock .row{margin-top:10px;}
  `;

export function renderPage(data: PageData): string {
  const token = encodeURIComponent(data.token);
  const out: string[] = [];

  out.push(`<!doctype html>
<html>
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>${esc(data.title)}</title>
  <style>${STYLE}</style>
</head>
<body>`);

  if (data.e2ee) {
    out.push(`  <div id="e2ee-unlock">
    <p style="margin-top:0">此消息已加密，请输入口令查看。</p>
    <div id="e2ee-err" class="err" style="display:none"></div>
    <input id="e2ee-password" type="password" autocomplete="off" placeholder="口令"/>
    <div class="row">
      <button id="e2ee-unlock-btn" type="button">解密</button>
    </div>
  </div>`);
  }

  if (data.e2ee && data.done) {
    out.push(`  <div class="ok" style="margin-top:16px">Submitted.</div>`);
  }

  out.push(
    `  <div id="secure" ${data.e2ee ? 'style="display:none"' : ""}>
    <h1>${esc(data.title)}</h1>
    <pre id="body">${esc(data.body)}</pre>`,
  );

  if (data.done) {
    if (!data.e2ee) out.push(`      <div class="ok">Submitted.</div>`);
    if (data.jsonForms) {
      out.push(`      <div class="row">
        <button type="button" onclick="window.close()">关闭窗口</button>
      </div>`);
    }
  } else if (data.jsonForms) {
    out.push(`        <div class="row">
          <div id="app">Loading...</div>
          <div id="err" class="row" style="display:none"></div>
          <noscript>
            <div class="err">JavaScript is required to render this form.</div>
          </noscript>
          <form id="submitForm" method="post" action="./submit?k=${token}">
            <input type="hidden" name="payload_json" id="payload_json" value=""/>
            <button id="submitBtn" type="submit">Submit</button>
          </form>
        </div>`);
  } else {
    if (data.buttons.length > 0) {
      out.push(`          <div class="row">`);
      for (const button of data.buttons) {
        out.push(`              <form method="post" style="display:inline" action="./submit?k=${token}">
                <input type="hidden" name="action" value="${esc(button.value)}"/>
                <button type="submit">${esc(button.label)}</button>
              </form>`);
      }
      out.push(`          </div>`);
    }
    if (data.input) {
      out.push(`          <div class="row">
            <form class="submit-form" method="post" action="./submit?k=${token}">
              <label>${esc(data.input.label)}</label>
              <div style="height:8px"></div>
              <input type="text" name="text" value=""/>
              <div style="height:10px"></div>
              <button type="submit">${esc(data.input.submit)}</button>
            </form>
          </div>`);
    }
  }

  out.push(`  </div>`);

  if (data.e2ee) out.push(`  <script src="/static/e2ee.bundle.js"></script>`);
  if (data.jsonForms) out.push(`  <script src="/static/jsonforms.bundle.js"></script>`);

  out.push(`  <script>
    (function () {
      var E2EE = ${data.e2ee ? "true" : "false"};
      var E2EE_ANSWERS = ${data.e2eeAnswers ? "true" : "false"};
      var E2EE_SALT = "${jsStr(data.e2eeSalt)}";
      var E2EE_ITERATIONS = ${data.e2eeIterations};
      var JSON_FORMS = ${data.jsonForms ? "true" : "false"};
      var DONE = ${data.done ? "true" : "false"};
      var SECURE = document.getElementById("secure");
      var UNLOCK = document.getElementById("e2ee-unlock");
      var UNLOCK_ERR = document.getElementById("e2ee-err");
      var cryptoKey = null;

      function showUnlockError(message) {
        if (!UNLOCK_ERR) return;
        UNLOCK_ERR.className = "err";
        UNLOCK_ERR.textContent = message;
        UNLOCK_ERR.style.display = "block";
      }
      function clearUnlockError() {
        if (UNLOCK_ERR) UNLOCK_ERR.style.display = "none";
      }
      function reveal() {
        if (UNLOCK) UNLOCK.style.display = "none";
        if (SECURE) SECURE.style.display = "";
        var h1 = SECURE ? SECURE.querySelector("h1") : null;
        if (h1) document.title = h1.textContent;
      }

      async function decryptTextNodes(root, key) {
        var api = window.Ask4MeE2EE;
        if (!api || !root) return;
        var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
        var nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        for (var i = 0; i < nodes.length; i++) {
          var v = nodes[i].nodeValue;
          if (v && v.indexOf("enc:v1:") >= 0) {
            nodes[i].nodeValue = await api.replaceTokens(v, key);
          }
        }
      }

      function mountJsonForms(key) {
        var api = window.Ask4MeJsonForms;
        if (!api || !api.mount) {
          showUnlockError("Failed to load form renderer.");
          return;
        }
        api.mount({
          specUrl: "./spec?k=${token}",
          appId: "app",
          errId: "err",
          submitBtnId: "submitBtn",
          payloadInputId: "payload_json",
          formId: "submitForm",
          cryptoKey: key || undefined,
          e2eeAnswers: E2EE_ANSWERS,
          onReady: reveal,
          onError: showUnlockError
        });
      }

      async function unlock(password) {
        clearUnlockError();
        var api = window.Ask4MeE2EE;
        if (!api) {
          showUnlockError("Failed to load decryptor.");
          return;
        }
        try {
          cryptoKey = await api.deriveKey(password, E2EE_SALT, E2EE_ITERATIONS);
          await decryptTextNodes(SECURE, cryptoKey);
          if (JSON_FORMS && !DONE) {
            mountJsonForms(cryptoKey);
            return;
          }
          reveal();
        } catch (e) {
          showUnlockError("口令错误或内容已损坏，请重试。");
        }
      }

      if (E2EE) {
        var btn = document.getElementById("e2ee-unlock-btn");
        var pwd = document.getElementById("e2ee-password");
        if (btn) btn.addEventListener("click", function () { unlock(pwd ? pwd.value : ""); });
        if (pwd) pwd.addEventListener("keydown", function (e) {
          if (e.key === "Enter") { e.preventDefault(); unlock(pwd.value); }
        });
      } else if (JSON_FORMS && !DONE) {
        mountJsonForms(null);
      }

      if (E2EE && E2EE_ANSWERS) {
        var forms = document.querySelectorAll("form.submit-form");
        for (var i = 0; i < forms.length; i++) {
          (function (form) {
            form.addEventListener("submit", function (e) {
              var input = form.querySelector('input[name="text"]');
              if (!input) return;
              if (!input.value.trim()) return;
              if (!cryptoKey) {
                e.preventDefault();
                showUnlockError("请先输入口令。");
                return;
              }
              e.preventDefault();
              window.Ask4MeE2EE.encryptString(input.value, cryptoKey).then(function (token) {
                input.value = token;
                form.submit();
              }).catch(function () {
                showUnlockError("加密失败，请重试。");
              });
            });
          })(forms[i]);
        }
      }
    })();
  </script>
</body>
</html>`);

  return out.join("\n");
}
