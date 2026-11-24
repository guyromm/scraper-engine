-- r_retirement (SQLite)
CREATE TABLE IF NOT EXISTS r_retirement (  /* One row per BACKUP or RETIREMENT job over `r`. Written BEFORE any work starts and maintained through the whole lifecycle, so a job interrupted by a crash, a power cut or a stuck OPFS handle is always discoverable afterwards — a run that died mid-delete must never leave the operator guessing what happened to rows that are no longer in `r`. TWO MODES, and the distinction is the whole safety story: mode='backup' exports and verifies and KEEPS EVERY ROW (safe, repeatable, the default); mode='retire' does the identical export+verify and only then deletes, and cannot reach the delete unless verification passed. Selection is recorded as the operator expressed it (ts range, apps, origins) AND as resolved id bounds — ids are pinned at claim time so rows arriving mid-run are never swept up by a ts window that has since moved. Doc lives INSIDE the CREATE so pg_schema_dump keeps it. */
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  mode          TEXT NOT NULL DEFAULT 'backup',   -- 'backup' (export only) | 'retire' (export+verify+delete)
  ts_from       TEXT,                             -- selection as requested (inclusive)
  ts_to         TEXT,                             -- exclusive
  id_from       INTEGER,                          -- resolved bounds — the ACTUAL predicate used
  id_to         INTEGER,
  apps          TEXT,                             -- JSON array of slugs; NULL = all
  origins       TEXT,                             -- JSON array of origins; NULL = all
  est_rows      INTEGER,
  est_bytes     INTEGER,
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending|writing|verifying|deleting|done|error|cancelled
  phase_detail  TEXT,                             -- human progress, e.g. 'writing 412k/1.2M rows'
  export_path   TEXT,                             -- OPFS path of the .jsonl.zst
  export_bytes  INTEGER,
  rows_written  INTEGER NOT NULL DEFAULT 0,
  rows_verified INTEGER NOT NULL DEFAULT 0,       -- rows read BACK out of the export; must equal rows_written
  rows_deleted  INTEGER NOT NULL DEFAULT 0,       -- always 0 in backup mode
  error         TEXT,                             -- nature of the failure, verbatim
  started_at    TEXT,
  finished_at   TEXT
);
