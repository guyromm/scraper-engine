-- sync_remote_state (SQLite)
CREATE TABLE IF NOT EXISTS sync_remote_state (  /* Per-remote push runtime state. last_pushed_ts is the
     incremental watermark on the snapshot's observedAt column (push WHERE observedAt > last_pushed_ts
     ORDER BY observedAt) — the mirror of how runSnapshot advances its own watermark. jwt is the cached
     bearer token; jwt_email is the `email` claim decoded from it (the pushing user's identity, stamped
     into pushed rows as synced_by). last_error surfaces a stuck remote (e.g. bad creds) without a
     retry loop. One row per remote. */
  remote_id      INTEGER PRIMARY KEY,                    -- → sync_remote.id
  last_pushed_ts TEXT,                                   -- watermark: max observedAt already pushed
  jwt            TEXT,                                   -- cached bearer token (re-fetched on 401/expiry)
  jwt_email      TEXT,                                   -- `email` claim from the JWT = pushing user identity
  jwt_exp        INTEGER,                                -- token exp (unix seconds) if present, for pre-emptive refresh
  last_pushed_at TEXT,                                   -- last successful push time
  last_error     TEXT,                                   -- last error (NULL when healthy)
  pushed_count   INTEGER NOT NULL DEFAULT 0,             -- cumulative rows pushed
  late_rowid     INTEGER,                                -- late-arrival sweep cursor (snapshot rowid): rows inserted
                                                         -- after the observedAt watermark passed them (P2P imports,
                                                         -- lagging snapshot ticks) are sent from here; NULL = not started
  late_backfill_until INTEGER                            -- one-off history backfill: rowids <= this are swept only when
                                                         -- they are peer imports that arrived >30 min after observedAt
);
