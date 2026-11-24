-- sync_remote (SQLite)
CREATE TABLE IF NOT EXISTS sync_remote (  /* Engine-level HTTPS push-sync remotes. Each row binds ONE
     engine snapshot table (from ANY installed app) to a remote PostgREST backend, to which we
     INCREMENTALLY push new snapshot rows (append/insert) — the remote mirror of local snapshotting.
     Auth: POST {email,password} to login_url → JWT; the JWT's `email` claim is the pushing user's
     identity (stamped into the reserved `synced_by` column on each pushed row). Rows are pushed
     verbatim (snapshot columns 1:1 to the remote table) with Prefer: resolution=ignore-duplicates,
     incrementally by the snapshot's observedAt watermark — the SAME cursor local snapshotting uses.
     Arbitrary number of remotes; any remote → any snapshot. Runtime state (watermark, cached JWT,
     last error) lives in sync_remote_state. */
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,                          -- human label for this remote
  login_url      TEXT NOT NULL,                          -- POST {email,password} here → {token}
  email          TEXT NOT NULL,                          -- login email
  password       TEXT NOT NULL,                          -- login password (stored locally; never sent to peers)
  post_url       TEXT NOT NULL,                          -- PostgREST insert endpoint (e.g. https://host/documents)
  snapshot_table TEXT NOT NULL,                          -- which engine snapshot table to push (prefixed name, any app)
  enabled        INTEGER NOT NULL DEFAULT 1,             -- 0 = paused
  batch_size     INTEGER NOT NULL DEFAULT 500,           -- rows per POST
  created_at     TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, login_body_template TEXT, grant_role TEXT DEFAULT 'admin'
, first_sighting_only INTEGER NOT NULL DEFAULT 0   -- 1 = the REMOTE keys rows per item (its unique key has no
                                                   -- observedAt), so only an item's FIRST local sighting is ever
                                                   -- sent; later sightings (re-collections, peer imports of items
                                                   -- we already hold) would only 409. 0 = per-sighting remote.
, column_map TEXT                                  -- JSON {localColumn: remoteColumn}: send a column under the remote's
                                                   -- name instead of its own (e.g. {"r_id":"src_r_id"} for a remote whose
                                                   -- own r_id is a different id space). NULL = columns 1:1.
, row_filter TEXT                                  -- SQL boolean over the snapshot row (alias t) a row must satisfy to be
                                                   -- sent to this remote; NULL = every row. E.g. excluding client-b's pet
                                                   -- Marketplace terms from the classifier push.
, push_options TEXT                                -- JSON, per-remote push extras; NULL = none. Keys:
                                                   --   prefer: the Prefer header to send instead of return=minimal,
                                                   --     e.g. return=minimal,resolution=ignore-duplicates for a remote
                                                   --     that granted SELECT on its key columns (post_url then names
                                                   --     ?on_conflict=). Dupes are then ignored server-side, no bisection.
                                                   --   constants: {column: value} stamped on every pushed row after
                                                   --     column_map (and over synced_by), e.g. import_source='dev-a-direct'
                                                   --     so a receiver can count a direct path against a relay.
);
