# `r` archival — retire capture segments by time / app / peer

Status: **DESIGN ONLY. Nothing built.** Written 2026-08-09.

Goal: a screen showing `r` volume as a stacked histogram (by app and/or peer), a range slider to
select what to retire, an estimate of the export size, a background retire job with on-screen
progress, and a durable ledger of every retirement and its status.

**This design ends in `DELETE FROM r` — an irreversible operation on the SOURCE OF TRUTH.** Every
decision below is shaped by that. Build order is deliberately export-first; deletion is a separate,
separately-approved step (§7).

---

## 1. Answer to the prerequisite question

**No, there is no column that gives this grouping.** `r` has 14 columns:

```
id, ts, req_h, resp_h, s, v, url, method, page_url, tab_id, browser_ip, user_agent, req_body, op
```

The only app signal is `page_url`, which requires `LIKE '%facebook.com%'` — a **leading-wildcard
scan of a 118 GB table**. That is forbidden by the query-discipline rule and is exactly the problem
`r.op` was introduced to solve (39 view predicates once did `req_body LIKE '%…%'`, measured at 34s
per scan). A histogram that polls cannot be built on it.

There is likewise **no peer column**, and `r` is not currently peer-shared at all (no `p2p_seeds`
row for it), so today every row is locally captured.

**Both columns must be added.**

---

## 2. Schema

### 2a. Two new columns on `r`

```sql
ALTER TABLE r ADD COLUMN app    TEXT;                      -- scraper slug: 'facebook' | 'instagram' | …
ALTER TABLE r ADD COLUMN origin TEXT NOT NULL DEFAULT 'local';  -- 'local' | peer id
CREATE INDEX IF NOT EXISTS r_app_id_idx    ON r (app, id);
CREATE INDEX IF NOT EXISTS r_origin_id_idx ON r (origin, id);
```

`(app, id)` and `(origin, id)` mirror `r_op_id_idx (op, id)` — covering seeks for "this app, this id
range", which is precisely the histogram's and the retire job's access pattern.

**`origin` is added now but stays `'local'` for every row**, because `r` is not peer-shared yet.
This is deliberate: the column costs nothing today and means the ledger and UI do not need
reshaping when peer sharing lands. **The UI must NOT offer a peer filter while only one origin
value exists** — a filter that silently matches everything is worse than an absent one.

### 2b. The retirement ledger

```sql
CREATE TABLE IF NOT EXISTS r_retirement (  /* One row per retirement JOB. Written BEFORE any work starts and maintained through its whole lifecycle, so an interrupted run is always discoverable — a crash mid-delete must never leave the operator guessing what happened to rows that are no longer in `r`. This is the permanent record of what left the live table, where the export went, and whether it can be trusted. */
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- SELECTION (what the operator asked for) --------------------------------
  ts_from       TEXT,            -- inclusive; NULL = unbounded
  ts_to         TEXT,            -- exclusive
  id_from       INTEGER,         -- resolved id bounds — the ACTUAL delete predicate. Ranges are
  id_to         INTEGER,         -- pinned to ids at claim time so rows arriving mid-run are never
                                 -- caught by a ts window that has since moved.
  apps          TEXT,            -- JSON array of slugs; NULL = all
  origins       TEXT,            -- JSON array of origins; NULL = all
  -- ESTIMATE (shown before 'go') -------------------------------------------
  est_rows      INTEGER,
  est_bytes     INTEGER,
  -- OUTCOME ----------------------------------------------------------------
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending|writing|verifying|deleting|done|error|cancelled
  phase_detail  TEXT,            -- human progress ('writing 412k/1.2M rows')
  export_path   TEXT,            -- OPFS path of the .jsonl.zst
  export_bytes  INTEGER,
  export_sha256 TEXT,            -- integrity proof; verified BEFORE any delete
  rows_written  INTEGER NOT NULL DEFAULT 0,
  rows_deleted  INTEGER NOT NULL DEFAULT 0,
  error         TEXT,            -- nature of the failure, verbatim
  started_at    TEXT,
  finished_at   TEXT
);
CREATE INDEX IF NOT EXISTS r_retirement_status_idx ON r_retirement (status, id);
```

Status vocabulary is exactly the one requested — `writing`, `deleting`, `done`, `error` — plus
`pending` (row exists, work not started), `verifying` (the gate between writing and deleting), and
`cancelled`.

---

## 3. Populating `app` — new rows

Capture already resolves a per-scraper config (`getCaptureConfigs()` → `{hostPattern, nextData,
maxBodyBytes}` per enabled scraper), **but it merges every `hostPattern` into ONE combined regex**
(`captureCfg()` in `capture-chrome.js`) and so loses which app matched.

So this is a small but real change, not free: keep the per-app regexes alongside the combined one
and record the first match on the row. Cost is one extra regex test per capture against a handful
of patterns — negligible next to the ~100 KB body write that follows.

`origin` is `'local'` by default and needs no capture change until `r` is peer-shared.

---

## 4. Populating `app` — the 1.2M historical rows

