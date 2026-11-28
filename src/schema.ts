/**
 * 表结构与上游 Go 版完全一致（含列名），区别只有两点：
 *   1. 去掉 `PRAGMA journal_mode=WAL` —— DO SQLite 不需要也无法设置文件级 pragma；
 *   2. 不再需要 ensureTableColumns 的 ALTER 迁移 —— 每个 DO 都是全新的库。
 *
 * 另外刻意只保留 events 的索引：`requests` 上那三个 (api_key_hash, created_at)
 * 之类的索引在「一个 request 一个 DO」下永远只有一行，纯属浪费 rows written。
 */

export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS requests (
     request_id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     mcd TEXT NOT NULL,
     status TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     jsonforms_schema_json TEXT,
     jsonforms_uischema_json TEXT,
     jsonforms_data_json TEXT,
     jsonforms_submit_label TEXT,
     jsonforms_renderer TEXT,
     api_key_hash TEXT,
     client_ip TEXT,
     e2ee_enabled INTEGER NOT NULL DEFAULT 0,
     e2ee_salt TEXT,
     e2ee_iterations INTEGER NOT NULL DEFAULT 0,
     e2ee_answers INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS tokens (
     request_id TEXT NOT NULL,
     token_hash TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     used_at INTEGER,
     PRIMARY KEY(request_id, token_hash)
   )`,
  `CREATE TABLE IF NOT EXISTS answers (
     request_id TEXT PRIMARY KEY,
     action TEXT,
     text TEXT,
     payload_json TEXT,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     request_id TEXT NOT NULL,
     event_id TEXT NOT NULL,
     type TEXT NOT NULL,
     payload_json TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  // SSE 断点回放必须是索引查找，否则每次重连都全表扫，rows read 会瞬间打爆额度
  `CREATE INDEX IF NOT EXISTS idx_events_request_seq ON events(request_id, seq)`,
];

export function initSchema(sql: SqlStorage): void {
  for (const statement of SCHEMA_STATEMENTS) {
    sql.exec(statement);
  }
}
