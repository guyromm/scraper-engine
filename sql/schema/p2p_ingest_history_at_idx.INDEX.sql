-- p2p_ingest_history_at_idx (SQLite)
CREATE INDEX IF NOT EXISTS p2p_ingest_history_at_idx ON p2p_ingest_history(at DESC);
