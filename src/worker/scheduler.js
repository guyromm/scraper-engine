// Background jobs (snapshot, cleanup) running inside the SQLite web worker.
//
// CADENCE LIVES IN THE SERVICE WORKER (chrome.alarms), NOT here. Previously this used
// setInterval/setTimeout inside the worker (offscreen document) — but MV3 suspends a
// backgrounded offscreen doc's timers, so they silently stopped and never resumed
// (caused a ~35h snapshot+seed gap with no error). Alarms survive suspension and wake
// the SW to fire; the SW messages us ('snap:run' / 'cleanup:run') and we run the job
// under the DB lock. This module now just EXPOSES the jobs; it owns no timers.

import { runSnapshot } from './snapshot.js';

// ---- `r` RETENTION — DISABLED BY DEFAULT. `r` IS THE SOURCE OF TRUTH. ----
// `r` holds the captured browser<->site traffic. EVERY view, snapshot, dashboard number and
// completeness decision is DERIVED from it — it is the only data in this system that cannot be
// regenerated. Deleting from it is irreversible data loss, and re-deriving from old captures is a
// routine, proven operation (the reactions view once recovered 5.6x MORE reactors out of captures
// that had already been sitting in `r` unextracted — impossible under a 7-day window).
//
// This used to be `7`, i.e. an hourly job that DELETEd everything in `r` older than a week and then
// VACUUMed. It had evidently never fired (r still held 25 days: 2026-07-01 → 2026-07-26), so nothing
// was lost — but it was armed, the alarm re-registers on every service-worker boot, and it would have
// started deleting the moment it did run. That is not a safeguard, it is luck.
//
// `null` = retention OFF: cleanupOldR() returns immediately and deletes NOTHING.
// Set an explicit number of days ONLY with the user's direct instruction for that exact change.
const DEFAULT_R_RETENTION_DAYS = null;

let _db = null;
let _log = null;
let _acquireDbLock = null;  // injected by initScheduler — serializes DB access
let _snapshotRunning = false;
let _cleanupRunning = false;

// Cleanup deletes old raw `r` rows in BOUNDED batches. (Under the old PGlite engine a single giant
// DELETE flooded the OpfsAhp WAL and corrupted it; SQLite has no such hazard, but
// chunking is still good practice — it keeps each statement quick and lets other
// work interleave between batches. SQLite addresses rows by `rowid`.)
const CLEANUP_BATCH = 2000;

async function cleanupOldR() {
  // HARD GUARD — retention off means DELETE NOTHING. Checked here (not only at the call site) so no
  // future caller can reach the DELETE by accident. Without a positive, finite retention there is no
  // cutoff that could be safe: `null`/undefined would make the arithmetic below NaN and
  // `ts < 'Invalid Date'` is not a predicate anyone should be feeding a DELETE on the source of truth.
  if (typeof DEFAULT_R_RETENTION_DAYS !== 'number' || !(DEFAULT_R_RETENTION_DAYS > 0)) {
    _log?.('cleanup', 'r retention DISABLED — no rows deleted (r is the source of truth)');
    return;
  }
  const cutoff = new Date(Date.now() - DEFAULT_R_RETENTION_DAYS * 24 * 3600_000).toISOString();
  let totalDeleted = 0;
  try {
    while (true) {
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      let deleted = 0;
      try {
        const result = await _db.query(
          `DELETE FROM r WHERE rowid IN (
             SELECT rowid FROM r WHERE ts < $1 LIMIT ${CLEANUP_BATCH}
           )`,
          [cutoff]
        );
        deleted = Number(result.affectedRows ?? 0);
      } finally {
        if (release) release();
      }
      if (deleted === 0) break;
      totalDeleted += deleted;
      await new Promise(r => setTimeout(r, 0));  // yield between batches
    }

    if (totalDeleted > 0) {
      _log('cleanup', `deleted ${totalDeleted} old r rows (before ${cutoff.slice(0, 10)}, ${Math.ceil(totalDeleted / CLEANUP_BATCH)} batches) — starting VACUUM`);
      // VACUUM reclaims freed pages. SQLite VACUUM is whole-database only (no
      // per-table form like PG's `VACUUM r`). Important for OPFS space reclamation.
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      try {
        await _db.query('VACUUM');
        _log('cleanup', 'vacuumed database OK');
      } finally {
        if (release) release();
      }
    }
  } catch (e) {
    _log('cleanup', `error: ${e.message}`, 'error');
  }
}

