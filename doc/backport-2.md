# Backport Report 2 — Parent vs ext-pg Unification Analysis

_Generated 2026-06-05. Compares freshly-pulled parent repo against ext-pg HEAD._

## Executive Summary

The parent repo (`web/src/`, `extension/`, `sql/schema/`) and ext-pg (`src/dashboard/`, `src/content/`, `src/background/`, `src/db/migrations.js`) share roughly **70% of their combined codebase** in terms of intent, but only **~50% byte-for-byte**. The divergences fall into three categories:

1. **Data layer** — PostgREST HTTP vs PGlite SQL (accounts for ~80% of all diffs)
2. **Architecture** — MV3 offscreen worker, modular capture, per-worker effort filtering
3. **Feature gaps** — auth, notifications, detail views, polygon RPC, effort editing

A thin adapter layer (~200 lines) abstracting the data layer would allow **95%+ code sharing** for the dashboard UI and **80%+ for the content script**.

---

## 1. File Inventory

### Dashboard (Svelte UI)

| Layer | Parent (`web/src/`) | ext-pg (`src/dashboard/`) | Delta |
|-------|--------------------:|-------------------------:|------:|
| Root files | 2 files / 36 lines | 3 files / 273 lines | +237 (App.svelte hosts router + tabs in ext-pg) |
| `lib/` | 8 files / 2,132 lines | 7 files / 1,928 lines | -204 (no `api.js`; smaller filterParams, categories) |
| `pages/` | 10 files / 4,227 lines | 11 files / 4,191 lines | -36 (no Login; adds Collection, DbInfo, Logs, SqlConsole) |
| **Total** | **20 files / 6,365 lines** | **22 files / 6,121 lines** | **-244 lines** |

### Extension Scripts

| File | Parent (`extension/`) | ext-pg (`src/`) | Delta |
|------|----------------------:|----------------:|------:|
| content.js | 676 lines | 617 lines | -59 |
| background.js | 236 lines | 224 lines (index.js) + 224 lines (capture-chrome.js) | +212 (modular split) |

### SQL Schema

| Metric | Parent (`sql/schema/`) | ext-pg (`src/db/migrations.js`) |
|--------|:----------------------:|:-------------------------------:|
| Total objects | 194 files | ~30 objects in 4 migration steps |
| Tables | 10 | 6 imported + 5 custom |
| Views | 30+ | 6 imported + 4 custom |
| Materialized views | 8+ | 0 (3 reimplemented as TABLEs) |
| Functions | 14+ | 0 |
| Indexes | 50+ | ~25 |

---

## 2. Per-File Similarity Scores

### lib/ (shared utilities)

| File | Similarity | Key Divergence | Unification Effort |
|------|:----------:|----------------|:------------------:|
| `hashstate.js` | **95%** | Parsing approach, `String()` coercion | Trivial |
| `ColorPicker.svelte` | **100%** | None | Already identical |
| `TooltipBody.svelte` | **99%** | Character encoding (`—` vs `\u2014`) | Trivial |
| `filterParams.js` | **50%** | ext-pg missing PostgREST param builders | Easy |
| `FiltersPanel.svelte` | **95%** | Parent: polygon chip UI; ext-pg: sticky button | Easy |
| `categories.js` | **75%** | Endpoint names, aggregation strategy, selectCols format | Medium |
| `filterStore.svelte.js` | **60%** | PostgREST params vs SQL WHERE, fetchOptions, toSQL | Hard |

### pages/ (Svelte components)

| File | Similarity | Key Divergence | Unification Effort |
|------|:----------:|----------------|:------------------:|
| `MapView.svelte` | **85%** | Fetch layer only | Easy |
| `Pipeline.svelte` | **85%** | REST vs SQL for entity data, fallback coverage | Easy |
| `UnitedView.svelte` | **75%** | Store→DataTable props (URLSearchParams vs SQL WHERE) | Medium |
| `Efforts.svelte` | **75%** | Parent: editable admin UI; ext-pg: read-only | Medium |
| `ScatterChart.svelte` | **60%** | Fetch + TooltipBody + split-num + polygon + hover | Medium |
| `DataTable.svelte` | **55%** | Props interface, fetch, column layout config | Medium |
| `StatsView.svelte` | **45%** | Server aggregation vs client aggregation | Hard |

### Extension scripts

