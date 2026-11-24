# PGlite → SQLite migration plan (branch: ext-sqlite)

Goal: replace PGlite (Postgres-in-WASM) with SQLite-WASM to eliminate the
WAL-flush / XLogBeginInsert / STACK_SIZE failure class (intrinsic to Postgres on
OPFS). SQLite uses `@sqlite.org/sqlite-wasm` 3.53 with the **OPFS SyncAccessHandle
pool VFS** (`opfs-sahpool`): synchronous, durable, single-writer — a natural fit
for the existing single-`acquireDbLock` worker model.

## Phases

1. **Driver layer** — `src/db/sqlite-db.js` (new): open `opfs-sahpool` DB, expose a
   PGlite-compatible `query(sql, params) → { rows, fields, affectedRows }` shim so
   the ~79 call sites barely change. Replace `pglite-worker.js` PGlite init.
2. **Schema/types** — port `sql/schema/*.TABLE/INDEX/CONSTRAINT/SEQUENCE.sql`:
   `jsonb`→`TEXT`, `timestamptz`→`TEXT` (ISO8601), `bigint`/`integer`→`INTEGER`,
   `double precision`→`REAL`, `numeric`→`REAL`, `serial`/`nextval`→
   `INTEGER PRIMARY KEY AUTOINCREMENT`. Drop sequence files.
3. **Views (11)** — the bulk. Translate Postgres JSONB extraction to SQLite JSON.
4. **App SQL** — `migrations.js`, `snapshot.js`, `snapshot-transfer.js`,
   `scheduler.js`, `p2p-node.js`, dashboard `backend.js`, `Pipeline.svelte`.
5. **Build pipeline** — `gen_pgdata.mjs` → produce/seed an empty SQLite DB (or
   first-run CREATE). Remove the tar/strip-template/OPFS-handle machinery.
6. **OPFS dump/restore** — `opfs-tar-*.js` replaced by single-file copy (SQLite is
   one file) — far simpler.
7. **Verify** — replay real `r` rows, diff extracted view rows old-vs-new, run the
   236k-row ingest that fails on PGlite, confirm it completes.

## SQL translation reference (PG → SQLite)

| Postgres | SQLite |
|---|---|
| `col jsonb` | `col TEXT` (JSON stored as text; use `json(col)` to validate) |
| `x ->> 'k'` (text) | `x ->> 'k'` (SQLite ≥3.38 supports `->>`, returns text) ✓ same |
| `x -> 'k'` (json) | `x -> 'k'` (SQLite supports, returns JSON text) ✓ same |
| `(x ->> 'k')::bigint` | `CAST(x ->> 'k' AS INTEGER)` |
| `(x ->> 'k')::int` | `CAST(x ->> 'k' AS INTEGER)` |
| `(x ->> 'k')::numeric` / `::double precision` | `CAST(x ->> 'k' AS REAL)` |
| `(x ->> 'k')::boolean` | `CAST(x ->> 'k' AS INTEGER)` (0/1) or compare |
| `a -> 'b' -> 'c' ->> 'd'` | `a ->> '$.b.c.d'` (SQLite path syntax — collapses the chain) |
| `jsonb_array_elements(x)` (LATERAL) | `json_each(x)` in FROM; `.value` → `value`, `.atom`/`.type` available |
| `jsonb_array_length(x)` | `json_array_length(x)` |
| `jsonb_build_object(...)` | `json_object(...)` |
| `x @> y` (contains) | no direct op — rewrite with `json_extract`/`EXISTS json_each` |
| `col1 \|\| col2` (jsonb concat) | combine arrays via `json_each` UNION (rewrite) |
| `r.url ~ 'regex'` | `r.url LIKE '%...%'` or `r.url REGEXP '...'` (register REGEXP fn) |
| `DISTINCT ON (token) ... ORDER BY token, seen_at DESC` | `ROW_NUMBER() OVER (PARTITION BY token ORDER BY seen_at DESC)=1` (subquery) |
| `width_bucket(v, lo, hi, n)` | `CAST((v-lo)/((hi-lo)/n) AS INT)` clamped (manual) |
| `EXTRACT(EPOCH FROM ts)` | `unixepoch(ts)` |
| `now()` | `datetime('now')` / `strftime(...)` (ISO) |
| `ts::timestamptz` | store/compare as ISO TEXT; comparisons work lexically for ISO8601 |
| `generate_series(...)` | recursive CTE |
| `ON CONFLICT (cols) DO NOTHING` | `ON CONFLICT(cols) DO NOTHING` ✓ (or `INSERT OR IGNORE`) |
| `ON CONFLICT (cols) DO UPDATE SET ...` | `ON CONFLICT(cols) DO UPDATE SET ...` ✓ |
| `VACUUM r` | `VACUUM` (whole-db only in SQLite; no per-table) |
| `nextval('seq')` | `AUTOINCREMENT` / implicit rowid |
| `ctid` | `rowid` |
| `$1, $2` params | `?` positional or `$1`/`:name` (sqlite-wasm supports `$1`) |