// DIAGNOSTIC kill-switch: when true, snapshots are skipped (cleanup still runs). Used
// historically to isolate a pathological snapshot view query. Leave false for normal op.
const SNAPSHOT_DISABLED = false;  // 2026-09-29: re-enabled after the yad2 realestate/vehicles wedge was
                                 // fixed at the root. The views now select rows by r.op (a covering seek via
                                 // r_op_id_idx(op,id), verified by EXPLAIN QUERY PLAN) instead of the forbidden
                                 // `url LIKE '%…%'` full scan of r. Row SELECTION is now instant; the residual
                                 // cost is reading+JSON-parsing the matched captures' r.v blobs, which is
                                 // inherent and unpredictable (a dense patch of large next/data responses can
                                 // make even a small window several seconds). That is handled by snapshot.js's
                                 // ADAPTIVE window: it starts small and shrinks (AIMD, floor 100 ids) whenever a
                                 // window runs long, and yieldLock() RELEASES the connection between windows so
                                 // capture/health interleave — so the worst-case stall is one window (~a few
                                 // seconds), never the multi-minute wedge. Export-priority (per user): the
                                 // per-tick budget is generous so the backlog drains fast; safety comes from the
                                 // small window + yieldLock, not from throttling the drain. Snapshots feed the
                                 // export — leaving this true grows the export queue unboundedly, the one
                                 // deal-breaker, so this stays false; flip true only for a brief diagnostic.

/**
 * Bind the DB + log + lock the jobs will use. Called once at worker init. Sets up NO
 * timers — the service worker's chrome.alarms drive cadence via runSnapshotNow /
 * runCleanupNow (invoked over the message channel).
 */
export function initScheduler(db, log, acquireDbLock) {
  _db = db;
  _log = log;
  _acquireDbLock = acquireDbLock || null;
  log('scheduler', 'ready (cadence driven by SW chrome.alarms → snap:run / cleanup:run)');
}

