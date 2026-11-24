-- r_rollup_idx (SQLite)
CREATE INDEX IF NOT EXISTS r_rollup_idx ON r (id, ts, app, origin, nbytes);
