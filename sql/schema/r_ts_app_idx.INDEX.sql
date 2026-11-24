-- r_ts_app_idx (SQLite)
CREATE INDEX IF NOT EXISTS r_ts_app_idx ON r (ts, app, nbytes);
