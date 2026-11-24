-- app_log (SQLite)
CREATE TABLE IF NOT EXISTS app_log (  /* UNIFIED OPERATIONAL LOG for the engine AND every app. One facility, one shape, so lines from different subsystems are directly comparable and can be grouped across installs. LONG/TALL BY DESIGN (see the long-not-wide rule): variable detail goes in the `fields` JSON, never in new columns, so adding a new kind of detail is never an ALTER that leaves all prior rows NULL. THE LOAD-BEARING COLUMN IS `event`: a STABLE dotted machine key (rotation.stuck, rest.http403) that can be GROUPed to rank failures. Free-text `msg` cannot be grouped because it embeds ids, counts and timings — it is for humans reading one line, never for aggregation. WHY NOT A VIEW OVER r: a log line is produced imperatively at the moment something happens and has no upstream capture to re-derive it from, so this reuses snapshotting's table/versioning/sharing machinery but NOT its view-ingest path. RETENTION: this is the one table class where deletion is legitimate (unlike r, the source of truth, which must never be trimmed) — trimmed by age and row count per scope. Doc lives INSIDE the CREATE so pg_schema_dump keeps it. */
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,  -- UTC 'YYYY-MM-DD HH:MM:SS', same format as r.ts
  scope    TEXT NOT NULL,                            -- 'engine' | app slug ('instagram', 'facebook', 'whatsapp')
  source   TEXT NOT NULL,                            -- subsystem: 'collector' | 'snapshot' | 'p2p' | 'capture' | 'migrations'
  level    TEXT NOT NULL DEFAULT 'info',             -- 'debug' | 'info' | 'warn' | 'error'
  event    TEXT NOT NULL,                            -- STABLE machine key; the thing you GROUP BY
  msg      TEXT,                                     -- human text; may be NULL when event+fields say it all
  fields   TEXT,                                     -- JSON object of structured detail (ids, counts, durations)
  run_id   TEXT,                                     -- groups lines from one session/boot
  origin   TEXT NOT NULL DEFAULT 'local',            -- 'local' | peer id — peer lines MUST never be
                                                     -- conflated with our own, or "is this happening
                                                     -- on other installs?" becomes unanswerable
  seen_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP   -- observedAt, for seed/watermark parity
);
