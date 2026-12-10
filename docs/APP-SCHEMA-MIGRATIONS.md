# App Schema Migrations

Every change to an app's schema ships as a **migration pair** — an UP script and a DOWN script with a
declared **destructive** flag — verified by executing it before it can be published, and applied
automatically on every peer that pulls the new app rev.

## Why

App schema used to be applied only with `CREATE TABLE IF NOT EXISTS`, which does nothing to a table that
already exists. So a column added in a new app rev reached fresh installs but **never existing ones**.
Peers that pulled the rev over P2P ran new code against old tables (dev-b: `fb_reaction_queue` missing
`expected_reactions` / `dry_visits` → capture wedged 2.5 h until a hand-run ALTER), and snapshot seeds from a
newer peer failed to ingest with `no such column`. Nothing recorded which schema version an install was at,
and there was no way back.

## Workflow (app developers)

```bash
# once per app (already done for facebook, instagram, yad2, whatsapp, seloger):
node tools/new-app-migration.mjs apps/<slug> --init

# every schema change:
#  1. edit apps/<slug>/schema/*.TABLE.sql / *.INDEX.sql as usual — it stays the FRESH-INSTALL definition
#  2. scaffold the migration from the diff:
node tools/new-app-migration.mjs apps/<slug> add_dry_visits
#  3. review migrations/NNNN_add_dry_visits.{up,down}.sql (add a backfill if the new column needs one)
#  4. commit both + schema-history.json, then push as usual (./app push, git push p2p://…, git push origin)
```

The scaffolder writes the UP (old→new) and DOWN (new→old) SQL for everything SQLite can do with ALTER
(add/drop table, add/drop column, add/drop/change index), sets the destructive flag (dropping data ⇒ yes),
appends the new version to `migrations/schema-history.json`, and runs the checker. What SQLite cannot ALTER
(changing a column's type or constraints, UNIQUE changes) is written as a `-- TODO` table-rebuild block that
the checker refuses until you write it. `--data` scaffolds a data-only migration (UPDATE/INSERT, no schema
change).

## Format

```
apps/<slug>/migrations/
  schema-history.json          # { format: 1, entries: [ {id: 0, name: 'baseline', spec}, {id: 1, …}, … ] }
  0001_add_dry_visits.up.sql
  0001_add_dry_visits.down.sql
```

- Ids are `0001`, `0002`, … contiguous; `0` is the baseline (the schema when the app adopted migrations) and
  has no files. Names are lowercase `[a-z0-9_]`.
- `schema-history.json` entry *i* is the app's **full declared schema after migration i** (tables, columns,
  UNIQUEs, indexes). The last entry must equal what `schema/` defines.
- Object names in migrations are **unprefixed**, like the schema files; the engine applies the app's
  `tablePrefix` exactly as for `schema/` (including names that only existed in older versions).
- The UP script must start with the header:

```sql
-- @destructive: no
-- @destructive: yes — drops column foo.bar; the down recreates it empty
-- @description: optional free text
```

**Destructive** means the UP discards or irreversibly changes data that existed *before* it ran, so the DOWN
cannot restore it (drop a column/table, narrow a type, lossy UPDATE). Adding a column/table/index is **not**
destructive: the DOWN restores the previous schema with all previous data intact (only data written into the
new structures since the upgrade is lost). The checker *proves* a "no": it seeds a row into every table,
runs UP then DOWN, and fails if any row changed.

## The gate (what refuses a publish)

`tools/check-app-migrations.mjs <appDir> [--rev <commit>] [--base <published commit>]` fails unless:

1. the app is migration-managed (has `schema-history.json`);
2. every migration is an up/down pair, numbered contiguously, with a valid `@destructive` header and no `TODO`;
3. `schema-history.json` lists exactly those migrations, and its last entry equals `schema/` — **schema/ was
   not changed without a migration**;
4. every migration is **executed** against its predecessor schema in an in-memory SQLite: UP must produce the
   next recorded schema, DOWN must restore the previous one, non-destructive ones must preserve every row;
5. with `--base`: no already-published migration or history entry was edited or removed (peers already ran it
   — ship a new migration instead).

It runs automatically on every publish path:

| Path | Where |
|---|---|
| `./app <slug> push` (DB store = P2P distribution; also what `app-dev.sh` uses) | `tools/app.mjs` — `--base` = the rev this DB currently runs |
| `git push p2p://local/<slug>` | `tools/git-remote-p2p.mjs` — `--base` = the published ref |
| `git push` to any remote (origin, …) | app repos' `pre-push` hook — `tools/hooks/app/pre-push`, installed by `tools/install-app-hooks.sh` |

`app-dev.sh` stops (no enable, no collector reload) when its push is refused. Emergency override, loud and
never default: `ALLOW_UNMIGRATED_SCHEMA=1`.

## On the receiving side (every peer)

`applyScraperPackage` (boot, `scraper:enable`, re-instantiate after a P2P merge) runs
`src/db/app-migrations.js` around the TABLE phase. Applied migrations are recorded in the engine table
`app_migration` (one row per app × id, with the DOWN script stored for later rollback).

