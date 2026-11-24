-- p2p_auto_pull (SQLite)
CREATE TABLE IF NOT EXISTS p2p_auto_pull (
  peer_id    TEXT NOT NULL,
  slug       TEXT NOT NULL,                 -- star = peer-wide, else a specific app slug
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_pull  TEXT,                          -- last time we auto-pulled this peer+slug
  last_head  TEXT,                          -- last advertised head we acted on (dedup)
  peer_label TEXT,                          -- peer stable displayName: match on id OR label so the whitelist survives peer_id rotation across restarts
  PRIMARY KEY (peer_id, slug)
);