| File | Similarity | Key Divergence | Unification Effort |
|------|:----------:|----------------|:------------------:|
| `content.js` | **85%** | `fetch()` vs `dbQuery()` for all data ops | Medium |
| `capture-chrome.js` | **90%** | `fetch(POST)` → `dbExec(INSERT)` | Easy |
| `background/index.js` | **40%** | Offscreen lifecycle, port relay, message routing | N/A (arch) |

---

## 3. SQL Schema Mapping

### Objects Imported Directly from Parent (via `?raw`)

| Object | Type | Status |
|--------|------|:------:|
| `r` | TABLE | Exact match |
| `collection_effort` | TABLE | Exact + `ALTER TABLE` adds `worker`, `feed_page_cap`, `last_orphan_at/url`, `last_completed_at` |
| `vehicles_cars_results_all_snapshot` | TABLE | Exact match |
| `vehicles_cars_items_all_snapshot` | TABLE | Exact match |
| `realestate_results_all_snapshot` | TABLE | Exact match |
| `realestate_recommendations_listings_all_snapshot` | TABLE | Exact match |
| `vehicles_cars_results_all` | VIEW | Exact match |
| `vehicles_cars_items_all` | VIEW | Exact match |
| `vehicles_cars_results_fst` | VIEW | Exact match |
| `vehicles_cars_items_fst` | VIEW | Exact match |
| `realestate_results` | VIEW | Exact match |
| `realestate_recommendations_listings` | VIEW | Exact match |

### Objects Reimplemented Differently

| Parent Object | Parent Type | ext-pg Equivalent | ext-pg Type | Reason |
|---------------|-------------|-------------------|-------------|--------|
| `vehicles_cars_united_mat` | MATERIALIZED VIEW | `vehicles_cars_united_mat` | TABLE | PGlite lacks `REFRESH MATERIALIZED VIEW` |
| `realestate_results_fst` | MATERIALIZED VIEW | `realestate_results_fst` | VIEW | Joins snapshot + dates_by_token table |
| `realestate_dates_by_token` | MATERIALIZED VIEW | `realestate_dates_by_token` | TABLE | Populated by JS worker |
| `vehicles_cars_united_live` | VIEW (complex) | `vehicles_cars_united_live` | VIEW (simplified) | Parent: full FULL JOIN of results+items details; ext-pg: UNION ALL of mat + fresh snapshots |
| `pipeline_coverage` | VIEW | `pipeline_coverage` | VIEW | Slightly different dataset columns |

### Objects Intentionally Excluded

| Category | Count | Examples | Reason |
|----------|:-----:|---------|--------|
| Auth/users | 8 | `users`, `login()`, `encrypt_pass()`, `pgcrypto`, `pgjwt` | No auth in extension |
| Notifications | 4 | `notification_rule`, `notification_sent`, `notification_pending` | Not implemented |
| Detail views | 4 | `*_details`, `*_lst` | Expensive; not needed for dashboard |
| Stats views | 2 | `vehicles_cars_stats`, `realestate_stats` | ext-pg uses client-side aggregation |
| Geo functions | 2 | `realestate_in_poly()`, `realestate_stats_in_poly()` | No server-side polygon |
| Filter matviews | 4 | `*_filter_options`, `*_filter_bounds` | ext-pg uses `filter_agg` table |
| Claim functions | 2 | `claim_next_effort()`, `complete_effort()` | ext-pg uses static worker assignment |
| ACLs / grants | 60+ | All `*.ACL.sql` files | No role system |
| Rent snapshot | 1 | `realestate_rent_results_all_snapshot` | Not yet needed |

### Objects That Could Be Imported

| Parent Object | Type | Benefit | Effort |
|---------------|------|---------|:------:|
| `ingest_rate_hourly` | VIEW | Pipeline page hourly charts | Low |
| `collection_effort_status` | VIEW | Replace inline 150-line CTE in Efforts.svelte | Low |
| `vehicles_cars_results_lst` / `items_lst` | VIEW | Enable detail views later | Low |
| `realestate_rent_results` | VIEW | Filter by kind=rent | Trivial |

---

## 4. Architectural Divergences

### Data Layer Pattern

