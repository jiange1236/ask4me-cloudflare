import { loadConfig, type AppConfig, type Env } from "./config";
import {
  E2eeError,
  e2eeActive,
  isSecureBaseUrl,
  normalizeE2ee,
  notificationBody,
  notificationTitle,
} from "./e2ee";
import { genId, genToken, sha256Hex } from "./ids";
import { parseMcd } from "./mcd";
import {
  NotifyConfigError,
  activeChannels,
  buildChannelMessage,
  escapeMarkdownLinkText,
  goQueryEscape,
  makeServerChanActionLink,
  resolveNotifyTargets,
  sanitizeMarkdownLinkTitle,
  sendPushPlus,
  sendServerChan,
} from "./notify";
import { renderPage } from "./page";
import { Store } from "./store";
import {
  isTerminalEventType,
  isTerminalStatus,
  parseBool,
  type AskEvent,
  type AskRequest,
  type ChannelResult,
  type NotifyTargets,
  type PageData,
  type RequestRecord,
} from "./types";

export const HEADER_RID = "x-ask4me-rid";
export const HEADER_ACTION = "x-ask4me-action";
export const HEADER_BASE = "x-ask4me-base";
export const HEADER_RESUME = "x-ask4me-resume";

/**
 * 等待循环里每隔这么久「摸一次存储」。
 *
 * 这不是心跳，是保命机制：DO 的 known issue 里写明，一个事件如果长时间执行且
 * 始终不访问存储，实例可能已经不是当前实例；此时 submit 会被路由到新实例，
 * 老实例的 waiter 永远等不到 resolve —— 客户端既不返回也不报错，纯 hang。
 * 每次醒来读一次 SQL，会把「我已不是当前实例」立刻变成可见异常，转成 503。
 */
const STORAGE_TOUCH_MS = 15_000;

