-- seed_histogram_cache (SQLite)
CREATE TABLE IF NOT EXISTS seed_histogram_cache (
  seed_id       INTEGER NOT NULL,
  num_buckets   INTEGER NOT NULL,
  table_version INTEGER NOT NULL,   -- _meta 'snaptbl_ver:<table>' value at compute time
  result_json   TEXT NOT NULL,      -- the full seedHistogram() return value, JSON-encoded
  computed_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (seed_id, num_buckets)
);
