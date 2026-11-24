-- scraper_commit_index (SQLite)
CREATE TABLE IF NOT EXISTS scraper_commit_index (
  scraper_id   TEXT NOT NULL,                -- FK → scraper.scraper_id (repo identity)
  sha          TEXT NOT NULL,                -- commit SHA
  parents      TEXT NOT NULL,                -- JSON array of parent SHAs
  semver       TEXT,                         -- from a tag/manifest, if any (label only)
  message      TEXT,
  committed_at TEXT,
  tree_sha     TEXT,
  PRIMARY KEY (scraper_id, sha)
);
