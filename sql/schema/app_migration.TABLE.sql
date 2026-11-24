-- app_migration (SQLite)
CREATE TABLE IF NOT EXISTS app_migration (  /* Ledger of APP schema migrations applied to THIS database, one row per (app, migration id). Written by the migration runner (src/db/app-migrations.js) when an app package is instantiated (boot / enable / re-instantiate after a P2P merge). id 0 is the app's schema-history baseline. down_sql is the migration's DOWN script stored at apply time (already prefixed), so a later downgrade still works after the newer package is gone. See docs/APP-SCHEMA-MIGRATIONS.md. */
  app           TEXT    NOT NULL,               -- app slug (scraper.id), e.g. 'facebook'; 'engine' = the engine's own schema (sql/migrations)
  id            INTEGER NOT NULL,               -- migration number (0 = baseline)
  name          TEXT,                           -- migration name, e.g. 'add_dry_visits'
  destructive   INTEGER NOT NULL DEFAULT 0,     -- 1 = the UP discarded data its DOWN cannot restore (from the -- @destructive header)
  up_checksum   TEXT,                           -- sha256 of the UP script as applied; a later mismatch means a published migration was edited
  down_sql      TEXT,                           -- the prefixed DOWN script, kept for rollback
  applied_sha   TEXT,                           -- app installed_sha that applied/recorded it
  how           TEXT,                           -- 'up' (ran) | 'fresh' (new install, schema files already at this version) | 'adopted' | 'adopted-unmatched'
  applied_at    TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (app, id)
);