**This MUST be a resumable background job, never a migration.** Precedent is unambiguous: the
`r.op` backfill was deliberately kept out of `runMigrations()` because migrations run at DB open,
before the worker serves any message — a first attempt took ~2 HOURS at 99% CPU with the DB
unreachable and a 17 GB rollback journal.

Mirror `backfillOpChunk` exactly:

- Chunk by `id`, small batches (~500-2000 rows), acquiring and releasing the DB lock per chunk.
- Derive `app` from `page_url` **inside the chunk** — a `LIKE` over 2000 rows is fine; over the
  whole table it is not.
- Drive it from an alarm with a per-invocation time budget (~20s), and clear the alarm when no
  `app IS NULL` rows remain, so it costs nothing forever after.
- Rows that match no known host get `app = 'unknown'`, **not** NULL — otherwise "not yet
  backfilled" and "genuinely unattributable" are indistinguishable, and the job cannot tell when it
  is finished.

**Until the backfill completes the histogram is incomplete, and the UI must say so** — show an
"N rows not yet classified" banner rather than rendering a chart that silently under-counts.

---

## 5. The histogram screen

**Query shape** (bucketed, indexed, bounded):

```sql
SELECT strftime('%Y-%m-%d', ts) AS bucket, app, origin,
       COUNT(*) AS n,
       SUM(LENGTH(COALESCE(v,'')) + LENGTH(COALESCE(req_body,''))
           + LENGTH(COALESCE(resp_h,'')) + LENGTH(COALESCE(req_h,''))) AS bytes
  FROM r WHERE id BETWEEN ? AND ?
 GROUP BY bucket, app, origin
```

**`SUM(LENGTH(v))` over 1.2M rows reads every body off disk — that is the 118 GB.** It cannot run
on demand. So:

- **Maintain a rollup table** `r_volume_ts (bucket, app, origin, n, bytes)`, filled by the same
  incremental machinery as the existing rollups, and have the screen read *that*. The chart then
  costs a scan of a few thousand small rows.
- Toggles: **count vs bytes** (two columns of the same rollup), **group by app / by origin / both**
  (GROUP BY subsets client-side over the small result).
- Origin grouping is hidden while only `'local'` exists (§2a).

**Estimate before 'go'** comes from the same rollup — summing the selected buckets — so the
estimate is instant and never scans `r`. Label it an estimate; the job records actuals.

---

## 6. The retire job

Runs in the **worker**, driven by an alarm, never in a UI callback — this is minutes of work and a
closed tab must not abort it mid-delete.

```
1. CLAIM      resolve the ts range to id_from/id_to; INSERT r_retirement (status='pending')
              → pinning to ids is what makes the run deterministic
2. WRITING    stream matching rows → .jsonl.zst in OPFS, in id-ordered chunks,
              releasing the DB lock between chunks; update rows_written + phase_detail
3. VERIFYING  reopen the export, count rows, compute sha256, compare against rows_written
              → ANY mismatch ⇒ status='error', STOP. Never delete behind an unverified export.
4. DELETING   DELETE FROM r WHERE id BETWEEN ? AND ? AND <app/origin filter>, in bounded
              batches (~2000), lock released between batches; update rows_deleted
5. DONE       finished_at, status='done'
```

**Progress** is the `r_retirement` row itself — the screen polls it. No separate channel, so
progress survives a page reload, and a crashed run leaves its last state visible rather than
vanishing.

**Crash safety:** a run interrupted in `writing` leaves rows intact (delete never started) and can
be re-run. Interrupted in `deleting`, the id range plus `rows_deleted` says exactly how far it got,
and re-running the delete is idempotent (already-gone rows match nothing).

---

## 7. What I want agreed before writing code

1. **Deletion is irreversible on the source of truth.** I will build §2-§6 up to and including
   `verifying`, and leave step 4 behind an explicit switch. The rule in CLAUDE.md is that
   irreversible operations need approval in the turn they happen; a UI button that deletes capture
   data needs that decision made deliberately, once, in the open.
2. **Where do exports live?** OPFS (same origin, survives restart, but counts against the same
   quota as the DB — retiring 20 GB frees nothing until the export is moved off) or streamed to a
   download. The whole point is reclaiming space, so OPFS-only is self-defeating for large jobs.
3. **`VACUUM` is required to actually reclaim disk.** SQLite frees pages to the freelist; the file
   does not shrink. On a 118 GB file `VACUUM` needs comparable free disk and blocks for a long
   time. This is a real operational step, not a footnote — retiring without it reduces the freelist,
   not the 118 GB.
4. Retention of exports — kept forever, or pruned once re-imported/verified elsewhere?

---

## 8. Build order

| Phase | Work | Gate |
|---|---|---|
| 1 | `app`/`origin` columns + indexes + capture writes `app` | — |
| 2 | Resumable backfill job for 1.2M historical rows | must finish before histogram is trustworthy |
| 3 | `r_volume_ts` rollup + histogram screen (read-only) | **useful on its own** — shows where the 118 GB went |
| 4 | `r_retirement` ledger + export/verify job (NO delete) | |
| 5 | Delete step + `VACUUM` guidance | **explicit approval** |

Phases 1-3 are safe and independently valuable: they answer "what is actually taking the space"
without touching a row. If this stalls after phase 3, it has still paid for itself.
