-- p2p_ingest_history_table_idx (SQLite)
CREATE INDEX IF NOT EXISTS p2p_ingest_history_table_idx ON p2p_ingest_history(table_name, at DESC);