```
PARENT                                    EXT-PG
──────                                    ──────
  Svelte component                          Svelte component
       │                                         │
       ▼                                         ▼
  apiFetch(endpoint, params)              query(sql, bindParams)
       │                                         │
       ▼                                         ▼
  PostgREST (URLSearchParams)            PGlite (parameterized SQL)
       │                                         │
       ▼                                         ▼
  PostgreSQL server                       PGlite WASM (OPFS)
```

Every divergence between matching files traces back to this split. The fix is a single abstraction point.

### Content Script Data Flow

```
PARENT                                    EXT-PG
──────                                    ──────
  content.js                                content/index.js
       │                                         │
  fetch(BACKEND + endpoint)               chrome.runtime.sendMessage({
       │                                    type: MSG.DB_QUERY, sql, params })
       ▼                                         │
  PostgREST REST API                      background/index.js (port relay)
                                                 │
                                          offscreen/index.html (PGlite worker)
```

### Background Capture Flow

```
PARENT                                    EXT-PG
──────                                    ──────
  background.js (monolithic)              background/index.js (router)
       │                                  background/capture-chrome.js
       ▼                                         │
  fetch(POST localhost:4800/r)            dbExec(INSERT INTO r ...)
       │                                         │
       ▼                                         ▼
  Node/Express → PostgreSQL               port → offscreen → PGlite
```

---

## 5. Unification Recommendations

### Tier 1 — Trivial (copy one file over, done)

| File | Action |
|------|--------|
| `hashstate.js` | Use parent version verbatim. Add missing `String()` coercion to ext-pg. |
| `ColorPicker.svelte` | Already identical. No action. |
| `TooltipBody.svelte` | Normalize character encoding to string literals. Already functionally identical. |

### Tier 2 — Easy (small conditional, ~10 lines)

| File | Action |
|------|--------|
| `filterParams.js` | Keep both versions' exports in one file. ext-pg imports only the tag helpers; parent also imports PostgREST param builders. The PostgREST functions are additive — ext-pg just doesn't call them. |
| `FiltersPanel.svelte` | Add polygon chip section behind `{#if store.polygon}` (already guarded in parent). Add ext-pg's sticky button. Single file works for both. |

### Tier 3 — Medium (adapter layer needed, ~200 lines total)

These files diverge primarily in the data-fetch layer. A `DataAdapter` interface would let them share 95%+ code.

#### Proposed: `lib/dataAdapter.js`

```javascript
// Interface (both implement):
//   fetchRows(view, filters, { limit, offset, sort, filterCol, filterVal })
//   fetchCount(view, filters)
//   fetchOptions(descriptor, store)

// Parent implementation:
import { apiFetch } from './api.js';
export function createPostgRESTAdapter() { ... }

// ext-pg implementation:
import { query } from '../../db/api.js';
export function createPGliteAdapter() { ... }
```

| File | Adapter Points | Shared Code % After |
|------|---------------|:--------------------:|
| `MapView.svelte` | `fetchPoints()` — 1 call site | 98% |
| `Pipeline.svelte` | `loadEntityData()`, `loadCoverage()` — 2 call sites | 95% |
| `UnitedView.svelte` | DataTable prop forwarding — 1 call site | 95% |
| `DataTable.svelte` | `fetchData()` — 1 call site + column layout from descriptor | 90% |
| `ScatterChart.svelte` | `fetchChartData()` — 1 call site + use shared ColorPicker/TooltipBody | 85% |
| `Efforts.svelte` | `refresh()` — 1 call site; keep read-only in ext-pg, add edit controls later | 85% |

#### Proposed: `categories.js` normalization

Both versions carry the same descriptor shape. Differences are:

1. **`endpoint` / `liveEndpoint`**: Different table names → move to a `BACKEND_CONFIG` object keyed by environment.
2. **`selectCols`**: String (parent) vs array (ext-pg) → standardize on array; `DataAdapter.fetchRows()` converts to comma-separated for PostgREST.
3. **`aggregate` block** (parent) vs `filterAgg` (ext-pg): Both describe where to get filter options. Adapter handles the difference.
4. **`stats.columns[].aggExpr`** (parent) vs `stats.columns[].agg`** (ext-pg): Add both properties; adapter picks the right one.

Result: one `categories.js` with both `aggExpr` and `agg` on each stat column, and a `BACKEND_CONFIG` map for endpoint names.

#### Proposed: `filterStore.svelte.js` refactor

Split into:

