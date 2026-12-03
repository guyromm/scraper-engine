# How to write a scraper-engine app (HARD RULES)

Every app under `apps/<slug>/` is built the same way. Read this before you write the first line of a new
app, and again before you add a new kind of data to an existing one. Companion docs:
- `docs/APP-COLLECTOR-RULES.md`: how the collector must behave (yield, no hangs, backoff, escalation).
- `docs/APP-SCHEMA-MIGRATIONS.md`: every schema change ships an UP + DOWN migration.

**What this doc is paying for (2026-11-30).** The first LinkedIn revision had its collector read
the captured page from `r`, parse it in JavaScript and INSERT people into a table. It did not use a view and a
snapshot like every other app. The maintainer caught it in review: "why did you diverge? don't we have directives on how to
write apps?" The pipeline was only implied: the source-of-truth rule in CLAUDE.md says "r -> app VIEWS -> SNAPSHOT
tables", but nothing said the collector must never write data. Now it does.

## 1. THE PIPELINE IS FIXED: traffic -> r -> VIEW -> snapshotMap -> *_snapshot

```
site <-> browser traffic --capture (manifest.match)--> r (raw responses, op-tagged)
      --> app VIEW over r (SQL)  --snapshotMap (engine ingest, every snapshot tick)--> <prefix>_<name>_snapshot
```

- **Data is parsed ONLY in a SQL VIEW over `r`.** Use the JSON functions (`json_extract`, `json_each`, `json_tree`)
  for JSON. For text, use the engine's regex functions `re_capture(text, pattern[, group])`,
  `re_test(text, pattern)` and `re_replace(text, pattern, repl)` (JS RegExp semantics), plus
  `url_decode` and `b64_decode`.
- **Data lands ONLY through `manifest.snapshotMap`.** The engine's snapshot ingest INSERTs the view's rows into the
  snapshot table. You get, for free:
  - incremental ingest by `req_id`;
  - per-row producing-version stamps;
  - P2P seeding (unless `"p2p": false`);
  - sync-push export;
  - re-derivation: fix the view and the next tick re-reads the captures. No re-visit is needed, and old captures
    can be re-parsed.
- **The collector NEVER parses a response and NEVER writes a data row.** Not from `r`, not from the DOM, not
  "just for this site". The collector may write only:
  - its work state: queues, targets, cooldowns, attempt counters (e.g. `fb_reaction_queue`, `ig_collection_target`);
  - its attempt log: `<prefix>_collector_diag`, `<prefix>_visits`;
  - `_meta` keys it owns, and the `log` table.
  It may READ views and snapshots to decide what to do next, e.g. "how many results did this page hold".
- **The DOM is for driving only** (CLAUDE.md, source-of-truth rule). Never read data values from it.

**The one exception** is a site whose data never crosses the network in a capturable form. WhatsApp's messages arrive
over an end-to-end encrypted websocket, so its MAIN-world Store hook writes `wa_*_raw` tables. Any NEW exception
needs the maintainer's explicit yes first, and you must show the traffic really has no usable copy.

"The response is HTML, not JSON" is NOT an exception to the rule that the collector writes no data. See section 2
and 1b.

## 1b. REGISTERED PARSERS: the JS form of the same pipeline (for HTML and stream responses)

SQL views stay the default, and the only form for JSON. For a response SQL handles badly, an app may register a JS
parser instead; examples are server-rendered HTML and React server-component / octet-stream streams. The maintainer
approved this on 2026-11-30. A registered parser follows the same rules as a view:

- **Declared in the manifest, next to snapshotMap,** with its input op(s) and its output table:
  ```json
  "parsers": { "entry": "parsers/bundle.js",
               "items": [{ "name": "connections", "ops": ["LIPeopleSearch"], "table": "connections_snapshot",
                           "conflict": "(handle, seen_at)", "version": "1", "batch": 5 }] }
  ```
  The bundle (IIFE, like the collector) assigns `self.__parsers = { connections: (row) => [ {...}, ... ] }`.
- **The ENGINE runs it,** never the collector:
  - The compute framework (`src/offscreen/compute-worker.js`, every compute tick) reads `r` rows of the declared ops
    above the parser's cursor: one `r_op_id_idx` seek per op, oldest first, `batch` rows at a time.
  - It calls the parser in the compute sandbox on each row, `{id, ts, url, s, op, v}`.
  - It upserts every returned object into `<prefix><table>`. Only the table's columns are used. `req_id` = r.id and
    `seen_at` = r.ts, unless the parser sets them. The write is `ON CONFLICT <conflict> DO UPDATE`.
  - The cursor lives in `compute_job_state` (job `parser:<name>`, value `<version>:<r.id>`).
