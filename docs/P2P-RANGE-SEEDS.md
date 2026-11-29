# P2P chunked rowid-range seeds (board task #12)

> **Storage superseded (2026-10-20):** seeds are served ON DEMAND from the DB, never stored as full copies — see
> `P2P-SEED-SERVING.md`. The range boundaries, tails and closing rules below still apply; the "full on-disk copy" cost
> and the OPFS seed cache do not.

Status: design, approved in principle by the maintainer (2026-10-19, board task #12). Owner: agent-a; reviewer/tester: agent-b.

## Problem
Each snapshot table is advertised as ONE seed per flavor (`ids`, `data`), frozen at `p2p_seeds.max_rowid`. When the
table grows by `reseedThreshold` (max(minRows, 5% of row_count)) a NEW full seed is cut and the WHOLE table is
re-exported into the OPFS seed cache. Multi-GB tables (yad2 recommendations: 39 GB data seed on dev-b, 15 GB on
dev-a) cost a full on-disk copy plus a full rebuild every ~5% growth.

## Core decisions
- **D1 Peers need not agree on boundaries.** Rowids are local; a downloader's ingest assigns its own rowids and
  dedupes ON CONFLICT. A range is a seeder-private partition identified to downloaders by its **infohash**.
- **D2 Close by flipping the tail, never by rebuilding.** The open tail pair is `[lo .. hi]` (ids+data share
  lo/hi). On a due re-seed: if the tail holds `>= range_rows` rows, mark both tail seeds `range_closed=1` (same id,
  cache, infohash — no stream) and cut a new tail `[hi+1 .. MAX(rowid)]`; else re-cut the tail `[lo .. MAX]` (cost
  O(tail), not O(table)). Closed ranges are built exactly once; a downloader that ingested the tail already holds that
  infohash.
- **D3 Range size per table, chosen once, persisted:** `range_rows = clamp(TARGET_RANGE_BYTES / bytes_per_row,
  20k, 2M)`, `TARGET_RANGE_BYTES` default 1 GB; stored in `_meta.p2p_range_rows:<table>`.
- **D4 Which tables chunk:** full data seed >= `CHUNK_MIN_BYTES` (default 2 GB; `_meta.p2p_range_chunk_min_bytes`
  overrides — a tuning knob, not an on/off). Once chunked, always chunked. Small tables keep today's path.
- **D5 Adopt existing monoliths, don't rebuild:** the current full data seed `[1..M]` becomes closed range #1 (same
  id/cache/infohash, zero extra disk); ids seed re-cut once for `[1..M]`; tail pair `[M+1..MAX]`.
- **D6 Compat:** the catalog's legacy `seeds[]` carries ONLY the tail pair for chunked tables (old-code peers keep
  getting every new row and see one seed per table:flavor); closed ranges go in a new `rangeSeeds[]` old code ignores.
  Torrent names stay `${table}.${flavor}.jsonl.zst`.
- **D7 Downloader remembers closed ranges by infohash** in a durable table `p2p_range_done` (closed content is
  immutable → one verdict per infohash is final; survives peer-id rotation).
- **D8 Cold closed ranges are activated on demand** (`seedwant`/`seedready` room actions, LRU cap of warm ranges)
  so torrent / tracker / TURN count stays bounded however many ranges exist.

## Review changes (agent-b, board #312)
- **R1 Tail cadence is the tail's own growth, not the table's 5%.** For a chunked table the tail re-cuts when it has
  grown by `max(minRows, 25% of range_rows)` rows since its last cut (and `minIntervalMs` passed), and CLOSES as soon
  as its row count reaches `range_rows`. Table-wide 5% on yad2 recommendations (~390k rows ≈ 2 GB) exceeded a whole
  range, so new rows would have waited far too long (P2P staleness). Tail cost stays O(range), freshness ~hourly.
- **R2 Oversized tails close as-is.** A burst (e.g. a 96k-row P2P ingest) can push a tail well past `range_rows`
  between checks; it closes as ONE oversized range. An existing tail cache is never split (that would be a rebuild).