| Module | Lines | Content |
|--------|------:|---------|
| `filterStore-core.js` | ~500 | State management, hash sync, `matches()`, facets, option lists |
| `filterStore-postgrest.js` | ~120 | `extraParams`, `fetchOptions()`, `fetchRowSample()` |
| `filterStore-pglite.js` | ~120 | `toSQL()`, `fetchOptions()` (SQL version) |

`filterStore.svelte.js` re-exports the core + environment-specific module.

### Tier 4 — Content Script Unification

Split into:

| Module | Lines | Shared? |
|--------|------:|:-------:|
| `content-core.js` | ~500 | Yes |
| `content-adapter-postgrest.js` | ~60 | Parent only |
| `content-adapter-pglite.js` | ~60 | ext-pg only |

Adapter interface:
```javascript
{
  fetchEfforts(worker)          // → effort rows
  fetchKnownTokens(tokens, effort) // → known token set
  markEffortCompleted(name)     // → void
  markEffortOrphan(name, url, ts) // → void
  insertCapture(pageUrl, apiUrl, body) // → void
  getLastItemOpen()             // → timestamp | null
}
```

### Tier 5 — Not Unifiable (keep separate)

| Component | Reason |
|-----------|--------|
| `App.svelte` | Parent uses SvelteKit router + Login page; ext-pg has custom hash router + utility tabs |
| `background/index.js` | Offscreen lifecycle, port relay — extension-architecture-specific |
| `offscreen/` | Entirely ext-pg-specific (MV3 WASM hosting) |
| `CollectionView.svelte` | ext-pg-specific effort monitoring |
| `DbInfo.svelte`, `LogsView.svelte`, `SqlConsole.svelte` | ext-pg-specific debug tools |
| Auth / notifications SQL | Not applicable to extension |

---

## 6. SQL Schema Unification Strategy

### Current state

ext-pg already imports 12 schema objects via Vite `?raw` from `sql/schema/`. This works well for tables and simple views.

### Recommendation: import more views directly

The following parent views work in PGlite without modification and should be imported via `?raw` instead of being reimplemented:

| View | Current ext-pg Status | Action |
|------|----------------------|--------|
| `ingest_rate_hourly` | Not used; Pipeline does GROUP BY inline | Import; replaces 15 lines of inline SQL |
| `realestate_rent_results` | Not imported | Import (trivial WHERE filter on `realestate_results`) |
| `vehicles_cars_results_lst` | Not imported | Import (enables detail views later) |
| `vehicles_cars_items_lst` | Not imported | Import (enables detail views later) |

### Cannot import (PGlite limitation)

| Object Type | Reason |
|-------------|--------|
| `MATERIALIZED VIEW` | PGlite doesn't support `CREATE MATERIALIZED VIEW` / `REFRESH` — must use TABLE + JS worker |
| `SECURITY DEFINER` functions | No role system in PGlite |
| `pgcrypto` / `pgjwt` extensions | Not available in WASM build |
| Triggers referencing `current_setting('request.jwt.claims')` | No JWT in extension context |

### Matview workaround

For the 3 materialized views reimplemented as TABLEs, the `snapshot.js` worker performs the equivalent of `REFRESH MATERIALIZED VIEW CONCURRENTLY`. This is inherent to the PGlite architecture and cannot be unified with the parent's `REFRESH` approach.

---

## 7. Priority-Ordered Action Plan

### Phase 1 — Drop-in replacements (no adapter needed)

