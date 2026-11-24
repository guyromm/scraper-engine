-- log_ts_idx (SQLite)
CREATE INDEX IF NOT EXISTS log_ts_idx ON log(ts DESC);
