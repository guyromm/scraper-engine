# Parent (server) vs ext-pg (self-contained) Feature Parity

Last updated: 2026-06-05 (session 3 — all "Nice to have" items completed)

## Architecture mapping

| Layer          | Parent repo                                                       | ext-pg                                         |
|----------------|-------------------------------------------------------------------|------------------------------------------------|
| Database       | PostgreSQL (server)                                               | PGlite (OPFS in browser)                       |
| API            | PostgREST (HTTP REST)                                             | Direct SQL via message port                    |
| Web UI         | `web/src/` Svelte SPA (server-hosted)                             | `src/dashboard/` Svelte SPA (extension page)   |
| Collector      | `extension/content.js` (talks to PostgREST)                       | `src/content/index.js` (talks to PGlite)       |
| Capture        | `extension/background.js` (POSTs to PostgREST)                    | `src/background/` (relays to offscreen worker) |
| Scheduled jobs | Server cron / tmux workers (matview refresh, snapshot, cleanup)   | `src/worker/scheduler.js` (in PGlite worker)   |
| Auth           | JWT via PostgREST + `auth` schema                                 | None (single-user, local)                      |
| Notifications  | `notification_rule` / `notification_sent` tables + monitor worker | None                                           |

---

## 1. Entities

### Tables / materialized views

| Entity                                             | Parent    | ext-pg | Notes                                                                                        |
|----------------------------------------------------|:---------:|:------:|----------------------------------------------------------------------------------------------|
| `r`                                                | Y         | Y      | Parent has trigger `r_stamp_metadata_trg` + function; ext-pg has plain table                 |
| `collection_effort`                                | Y         | Y      | ext-pg has extra columns (see below)                                                         |
| `_meta`                                            | Y         | Y      | =                                                                                            |
| `log`                                              | Y         | Y      | =                                                                                            |
| `vehicles_cars_results_all_snapshot`               | Y         | Y      | =                                                                                            |
| `vehicles_cars_items_all_snapshot`                 | Y         | Y      | =                                                                                            |
| `vehicles_cars_united_mat`                         | MAT VIEW  | TABLE  | Parent refreshes via `REFRESH MATERIALIZED VIEW CONCURRENTLY`; ext-pg does `DELETE + INSERT` |
| `vehicles_cars_filter_agg`                         | X         | Y      | ext-pg pre-aggregates for fast filter panel; parent uses matview pair below                  |
| `vehicles_cars_filter_options`                     | MAT VIEW  | X      | Parent serves filter chips from precomputed matview                                          |
| `vehicles_cars_filter_bounds`                      | MAT VIEW  | X      | Parent serves slider bounds from precomputed matview                                         |
| `vehicles_cars_stats`                              | VIEW      | X      | Server-side stats aggregation with trimmed_avg                                               |
| `realestate_results_all_snapshot`                  | Y         | Y      | =                                                                                            |
| `realestate_rent_results_all_snapshot`             | Y         | X      | Parent tracks rent-only snapshot separately                                                  |
| `realestate_recommendations_listings_all_snapshot` | Y         | Y      | =                                                                                            |
| `realestate_dates_by_token`                        | MAT VIEW  | TABLE  | Backfilled created/updated/rebounced/ends dates; refreshed in scheduler                      |
| `realestate_results_fst`                           | MAT VIEW  | VIEW   | Parent is concurrent matview; ext-pg is a plain view                                         |
| `realestate_results_fst_geo`                       | VIEW      | N/A    | Parent needs separate geo view; ext-pg's MapView queries main view directly with lat/lon     |
| `realestate_filter_options`                        | MAT VIEW  | X      |                                                                                              |
| `realestate_filter_bounds`                         | MAT VIEW  | X      |                                                                                              |
| `realestate_stats`                                 | VIEW      | X      | Server-side stats with trimmed_avg                                                           |
| `realestate_in_poly()`                             | FUNCTION  | X      | Polygon-filtered RPC                                                                         |
| `realestate_stats_in_poly()`                       | FUNCTION  | X      | Polygon-filtered stats RPC                                                                   |
| `vehicles_cars_united`                             | VIEW      | X      | Live union of mat + recent (ext-pg uses `_live` instead)                                     |
| `vehicles_cars_united_live`                        | VIEW      | Y      | Real-time overlay — unions mat with fresh snapshot rows not yet in mat                       |
| `vehicles_cars_items_lst` / `results_lst`          | VIEW      | X      | "Last-seen" views for dedup                                                                  |
| `vehicles_cars_results_details`                    | VIEW      | X      | Expanded details for DataTable tabs                                                          |
| `vehicles_cars_items_details`                      | VIEW      | X      |                                                                                              |
| `vehicles_cars_results_items`                      | VIEW      | X      | Joined results+items                                                                         |
| `claim_next_effort()`                              | FUNCTION  | X      | Server-side effort claiming (multi-worker)                                                   |
| `complete_effort()`                                | FUNCTION  | X      | Server-side effort completion                                                                |
| `ingest_rate_hourly`                               | VIEW      | INLINE | Inline SQL in Pipeline.svelte (date_trunc hourly bucketing)                                  |
| `pipeline_coverage`                                | VIEW      | Y      | Coverage stats with per-column population pills                                              |
| `*_writes_hourly` views                            | Y (many)  | INLINE | Inline SQL in Pipeline.svelte (functionally equivalent)                                      |
| `notification_rule` / `notification_sent`          | Y         | X      | Price-drop / new-listing alerts                                                              |
| `collection_effort_status`                         | VIEW      | CTE    | Effort dashboard backing — ext-pg uses inline CTE in Efforts.svelte                         |
| `trimmed_avg`                                      | AGGREGATE | X      | Custom aggregate for outlier-resistant stats                                                 |
| `users` / auth schema                              | Y         | X      | N/A (single-user extension)                                                                  |