1. Unify `hashstate.js` (take parent version, one-line fix)
2. Confirm `ColorPicker.svelte` stays identical
3. Normalize `TooltipBody.svelte` character encoding
4. Merge `filterParams.js` (keep PostgREST exports, ext-pg just doesn't import them)

### Phase 2 — FiltersPanel + simple pages

5. Merge `FiltersPanel.svelte` (add polygon section + sticky button)
6. Import `realestate_rent_results.VIEW.sql` and `ingest_rate_hourly.VIEW.sql`
7. Unify `Pipeline.svelte` (use imported hourly view when available)

### Phase 3 — Data adapter layer

8. Create `lib/dataAdapter.js` with PostgREST and PGlite implementations
9. Unify `MapView.svelte` through adapter
10. Unify `DataTable.svelte` through adapter (move column layout to descriptor)
11. Unify `UnitedView.svelte` through adapter

### Phase 4 — Complex pages

12. Unify `ScatterChart.svelte` (use shared ColorPicker/TooltipBody, add split-num + hover)
13. Unify `Efforts.svelte` (add edit controls to ext-pg, guarded by adapter capability flag)
14. Unify `StatsView.svelte` (dual aggregation: server `aggExpr` + client `agg` on each column)

### Phase 5 — categories + filterStore

15. Merge `categories.js` with dual endpoint/aggregation config
16. Refactor `filterStore.svelte.js` into core + backend modules

### Phase 6 — Content script

17. Extract `content-core.js` with data adapter interface
18. Create PostgREST and PGlite adapter implementations

---

## 8. Metrics After Full Unification

| Metric | Current | After Unification |
|--------|--------:|------------------:|
| Shared lib files | 2/7 (29%) | 7/7 (100%) |
| Shared page components | 0/10 (0%) | 7/10 (70%) |
| Shared content script lines | ~420/676 (62%) | ~550/676 (81%) |
| Shared SQL schema objects | 12/30 used (40%) | 16/30 used (53%) |
| Total duplicated code eliminated | — | ~1,800 lines |
| New adapter code added | — | ~200 lines |
| Net reduction | — | ~1,600 lines |

---

## Appendix A — File-by-File Diff Details

### hashstate.js (95% identical)

| Aspect | Parent | ext-pg |
|--------|--------|--------|
| `getHashParams()` | `window.location.hash` + `indexOf('?')` | `location.hash.replace(/^#\/?/, '')` |
| `setHashParams()` | `window.location.hash` | `location.hash` |
| Variable names | `params` | `p` |
| String coercion | `String(value)` in `updateHashParams` | Missing (minor bug risk) |

### categories.js (75% identical)

| Aspect | Parent | ext-pg |
|--------|--------|--------|
| Endpoint names | `vehicles_cars_united` | `vehicles_cars_united_mat` |
| Live endpoint | `vehicles_cars_united_live` | `vehicles_cars_united_live` |
| `selectCols` format | Comma-separated string | Array |
| Aggregation | `aggregate: { optionsEndpoint, boundsEndpoint }` | `filterAgg: 'vehicles_cars_filter_agg'` |
| Stats columns | `aggExpr: 'avg.price'` (PostgREST) | `agg: (rows) => mean(rows, 'price')` (JS) |
| Polygon RPC | `rpc: { rowsWithPolygon, statsWithPolygon }` | Missing |
| Tab endpoints | `*_results_details`, `*_items_details` | `*_all_snapshot` |

### filterStore.svelte.js (60% identical)

| Section | Lines (Parent) | Lines (ext-pg) | Identical? |
|---------|:--------------:|:--------------:|:----------:|
| Helpers (parseList, parseSelExc, toNum) | 17-38 | 19-36 | Yes |
| Polygon helpers | 40-72 | 66-92 | Divergent (PG literal vs simplified) |
| Constructor / properties | 99-241 | 94-193 | ~85% |
| Mutation methods | 301-370 | 208-267 | Yes |
| `syncHash()` | 372-410 | 269-308 | Yes |
| `extraParams` (PostgREST) | 250-294 | — | Parent only |
| `fetchOptions()` | 412-527 | 310-430 | Divergent (REST vs SQL) |
| `toSQL()` | — | 432-564 | ext-pg only |
| `matches()` predicate | 561-629 | 575-643 | Yes |
| Facet/count helpers | 631-697 | 645-705 | Yes |
| `optionLists` | 699-734 | 707-724 | Divergent (data source) |

### Content script (85% identical)

| Section | Identical? | Divergence |
|---------|:----------:|------------|
| Badge management | Yes | ext-pg adds worker ID prefix |
| Storage helpers | Yes | — |
| Effort management | Logic identical | `fetch()` vs `dbQuery()` |
| Token dedup | Logic identical | PostgREST IN vs SQL IN |
| Page inspection (scanListings, findNextPageLink) | Yes | — |
| Date backfill loop | Yes | — |
| Feed pagination (`walkFeed`) | Divergent | Parent: `_next/data/` JSON fetch; ext-pg: DOM `__NEXT_DATA__` |
| Orchestration (`tick`) | Yes | — |
| SSR capture | Logic identical | Message type differs |

---

_End of report._