- **Pure and deterministic:** the function gets one row and nothing else (no DB, no network, no clock, no random).
  The same capture always gives the same output.
- **Re-runnable:** bump `version` and the engine restarts the cursor at 0. It re-parses every stored capture and
  REPLACES the earlier output; no re-visit is needed.
- **Failures are loud, not fatal:** a row whose parse throws is written to `log` (level error), to the job's
  `last_error`, and to a cumulative per-version record (`_meta parser_errors:<slug>:<name>`), then skipped. The
  app's Data tab shows each parser's cursor and its failed rows. The next version bump parses them again.
- **Bounded batches:** `batch` rows (1-50, default 5) and at most `maxBatchBytes` of `v` per batch (default 8 MB,
  256 KB-32 MB; at least one row), because the batch is copied into the sandbox.
- **The collector still writes no data rows.** To know how many results a page held, it waits until the parser's
  cursor has passed the page's r.id, then counts the output table WHERE req_id = that r.id.
- The output table is an ordinary snapshot table (section 4: uidx on the conflict key, req_id index). It has NO
  snapshotMap entry: the parser is its ingest. One producer per table, either a view or a parser, never both.
- Test the parse function offline on real captured rows (`tools/db.mjs --json`). Then verify live: the cursor
  advances, the table fills, and `log` shows no parser errors.

## 2. CHOOSE THE CAPTURE FORM (manifest.match), then write the view for it

Look at the real traffic first (`r` rows for the page, `op` grouped), then pick the narrowest form:

| What the site sends | Manifest | What `r.v` holds | The view reads it with |
|---|---|---|---|
| JSON / GraphQL API responses | host in `match.hosts` (capture is host-wide) | the JSON body | JSON functions |
| Next.js page (`__NEXT_DATA__`) | `match.capture: [{urlRegex}]` | the extracted JSON | JSON functions |
| HTML with the data in `<script type="application/json">` blocks | `match.rawHtml: [{urlRegex, jsonScriptMarkers: ["..."]}]` | a JSON array of the matching blocks only | `json_tree` / `json_each` (example: FB `event_pages`) |
| HTML with no JSON carrying the data (server-rendered markup) | `match.rawHtml: [{urlRegex}]` | the document, verbatim | a registered JS parser (section 1b, example: LinkedIn `connections`), or a view with `re_capture`/`re_replace` when the fields are simple |

- Give every captured page or op a name with `match.opRules: [{match, op}]`. The view seeks on `r.op = '<Op>'`
  (index `r_op_id_idx`).
- Prefer `jsonScriptMarkers` over a verbatim document whenever a JSON block holds the data. It stores ~140 KB instead
  of ~5 MB per page.

## 3. THE VIEW

Template (see `apps/facebook/schema/event_pages.VIEW.sql`, `apps/linkedin/schema/connections.VIEW.sql`):

```sql
CREATE VIEW things AS
 -- What it is, where it comes from (op, capture form), what it deliberately leaves out.   <- docs INSIDE the CREATE
 WITH pages AS (
   SELECT r.id AS req_id, r.ts AS seen_at, r.url AS page_url, r.v AS v
   FROM r
   WHERE r.op = 'XyzThing'                                              /* r_op_id_idx seek */
     AND r.s = 200
     AND r.id > MAX(COALESCE((SELECT MAX(req_id) FROM things_snapshot), 0),
                    COALESCE((SELECT CAST(value AS INTEGER) FROM _meta WHERE key = 'scan_floor:<prefix>_things_snapshot'), 0))
 ), ...
 SELECT <key cols>, ..., seen_at, req_id FROM ...;
```

- **Emit `req_id` (the r.id) and `seen_at` (r.ts).** `req_id` is the ingest watermark; every snapshot table stores it.
- **Self-floored:**
  - The view starts above `MAX(req_id)` of its own snapshot and above `scan_floor:<table>`. The engine detects that
    floor and lets the view drive, and advances `scan_floor` past pages that yield no row.
  - Add a `LIMIT` only together with the engine's `scan_cap` protocol (see `src/worker/snapshot.js`).
  - Without a LIMIT, one pass must stay cheap: estimate pages per tick times cost per page.
- **Query discipline (CLAUDE.md):**
  - Seek on `op`, bound by `id`. Never `LIKE '%..%'` over `r`.
  - Parse each page once: `MATERIALIZED` CTE for `json_tree` or regex work used by several columns.
