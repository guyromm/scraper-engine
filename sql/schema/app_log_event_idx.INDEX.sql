-- app_log_event_idx (SQLite)
CREATE INDEX IF NOT EXISTS app_log_event_idx ON app_log (event, id);
