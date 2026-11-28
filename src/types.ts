/**
 * 与上游 Go 版本保持一致的数据契约。
 * JSON 字段名、事件类型、状态值全部照抄，避免 SDK / CLI 不兼容。
 */

export type RequestStatus = "created" | "delivered" | "submitted" | "expired" | "notify_failed";

export const TERMINAL_STATUSES: readonly RequestStatus[] = ["submitted", "expired", "notify_failed"];

export const TERMINAL_EVENT_TYPES = ["user.submitted", "request.expired", "notify.failed"] as const;

export interface AskEvent {
  id: string;
  type: string;
  time: string;
  request_id: string;
  data: unknown;
}

export interface JsonFormsSpec {
  schema?: unknown;
  uischema?: unknown;
  data?: unknown;
  submit_label?: string;
  renderer?: string;
}

export interface NotifySpec {
  serverchan_sendkey?: string;
  sendkey?: string;
  pushplus_token?: string;
  apprise_urls?: string[];
}

export interface E2eeSpec {
  enabled?: boolean;
  salt?: string;
  iterations?: number;
  answers?: boolean;
}

export interface AskRequest {
  title: string;
  body: string;
  mcd: string;
  jsonforms?: JsonFormsSpec | null;
  notify?: NotifySpec | null;
  e2ee?: E2eeSpec | null;
  expires_in_seconds?: number;
  serverchan_action_links?: boolean;
}

export type ChannelName = "serverchan" | "pushplus";

/** 一次通知要发到哪些渠道；空串表示该渠道未配置。 */
export interface NotifyTargets {
  serverChanSendKey: string;
  pushplusToken: string;
}

/** 单个渠道的发送结果。 */
export interface ChannelResult {
  channel: ChannelName;
  ok: boolean;
  /** pushplus 的消息流水号；code:200 只代表「已受理」，留档供事后查询。 */
  short_code?: string;
  error?: string;
  output?: string;
}

export interface ButtonSpec {
  label: string;
  value: string;
}

export interface InputSpec {
  name: string;
  label: string;
  submit: string;
}

export interface McdSpec {
  buttons: ButtonSpec[];
  input: InputSpec | null;
}

export interface PageData {
  title: string;
  body: string;
  buttons: ButtonSpec[];
  input: InputSpec | null;
  done: boolean;
  token: string;
  requestId: string;
  jsonForms: boolean;
  e2ee: boolean;
  e2eeSalt: string;
  e2eeIterations: number;
  e2eeAnswers: boolean;
}

export interface RequestRecord {
  request_id: string;
  title: string;
  body: string;
  mcd: string;
  status: string;
  expires_at: number;
  jsonforms_schema_json: string | null;
  jsonforms_uischema_json: string | null;
  jsonforms_data_json: string | null;
  jsonforms_submit_label: string | null;
  jsonforms_renderer: string | null;
  e2ee_enabled: number;
  e2ee_salt: string | null;
  e2ee_iterations: number;
  e2ee_answers: number;
}

export function isTerminalStatus(status: string): boolean {
  return status === "submitted" || status === "expired" || status === "notify_failed";
}

export function isTerminalEventType(type: string): boolean {
  return (TERMINAL_EVENT_TYPES as readonly string[]).includes(type);
}

/** 与 Go 的 parseBoolQuery / parseEnvBool 完全一致的可接受真值。 */
export function parseBool(value: string | null | undefined): boolean {
  if (value == null) return false;
  switch (value.trim().toLowerCase()) {
    case "1":
    case "t":
    case "true":
    case "y":
    case "yes":
    case "on":
      return true;
    default:
      return false;
  }
}