### `collection_effort` columns

| Column                                               | Parent | ext-pg | Notes                                 |
|------------------------------------------------------|:------:|:------:|---------------------------------------|
| `effort, path_prefix, enter_items, enabled, pace_ms` | Y      | Y      | =                                     |
| `item_dedup_snapshot, item_dedup_recent, worker`     | Y      | Y      | =                                     |
| `feed_page_cap`                                      | Y      | Y      | =                                     |
| `note`                                               | X      | Y      | ext-pg only                           |
| `claimed_by, claimed_at`                             | Y      | Y      | Parent uses for multi-worker claiming |
| `last_attempt_at`                                    | Y      | Y      | =                                     |
| `last_completed_at`                                  | Y      | Y      | =                                     |
| `last_orphan_at, last_orphan_url`                    | Y      | Y      | =                                     |
| `updated_at`                                         | X      | Y      | ext-pg only                           |

---

## 2. Collection Logic (`extension/content.js` vs `src/content/index.js`)

| Feature                                           | Parent        | ext-pg     | Notes                                                                             |
|---------------------------------------------------|:-------------:|:----------:|-----------------------------------------------------------------------------------|
| Worker label persistence (chrome.storage)         | Y             | Y          | =                                                                                 |
| `fetchEfforts()` from backend                     | Y (PostgREST) | Y (PGlite) |                                                                                   |
| `DEFAULT_EFFORTS` fallback (14 efforts)           | Y             | Y          | =                                                                                 |
| Per-effort `feed_page_cap`                        | Y             | Y          | =                                                                                 |
| `currentEffort()` (longest path_prefix match)     | Y             | Y          | =                                                                                 |
| `rotateEffort()` with navigation                  | Y             | Y          | Parent navigates to `origin + path_prefix`; ext-pg uses `location.href` with hash |
| `reconcilePendingEffort()` (orphan detection)     | Y             | Y          | Parent PATCHes via PostgREST; ext-pg UPDATEs via `dbExec()`                       |
| `markEffortCompleted()`                           | Y             | Y          | Stamps `last_completed_at` after sweep                                            |
| Rotation cooldown (`ROTATION_COOLDOWN_MS = 5min`) | Y             | Y          | Prevents ping-pong between efforts                                                |
| `visited_efforts` tracking in localStorage        | Y             | Y          | Backs the cooldown                                                                |
| Hang detection (`attempt_in_progress` marker)     | Y             | Y          | Detects crashed sweeps                                                            |
| `hung_efforts` tracking + grace period (10min)    | Y             | Y          | Prevents re-entering hung effort                                                  |
| `walkFeed()` fetch-based (`_next/data/` endpoint) | Y             | **X**      | ext-pg uses navigation-based (reads `__NEXT_DATA__` from DOM)                     |
| `walkFeed()` navigation-based (`location.href`)   | X             | Y          | Architecturally different approach                                                |
| `walkFailStreak` (3 failures = rotate)            | Y             | Y          | =                                                                                 |
| `countListings()` / `getTotalPages()`             | Y             | Y          | =                                                                                 |
| `buildId()` extraction                            | Y             | **X**      | Only needed for fetch-based walkFeed                                              |
| Date-backfill loop (realestate)                   | Y             | Y          | =                                                                                 |
| `extractRealestateTokens()`                       | Y             | Y          | =                                                                                 |
| `enqueueDateBackfill()` + TTL-based dedup         | Y             | Y          | =                                                                                 |
| `enter_items` support (open item pages)           | Y             | Y          | =                                                                                 |
| `tryOpenNextItem()` with dedup                    | Y             | Y          | =                                                                                 |
| `fetchKnownTokens()` (snapshot + recent dedup)    | Y             | Y          | =                                                                                 |
| SPA URL poll interval                             | Y             | Y          | =                                                                                 |
| `chrome.storage.onChanged` listener               | Y             | Y          | =                                                                                 |
| Badge (effort + page on extension icon)           | Y             | Y          | =                                                                                 |

