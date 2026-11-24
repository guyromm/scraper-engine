-- snapshot_run_history (SQLite)
CREATE TABLE IF NOT EXISTS snapshot_run_history (
  id             INTEGER PRIMARY KEY,
  started_at     TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at    TEXT,
  duration_ms    INTEGER,
  trigger        TEXT,              
  status         TEXT,              
  total_inserted INTEGER DEFAULT 0, 
  tables_json    TEXT,              
  materialized_json TEXT,           
  error          TEXT               
);
