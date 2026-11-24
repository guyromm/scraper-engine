-- p2p_seed_peers (SQLite)
CREATE TABLE IF NOT EXISTS p2p_seed_peers (
  seed_id    INTEGER NOT NULL,
  peer_id    TEXT NOT NULL,
  first_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (seed_id, peer_id)
);
