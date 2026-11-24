-- r_volume_ts (SQLite)
CREATE TABLE IF NOT EXISTS r_volume_ts (  /* PRE-AGGREGATED VOLUME OF `r`, one row per (day, app, origin). EXISTS BECAUSE THE HISTOGRAM CANNOT BE COMPUTED ON DEMAND: grouping `r` by date(ts) plans as "SCAN r USING COVERING INDEX + USE TEMP B-TREE FOR GROUP BY" — 1.24M index entries and a temp b-tree on EVERY screen load, measured holding the single shared connection for MINUTES and repeatedly taking the DB down. Any expression over ts (date(), substr()) defeats the index ordering, so no index alone can fix it; the work has to be done ONCE, incrementally, and read from here. This table is ~a few hundred rows (40 days x apps x origins), so the screen scans it in milliseconds. Rebuilt incrementally from a watermark (_meta r_volume_wm = the highest r.id folded in) — never recomputed from scratch. Doc lives INSIDE the CREATE so pg_schema_dump keeps it. */
  day      TEXT NOT NULL,        -- 'YYYY-MM-DD' from r.ts
  app      TEXT NOT NULL,        -- scraper slug, or '(unattributed)' for rows the backfill has not reached
  origin   TEXT NOT NULL,        -- 'local' | peer id
  n        INTEGER NOT NULL DEFAULT 0,   -- row count
  bytes    INTEGER NOT NULL DEFAULT 0,   -- SUM(nbytes); rows with NULL nbytes contribute 0
  unsized  INTEGER NOT NULL DEFAULT 0,   -- how many of `n` had no nbytes — so a partial total is never mistaken for a real one
  PRIMARY KEY (day, app, origin)
);
