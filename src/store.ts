import { initSchema } from "./schema";
import type { AskEvent, RequestRecord } from "./types";

/** 对应 Go 的 store。所有 SQL 都是同步的 DO SQLite 调用。 */

function row<T>(cursor: SqlStorageCursor<Record<string, SqlStorageValue>>): T | null {
  const rows = cursor.toArray();
  return rows.length > 0 ? (rows[0] as unknown as T) : null;
}

function all<T>(cursor: SqlStorageCursor<Record<string, SqlStorageValue>>): T[] {
  return cursor.toArray() as unknown as T[];
}

export interface CreateRequestInput {
  requestId: string;
  title: string;
  body: string;
  mcd: string;
  status: string;
  expiresAt: number;
  jsonformsSchema: string | null;
  jsonformsUiSchema: string | null;
  jsonformsData: string | null;
  jsonformsSubmitLabel: string | null;
  jsonformsRenderer: string | null;
  e2eeEnabled: boolean;
  e2eeSalt: string | null;
  e2eeIterations: number;
  e2eeAnswers: boolean;
}

function nullIfEmpty(v: string | null | undefined): string | null {
  if (v == null) return null;
  return v.trim() === "" ? null : v;
}

export class Store {
  constructor(private readonly sql: SqlStorage) {}

  static create(sql: SqlStorage): Store {
    initSchema(sql);
    return new Store(sql);
  }

  createRequest(input: CreateRequestInput): void {
    const now = Math.floor(Date.now() / 1000);
    this.sql.exec(
      `INSERT INTO requests(
         request_id,title,body,mcd,status,expires_at,created_at,updated_at,
         jsonforms_schema_json,jsonforms_uischema_json,jsonforms_data_json,
         jsonforms_submit_label,jsonforms_renderer,
         api_key_hash,client_ip,
         e2ee_enabled,e2ee_salt,e2ee_iterations,e2ee_answers
       ) VALUES(?,?,?,?,?,?,?,?, ?,?,?,?,?, ?,?, ?,?,?,?)`,
      input.requestId,
      input.title,
      input.body,
      input.mcd,
      input.status,
      input.expiresAt,
      now,
      now,
      input.jsonformsSchema,
      input.jsonformsUiSchema,
      input.jsonformsData,
      input.jsonformsSubmitLabel,
      input.jsonformsRenderer,
      null,
      null,
      input.e2eeEnabled ? 1 : 0,
      input.e2eeSalt,
      input.e2eeIterations,
      input.e2eeAnswers ? 1 : 0,
    );
  }

  getRequest(requestId: string): RequestRecord | null {
    return row<RequestRecord>(
      this.sql.exec(
        `SELECT request_id,title,body,mcd,status,expires_at,
                jsonforms_schema_json,jsonforms_uischema_json,jsonforms_data_json,
                jsonforms_submit_label,jsonforms_renderer,
                e2ee_enabled,e2ee_salt,e2ee_iterations,e2ee_answers
         FROM requests WHERE request_id=?`,
        requestId,
      ),
    );
  }

  getStatus(requestId: string): { status: string; expires_at: number; updated_at: number } | null {
    return row<{ status: string; expires_at: number; updated_at: number }>(
      this.sql.exec(
        `SELECT status, expires_at, updated_at FROM requests WHERE request_id=?`,
        requestId,
      ),
    );
  }

  /** 保留期清理：只删行，不删表（deleteAll 会把 SQLite 表结构一起干掉）。 */
  deleteRequestRows(requestId: string): void {
    this.sql.exec(`DELETE FROM events WHERE request_id=?`, requestId);
    this.sql.exec(`DELETE FROM answers WHERE request_id=?`, requestId);
    this.sql.exec(`DELETE FROM tokens WHERE request_id=?`, requestId);
    this.sql.exec(`DELETE FROM requests WHERE request_id=?`, requestId);
  }

  updateStatus(requestId: string, status: string): void {
    this.sql.exec(
      `UPDATE requests SET status=?, updated_at=? WHERE request_id=?`,
      status,
      Math.floor(Date.now() / 1000),
      requestId,
    );
  }

