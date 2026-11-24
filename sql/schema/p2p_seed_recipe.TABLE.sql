-- p2p_seed_recipe (SQLite)
CREATE TABLE IF NOT EXISTS p2p_seed_recipe (  /* How to REGENERATE a seed's bytes from the DB instead of keeping a file
  copy (board #36, docs/P2P-SEED-SERVING.md). Written once when a rowid-paged seed is built; its frames are in
  p2p_seed_frames. A seed whose recipe the running code can no longer reproduce (frame hash mismatch) is retired and
  re-cut, never served approximately. */
  seed_id      INTEGER PRIMARY KEY,   -- p2p_seeds.id
  table_name   TEXT NOT NULL,
  flavor       TEXT NOT NULL,         -- ids | data
  cols_json    TEXT NOT NULL,         -- pinned column list, in creation (SELECT) order
  codec        TEXT NOT NULL,         -- e.g. 'libzstd@bokuweb-0.0.27:L3:4MB-frames'
  frame_count  INTEGER NOT NULL,
  total_bytes  INTEGER NOT NULL,      -- = the torrent file length
  created_at   TEXT DEFAULT CURRENT_TIMESTAMP
);
