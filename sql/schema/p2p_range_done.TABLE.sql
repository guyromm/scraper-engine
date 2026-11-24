-- p2p_range_done (SQLite)
CREATE TABLE IF NOT EXISTS p2p_range_done ( /* Downloader memory for CLOSED (immutable) peer seed ranges already resolved, keyed by the torrent infohash so it survives peer-id rotation and restarts (docs/P2P-RANGE-SEEDS.md D7). A closed range listed here is never downloaded again; a 'partial' verdict is retried when the local app rev changes (app_sha). */
  infohash    TEXT PRIMARY KEY,           -- the resolved torrent (ids or data flavor)
  table_name  TEXT NOT NULL,
  flavor      TEXT NOT NULL,              -- 'ids' | 'data'
  peer_name   TEXT,                       -- seeder display name at resolve time (audit only)
  seed_id     INTEGER,                    -- seeder's p2p_seeds.id (audit only)
  range_lo    INTEGER,                    -- seeder-local rowids (audit only; not comparable across peers)
  range_hi    INTEGER,
  verdict     TEXT NOT NULL,              -- 'ingested' | 'nothing-new' | 'partial'
  diff_rows   INTEGER,
  inserted    INTEGER,
  failed      INTEGER,
  app_sha     TEXT,                       -- local app rev at resolve time; a 'partial' is retried when it changes
  done_at     TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, rule_ver INTEGER                        -- INGEST_RULE_VER at resolve time (NULL = 1); a per-sighting table's older verdict is reopened (#20/4/2)
);
