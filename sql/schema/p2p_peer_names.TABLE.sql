-- p2p_peer_names (SQLite)
CREATE TABLE IF NOT EXISTS p2p_peer_names (
  peer_id    TEXT PRIMARY KEY,
  label      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
