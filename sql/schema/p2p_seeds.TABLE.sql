-- p2p_seeds (SQLite)
CREATE TABLE IF NOT EXISTS p2p_seeds (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name  TEXT NOT NULL,
  flavor      TEXT NOT NULL DEFAULT 'data',
  time_from   TEXT,
  time_to     TEXT,
  created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  imported_at_cutoff TEXT NOT NULL,
  row_count   INTEGER,
  byte_size   INTEGER,
  infohash    TEXT,
  label       TEXT,
  bytes_uploaded      INTEGER NOT NULL DEFAULT 0,
  peer_connections    INTEGER NOT NULL DEFAULT 0,
  downloads_completed INTEGER NOT NULL DEFAULT 0,
  unique_peers        INTEGER NOT NULL DEFAULT 0,
  retired_at  TEXT,
  max_rowid   INTEGER, -- ROW CUTOFF (2026-10-09): MAX(rowid) of the table when the seed was created; the seed streams rows with rowid <= this. rowid lives in every index entry, so the cutoff keeps the ids flavor a COVERING index read — the unindexed imported_at_cutoff predicate forced one random row lookup per streamed row (5000-row batches held the single connection ~6s; a 1.5M-row table took ~100 min of near-continuous DB holding after every restart). Snapshot tables are append-only, so rowid <= max_rowid is also a FROZEN set: the content (and infohash) no longer drifts as new local rows land. NULL = seed created before this column; pinned on first serve.
  range_lo    INTEGER, -- RANGE SEED (2026-10-19, docs/P2P-RANGE-SEEDS.md): inclusive lower rowid; the seed streams rowid BETWEEN range_lo AND max_rowid. NULL = legacy whole-table seed (rows 1..max_rowid). The ids and data seeds of one range share range_lo/max_rowid.
  range_closed INTEGER NOT NULL DEFAULT 0 -- 1 = CLOSED range: immutable (append-only table, frozen bounds), built once, never re-cut, served on demand; 0 = open tail or legacy seed
);
