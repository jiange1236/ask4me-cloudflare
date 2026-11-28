import type { AskRequest, E2eeSpec } from "./types";

/**
 * 对应 e2ee.go。服务端全程不接触口令与明文，只校验客户端给的 KDF 参数
 * 并把它写进请求记录，供交互页面在浏览器里解密。
 */

export const E2EE_TOKEN_PREFIX = "enc:v1:";
const E2EE_SALT_BYTES = 16;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 1_000_000;
const DEFAULT_ITERATIONS = 310_000;

export const E2EE_NOTIFICATION_TITLE = "Ask4Me 加密消息";
export const E2EE_NOTIFICATION_BODY = "收到一条加密消息，请打开链接并输入口令查看。";

export interface E2eeConfig {
  enabled: boolean;
  kdfIterations: number;
  encryptAnswersDefault: boolean;
}

export class E2eeError extends Error {}

/**
 * 对应 isSecureE2EEBaseURL：加密消息的交互页必须是 https，
 * 否则口令在明文 HTTP 上传播没有意义。本地开发放行 localhost。
 */
export function isSecureBaseUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.host === "") return false;
  switch (u.protocol.toLowerCase()) {
    case "https:":
      return true;
    case "http:": {
      const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      return host === "localhost" || host === "127.0.0.1" || host === "::1";
    }
    default:
      return false;
  }
}

/** Go: base64.RawURLEncoding.DecodeString —— 拒绝 padding、拒绝非 url-safe 字符。 */
function decodeBase64UrlStrict(input: string): Uint8Array | null {
  if (input.length === 0) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  if (input.length % 4 === 1) return null;
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Go: isE2EEToken —— enc:v1: 前缀 + AES-GCM（12 字节 nonce + ≥16 字节 tag）。 */
export function isE2eeToken(value: string): boolean {
  const v = value.trim();
  if (!v.startsWith(E2EE_TOKEN_PREFIX)) return false;
  const raw = decodeBase64UrlStrict(v.slice(E2EE_TOKEN_PREFIX.length));
  if (!raw) return false;
  return raw.length >= 12 + 16;
}

export function normalizeE2eeConfig(env: {
  enabled: boolean;
  kdfIterations: number;
  encryptAnswersDefault: boolean;
}): E2eeConfig {
  let iterations = env.kdfIterations;
  if (iterations <= 0) iterations = DEFAULT_ITERATIONS;
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new E2eeError(
      `e2ee.kdf_iterations must be between ${MIN_ITERATIONS} and ${MAX_ITERATIONS}`,
    );
  }
  return {
    enabled: env.enabled,
    kdfIterations: iterations,
    encryptAnswersDefault: env.encryptAnswersDefault,
  };
}

export function e2eeActive(cfg: E2eeConfig, ar: AskRequest): boolean {
  return cfg.enabled && !!ar.e2ee && ar.e2ee.enabled === true;
}

export function e2eeAnswers(cfg: E2eeConfig, ar: AskRequest): boolean {
  const v = ar.e2ee?.answers;
  if (v == null) return cfg.encryptAnswersDefault;
  return v;
}

/** 就地规范化 ar.e2ee（对应 Go 的 normalizeE2EE 指针改写）。 */
export function normalizeE2ee(cfg: E2eeConfig, ar: AskRequest): E2eeSpec | null {
  const requested = !!ar.e2ee && ar.e2ee.enabled === true;

  if (!cfg.enabled) {
    if (requested) throw new E2eeError("e2ee is disabled on this server");
    return ar.e2ee ?? null;
  }
  if (!requested) return ar.e2ee ?? null;

  const spec = ar.e2ee as E2eeSpec;
  const saltRaw = (spec.salt ?? "").trim();
  if (saltRaw === "") throw new E2eeError("e2ee.salt is required");
  const salt = decodeBase64UrlStrict(saltRaw);
  if (!salt || salt.length !== E2EE_SALT_BYTES) {
    throw new E2eeError("e2ee.salt must be 16 bytes encoded as base64url without padding");
  }

  let iterations = spec.iterations ?? 0;
  if (iterations <= 0) iterations = cfg.kdfIterations;
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new E2eeError(`e2ee.iterations must be between ${MIN_ITERATIONS} and ${MAX_ITERATIONS}`);
  }

  const body = (ar.body ?? "").trim();
  if (body !== "" && !isE2eeToken(body)) {
    throw new E2eeError("e2ee.body must be an enc:v1 token");
  }

  return {
    enabled: true,
    salt: saltRaw,
    iterations,
    answers: spec.answers ?? cfg.encryptAnswersDefault,
  };
}

export function notificationTitle(cfg: E2eeConfig, ar: AskRequest): string {
  let title = (ar.title ?? "").trim();
  if (title === "") title = "Ask4Me";
  if (e2eeActive(cfg, ar) && isE2eeToken(title)) return E2EE_NOTIFICATION_TITLE;
  return title;
}

export function notificationBody(cfg: E2eeConfig, ar: AskRequest): string {
  if (e2eeActive(cfg, ar)) return E2EE_NOTIFICATION_BODY;
  const body = (ar.body ?? "").trim();
  if (body === "") return "Please respond.";
  return body;
}