---

## 3. Web UI: Routes / Tabs

| Route                                          | Parent | ext-pg | Notes                                                                  |
|------------------------------------------------|:------:|:------:|------------------------------------------------------------------------|
| Category tabs (vehicles-cars, realestate)      | Y      | Y      | =                                                                      |
| United / Listings view                         | Y      | Y      | =                                                                      |
| Chart (ScatterChart)                           | Y      | Y      | =                                                                      |
| Stats                                          | Y      | Y      | Parent uses server-side aggregation; ext-pg does client-side           |
| Map                                            | Y      | Y      | maplibre-gl with polygon lasso, color picker, tooltips                 |
| DataTable tabs (results, items, results+items) | Y      | **X**  | Parent has `results`, `items`, `results_items` tabs for cars           |
| Efforts                                        | Y      | Y      | Parent reads `collection_effort_status` VIEW; ext-pg uses inline query |
| Pipeline                                       | Y      | Y      | Both have pipeline view; ext-pg also has SQL-backed coverage pills     |
| Login                                          | Y      | X      | N/A (no auth in ext-pg)                                                |
| SQL Console                                    | Y      | Y      | =                                                                      |
| Logs                                           | Y      | Y      | =                                                                      |
| DB Info                                        | Y      | Y      | =                                                                      |

---

## 4. Per-Component Comparison

### `categories.js`

| Feature                                                | Parent                                                                          | ext-pg                     | Notes                                                          |
|--------------------------------------------------------|:-------------------------------------------------------------------------------:|:--------------------------:|----------------------------------------------------------------|
| Cars: `endpoint`                                       | `vehicles_cars_united`                                                          | `vehicles_cars_united_mat` | Parent has live overlay view                                   |
| Cars: `liveEndpoint` (mat/live toggle)                 | Y                                                                               | Y                          | Source toggle in FiltersPanel, `vehicles_cars_united_live` view |
| Cars: `aggregate.optionsEndpoint` / `boundsEndpoint`   | Y                                                                               | X                          | Parent uses server matviews; ext-pg uses `filterAgg` table     |
| Cars: `selectCols`                                     | string                                                                          | array                      | Cosmetic — same columns                                        |
| Cars: `tabs` (results, items, results_items)           | Y                                                                               | X                          | ext-pg only has united, chart, stats                           |
| Cars: `stats.endpoint` + `aggExpr` (server-side)       | Y                                                                               | X                          | Parent uses PostgREST aggregation                              |
| Cars: `stats.columns` with `agg` (client-side)         | X                                                                               | Y                          | ext-pg computes stats client-side                              |
| Realestate: `selectCols` date columns                  | Y (`created_at, updated_at, rebounced_at, ends_at, dwell_hours, discovered_at`) | Y                          | Dates pipeline feeds realestate_results_fst via dates_by_token |
| Realestate: `rpc.rowsWithPolygon` / `statsWithPolygon` | Y                                                                               | CLIENT                     | Client-side polygon filter via `isInPolygon()` in MapView      |
| Realestate: `tableCols` (frozen + priority layout)     | Y                                                                               | Y                          | Frozen token + priority layout matching parent                 |
| Realestate: `freshness: true, dwellAge: true`          | Y                                                                               | Y                          | Freshness + dwell/age sliders active                           |
| Realestate: `polygon: true`                            | Y                                                                               | Y                          | Polygon drawing + filter in MapView                            |
| Realestate: chart `dwell` / `age` axes                 | Y                                                                               | Y                          | dwell_hours and age axes in chart config                       |
| Realestate: chart `split-num` color for unified price  | Y                                                                               | Y                          | Rent/sale normalized pricing gradient                          |
| Realestate: chart `age` / `dwell` color dims           | Y                                                                               | Y                          | Age and dwell color dimensions                                 |
| Realestate: tooltip date columns                       | Y                                                                               | Y                          | Via TooltipBody component                                      |
| Shared: `filterHashKeys()` includes `poly`, `src`      | Y                                                                               | Y                          |                                                                |

