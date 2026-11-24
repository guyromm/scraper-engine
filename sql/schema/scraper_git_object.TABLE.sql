-- scraper_git_object (SQLite)
CREATE TABLE IF NOT EXISTS scraper_git_object (
  scraper_id  TEXT NOT NULL,                 -- FK → scraper.scraper_id (repo identity)
  sha         TEXT NOT NULL,                 -- git object id (hex)
  type        TEXT NOT NULL,                 -- 'blob' | 'tree' | 'commit' | 'tag'
  content     BLOB NOT NULL,                 -- zlib-deflated loose object, as in .git/objects
  PRIMARY KEY (scraper_id, sha)
);