const MAX_BODY_BYTES = 1 << 20;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function plainError(status: number, message: string): Response {
  return new Response(message + "\n", {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function jsonResponse(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body) + "\n", {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

function nowIso(): string {
  // Go 用 time.RFC3339，没有毫秒
  return new Date().toISOString().replace(/\.\d+Z$/, "Z");
}

/** 与 Go 的 normalizeAskRequest 等价；返回规范化后的 expires_in_seconds（0 表示未指定）。 */
function normalizeAskRequest(ar: AskRequest): number {
  ar.title = (ar.title ?? "").trim();
  ar.body = (ar.body ?? "").trim();
  ar.mcd = (ar.mcd ?? "").trim();
  if (ar.title === "") ar.title = "Ask4Me";
  if (ar.body === "") ar.body = "Please respond.";

  const schema = ar.jsonforms?.schema;
  const hasSchema = schema !== undefined && schema !== null;

  if (ar.mcd === "" && !hasSchema) {
    ar.mcd = ":::buttons\n- [OK](ok)\n:::";
  }

  if (hasSchema) {
    if (typeof schema !== "object" || Array.isArray(schema)) {
      throw new HttpError(400, "jsonforms.schema must be an object");
    }
    const jf = ar.jsonforms!;
    jf.submit_label = (jf.submit_label ?? "").trim() || "Submit";
    jf.renderer = (jf.renderer ?? "").trim() || "vanilla";
  }

  const expiresIn = ar.expires_in_seconds ?? 0;
  return expiresIn > 0 ? expiresIn : 0;
}

async function parseAskRequest(request: Request): Promise<AskRequest> {
  if (request.method === "POST") {
    const raw = await request.text();
    const text = raw.length === 0 ? "{}" : raw;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HttpError(400, "bad request");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "bad request");
    }
    return parsed as AskRequest;
  }

  if (request.method === "GET") {
    const q = new URL(request.url).searchParams;
    const expires = Number.parseInt((q.get("expires_in_seconds") ?? "").trim(), 10);
    return {
      title: q.get("title") ?? "",
      body: q.get("body") ?? "",
      mcd: q.get("mcd") ?? "",
      expires_in_seconds: Number.isFinite(expires) ? expires : 0,
      serverchan_action_links: parseBool(q.get("serverchan_action_links")),
    };
  }

  throw new HttpError(405, "method not allowed");
}

interface Parked {
  promise: Promise<void>;
  cancel: () => void;
}

export class RequestRoom implements DurableObject {
  private readonly cfg: AppConfig;
  private readonly store: Store;

  /**
   * 挂起中的等待者。只是「加速器」——真相源永远是 SQLite。
   * 注意：await 一个非存储的 Promise 会打开 input gate，submit 才能插进来。
   * 千万不要把它包进 blockConcurrencyWhile（那样 submit 永远进不来，
   * 而且超过 30s 整个 DO 会被 reset）。
   */
  private readonly parked = new Set<() => void>();

  /**
   * 在跑的后台任务数（目前只有通知）。
   *
   * 实测：handler 返回、只剩 SSE 流和一个游离的异步任务时，DO 的事件循环只有在
   * 「定时器到点」或「新的外部事件」时才前进，通知 fetch 的回包不会主动唤醒它。
   * 结果就是 notify.sent / notify.failed 要憋到下一次 park 超时才落库 —— 而
   * notify.failed 是终态事件，客户端会白等一个心跳周期。
   * 所以后台任务在飞的时候把 SSE 的唤醒间隔压到 1s。
   */
  private backgroundTasks = 0;

  constructor(
    private readonly state: DurableObjectState,
    env: Env,
  ) {
    this.cfg = loadConfig(env);
    this.store = Store.create(state.storage.sql);
  }

  // ── 路由 ────────────────────────────────────────────────────────────────

  async fetch(request: Request): Promise<Response> {
    const action = request.headers.get(HEADER_ACTION) ?? "";
    const rid = (request.headers.get(HEADER_RID) ?? "").trim();
    const base = (request.headers.get(HEADER_BASE) ?? "").trim() || new URL(request.url).origin;

    if (rid === "") return plainError(400, "missing request id");

    try {
      switch (action) {
        case "ask":
          return await this.handleAsk(request, rid, base);
        case "page":
          return await this.handlePage(request, rid);
        case "spec":
          return await this.handleSpec(request, rid);
        case "submit":
          return await this.handleSubmit(request, rid);
        default:
          return plainError(404, "not found");
      }
    } catch (err) {
      // 存储访问异常 = 极可能已不是当前实例，明确报错让客户端重试，不要静默挂死
      console.error("room handler failed", { rid, action, error: String(err) });
      return new Response("service temporarily unavailable\n", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "1" },
      });
    }
  }

  /** 过期闹钟 / 保留期清理闹钟（一个 DO 同一时刻只能有一个闹钟，靠时间判断阶段）。 */
  async alarm(): Promise<void> {
    const rid = this.anyRequestId();
    if (rid === "") {
      await this.state.storage.deleteAlarm();
      return;
    }

    let row = this.store.getStatus(rid);
    if (!row) {
      await this.state.storage.deleteAlarm();
      return;
    }

    if (!isTerminalStatus(row.status)) {
      this.expire(rid);
      row = this.store.getStatus(rid) ?? row;
    }

    if (!isTerminalStatus(row.status)) {
      // 没被置成终态（比如刚好有人答了），不需要清理计划
      await this.state.storage.deleteAlarm();
      return;
    }

    if (this.cfg.retentionMs <= 0) {
      await this.state.storage.deleteAlarm();
      return;
    }

    // 同一个闹钟槽位要兼顾「到期」和「清理」两件事：终态后按 updated_at 算清理时间，
    // 没到就重新排一次。否则等待循环自己判定过期时，紧随其后的到期闹钟会立刻把数据删掉。
    const cleanupAt = row.updated_at * 1000 + this.cfg.retentionMs;
    if (Date.now() < cleanupAt) {
      await this.state.storage.setAlarm(cleanupAt);
      return;
    }

    this.state.storage.transactionSync(() => this.store.deleteRequestRows(rid));
    await this.state.storage.deleteAlarm();
  }

  // ── /v1/ask ─────────────────────────────────────────────────────────────

  private async handleAsk(request: Request, rid: string, base: string): Promise<Response> {
    const url = new URL(request.url);
    const resume = request.headers.get(HEADER_RESUME) === "1";
    const lastEventId = (url.searchParams.get("last_event_id") ?? "").trim();
    const stream = parseBool(url.searchParams.get("stream"));

    if (!resume) {
      return this.createFlow(request, rid, base, stream, lastEventId);
    }

    const row = this.store.getRequest(rid);
    if (!row) {
      // 客户端带着 request_id 重试，但这个 id 从没落库过 → 重新创建
      return this.createFlow(request, rid, base, stream, lastEventId);
    }

    if (isTerminalStatus(row.status)) {
      if (stream) return this.sseResponse(rid, lastEventId, row.expires_at, true);
      const ev = this.store.latestTerminalEvent(rid);
      if (!ev) return plainError(404, "not found");
      return this.terminalJson(rid, ev);
    }

    if (stream) return this.sseResponse(rid, lastEventId, row.expires_at);
    return this.jsonWait(rid, row.expires_at);
  }

  private async createFlow(
    request: Request,
    rid: string,
    base: string,
    stream: boolean,
    lastEventId: string,
  ): Promise<Response> {
    let ar: AskRequest;
    try {
      ar = await parseAskRequest(request);
    } catch (err) {
      if (err instanceof HttpError) return plainError(err.status, err.message);
      return plainError(400, "bad request");
    }

    try {
      ar.e2ee = normalizeE2ee(this.cfg.e2ee, ar);
    } catch (err) {
      if (err instanceof E2eeError) return plainError(400, err.message);
      throw err;
    }

    if (ar.e2ee?.enabled === true && !isSecureBaseUrl(base)) {
      return plainError(400, "e2ee requires an https base_url (localhost is allowed for development)");
    }

    let targets: NotifyTargets;
    try {
      targets = resolveNotifyTargets(ar, {
        serverChanSendKey: this.cfg.serverChanSendKey,
        pushplusToken: this.cfg.pushplusToken,
      });
    } catch (err) {
      if (err instanceof NotifyConfigError) return plainError(400, err.message);
      throw err;
    }

    let expiresIn: number;
    try {
      expiresIn = normalizeAskRequest(ar);
    } catch (err) {
      if (err instanceof HttpError) return plainError(err.status, err.message);
      throw err;
    }

    if (expiresIn <= 0) expiresIn = this.cfg.defaultExpiresInSeconds;
    if (this.cfg.maxExpiresInSeconds > 0 && expiresIn > this.cfg.maxExpiresInSeconds) {
      expiresIn = this.cfg.maxExpiresInSeconds;
    }

    const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
    const tokenPlain = genToken();
    const interactionUrl = `${base}/r/${rid}/?k=${goQueryEscape(tokenPlain)}`;
    const e2eeOn = e2eeActive(this.cfg.e2ee, ar);

    const schema = ar.jsonforms?.schema;
    const hasSchema = schema !== undefined && schema !== null;
    const str = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

    // 先算 hash（唯一的异步步骤），再把请求 / token / 首事件一次性原子写入
    const tokenHash = await sha256Hex(tokenPlain);

    const evData: Record<string, unknown> = {
      interaction_url: interactionUrl,
      expires_at: new Date(expiresAt * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    };
    if (e2eeOn) {
      evData.e2ee = {
        enabled: true,
        salt: ar.e2ee?.salt ?? "",
        iterations: ar.e2ee?.iterations ?? 0,
        answers: ar.e2ee?.answers ?? false,
      };
    }

    this.state.storage.transactionSync(() => {
      this.store.createRequest({
        requestId: rid,
        title: ar.title,
        body: ar.body,
        mcd: ar.mcd,
        status: "created",
        expiresAt,
        jsonformsSchema: hasSchema ? str(schema) : null,
        jsonformsUiSchema: hasSchema ? str(ar.jsonforms?.uischema) : null,
        jsonformsData: hasSchema ? str(ar.jsonforms?.data) : null,
        jsonformsSubmitLabel: hasSchema ? (ar.jsonforms?.submit_label ?? null) : null,
        jsonformsRenderer: hasSchema ? (ar.jsonforms?.renderer ?? null) : null,
        e2eeEnabled: e2eeOn,
        e2eeSalt: e2eeOn ? (ar.e2ee?.salt ?? null) : null,
        e2eeIterations: e2eeOn ? (ar.e2ee?.iterations ?? 0) : 0,
        e2eeAnswers: e2eeOn ? (ar.e2ee?.answers ?? false) : false,
      });
      this.store.insertToken(rid, tokenHash, expiresAt);
      this.appendEvent(rid, "request.created", evData);
    });

    await this.state.storage.setAlarm(expiresAt * 1000);

    // 通知走后台：全失败会写 notify.failed 终态事件并唤醒等待方
    this.trackBackground(
      this.sendNotification(rid, ar, interactionUrl, targets).catch((err) => {
        console.error("notification failed", { rid, error: String(err) });
      }),
    );

    if (stream) return this.sseResponse(rid, lastEventId, expiresAt);
    return this.jsonWait(rid, expiresAt);
  }

  /**
   * 构造 sccallback:// 动作链接。只有 ServerChan 的客户端认这个 scheme，
   * PushPlus 走微信时带上去只会变成点不动的链接，所以不参与拼装。
   */
  private buildActionLinks(
    ar: AskRequest,
    interactionUrl: string,
    encrypted: boolean,
  ): string[] {
    if (!ar.serverchan_action_links || encrypted) return [];

    const schema = ar.jsonforms?.schema;
    const hasSchema = schema !== undefined && schema !== null;
    if (hasSchema) return [];

    const spec = parseMcd(ar.mcd);
    if (spec.buttons.length === 0) return [];

    const links: string[] = [];
    for (const button of spec.buttons) {
      const link = makeServerChanActionLink(interactionUrl, button.value);
      if (link === null) return []; // 任意一个按钮拼不出深链就整体放弃，保持与上游一致
      links.push(
        `- [${escapeMarkdownLinkText(button.label)}](${link} "${sanitizeMarkdownLinkTitle(
          button.label,
        )}")`,
      );
    }
    return links;
  }

  /**
   * 向所有已配置渠道广播，任一成功即视为「已通知」。
   * PushPlus 的 code:200 只代表已受理，所以 notify.sent 的语义就是「至少一个渠道已受理」。
   */
  private async sendNotification(
    rid: string,
    ar: AskRequest,
    interactionUrl: string,
    targets: NotifyTargets,
  ): Promise<void> {
    const channels = activeChannels(targets);

    if (channels.length === 0) {
      this.appendTerminalEvent(rid, "notify.failed", { error: "no notify channel configured" });
      this.store.updateStatus(rid, "notify_failed");
      await this.scheduleRetention(rid);
      return;
    }

    const title = notificationTitle(this.cfg.e2ee, ar);
    const body = notificationBody(this.cfg.e2ee, ar);
    const actionLinks = this.buildActionLinks(ar, interactionUrl, e2eeActive(this.cfg.e2ee, ar));

    const settled = await Promise.allSettled(
      channels.map(async (channel): Promise<ChannelResult> => {
        const msg = buildChannelMessage(channel, title, body, interactionUrl, actionLinks);
        if (channel === "pushplus") {
          const result = await sendPushPlus(
            targets.pushplusToken,
            msg.title,
            msg.content,
            this.cfg.pushplusEndpoint,
          );
          return {
            channel,
            ok: result.ok,
            short_code: result.shortCode,
            error: result.error,
            output: result.output,
          };
        }
        const result = await sendServerChan(
          targets.serverChanSendKey,
          msg.title,
          msg.content,
          this.cfg.serverChanEndpoint,
        );
        return { channel, ok: result.ok, error: result.error, output: result.output };
      }),
    );

    const results: ChannelResult[] = settled.map((outcome, index) =>
      outcome.status === "fulfilled"
        ? outcome.value
        : { channel: channels[index], ok: false, error: String(outcome.reason) },
    );

    const succeeded = results.filter((r) => r.ok);
    if (succeeded.length > 0) {
      this.appendEventUnlessTerminal(rid, "notify.sent", {
        channel: succeeded[0].channel,
        results,
      });
      const row = this.store.getStatus(rid);
      if (row && !isTerminalStatus(row.status)) {
        this.store.updateStatus(rid, "delivered");
      }
      return;
    }

    // 各渠道的错误串本身已经带渠道名（如 "pushplus code 903: ..."），避免重复前缀
    const summary = results
      .map((r) => {
        const detail = r.error ?? "send failed";
        return detail.startsWith(r.channel) ? detail : `${r.channel} ${detail}`;
      })
      .join("; ");

    this.appendTerminalEvent(rid, "notify.failed", {
      channel: results.length === 1 ? results[0].channel : "multiple",
      error: summary,
      results,
    });
    this.store.updateStatus(rid, "notify_failed");
    await this.scheduleRetention(rid);
  }

  // ── 等待 ────────────────────────────────────────────────────────────────

  private async jsonWait(rid: string, expiresAt: number): Promise<Response> {
    const ev = await this.waitForTerminal(rid, expiresAt);
    if (ev === null) {
      const last = this.store.getStatus(rid);
      return jsonResponse(
        {
          request_id: rid,
          pending: true,
          last_event_type: "pending",
          last_event_id: null,
          retry_after_ms: 1000,
          expires_at: last?.expires_at ?? expiresAt,
        },
        202,
        { "X-Ask4Me-Request-Id": rid },
      );
    }
    return this.terminalJson(rid, ev);
  }

  private terminalJson(rid: string, ev: AskEvent): Response {
    return jsonResponse(
      {
        request_id: rid,
        last_event_type: ev.type,
        last_event_id: ev.id,
        data: ev.data,
      },
      200,
      { "X-Ask4Me-Request-Id": rid },
    );
  }

  /**
   * 等到终态事件。返回 null 表示等待预算用完（只有显式配置
   * ASK4ME_MAX_WAIT_SECONDS 才会发生，默认会一直等到过期）。
   */
  private async waitForTerminal(rid: string, expiresAt: number): Promise<AskEvent | null> {
    const expiresAtMs = expiresAt * 1000;
    const now = Date.now();
    const remaining = Math.max(0, expiresAtMs - now);
    const budget =
      this.cfg.maxWaitSeconds > 0 ? Math.min(this.cfg.maxWaitSeconds * 1000, remaining) : remaining;
    const deadline = now + budget;

    for (;;) {
      const current = Date.now();

      // 注册在读取之前：事件就算在两次读取之间到达，也会立刻唤醒，不会白等一个周期
      if (current >= expiresAtMs) {
        this.expire(rid);
        return this.store.latestTerminalEvent(rid);
      }
      if (current >= deadline) {
        return null;
      }

      const park = this.park(
        Math.min(STORAGE_TOUCH_MS, expiresAtMs - current, Math.max(1, deadline - current)),
      );

      // 这一行同时是「真相源读数」和「storage touch」
      const ev = this.store.latestTerminalEvent(rid);
      if (ev) {
        park.cancel();
        return ev;
      }

      await park.promise;
    }
  }

  private park(timeoutMs: number): Parked {
    let settle: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const done = () => {
      clearTimeout(timer);
      this.parked.delete(done);
      settle();
    };
    const timer = setTimeout(done, timeoutMs);
    this.parked.add(done);
    return { promise, cancel: done };
  }

  private trackBackground(task: Promise<unknown>): void {
    this.backgroundTasks += 1;
    void task.finally(() => {
      this.backgroundTasks = Math.max(0, this.backgroundTasks - 1);
      this.signal();
    });
  }

  /** 唤醒所有挂起者；它们醒来后自己回查数据库，不依赖这里传值。 */
  private signal(): void {    if (this.parked.size === 0) return;
    const all = [...this.parked];
    this.parked.clear();
    for (const fn of all) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }

  // ── SSE ─────────────────────────────────────────────────────────────────

  /**
   * @param closeAfterReplay 请求已是终态时置 true：回放完增量事件就直接 [DONE]，
   *   否则客户端重连到一个「已经结束」的请求会一直挂着（上游也是这么处理的）。
   */
  private sseResponse(
    rid: string,
    lastEventId: string,
    expiresAt: number,
    closeAfterReplay = false,
  ): Response {
    const encoder = new TextEncoder();
    const heartbeatMs = Math.max(1, this.cfg.sseHeartbeatIntervalSeconds) * 1000;
    const connCapMs =
      this.cfg.sseMaxConnectionSeconds > 0 ? this.cfg.sseMaxConnectionSeconds * 1000 : 0;
    const expiresAtMs = expiresAt * 1000;

    const frameText = (ev: AskEvent): string =>
      `data: ${JSON.stringify({ ...ev, time: nowIso() })}\n\n`;
    const heartbeatEvent = (): AskEvent => ({
      id: "",
      type: "heartbeat",
      time: nowIso(),
      request_id: rid,
      data: {},
    });

    /**
     * 用 enqueue 推送，而不是 TransformStream 的 writer.write。
     * writer.write 受背压控制：客户端的流读得慢或暂时不读时它会一直挂住，
     * 终态事件就发不出去（实测会一直停在上一条非终态事件上）。enqueue 不阻塞。
     */
    const pump = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
      const write = (text: string) => controller.enqueue(encoder.encode(text));
      let last = lastEventId;
      const startedAt = Date.now();
      let lastWrite = startedAt;

      try {
        for (;;) {
          const now = Date.now();

          const events = this.store.listEvents(rid, last);
          if (events.length > 0) {
            const ev = events[0];
            last = ev.id;
            write(frameText(ev));
            lastWrite = Date.now();
            if (isTerminalEventType(ev.type)) {
              write("data: [DONE]\n\n");
              break;
            }
            continue;
          }

          // 增量已回放完，且请求本来就是终态 → 直接收尾
          if (closeAfterReplay) {
            write("data: [DONE]\n\n");
            break;
          }

          if (now >= expiresAtMs) {
            this.expire(rid);
            continue;
          }

          // 连接寿命到顶：正常关闭，SDK 会带 last_event_id 自动重连。
          // 孤儿实例的暴露窗口因此从「一整个等待时长」缩到「一个连接周期」。
          if (connCapMs > 0 && now - startedAt >= connCapMs) break;

          if (now - lastWrite >= heartbeatMs) {
            write(frameText(heartbeatEvent()));
            lastWrite = Date.now();
            continue;
          }

          const waitMs = Math.max(
            1,
            Math.min(
              heartbeatMs - (now - lastWrite),
              // 有后台任务在飞时不能睡太久，否则它的回包要等下一次唤醒才被处理
              this.backgroundTasks > 0 ? 1000 : Number.MAX_SAFE_INTEGER,
              connCapMs > 0 ? connCapMs - (now - startedAt) : Number.MAX_SAFE_INTEGER,
              expiresAtMs - now,
            ),
          );
          await this.park(waitMs).promise;
        }
      } catch {
        // 客户端断开 / 流被取消，收摊
      } finally {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        void pump(controller);
      },
      cancel: () => {
        // 客户端断开：让 pump 在下一次 enqueue 时自然失败退出
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        // 不要设 Connection / X-Accel-Buffering —— 边缘会剥掉或覆盖
        "Cache-Control": "no-cache, no-transform",
        "X-Ask4Me-Request-Id": rid,
      },
    });
  }

  // ── /r/{id}/ ────────────────────────────────────────────────────────────

  private async handlePage(request: Request, rid: string): Promise<Response> {
    if (request.method !== "GET") return plainError(405, "method not allowed");
    const auth = await this.authorizeUser(request, rid);
    if ("error" in auth) return auth.error;
    const { tokenPlain, row } = auth;

    if (Math.floor(Date.now() / 1000) > row.expires_at) return plainError(410, "expired");

    const useJsonForms = !!(row.jsonforms_schema_json && row.jsonforms_schema_json.trim() !== "");
    const spec = useJsonForms ? { buttons: [], input: null } : parseMcd(row.mcd);
    const done = row.status === "submitted" || row.status === "expired";

    if (!done) {
      this.appendEvent(rid, "user.page_loaded", {});
    }

    const data: PageData = {
      title: row.title,
      body: row.body,
      buttons: spec.buttons,
      input: spec.input,
      done,
      token: tokenPlain,
      requestId: rid,
      jsonForms: useJsonForms,
      e2ee: row.e2ee_enabled !== 0,
      e2eeSalt: row.e2ee_salt ?? "",
      e2eeIterations: row.e2ee_iterations,
      e2eeAnswers: row.e2ee_answers !== 0,
    };

    return new Response(renderPage(data), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  private async handleSpec(request: Request, rid: string): Promise<Response> {
    if (request.method !== "GET") return plainError(405, "method not allowed");
    const auth = await this.authorizeUser(request, rid);
    if ("error" in auth) return auth.error;
    const { row } = auth;

    if (Math.floor(Date.now() / 1000) > row.expires_at) return plainError(410, "expired");

    const schema = row.jsonforms_schema_json;
    if (!schema || schema.trim() === "") return plainError(404, "not found");

    const body: Record<string, unknown> = { schema: JSON.parse(schema) };
    if (row.jsonforms_uischema_json && row.jsonforms_uischema_json.trim() !== "") {
      body.uischema = JSON.parse(row.jsonforms_uischema_json);
    }
    if (row.jsonforms_data_json && row.jsonforms_data_json.trim() !== "") {
      body.data = JSON.parse(row.jsonforms_data_json);
    }
    if (row.jsonforms_submit_label) body.submit_label = row.jsonforms_submit_label;
    if (row.jsonforms_renderer) body.renderer = row.jsonforms_renderer;

    return jsonResponse(body, 200);
  }

  private async handleSubmit(request: Request, rid: string): Promise<Response> {
    if (request.method !== "POST") return plainError(405, "method not allowed");
    const auth = await this.authorizeUser(request, rid);
    if ("error" in auth) return auth.error;
    const { tokenPlain, row } = auth;

    const url = new URL(request.url);
    const callbackMode = parseBool(url.searchParams.get("callback"));
    const redirectBack = () =>
      new Response(null, {
        status: 303,
        // 用绝对路径，不依赖相对 URL 解析（上游 Go 的 http.Redirect 也会做这一步规范化）
        headers: { Location: `/r/${rid}/?k=${encodeURIComponent(tokenPlain)}` },
      });

    if (row.status === "submitted" || row.status === "expired") {
      if (!callbackMode) return redirectBack();
      if (row.status === "expired") return plainError(410, "Expired.");
      return plainError(409, "Already submitted.");
    }

    const raw = await request.text();
    const form = new URLSearchParams(raw);
    const pick = (key: string): string => {
      if (form.has(key)) return (form.get(key) ?? "").trim();
      return (url.searchParams.get(key) ?? "").trim();
    };

    const action = pick("action");
    const text = pick("text");
    const payloadJson = pick("payload_json");

    if (payloadJson !== "") {
      try {
        JSON.parse(payloadJson);
      } catch {
        return plainError(400, "invalid payload_json");
      }
    }
    if (action === "" && text === "" && payloadJson === "") {
      return plainError(400, "empty submission");
    }

    const tokenHash = await sha256Hex(tokenPlain);

    let first = false;
    this.state.storage.transactionSync(() => {
      first = this.store.insertAnswerIfAbsent(rid, action, text, payloadJson === "" ? null : payloadJson);
      if (!first) return;
      this.store.markTokenUsed(rid, tokenHash);
      this.store.updateStatus(rid, "submitted");
      const data: Record<string, unknown> = { action, text };
      if (payloadJson !== "") data.payload = JSON.parse(payloadJson);
      this.appendEvent(rid, "user.submitted", data);
    });

    if (!first) {
      if (!callbackMode) return redirectBack();
      return plainError(409, "Already submitted.");
    }

    this.signal();
    await this.scheduleRetention(rid);

    if (!callbackMode) return redirectBack();
    if (action !== "") return plainError(200, `Submitted: action=${action.slice(0, 200)}`);
    if (text !== "") return plainError(200, `Submitted: text=${text.slice(0, 200)}`);
    return plainError(200, "Submitted.");
  }

  private async authorizeUser(
    request: Request,
    rid: string,
  ): Promise<{ error: Response } | { tokenPlain: string; row: RequestRecord }> {
    const tokenPlain = (new URL(request.url).searchParams.get("k") ?? "").trim();
    if (tokenPlain === "") return { error: plainError(400, "missing token") };

    const tokenHash = await sha256Hex(tokenPlain);
    if (!this.store.verifyToken(rid, tokenHash)) return { error: plainError(403, "forbidden") };

    const row = this.store.getRequest(rid);
    if (!row) return { error: plainError(404, "not found") };

    return { tokenPlain, row };
  }

  // ── 事件与过期 ──────────────────────────────────────────────────────────

  private newEvent(rid: string, type: string, data: unknown): AskEvent {
    return { id: genId("evt_"), type, time: nowIso(), request_id: rid, data: data ?? {} };
  }

  private appendEvent(rid: string, type: string, data: unknown): AskEvent {
    const ev = this.newEvent(rid, type, data);
    this.store.insertEvent(rid, ev.id, ev.type, ev.data);
    return ev;
  }

  /**
   * 非终态事件（notify.sent / user.page_loaded 等）如果晚于终态事件落库，
   * 会让「从终态事件 last_event_id 续传」的客户端重新收到一条非终态事件、
   * 然后一直挂着等终态。用户抢在通知回包前提交时就是这种情况，所以直接丢弃。
   */
  private appendEventUnlessTerminal(rid: string, type: string, data: unknown): void {
    const row = this.store.getStatus(rid);
    if (row && isTerminalStatus(row.status)) return;
    this.appendEvent(rid, type, data);
  }

  private appendTerminalEvent(rid: string, type: string, data: unknown): AskEvent {
    const ev = this.appendEvent(rid, type, data);
    this.signal();
    return ev;
  }

  /** 幂等：可以重复调用，也可以被闹钟和等待循环同时触发。 */
  private expire(rid: string): void {
    let changed = false;
    this.state.storage.transactionSync(() => {
      const row = this.store.getStatus(rid);
      if (!row || isTerminalStatus(row.status)) return;
      if (this.store.hasAnswer(rid)) return; // 已经答过，交给 submit 的终态
      this.store.updateStatus(rid, "expired");
      this.appendEvent(rid, "request.expired", {});
      changed = true;
    });
    if (changed) this.signal();
  }

  private async scheduleRetention(rid: string): Promise<void> {
    if (this.cfg.retentionMs <= 0) return;
    try {
      await this.state.storage.setAlarm(Date.now() + this.cfg.retentionMs);
    } catch {
      /* 清理闹钟失败不影响主流程 */
    }
  }

  private anyRequestId(): string {
    const rows = this.state.storage.sql
      .exec(`SELECT request_id FROM requests LIMIT 1`)
      .toArray() as Array<{ request_id: string }>;
    return rows.length > 0 ? rows[0].request_id : "";
  }
}