### `filterStore.svelte.js`

| Feature                                                      | Parent                 | ext-pg           | Notes                                         |
|--------------------------------------------------------------|:----------------------:|:----------------:|-----------------------------------------------|
| Data source                                                  | PostgREST `apiFetch()` | PGlite `query()` | Architectural                                 |
| `extraParams` (PostgREST query params)                       | Y                      | X                | N/A                                           |
| `toSQL()` (SQL WHERE builder)                                | X                      | Y                | ext-pg equivalent                             |
| `fetchAggregates()` (exact counts from matviews)             | Y                      | X                | Parent has exact server-side counts           |
| `fetchRowSample()` (10k row sample)                          | Y                      | X                | Parent decoupled sample from aggregates       |
| `boundsReady` gate                                           | Y                      | Y                | Prevents slider garbage on mount              |
| `polygon` state + hash sync                                  | Y                      | Y                | `isInPolygon()`, parsePolygonHash/encode       |
| `aggregateOptions` / `aggregateOptionsByValue` (O(1) lookup) | Y                      | Y                | Map-based O(1) lookup per filter column        |
| `aggregateBounds` (p02/p98 percentile bounds)                | Y                      | **X**            | ext-pg uses raw min/max or trimBounds         |
| `totalRowCount` (exact from content-range header)            | Y                      | **X**            |                                               |
| `optionLists` dedup by parent value                          | Y                      | X                | Parent deduplicates cascading options         |

### `lib/` files

| File                    | Parent                         | ext-pg  | Notes                                      |
|-------------------------|:------------------------------:|:-------:|--------------------------------------------|
| `api.js`                | Y (PostgREST fetch + JWT auth) | X (N/A) | ext-pg uses `db/api.js`                    |
| `categories.js`         | Y                              | Y       | See above                                  |
| `ColorPicker.svelte`    | Y                              | Y       | Identical to parent                        |
| `filterParams.js`       | Y                              | Y       | =                                          |
| `FiltersPanel.svelte`   | Y                              | Y       | Need to diff in detail                     |
| `filterStore.svelte.js` | Y                              | Y       | See above                                  |
| `hashstate.js`          | Y                              | Y       | =                                          |
| `TooltipBody.svelte`    | Y                              | Y       | Identical to parent                        |

### Page components

| Component             | Parent | ext-pg | Key differences                                                       |
|-----------------------|:------:|:------:|-----------------------------------------------------------------------|
| `Dashboard.svelte`    | Y      | Y      | Same shell                                                            |
| `UnitedView.svelte`   | Y      | Y      | Parent has polygon RPC passthrough                                    |
| `ScatterChart.svelte` | Y      | Y      | Parent has ColorPicker, TooltipBody, polygon filter, pinned-item hash |
| `StatsView.svelte`    | Y      | Y      | Parent uses server-side aggExpr; ext-pg uses client-side agg          |
| `DataTable.svelte`    | Y      | Y      | =                                                                     |
| `Efforts.svelte`      | Y      | Y      | Parent reads `collection_effort_status` view; ext-pg uses inline SQL  |
| `Pipeline.svelte`     | Y      | Y      | Both have pipeline view with coverage pills and ingest rate charts    |
| `MapView.svelte`      | Y      | Y      | maplibre-gl component with polygon lasso, color dims, tooltips        |
| `Login.svelte`        | Y      | X      | N/A                                                                   |

---

## 5. Background / Scheduled Processes

### Parent server workers (tmux.sh)

| Worker                 | What it does                                             | ext-pg equivalent                                                                      |
|------------------------|----------------------------------------------------------|----------------------------------------------------------------------------------------|
| `postgrest`            | REST API server                                          | N/A (direct PGlite queries)                                                            |
| `snapshot`             | Runs `sql/snapshot.sql` every 2 min                      | `src/worker/snapshot.js` (same SQL, same schedule)                                     |
| `matview`              | `REFRESH MATERIALIZED VIEW CONCURRENTLY` on ~15 matviews | Partial: ext-pg refreshes `vehicles_cars_united_mat` + `vehicles_cars_filter_agg` only |
| `monitor`              | Checks ingest rate, restarts Chrome if stalled           | X                                                                                      |
| `notify`               | Processes `notification_pending` → sends alerts          | X                                                                                      |
| `backup`               | pg_dump to file                                          | X                                                                                      |
| `chrome` / `chrome-re` | Launch CfT with extension loaded                         | `chrome` worker in ext-pg tmux.sh                                                      |

