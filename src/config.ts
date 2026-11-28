import { parseBool } from "./types";
import { E2eeError, normalizeE2eeConfig, type E2eeConfig } from "./e2ee";

/**
 * Workers 里没有 YAML / dotenv 加载，配置全部来自 vars + secrets。
 * 环境变量名沿用 ASK4ME_* 前缀，方便把原部署脚本直接搬过来。
 */
export interface Env {
  ASSETS?: { fetch(request: Request): Promise<Response> };
  REQUEST_ROOM: DurableObjectNamespace;

  ASK4ME_BASE_URL?: string;
  ASK4ME_API_KEY?: string;
  ASK4ME_API_KEYS?: string;
  ASK4ME_SERVERCHAN_SENDKEY?: string;
  ASK4ME_SERVERCHAN_ENDPOINT?: string;
  ASK4ME_PUSHPLUS_TOKEN?: string;
  ASK4ME_PUSHPLUS_ENDPOINT?: string;
  ASK4ME_DEFAULT_EXPIRES_IN_SECONDS?: string;
  ASK4ME_MAX_EXPIRES_IN_SECONDS?: string;
  ASK4ME_SSE_HEARTBEAT_INTERVAL_SECONDS?: string;
  ASK4ME_SSE_MAX_CONNECTION_SECONDS?: string;
  ASK4ME_MAX_WAIT_SECONDS?: string;
  ASK4ME_RETENTION_HOURS?: string;
  ASK4ME_E2EE_ENABLED?: string;
  ASK4ME_E2EE_KDF_ITERATIONS?: string;
  ASK4ME_E2EE_ENCRYPT_ANSWERS_DEFAULT?: string;
}

export interface AppConfig {
  apiKeys: string[];
  serverChanSendKey: string;
  serverChanEndpoint: string;
  pushplusToken: string;
  pushplusEndpoint: string;
  defaultExpiresInSeconds: number;
  maxExpiresInSeconds: number;
  sseHeartbeatIntervalSeconds: number;
  sseMaxConnectionSeconds: number;
  maxWaitSeconds: number;
  retentionMs: number;
  baseUrlOverride: string;
  e2ee: E2eeConfig;
}

function intOr(value: string | undefined, fallback: number): number {
  if (value == null || value.trim() === "") return fallback;
  const n = Number.parseInt(value.trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function csv(value: string | undefined): string[] {
  if (value == null) return [];
  return value
    .replace(/\n/g, ",")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

export function loadConfig(env: Env): AppConfig {
  const apiKeys = csv(env.ASK4ME_API_KEYS);
  const single = (env.ASK4ME_API_KEY ?? "").trim();
  if (single !== "" && !apiKeys.includes(single)) apiKeys.push(single);

  let e2ee: E2eeConfig;
  try {
    e2ee = normalizeE2eeConfig({
      enabled: parseBool(env.ASK4ME_E2EE_ENABLED),
      kdfIterations: intOr(env.ASK4ME_E2EE_KDF_ITERATIONS, 0),
      encryptAnswersDefault:
        (env.ASK4ME_E2EE_ENCRYPT_ANSWERS_DEFAULT ?? "").trim() === ""
          ? true
          : parseBool(env.ASK4ME_E2EE_ENCRYPT_ANSWERS_DEFAULT),
    });
  } catch (err) {
    // 配置非法时降级为关闭 E2EE，而不是让整个 Worker 起不来。
    if (err instanceof E2eeError) {
      e2ee = { enabled: false, kdfIterations: 310_000, encryptAnswersDefault: true };
    } else {
      throw err;
    }
  }

  const defaultExpires = intOr(env.ASK4ME_DEFAULT_EXPIRES_IN_SECONDS, 0) || 3600;
  const maxExpires = intOr(env.ASK4ME_MAX_EXPIRES_IN_SECONDS, 0) || 7200;

  return {
    apiKeys,
    serverChanSendKey: (env.ASK4ME_SERVERCHAN_SENDKEY ?? "").trim(),
    serverChanEndpoint: (env.ASK4ME_SERVERCHAN_ENDPOINT ?? "").trim() || "https://sctapi.ftqq.com",
    pushplusToken: (env.ASK4ME_PUSHPLUS_TOKEN ?? "").trim(),
    // 端点覆盖只用于本地 mock / 自建代理，正常部署不用管
    pushplusEndpoint: (env.ASK4ME_PUSHPLUS_ENDPOINT ?? "").trim() || "https://www.pushplus.plus",
    defaultExpiresInSeconds: defaultExpires,
    maxExpiresInSeconds: maxExpires,
    sseHeartbeatIntervalSeconds: intOr(env.ASK4ME_SSE_HEARTBEAT_INTERVAL_SECONDS, 0) || 15,
    sseMaxConnectionSeconds: intOr(env.ASK4ME_SSE_MAX_CONNECTION_SECONDS, 0),
    maxWaitSeconds: intOr(env.ASK4ME_MAX_WAIT_SECONDS, 0),
    retentionMs: (intOr(env.ASK4ME_RETENTION_HOURS, 0) || 24) * 3600_000,
    baseUrlOverride: (env.ASK4ME_BASE_URL ?? "").trim().replace(/\/+$/, ""),
    e2ee,
  };
}
