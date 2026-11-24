-- scraper_git_ref (SQLite)
CREATE TABLE IF NOT EXISTS scraper_git_ref (
  scraper_id  TEXT NOT NULL,                 -- FK → scraper.scraper_id (repo identity)
  ref         TEXT NOT NULL,                 -- 'refs/heads/main' | 'refs/tags/v2.3.0' | 'HEAD'
  sha         TEXT NOT NULL,                 -- target commit SHA (or 'ref: <symbolic>' for HEAD)
  PRIMARY KEY (scraper_id, ref)
);
