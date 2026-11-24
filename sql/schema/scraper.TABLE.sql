-- scraper (SQLite)
CREATE TABLE IF NOT EXISTS scraper (
  id            TEXT PRIMARY KEY,            -- install slug + namespace, e.g. 'yad2'
  name          TEXT,
  description   TEXT,
  homepage      TEXT,
  scraper_id    TEXT,                        -- repo's canonical id (may repeat across installs/forks)
  table_prefix  TEXT NOT NULL,               -- derived from slug, e.g. 'yad2_'
  installed_sha TEXT,                        -- commit SHA we currently run (our HEAD)
  enabled       INTEGER NOT NULL DEFAULT 0,
  source_kind   TEXT,                        -- 'github' | 'file' | 'peer' | 'local'
  source_ref    TEXT,                        -- url / filename / peerid
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, user_disabled INTEGER NOT NULL DEFAULT 0);