// ---- r.op backfill — ONE BOUNDED CHUNK PER CALL, resumable, never blocks boot ----
// Fills `op` (the indexed GraphQL operation name) for rows captured before schema v21. New captures
// set it at insert time; this is only for history. Views need it to seek r_op_id_idx instead of
// scanning req_body, so until it finishes those views see only the rows that DO have `op`.
//
// DESIGN, learned the hard way: the first version of this ran inside runMigrations() as a loop over
// the whole table. runMigrations() executes at DB OPEN before the worker serves any message, so it
// blocked EVERYTHING — capture included — for ~2 HOURS at 99% CPU, and built a 17GB rollback
// journal. Hence: one chunk per invocation, driven by an alarm, taking the DB lock only for that
// chunk, so capture and queries interleave normally.
//
// Extraction is done in JS by the SAME extractOpName() the capture path uses — passed in, so the two
// can never diverge. The earlier SQL version re-ran instr()/substr() ~5x per row, each substr()
// copying a multi-KB body; that string surgery, not the row count, is what made it pathological.
//
// Returns { done, scanned, filled, remaining }. `done:true` means no rows are left to fill.
// TWO NESTED BOUNDS, because they control DIFFERENT things (measured, not guessed):
//   `chunk`     = rows per lock hold  -> caps how long the DB is BLOCKED AT ONCE.
//   `budgetMs`  = how long we keep looping -> caps how long this invocation runs.
// Total work is FLAT in chunk size (40k rows / 20KB bodies: chunk=500 -> 5.06s, chunk=2000 -> 5.01s,
// chunk=10000 -> 5.65s) but the WORST SINGLE STALL is not: 0.07s / 0.26s / 1.60s respectively. So a
// small chunk costs nothing overall and keeps every individual stall imperceptible — that is why
// chunk is 500, not 2000. Looping inside one invocation is what makes it finish in reasonable
// wall-clock: one 500-row chunk per 60s alarm would take DAYS on 317k rows.
//
// WHY THIS IS INHERENTLY EXPENSIVE (the thing I kept getting wrong): SQLite cannot update a column
// in place. `UPDATE r SET op=…` REWRITES THE WHOLE ROW — including req_body and the response body
// `v`, which are the bulk of r. Measured throughput is ~200 MB/s of rewritten rows REGARDLESS of row
// count, so the cost is BYTES not ROWS: r is ~31GB, so filling one short string per row costs ~62GB
// of read+write I/O through WASM SQLite on OPFS. Nothing about the extraction method changes that
// (JS vs SQL instr/substr measured 1.1x apart; index-before-backfill 1.4x). The ONLY thing that
// makes it tolerable is doing it in small pieces that yield the lock — i.e. this function.
let _backfillRunning = false;
export async function backfillOpChunk(extractOpName, { chunk = 500, budgetMs = 20000 } = {}) {
  if (_backfillRunning || !_db) return { done: false, scanned: 0, filled: 0, skipped: true };
  _backfillRunning = true;
  const started = Date.now();
  let scanned = 0, filled = 0, chunks = 0, remaining = null;
  try {
    {
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      try {
        const cols = await _db.query(`PRAGMA table_info(r)`);
        if (!(cols.rows || []).some(c => c.name === 'op')) return { done: true, scanned: 0, filled: 0 };
      } finally { if (release) release(); }
    }

    // Keep going until the budget is spent or nothing is left. EACH ITERATION TAKES AND RELEASES THE
    // LOCK, so capture/queries interleave between chunks instead of waiting for the whole run.
    while (Date.now() - started < budgetMs) {
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      let rows;
      try {
        // Seek straight to unfilled rows via r_op_id_idx(op, id) — index scan on op IS NULL, not a
        // table scan. Only id+req_body+url are read here; the response body `v` is never selected.
        // `req_body IS NOT NULL` WAS A FILTER HERE AND IT HID BODY-LESS REST CAPTURES (2026-07-31):
        // Instagram serves post likers from a GET (/api/v1/media/<id>/likers/) which has no body, so
        // those rows could never be tagged and post_likers skipped them forever. extractOpName now
        // also derives an op from the URL, so the backfill must offer it every untagged row.
        rows = (await _db.query(
          `SELECT id, req_body, url FROM r WHERE op IS NULL ORDER BY id LIMIT ?`,
          [chunk]
        )).rows || [];
        for (const row of rows) {
          const op = extractOpName(row.req_body, row.url);
          // No operation name -> store '' (NOT NULL). A NULL would leave the row "unfilled" forever,
          // so every later chunk would re-read the same rows and never advance — an infinite loop.
          // '' is falsy for consumers and means "checked, none"; view predicates match a real name.
          await _db.query(`UPDATE r SET op = ? WHERE id = ?`, [op ?? '', row.id]);
          if (op) filled++;
        }
      } finally { if (release) release(); }
      if (!rows.length) { remaining = 0; break; }
      scanned += rows.length; chunks++;
      // Yield the event loop between chunks so worker messages queued while we held the lock are
      // serviced before we grab it again.
      await new Promise(r => setTimeout(r, 0));
    }

    if (remaining === null) {
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      try {
        remaining = Number((await _db.query(
          `SELECT COUNT(*) AS n FROM r WHERE op IS NULL AND req_body IS NOT NULL`)).rows?.[0]?.n ?? 0);
      } finally { if (release) release(); }
    }
    if (scanned) _log?.('backfill-op', `r.op: ${scanned} rows in ${chunks} chunk(s), +${filled} named, ${remaining} remaining`);
    return { done: remaining === 0, scanned, filled, remaining };
  } catch (e) {
    _log?.('backfill-op', `chunk failed (will retry): ${e?.message}`);
    return { done: false, scanned, filled, error: e?.message };
  } finally {
    _backfillRunning = false;
  }
}

// ---- r ATTRIBUTION BACKFILL (r.app / r.src_id) ----
// Fills the columns v23 added, for the ~1.23M rows that predate them.
//
// WHY THIS IS A BACKGROUND JOB AND NOT PART OF THE MIGRATION: runMigrations() executes at DB OPEN,
// before the worker answers a single message. A full-table UPDATE there takes the WHOLE EXTENSION
// down until it finishes — the r.op backfill was tried that way once and ran ~2 HOURS at 99% CPU
// with the DB unreachable and a 17 GB rollback journal. Same shape here, over a 118 GB table.
//
// `hostMap` is [{ slug, src }] supplied by the caller — `src` is a regex SOURCE STRING, not a
// RegExp: this arrives over postMessage, which structured-clones its payload and CANNOT carry a
// compiled RegExp (it arrives as an empty object and every test silently returns false, attributing
// every row to 'unknown'). Compiled once here.
let _rAttrRunning = false;