  insertToken(requestId: string, tokenHash: string, expiresAt: number): void {
    this.sql.exec(
      `INSERT INTO tokens(request_id,token_hash,expires_at,created_at) VALUES(?,?,?,?)`,
      requestId,
      tokenHash,
      expiresAt,
      Math.floor(Date.now() / 1000),
    );
  }

  markTokenUsed(requestId: string, tokenHash: string): void {
    this.sql.exec(
      `UPDATE tokens SET used_at=? WHERE request_id=? AND token_hash=?`,
      Math.floor(Date.now() / 1000),
      requestId,
      tokenHash,
    );
  }

  verifyToken(requestId: string, tokenHash: string): boolean {
    const found = row<{ expires_at: number }>(
      this.sql.exec(
        `SELECT expires_at FROM tokens WHERE request_id=? AND token_hash=?`,
        requestId,
        tokenHash,
      ),
    );
    if (!found) return false;
    return Math.floor(Date.now() / 1000) <= found.expires_at;
  }

  /**
   * 幂等插入：主键冲突即视为「已经提交过」。
   * 用 rowsWritten 判断是否真的插进去，避免先 SELECT 再 INSERT 的竞态与多余 rows read。
   */
  insertAnswerIfAbsent(
    requestId: string,
    action: string,
    text: string,
    payloadJson: string | null,
  ): boolean {
    const cursor = this.sql.exec(
      `INSERT INTO answers(request_id,action,text,payload_json,created_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(request_id) DO NOTHING`,
      requestId,
      nullIfEmpty(action),
      nullIfEmpty(text),
      payloadJson,
      Math.floor(Date.now() / 1000),
    );
    return cursor.rowsWritten > 0;
  }

  hasAnswer(requestId: string): boolean {
    return (
      row<{ x: number }>(this.sql.exec(`SELECT 1 AS x FROM answers WHERE request_id=?`, requestId)) !==
      null
    );
  }

  insertEvent(requestId: string, eventId: string, type: string, payload: unknown): void {
    this.sql.exec(
      `INSERT INTO events(request_id,event_id,type,payload_json,created_at) VALUES(?,?,?,?,?)`,
      requestId,
      eventId,
      type,
      JSON.stringify(payload ?? {}),
      Math.floor(Date.now() / 1000),
    );
  }

  /** afterEventId 为空 → 全部；否则从该事件的下一条开始（用子查询，省掉自连接）。 */
  listEvents(requestId: string, afterEventId: string): AskEvent[] {
    const after = afterEventId.trim();
    if (after === "") {
      return all<{ event_id: string; type: string; payload_json: string }>(
        this.sql.exec(
          `SELECT event_id, type, payload_json FROM events WHERE request_id=? ORDER BY seq ASC`,
          requestId,
        ),
      ).map((r) => this.toEvent(requestId, r));
    }
    return all<{ event_id: string; type: string; payload_json: string }>(
      this.sql.exec(
        `SELECT event_id, type, payload_json FROM events
         WHERE request_id=? AND seq > (SELECT seq FROM events WHERE request_id=? AND event_id=?)
         ORDER BY seq ASC`,
        requestId,
        requestId,
        after,
      ),
    ).map((r) => this.toEvent(requestId, r));
  }

  latestTerminalEvent(requestId: string): AskEvent | null {
    const found = row<{ event_id: string; type: string; payload_json: string }>(
      this.sql.exec(
        `SELECT event_id, type, payload_json FROM events
         WHERE request_id=? AND type IN ('user.submitted','request.expired','notify.failed')
         ORDER BY seq DESC LIMIT 1`,
        requestId,
      ),
    );
    return found ? this.toEvent(requestId, found) : null;
  }

  private toEvent(
    requestId: string,
    r: { event_id: string; type: string; payload_json: string },
  ): AskEvent {
    return {
      id: r.event_id,
      type: r.type,
      time: "",
      request_id: requestId,
      data: safeParse(r.payload_json),
    };
  }
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return {};
  }
}
