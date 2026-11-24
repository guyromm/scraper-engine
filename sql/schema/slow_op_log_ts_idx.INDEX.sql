-- slow_op_log_ts_idx (SQLite)
CREATE INDEX IF NOT EXISTS slow_op_log_ts_idx ON slow_op_log(ts DESC);