export async function backfillRAttrChunk(hostMap, { chunk = 500, budgetMs = 20000 } = {}) {
  if (_rAttrRunning || !_db) return { done: false, scanned: 0, filled: 0, skipped: true };
  _rAttrRunning = true;
  const started = Date.now();
  let scanned = 0, filled = 0, chunks = 0, remaining = null;
  // Compile the caller's regex SOURCES once. A bad pattern must not take the job down mid-chunk.
  const matchers = [];
  for (const h of (hostMap || [])) {
    if (!h?.slug || !h?.src) continue;
    try { matchers.push({ slug: h.slug, re: new RegExp(h.src) }); }
    catch { _log?.('backfill-rattr', `ignoring bad host pattern for ${h.slug}: ${h.src}`); }
  }
  if (!matchers.length) return { done: false, scanned: 0, filled: 0, error: 'no usable host patterns' };
  try {
    {
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      try {
        const cols = await _db.query(`PRAGMA table_info(r)`);
        const have = new Set((cols.rows || []).map(c => c.name));
        // Nothing to do on a DB that has not reached v23 yet.
        if (!have.has('app') || !have.has('src_id')) return { done: true, scanned: 0, filled: 0 };
      } finally { if (release) release(); }
    }

    while (Date.now() - started < budgetMs) {
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      let rows;
      try {
        // Seek to unfilled rows via r_app_id_idx(app, id) — an index scan on `app IS NULL`, never a
        // table scan. ONLY id/url/page_url are selected: touching `v` here would read the 118 GB.
        rows = (await _db.query(
          `SELECT id, url, page_url FROM r WHERE app IS NULL ORDER BY id LIMIT ?`,
          [chunk]
        )).rows || [];
        for (const row of rows) {
          const hay = String(row.page_url || row.url || '');
          const hay2 = String(row.url || '');
          let slug = null;
          for (const h of matchers) { if (h.re.test(hay)) { slug = h.slug; break; } }
          if (!slug) for (const h of matchers) { if (h.re.test(hay2)) { slug = h.slug; break; } }
          // 'unknown', NEVER NULL — a NULL would leave the row "unfilled" forever and every later
          // chunk would re-read it, so the job could never finish. Same trap as r.op's '' sentinel.
          // src_id = id for local rows: this install IS the origin, so its own id is the true id.
          // nbytes is computed by SQLITE, inside the UPDATE — LENGTH() reads the body off disk but
          // returns an integer, so the multi-hundred-KB value never crosses into JS. Pulling `v`
          // into the worker to measure it is what OOM'd the histogram; doing it one row at a time
          // in SQL keeps peak memory at one row.
          await _db.query(
            `UPDATE r SET app = ?, src_id = COALESCE(src_id, id),
                    nbytes = COALESCE(nbytes,
                               LENGTH(COALESCE(v,'')) + LENGTH(COALESCE(req_body,''))
                             + LENGTH(COALESCE(resp_h,'')) + LENGTH(COALESCE(req_h,'')))
              WHERE id = ?`,
            [slug || 'unknown', row.id]);
          if (slug) filled++;
        }
      } finally { if (release) release(); }
      if (!rows.length) { remaining = 0; break; }
      scanned += rows.length; chunks++;
      await new Promise(r => setTimeout(r, 0));
    }

    if (remaining === null) {
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      try {
        remaining = Number((await _db.query(
          `SELECT COUNT(*) AS n FROM r WHERE app IS NULL`)).rows?.[0]?.n ?? 0);
      } finally { if (release) release(); }
    }
    if (scanned) _log?.('backfill-rattr', `r.app/src_id: ${scanned} rows in ${chunks} chunk(s), +${filled} attributed, ${remaining} remaining`);
    return { done: remaining === 0, scanned, filled, remaining };
  } catch (e) {
    _log?.('backfill-rattr', `chunk failed (will retry): ${e?.message}`);
    return { done: false, scanned, filled, error: e?.message };
  } finally {
    _rAttrRunning = false;
  }
}

// ---- r VOLUME ROLLUP (r_volume_ts) ----
// Folds NEW rows of `r` into per-(day, app, origin) totals so the Retire histogram never groups the
// live table again.
//
// WHY THIS EXISTS AT ALL: `SELECT date(ts), app, COUNT(*), SUM(nbytes) FROM r GROUP BY …` plans as
//   SCAN r USING COVERING INDEX r_ts_app_idx
//   USE TEMP B-TREE FOR GROUP BY
// i.e. 1.24M index entries plus a temp b-tree on EVERY load of the screen. Measured on the live DB:
// minutes of held connection, and it took the whole extension down more than once. An index cannot
// fix it — ANY expression over ts (date(), even substr()) defeats the index ordering, verified with
// EXPLAIN QUERY PLAN. The only real fix is to do the work once, incrementally, here.
//
// BOUNDED BY ID, NEVER BY TIME. The watermark is the highest r.id already folded in, so each pass
// touches only new rows. Re-running is cheap and idempotent; there is no full recompute path on
// purpose — that is the thing we are eliminating.
let _rVolRunning = false;

