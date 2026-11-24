-- slow_op_log (SQLite)
CREATE TABLE IF NOT EXISTS slow_op_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  kind        TEXT NOT NULL,        -- 'write' | 'read' | 'ddl' | 'tx'
  label       TEXT,                 -- caller-supplied op label (e.g. 'snapshot.insert', 'snap:ingest')
  sql_head    TEXT,                 -- first ~120 chars of the SQL (enough to identify)
  duration_ms INTEGER NOT NULL,
  rows        INTEGER               -- affectedRows / row count, when known
);