- **Docs go INSIDE the CREATE** (schema-comments rule); text outside it is lost on the next schema dump.
- **PREFIXER TRAP:** the installer prefixes every bare app object name in the view text, even inside string literals
  and comments.
  - `'mutual connections'` became `'mutual li_connections'` and broke the regex. Never write an app object name as a
    whole word inside a literal.
  - Write `_meta` keys with the prefix already applied (`'scan_floor:li_connections_snapshot'`).
  - After install, check the installed text: `SELECT sql FROM sqlite_master WHERE name = '<prefix>_things'`.
- **Verify before you ship:**
  - Run the view offline (node:sqlite with the same regex functions) over real captured `r` rows exported with
    `tools/db.mjs --json`.
  - Then run it in the live DB after install.

## 4. THE SNAPSHOT TABLE AND THE snapshotMap ENTRY

- `schema/things_snapshot.TABLE.sql`:
  - columns = the view's columns (ingest is by column name), with a doc comment inside the CREATE;
  - plus `imported_at, import_source, import_peer_id, import_peer_name` (P2P import bookkeeping).
- `schema/things_snapshot_uidx.INDEX.sql`: a UNIQUE index on the conflict key, normally `(<entity key>, seen_at)`
  (one row per sighting).
- `schema/things_snapshot_reqid_idx.INDEX.sql`: `ON things_snapshot (req_id)`, for the view's floor.
- The manifest entry:
  ```json
  "snapshotMap": [{ "view": "things", "table": "things_snapshot", "conflict": "(thing_id, seen_at)",
                    "observedAt": "seen_at" }]
  ```
  Add `"p2p": false` to keep a table off P2P (never seeded, served or routed; still dumped and backed up). Use it for
  personal or account data, e.g. codes read from the account's own inbox. The older `localOnly` key found on many
  manifests means nothing to the engine; do not rely on it.
- Run a snapshot tick to verify the ingest:
  1. Send the offscreen document a `{type: 'snap:run'}` message (dev only), or wait for the next tick.
  2. The snapshot fills.
  3. The floored view then returns 0 rows.

## 5. THE COLLECTOR (content/index.js)

- Follows `docs/APP-COLLECTOR-RULES.md` (yield, timeboxes, backoff, attempt log with identity + outcome).
- **Bundled IIFE** (`vite.collector.config.js` -> `content/collector.bundle.js`). Commit the bundle with the source;
  raw ESM imports fail silently.
- Drives the site so the site makes its own requests (navigate, click a real control, scroll). CDP input is never
  a collection mechanism.
- Every new page-load surface must fit inside that account's existing page-load budget (e.g. FB
  `fb_page_loads_per_hour`, the per-surface hourly caps).
- Decides "ok / empty / end of list" from the VIEW or the snapshot, never from a JS re-parse of the response, and
  never from the DOM.

## 6. SCHEMA, DEPLOY, REVIEW

1. Schema change: edit `schema/`, then `node tools/new-app-migration.mjs apps/<slug> <name>`. Review the generated
   UP/DOWN; it writes DROP+CREATE where a RENAME keeps data, so hand-edit those.
2. Run `node tools/check-app-migrations.mjs apps/<slug>`.
3. Deploy first:
   - branch -> merge into master `--no-ff` -> bundle -> `git push` to `p2p://local/<slug>`;
   - `./app <slug> install master` -> `scraper:enable`;
   - verify:
     - `scraper.installed_sha`;
     - `app_migration` rows;
     - the installed view text;
     - view rows;
     - a snapshot tick;
     - capture freshness;
     - the collector's next attempt-log row.
4. Then `board review submit` (base = the commit before the change, say it is live) and `board review merged`.

## Checklist (answer every line before the first commit of a new app or data kind)

- [ ] Which `r.op` carries the data, in which capture form (section 2)? Did I look at the real traffic?
- [ ] Is every data field produced by a SQL VIEW over `r` (self-floored, emitting `req_id` and `seen_at`) or, for HTML/streams,
      by a registered parser (section 1b)?
- [ ] Does a `snapshotMap` entry (or the parser's declaration) move it into a `*_snapshot` table with a unique conflict
      index and a req_id index?
- [ ] Does the collector write ONLY queues / targets / attempt logs / `_meta` (no data rows, no JS parsing)?
- [ ] Do the view's literals avoid bare app object names (prefixer trap), and did I check the installed text?
- [ ] Did I verify the view offline on real captures AND live, and see one snapshot tick ingest it?