export async function rollupRVolumeChunk({ chunk = 20000, budgetMs = 10000 } = {}) {
  if (_rVolRunning || !_db) return { done: false, folded: 0, skipped: true };
  _rVolRunning = true;
  const started = Date.now();
  let folded = 0, passes = 0, wm = 0, maxId = 0;
  try {
    {
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      try {
        const cols = await _db.query(`PRAGMA table_info(r)`);
        const have = new Set((cols.rows || []).map(c => c.name));
        if (!have.has('app') || !have.has('nbytes')) return { done: true, folded: 0 };
        const w = await _db.query(`SELECT value FROM _meta WHERE key='r_volume_wm'`);
        wm = Number(w.rows?.[0]?.value) || 0;
        const m = await _db.query(`SELECT COALESCE(MAX(id),0) AS m FROM r`);
        maxId = Number(m.rows?.[0]?.m) || 0;
      } finally { if (release) release(); }
    }
    if (maxId <= wm) return { done: true, folded: 0, watermark: wm };

    // Walk forward in id windows. Each window is one bounded aggregate + one upsert batch, with the
    // lock released between windows so capture interleaves.
    while (wm < maxId && Date.now() - started < budgetMs) {
      const hi = Math.min(wm + chunk, maxId);
      const release = _acquireDbLock ? await _acquireDbLock() : null;
      try {
        await _db.query(
          `INSERT INTO r_volume_ts (day, app, origin, n, bytes, unsized)
           SELECT substr(ts,1,10),
                  COALESCE(app,'(unattributed)'),
                  COALESCE(origin,'local'),
                  COUNT(*),
                  SUM(COALESCE(nbytes,0)),
                  SUM(CASE WHEN nbytes IS NULL THEN 1 ELSE 0 END)
             FROM r
            WHERE id > $1 AND id <= $2 AND ts IS NOT NULL
            GROUP BY substr(ts,1,10), COALESCE(app,'(unattributed)'), COALESCE(origin,'local')
           ON CONFLICT(day, app, origin) DO UPDATE SET
                  n       = n       + excluded.n,
                  bytes   = bytes   + excluded.bytes,
                  unsized = unsized + excluded.unsized`,
          [String(wm), String(hi)]);
        await _db.query(
          `INSERT INTO _meta (key, value) VALUES ('r_volume_wm', $1)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(hi)]);
      } finally { if (release) release(); }
      folded += hi - wm; wm = hi; passes++;
      await new Promise(r => setTimeout(r, 0));
    }
    if (folded) _log?.('r-volume', `folded ${folded} rows in ${passes} pass(es), watermark ${wm}/${maxId}`);
    return { done: wm >= maxId, folded, watermark: wm, maxId };
  } catch (e) {
    _log?.('r-volume', `chunk failed (will retry): ${e?.message}`);
    return { done: false, folded, error: e?.message };
  } finally {
    _rVolRunning = false;
  }
}

// Run a snapshot now. CALLED FROM THE WORKER MESSAGE HANDLER (snap:run), which ALREADY
// holds the DB lock for the whole message — so we must NOT re-acquire it here. (The old
// scheduler ran from a setInterval OUTSIDE the handler, so it acquired the lock itself;
// re-acquiring inside the handler self-deadlocks: the FIFO mutex's 2nd acquire waits for
// the 1st, which can't release until the handler returns.) Re-entrancy guarded so an
// alarm firing mid-run is dropped, not stacked.
// opts: { trigger, onProgress } — forwarded to runSnapshot for UI status/history.
export async function runSnapshotNow(opts = {}) {
  if (SNAPSHOT_DISABLED) { _log?.('scheduler', 'snapshot skipped (SNAPSHOT_DISABLED)', 'warn'); return { skipped: 'disabled' }; }
  if (_snapshotRunning) { _log?.('scheduler', 'snapshot already running — skipping this tick'); return { skipped: 'already-running' }; }
  _snapshotRunning = true;
  try { return await runSnapshot(_db, _log, opts); }
  finally { _snapshotRunning = false; }
}

export async function runCleanupNow() {
  if (_cleanupRunning) return;
  _cleanupRunning = true;
  try { await cleanupOldR(); }
  finally { _cleanupRunning = false; }
}