| Mode | When | What happens |
|---|---|---|
| `fresh` | no app tables yet | `schema/` creates the latest shape; all versions recorded as applied |
| `adopt` | tables exist, never migrated (pre-migration install) | find the history entry matching the live tables, record up to it, run the rest |
| `adopt-unmatched` | live shape matches no recorded version | record all; the drift step below reconciles what it can (logged) |
| `upgrade` | normal | run every migration newer than the newest recorded one |
| `invalid` | malformed package | apply **no** migration (logged as an error); tables still created |

- Each migration runs in its own `SAVEPOINT`; a failure rolls it back, stops the later ones, and is logged —
  it never aborts the package (a failed app instantiate holds capture dead).
- App views are dropped before pending migrations run (a view blocks DROP/RENAME COLUMN) and recreated in the
  same instantiate.
- **Destructive migrations are never auto-applied.** They wait for consent:
  `scraper:migrate-consent {slug, migrationId}` (sets `_meta app_migration_consent:<slug>:<id>` and re-instantiates).
  Until then the app runs on the old schema; status shows them as pending.
- **Heavy is measured, not guessed (#722/1, guy 12-10).** Definitions:
  - **destructive** = the UP discards data the DOWN cannot restore (DROP COLUMN/TABLE, narrowing, lossy UPDATE).
    Always waits for consent, whatever the size.
  - **heavy** = the UP rewrites or scans a whole table: CREATE INDEX, DROP COLUMN, a table rebuild, UPDATE/DELETE
    over it, INSERT…SELECT from it, REINDEX/VACUUM.
  - **Author:** declare it with `-- @heavy: yes — <what>; <table> has ~N rows on the largest instance (est. T s)`.
    The publish checker still refuses an undeclared rewrite of a `*_snapshot` table, so the estimate is on record.
  - **Runner, on each instance:** it measures every table the UP touches (`MAX(rowid)`, one seek). When all are under
    `_meta app_migration_heavy_rows` (default **200,000 rows**, roughly a few seconds of index build in SQLite-WASM),
    the migration **applies without consent**. The log says "heavy by rule … but small on this instance:
    `<table>=<rows>`". At or over the line it waits for `scraper:migrate-consent {slug, migrationId}` as before.
    Precedents: websites 0002 (936 rows, < 1 s) wrongly waited on both hosts; yad2 0006 (~75 GB) rightly needed
    consent (711 s).
  - The engine's own `r` rule below is unchanged: `r` is always big.
- A published migration whose UP text later changed is detected by checksum and logged; it is not re-run.
- An older app rev on a newer DB (rollback of code only) is left alone and logged.
- **Drift step** (after migrations): columns/indexes the declared schema has but the table lacks are added;
  undeclared indexes that are **exact duplicates** of a declared one are dropped (indexes hold no data — this
  removed 12 `fb_fb_`/`ig_ig_`/`yad2_yad2_` duplicates a double-prefix bug had installed); anything else that
  differs is logged as a warning. Drift means a schema change shipped without a migration — the gate exists
  so this never happens for new revs.

Worker messages: `scraper:migrations {slug}` (status: ledger + pending + consent state),
`scraper:migrate-consent {slug, migrationId}`, `scraper:migrate-down {slug, to, oid?, force?}` (rollback via the stored
DOWN scripts, newest first; destructive ones need `force`; pass `oid` = the app rev to stand up afterwards,
otherwise the current package re-applies the ups on its next instantiate).

## Re-baselining a history (epochs, 2026-11-22)

A package can restart its migration history: `node tools/new-app-migration.mjs <dir> --rebaseline` writes a
new `schema-history.json` with `"epoch": N+1` and ONE entry, the id-0 baseline, equal to the last recorded
schema; it deletes the old `NNNN_*.sql` files. It refuses while `schema/` holds an unrecorded change. Use it on
an export tree (the public repos, #185), or in a coordinated cutover of every instance, never on one instance
alone.

On each install (the runner, `src/db/app-migrations.js`):
- the DB's epoch per package is `_meta app_migration_epoch:<slug>` (absent = 0);
- **package epoch > DB epoch**: the live tables are matched against the new history (as in `adopt`). On a match
  the old ledger rows are kept, renamed to app `<slug>@epoch<N>` (their DOWN scripts stay readable), the new
  entries up to the match are recorded (`how = 'rebaselined'`), the epoch is stored, and later migrations run
  as usual. **No match: nothing is recorded or applied and the package is blocked** (`engine_migration_blocked`
  for the engine), so an install that was not at the old head is never silently stamped;
- **package epoch < DB epoch** (old code on a re-baselined DB): nothing is applied, a warning is logged;
- a fresh install records the package's epoch.

The gate: with `--base`, an epoch step of exactly 1 retires the published migrations as a whole, provided the
new entry 0 equals the base's last entry exactly (otherwise installs at that head would block). An epoch never
goes down. Test: `tools/test-migration-epoch.mjs`.

Why epochs exist: an install's ledger holds the old ids (engine 0..13). Without an epoch, a re-baselined package
(only id 0) looks "behind" the DB, and its later migrations 1, 2, ... would be skipped, since those ids are
already in the ledger.

## Mixed versions across P2P peers

- **Newer → older peer:** a seed produced by a newer app schema carries columns the receiver lacks. Ingest
  (`snapshotIngest`, `ingestBatch`, `tools/snap-restore.mjs`) keeps only the columns the local table has and
  logs the dropped ones. Those values are not recovered later (rows dedupe on conflict), so upgrade the app on
  the receiver to keep them; the seed catalog advertises the producing app/engine sha per table
  (`producedBySha` / `producedByEngineSha`) for deciding that.
- **Older → newer peer:** missing columns take their defaults; nothing to do.
- **Export (sync-push to PostgREST):** columns the remote doesn't have make it reject the whole batch, so
  engine-local columns are stripped before POST (`NOT_PUSHED` in `src/offscreen/sync-push.js`). A new app
  column that should reach a remote needs the remote table migrated too.

## The engine's own schema (2026-10-08)

The engine (`sql/schema/`, unprefixed) uses the same system. Its package is `sql/schema/` +
`sql/migrations/` (`schema-history.json` + `NNNN_name.{up,down}.sql`); the tools detect the engine repo
root, so the workflow is the app one with `.` as the directory:

```bash
# edit sql/schema/*.TABLE.sql / *.INDEX.sql, then:
node tools/new-app-migration.mjs . add_foo
node tools/check-app-migrations.mjs .
```

- **Applied automatically at boot** on every peer: `runMigrations` → `applyEngineSchema` runs the bundled
  engine migrations around the TABLE phase (same runner, ledger rows with `app = 'engine'`). A peer gets
  them the moment `engine-autoupdate` rebuilds onto the new rev — which first runs the checker on the
  incoming rev (HALT + alert on failure) and afterwards alerts if a migration is waiting for consent.
- **Gated** on every engine publish path: `git push p2p://local/engine` (git-remote-p2p), `./app engine
  push`, and the engine repo's pre-push hook (`tools/hooks/engine/pre-push`, installed by
  `tools/install-app-hooks.sh`).
- **`@heavy`** — the engine owns `r` (100+ GB). An UP that rewrites or scans it (UPDATE/DELETE, DROP
  COLUMN, CREATE INDEX on `r`, INSERT…SELECT from it, VACUUM) must declare
  `-- @heavy: yes — <what and why>`; the checker refuses it otherwise, and the runner treats an
  undeclared one as heavy anyway. Heavy migrations, like destructive ones, are **never auto-applied** —
  at boot one would hold the single connection for the whole table (the r.op backfill: ~2 h, capture
  dead). They wait for `scraper:migrate-consent {slug:'engine', migrationId}`. Prefer an additive column + a
  resumable background backfill (r.op / r.app in `migrations.js`).
- Blocked or invalid engine migrations are recorded in `_meta engine_migration_blocked` (JSON).
- `scraper:migrations` / `scraper:migrate-consent` / `scraper:migrate-down` accept `slug: 'engine'`. A
  rollback only sticks once an engine build at the target schema version is installed — the running
  build re-applies its migrations on the next boot.
- The hand-written v15–v24 steps and `SCHEMA_VERSION` in `migrations.js` predate this and are frozen; new
  engine schema changes go through `sql/migrations` only. Baseline = `sql/schema` as of 2026-10-08
  (25 tables, 17 indexes).

## Engine-owned columns

`produced_by_app_rev` / `produced_by_engine_rev` (per-row producing-version stamps, see `snapshot.js`) are
added by the engine to every snapshot table, not declared by apps, and ignored by all schema comparisons
(`ENGINE_OWNED_COLUMNS` in `src/shared/app-schema.js`).

## Limits

- `ALTER TABLE ADD COLUMN` cannot add a PRIMARY KEY/UNIQUE column, a non-constant DEFAULT
  (`CURRENT_TIMESTAMP`), or NOT NULL without a constant default. Upgraded installs then differ slightly from
  fresh ones (reported as warnings, not errors); otherwise use a table rebuild.
- `DROP COLUMN` and table rebuilds rewrite the whole table and hold the single DB connection for the duration
  — on a multi-GB table that stalls capture. Prefer additive changes; schedule rebuilds deliberately.
- Verification uses a schema rebuilt from the recorded spec: CHECK constraints, collations and AUTOINCREMENT
  are not reproduced.

## Files

`src/shared/app-schema.js` (format, validation, prefixing, introspection, comparison, big-table detection —
shared by engine and tools), `src/db/app-migrations.js` (runner, status, rollback), `src/db/migrations.js` (`applyScraperPackage`),
`sql/schema/app_migration.TABLE.sql` (ledger), `tools/check-app-migrations.mjs`, `tools/new-app-migration.mjs`,
`tools/app-schema-lib.mjs`, `tools/hooks/app/pre-push`, `tools/install-app-hooks.sh`.
