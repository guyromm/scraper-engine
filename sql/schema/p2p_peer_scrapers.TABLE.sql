-- p2p_peer_scrapers (SQLite)
CREATE TABLE IF NOT EXISTS p2p_peer_scrapers (
  peer_id      TEXT NOT NULL,
  slug         TEXT NOT NULL,
  scraper_id   TEXT,                          -- canonical repo id (shared across forks/installs)
  head         TEXT,                          -- advertised HEAD commit sha
  object_count INTEGER,
  display_name TEXT,                          -- peer's display name at last sighting
  first_seen   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (peer_id, slug)
);