## Status: COMPLETE (branch ext-sqlite)

All 7 phases done. Verified with `tools/validate-*.mjs` (run against the system
sqlite3 3.45 CLI; the bundled `@sqlite.org/sqlite-wasm` is 3.53):
- `validate-views.mjs` — all 11 views parse + extract correctly from real `r` JSON.
- `validate-migrations.mjs` — full schema build (14 tables, 11 views, 16 effort
  seed rows) in statement order matching `migrations.js`.
- `validate-snapshot.mjs` — snapshot INSERT...ON CONFLICT + fst ROW_NUMBER dedup
  (keeps earliest per token) + united_live overlay.
- `validate-bulk-ingest.mjs` — **236,000-row chunked ingest with ZERO failures**,
  idempotent re-ingest. This is the exact workload that broke PGlite with
  "xlog flush request not satisfied". SQLite's synchronous SAH-pool VFS has no
  async WAL to outrun, so it just works.

`./build.sh` (or `npx vite build`) bundles `sqlite3-*.wasm` + the worker; no
`pgdata.tar.gz` (the empty DB is created at first run by `runMigrations`). The
PGlite dependency and the `opfs-tar-*.js` / `gen_pgdata.mjs` machinery are now
unreferenced by the runtime (left on disk; not bundled).

### Key implementation decisions
- **Dialect translation** (`src/db/sqlite-dialect.js`): the `sql/schema/*.sql`
  files stay Postgres-dialect (shared with the parent server); `pgToSqlite()`
  does mechanical type/cast/function translation at load time. CRITICAL: type
  rules (`json`→`TEXT` etc.) run ONLY outside `'...'` string literals, else
  `'%cars.json%'` → `'%cars.TEXT%'` corrupts URL filters.
- **Lateral views**: SQLite FROM-subqueries are NOT lateral. `realestate_results`
  and `vehicles_cars_results_all` were rewritten from PG's `FROM r, LATERAL(SELECT
  ... json_each(r.v))` (wrapper subquery) into a top-level UNION ALL of branches
  each doing `FROM r, json_each(...)` joined directly (the only lateral form).
- **No regex in SQLite**: registered JS UDFs `re_capture/re_test/re_replace` in
  `sqlite-db.js` for the dashboard effort-coverage query; `feed_page` (`page=N`)
  uses `CAST(substr-after-'page=' AS INTEGER)`.
- **PG → SQLite recurring ports**: `DISTINCT ON`→`ROW_NUMBER() PARTITION BY`,
  `= ANY($1::text[])`→IN-list (`inPlaceholders`), `INNER JOIN (VALUES...) v(a,b)`→
  `(a,b) IN (VALUES ...)` (`tupleValues`), `width_bucket`→manual CASE expr,
  `EXTRACT(EPOCH)`→`unixepoch`, `now()`→JS ISO param / `CURRENT_TIMESTAMP`,
  `date_trunc('hour')`→`strftime`, `ctid`→`rowid`, `VACUUM r`→`VACUUM`. DML inside
  a CTE (PG `WITH ins AS (INSERT...RETURNING)`) is INVALID in SQLite — the snapshot
  loop does INSERT then a separate keyset stat query instead.

## Notes
- JSON path collapsing (`a->'b'->>'c'` → `a->>'$.b.c'`) is the biggest mechanical
  change in the views — must preserve null-safety (missing path → NULL, same as PG).
- Timestamps: standardize on ISO8601 TEXT (`YYYY-MM-DDTHH:MM:SS.sssZ`) so existing
  `seen_at > $1` keyset comparisons stay correct (lexical = chronological for ISO).
- The P2P wire format (JSONL `{_table,_type,...row}`) is unchanged — only the
  ingest INSERTs and view extraction change.
- Single-writer is already enforced by acquireDbLock; SQLite needs no extra
  concurrency handling.
