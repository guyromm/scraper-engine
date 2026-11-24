-- p2p_code_history (SQLite)
CREATE TABLE IF NOT EXISTS p2p_code_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  peer_id    TEXT,
  peer_label TEXT,
  slug       TEXT,
  scraper_id TEXT,
  action     TEXT NOT NULL,
  from_head  TEXT,
  to_head    TEXT,
  relation   TEXT,
  objects    INTEGER,
  conflicts  INTEGER,
  result     TEXT,
  error      TEXT,
  at         TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