### ext-pg scheduled jobs (`scheduler.js`)

| Job | Interval | Parent equivalent |
|-----|----------|-------------------|
| Snapshot | 2 min | `snapshot` worker |
| Cleanup (r > 7 days) | 1 hour | Handled by server retention policy |
| `vehicles_cars_united_mat` refresh | Part of snapshot | `matview` worker |
| `vehicles_cars_filter_agg` refresh | Part of snapshot | `matview` worker (filter_options + filter_bounds) |
| realestate matview refreshes | Part of snapshot | `matview` worker refreshes `realestate_results_fst`, `realestate_dates_by_token` |

---

## 6. Key Missing Features (parent has, ext-pg doesn't)

### Critical (affects data quality / collection stability)
- [x] `markEffortCompleted()` — stamp `last_completed_at` after sweep
- [x] Rotation cooldown (5 min) — prevents 22h ping-pong loops
- [x] Hang detection + grace period — recovers from crashed sweeps
- [x] `realestate_dates_by_token` matview — feeds created_at/updated_at/dwell into realestate_results_fst
- [x] Realestate matview refresh in scheduler (realestate_results_fst, dates_by_token)

### Important (feature gaps visible to user)
- [x] Realestate date columns in `selectCols` (created_at, updated_at, rebounced_at, ends_at, dwell_hours, discovered_at)
- [x] Realestate `freshness: true, dwellAge: true` in categories.js
- [x] Realestate chart dwell/age axes and color dims
- [x] Realestate `split-num` unified price color
- [x] Realestate `tableCols` frozen+priority layout for UnitedView
- [x] `collection_effort_status` VIEW (backing the Efforts dashboard — now full CTE query matching parent)
- [x] `boundsReady` gate in filterStore (prevents slider garbage on initial render)
- [x] Cars DataTable sub-tabs (results, items — pointing at snapshot tables)

### Ported (previously "Nice to have")
- [x] MapView (maplibre-gl + polygon lasso)
- [x] Polygon filter in filterStore + categories
- [x] ColorPicker component (identical to parent)
- [x] TooltipBody shared component (identical to parent)
- [x] `aggregateOptions` O(1) lookup (Map-based per filter column)
- [x] `vehicles_cars_united_live` real-time overlay + `liveEndpoint` source toggle
- [x] Ingest rate monitoring (inline SQL in Pipeline.svelte, functionally equivalent)
- [x] Pipeline coverage view backed by SQL with per-column population pills

### Not applicable to ext-pg
- Auth / JWT / Login
- PostgREST-specific features (content-range counts, aggExpr server-side stats)
- Notification system (notification_rule, notification_sent)
- pg_dump backups
- Multi-server monitoring

---

## 7. Shared Code Candidates (maximizing interchangeability)

Files that are nearly identical and could be kept in sync or shared:

| File | Status | Divergence reason |
|------|--------|-------------------|
| `categories.js` | 90% shared | `endpoint` naming, `selectCols` format, `stats` shape (aggExpr vs agg fn); dates/polygon/liveEndpoint now parity |
| `filterStore.svelte.js` | 80% shared | `fetchOptions` (PostgREST vs PGlite), `toSQL` (ext-pg only), `extraParams` (parent only); polygon/aggregates/source now parity |
| `filterParams.js` | 100% identical | Can share directly |
| `hashstate.js` | ~100% identical | Can share directly |
| `UnitedView.svelte` | 95% shared | Polygon RPC passthrough only |
| `ScatterChart.svelte` | 95% shared | Both have ColorPicker + TooltipBody; polygon still differs (RPC vs client) |
| `StatsView.svelte` | 80% shared | Server aggExpr vs client agg |
| `DataTable.svelte` | ~100% identical | Can share directly |
| `Efforts.svelte` | 50% shared | Different data sources (PostgREST view vs inline SQL) |
| `FiltersPanel.svelte` | ~90% shared | Need detailed diff |
| `content.js` / `content/index.js` | 75% shared | PostgREST vs PGlite for DB ops; fetch-based vs nav-based walkFeed; hang detection + cooldown now parity |