- **R3 Disk guard before any GB-scale build (re-cut, adopt's ids re-cut, cold-range rebuild).** A shipped extension
  cannot read host free disk; the in-extension proxy is `navigator.storage.estimate()` headroom (quota − usage).
  Refuse the build — loudly: app_log + catalog status, never silently — when headroom < max(3 × expected range bytes,
  `_meta.p2p_range_min_headroom_bytes`, default 10 GB). This is a proxy, not true free space: the dev-side df
  monitors (backup-monitor / disk-watch) stay the backstop on instances whose disk is shared with other tenants.

## Schema (migration 0004_seed_ranges, additive)
- `p2p_seeds`: `range_lo INTEGER` (NULL = legacy whole-table seed), `range_closed INTEGER NOT NULL DEFAULT 0`.
- New `p2p_range_done(infohash PK, table_name, flavor, peer_name, seed_id, range_lo, range_hi, verdict
  'ingested'|'nothing-new'|'partial', diff_rows, inserted, failed, done_at)`.
- Optional: `p2p_ingest_history.infohash/range_lo/range_hi`.
- DOWN retires range seeds first (`UPDATE p2p_seeds SET retired_at=... WHERE range_lo IS NOT NULL`) so old code never
  serves a range cache as a whole-table seed.

## Seeder
- `seedCreate` takes `rangeLo/rangeHi/closed` (no MAX/COUNT for ranges; row_count corrected from the stream);
  `seedSetRange` (adopt/close); wire the existing-but-unused `seedUpdateMeta` (infohash, byte_size, row_count).
- `streamTableAsZstdJsonl`: `lastRid = minRowid - 1` — same index-served rowid paging.
- Pure planner `src/shared/seed-ranges.js` → actions adopt/create/close/retire/reset; invariants: closed ranges
  contiguous from 1, tail starts at last.hi+1, ids.hi == data.hi; repair gaps/mismatch loudly; `MAX(rowid) < max(hi)` ⇒
  rowids renumbered ⇒ reset.
- `p2p-node.js`: `reconcileTableRanges`; **fix the superseded-retire grouping** (key by `table:flavor:range_lo`, skip
  closed rows) and **`seedCachePrune` keep-set = all live seed ids** (both would otherwise destroy ranges at boot);
  `autoReseedCheck` splits legacy vs chunked; init activates hot seeds only.

## Delta segment (board #20 option B, 2026-11-12)
Between tail re-cuts the rows past the tail were in no seed for up to `maxTailStaleMs` (6 h); measured dev-b->dev-a
p95 4-12 h. A whole-tail re-cut every 30 min would cost ~17% of the DB connection and ~19 GB/day per peer, so instead:
- **Planner:** with a tail pair in place, once >= `deltaMinRows` (1; it was 200 until the 11-27 #20 measurement showed
  slow tables waiting 6-8 h for 200 rows) rows are past the newest cut (tail or delta) and
  that cut is >= `deltaIntervalMs` (30 min) old, cut an open DELTA pair over `[tailHi+1..MAX(rowid)]` (ids + data,
  same lo/hi), retiring the previous delta. Cost O(rows since the tail). A delta a peer is pulling is re-cut at most
  `deltaMaxBusyDeferMs` (2 h) late. The tail rules (R1/R2) retire the delta when they fire (its rows are in the new
  tail). Deltas keep cutting while a busy tail's re-cut is deferred (#1456).
- **Fold by size, not age (#20, 2026-11-28):** while a delta pair is live, R1b (re-cut every 6 h) does not apply. The
  tail re-cuts, folding the delta in, once `deltaFoldRows` = sqrt(2 x rows/day x tail rows / 48) are past it, i.e.
  once delta rows x hours since the tail cut >= tail rows. That minimizes rows streamed by tail re-cuts plus delta
  re-cuts. Legacy (unchunked) tables use the same rule in `reseedDue` instead of the 6 h / 24 h age caps. A delta
  older than `maxTailStaleMs` with rows past it (it stopped re-cutting) gives the age rules back
  (`deltaCarriesNewRows`). Simulated over 4 days: a 1.04M-row tail growing 110k/day streams 41% fewer rows
  (5 tail re-cuts instead of 16), a 100k-row table growing 5k/day 53% fewer.
- **Identity:** a delta is an open range whose `range_lo` = an open range's `max_rowid + 1` (same table + flavor),
  `isDeltaSeed()`. No schema change.
- **Advertising:** served hot, listed ONLY in catalog `rangeSeeds[]` with `delta: true` (and `pairInfohash`), never in
  the legacy `seeds[]`. An engine that predates deltas therefore still sees one open seed per table:flavor in `seeds[]`
  and picks the delta up through its CL-7 range selector as one more small hot range (smallest first).
- **Overlap:** tail + delta rows ingest idempotently (`ON CONFLICT <key> DO NOTHING`); bookkeeping is by infohash.
- **Tick:** delta cuts do not end the 5-min reseed tick (only heavy tail/closed work does), so 10+ range tables all
  get their delta each ~30 min.
- **Log:** each cut writes `range <t>: created delta <flavor> #id [lo..hi] (N rows)` to the log table; the build adds
  the `seed stream stats` line (rows, query s, raw and .zst MB).

## Downloader
- State: `rangeDone` (from `p2p_range_done`), analyses keyed by infohash, range-keyed `lastAttemptTF`.
- `computeDownloadQueue`: iterate `seeds ∪ rangeSeeds`; skip closed ranges in `rangeDone`; a data seed needs the
  analysis of ITS OWN ids pair (`pairInfohash`), not "any ids analysis of the table"; no cross-peer `completedTF` gate
  for ranges; order: tails before closed; among closed ranges an unlocked data range before ids (dev-b 11-02: ids-first starved every data pull for 8 h), then smallest, then newest.
- `snapshotAnalyze` gains `compareOnly` (skip whole-table COUNT/DISTINCT and histogram scans — else N ranges = N
  table scans on the single connection). `runAnalyze` records verdicts; a data ingest invalidates only its own pair's
  analysis (today it wipes every ids analysis of the table).

## Rollout (each step deployable alone; P2P never off)
1. migration + worker API (inert) → 2. downloader understands ranges (inert) → 3. seeder chunking, closed ranges hot
under a cap → 4. cold warm-on-demand, lift cap → 5. optional background split of adopted monoliths (free-disk gated).
Downloaders ship before seeders, so trusted peers parse `rangeSeeds` before anyone chunks.

## Risks
DB cost (all new queries are MAX(rowid) seeks, rowid-range seeks or tiny-table PK lookups; analyze in compareOnly);
rowid renumbering (VACUUM / destructive table rebuild must set `_meta.p2p_range_reset:<t>`); content drift on cache
rebuild after a column add (new infohash → one re-pull, harmless); torrent/TURN count (D8).

## Tests
`tools/test-seed-ranges.mjs` (planner, node), `tools/test-range-stream.mjs` (node:sqlite: union of ranges = all rows,
no duplicates, deterministic infohash), `check-app-migrations`, e2e-consumer-sync with `--chunk-min-bytes 1`
(restart ⇒ zero re-downloads of closed infohashes), mixed-version e2e-chain-sync.

## Implementation checklist (one commit each)
CL-1 migration · CL-2 worker API + range streaming + seed meta · CL-3 planner + unit tests · CL-4 seeder wiring (incl.
the two boot-time fixes) · CL-5 catalog v2 · CL-6 downloader state · CL-7 download queue · CL-8 analyze compareOnly +
verdicts · CL-9 cold ranges · CL-10 dashboard grouping (URL state) · CL-11 renumber guard + range histogram ·
CL-12 optional monolith split · CL-13 e2e + docs + CLAUDE.md invariant line.

## Open questions (proposed defaults)
- Q1 adopt monoliths now, split later behind a free-disk gate — **default: adopt**.
- Q2 `closedMinDiffRows` — **default 1** (closed range is a one-time pull).
- Q3 partial ingests — **default: retry when the local app rev changes** (store app sha in `p2p_range_done`).
- Q4 `TARGET_RANGE_BYTES` 1 GB, `CHUNK_MIN_BYTES` 2 GB, tail re-cut keeps the 5% threshold.
- Q5 `rangeSeeds` on every heartbeat (~25 KB) for now; on-change + hash later if it grows.
- Q6 persist done-ness of legacy full seeds by infohash too — **out of scope**, separate change.
