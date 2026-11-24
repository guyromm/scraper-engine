-- p2p_ingest_history (SQLite)
CREATE TABLE IF NOT EXISTS p2p_ingest_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  peer_id       TEXT,
  peer_label    TEXT,
  table_name    TEXT NOT NULL,
  flavor        TEXT NOT NULL,
  file_name     TEXT,
  event         TEXT NOT NULL,
  rows_total    INTEGER,
  new_count     INTEGER,
  newer_count   INTEGER,
  older_count   INTEGER,
  same_count    INTEGER,
  middle_count  INTEGER,
  inserted      INTEGER,
  failed        INTEGER,
  skipped       INTEGER,
  error         TEXT,
  at            TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
