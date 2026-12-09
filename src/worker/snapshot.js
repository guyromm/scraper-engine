// GENERIC incremental aggregation pipeline for SQLite. The engine bakes in NO app schema
// — every table/key/timestamp is app-declared via the manifest. Two generic patterns:
//
//   1. Incremental raw snapshot (runSnapshot / snapshotMap): each app extraction VIEW →
//      one snapshot ROW per source record, appended over an observedAt watermark, deduped
//      on the app's uniqueness key (ON CONFLICT).
//   2. Materialized fst/lst tables (refreshMaterialized / manifest `materialized`): one
//      row per KEY — the first or last sighting per key — maintained incrementally over a
//      per-table watermark, with app-declared columns + derived expressions.
//
// Timestamps use SQLite CURRENT_TIMESTAMP format 'YYYY-MM-DD HH:MM:SS'; range comparisons
// are lexical = chronological only in that exact format — see tsMinusSeconds.

import { toSqliteTs } from '../db/sqlite-sql.js';
import { enabledScraperRuntimes } from './scraper-runtime.js';
import { logEvent } from './log-sink.js';
import { runRederive } from './rederive.js';
import { scanCapIngest } from './scan-cap.js';

// Incremental aggregation is GENERIC. Each ENABLED app declares, per snapshot table:
//   view          — source extraction view
//   table         — target snapshot table
//   conflict      — the uniqueness key (composite ok), e.g. '(token, seen_at)' — drives
//                   ON CONFLICT dedup
//   observedAt    — the "observed at" timestamp column (drives the incremental watermark)
//   originField   — (optional) column marking local vs imported rows; only local-origin
//                   rows advance the watermark (imported rows carry foreign timestamps)
// The engine bakes in NO app schema — it aggregates whatever the app names.
// A git installed_sha (40 hex) → a 20-bit int from its first 5 hex chars (the per-row producing-version
// stamp). null/short sha → null. Compact (SQLite varint, ~3 bytes) and enough to disambiguate which
// build produced a row for debugging. Decode back with (n).toString(16).padStart(5,'0').
// A full 40-hex commit SHA, lowercased, or null. Only this shape is ever inlined into SQL (no quoting risk).
export function fullSha(sha) {
  const s = typeof sha === 'string' ? sha.trim().toLowerCase() : '';
  return /^[0-9a-f]{40}$/.test(s) ? s : null;
}
export function revToInt(sha) {
  if (!sha || typeof sha !== 'string' || sha.length < 5) return null;
  const n = parseInt(sha.slice(0, 5), 16);
  return Number.isFinite(n) ? n : null;
}

async function resolveSnapshotMap(db) {
  const out = [];
  let runtimes = [];
  try { runtimes = await enabledScraperRuntimes(db); } catch { runtimes = []; }
  for (const rt of runtimes) {
    const pfx = rt.manifest?.tablePrefix || '';
    const appRev = revToInt(rt.installedSha);   // this app's producing-version stamp (20-bit int or null)
    const appSha = fullSha(rt.installedSha);     // ... and the same as a full 40-hex SHA (or null)
    for (const s of (rt.manifest?.snapshotMap || [])) {
      if (!s?.view || !s?.table) continue;
      out.push({
        view: pfx + s.view,
        table: pfx + s.table,
        conflict: s.conflict || '(token, seen_at)',
        observedAt: s.observedAt || 'seen_at',
        // originField is OPTIONAL: only apps that track peer-import provenance (yad2 has
        // import_source/imported_at) declare it. When absent, treat ALL rows as local (no
        // origin filter) — an app whose snapshot tables lack the column (e.g. facebook) must
        // NOT reference it, or the watermark query crashes with "no such column".
        originField: s.originField || null,
        producedByAppRev: appRev,   // per-row stamp: which app build produced these rows
        producedByAppSha: appSha,
      });
    }
  }
  return out;
}

// Bump a snapshot table's change counter in _meta ('snaptbl_ver:<table>'). Mirrors
// bumpSnapshotTableVersion in snapshot-transfer.js (kept local to avoid pulling that
// large P2P module into the hot snapshot path). seed_histogram_cache keys off this
// version so the dashboard recomputes a histogram only after its table actually grows.
async function bumpSnapshotTableVersion(db, table) {
  await db.query(
    `INSERT INTO _meta (key, value) VALUES ($1, '1')
     ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
    [`snaptbl_ver:${table}`]
  );
}

// Cache view columns across snapshot runs (views don't change within a session)
const _viewColsCache = new Map();

async function getViewColumns(db, viewName) {
  if (_viewColsCache.has(viewName)) return _viewColsCache.get(viewName);
  const res = await db.query(`SELECT * FROM "${viewName}" LIMIT 0`);
  const cols = res.fields.map(f => f.name);
  _viewColsCache.set(viewName, cols);
  return cols;
}
// Drop the view-columns cache. MUST be called whenever a view DEFINITION may have changed
// (app enable/update/re-instantiate) — otherwise a stale column list makes the snapshot INSERT
// reference a column the view no longer produces ("has no column named ts"). runSnapshot clears
// it each run (cheap: one PRAGMA per view) so a changed view is always picked up.
export function clearViewColsCache() { _viewColsCache.clear(); }

// Subtract N seconds from a stored timestamp, returning the SAME SQLite
// 'YYYY-MM-DD HH:MM:SS' format the DB uses (r.ts = CURRENT_TIMESTAMP). Returning
// ISO-with-'T'/'Z' here would compare WRONG lexically against the space-formatted
// seen_at values → the keyset matched zero rows → snapshot stuck at 1000.
function tsMinusSeconds(ts, secs) {
  // Stored format has no zone; treat it as UTC for the arithmetic.
  const t = Date.parse(String(ts).replace(' ', 'T') + 'Z');
  if (Number.isNaN(t)) return '1970-01-01 00:00:00';
  return toSqliteTs(t - secs * 1000);
}

// opts: { trigger = 'scheduled', onProgress } — onProgress(evt) streams live status to the UI:
//   { phase:'snapshot'|'materialized'|'done', table/target, inserted, index, count, totalInserted }
// Returns { runId, totalInserted, tables:[{table,view,inserted}], materialized:[{target,refreshed}] }.
// Records one row in snapshot_run_history (running→ok/error) so the Snapshots UI shows history.
export async function runSnapshot(db, log, opts = {}) {
  const trigger = opts.trigger || 'scheduled';
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  // yieldLock: RELEASE the single DB mutex and re-acquire it at the BACK of the queue. Called
  // between tables and between materializations.
  //
  // WHY THIS EXISTS: snap:run used to hold the blanket message lock for its WHOLE run. On a ~30GB DB
  // one pass costs multi-second writes (an INSERT into fb_profile_timeline_posts_snapshot measured
  // 13.2s) plus window-function materializations (fb_reaction_score over 207k rows, 5.4s). For that
  // entire time NOTHING else could touch the DB — so `scraper:runtimes` timed out, the capture config
  // emptied, and CAPTURE DIED while the snapshot job itself looked perfectly healthy in the logs.
  // That is the exact wedge that kept collection down repeatedly today. cleanup:run and
  // snapshotDump/Ingest already yield this way; the snapshot job was the one heavy op that did not.
  // Snapshot lag is cheap and self-correcting; lost capture is permanent — so the snapshot job must
  // give the connection back regularly, even at the cost of running slightly longer overall.
  const yieldLock = typeof opts.yieldLock === 'function' ? opts.yieldLock : (() => new Promise(r => setTimeout(r, 0)));
  const started = Date.now();
  let totalInserted = 0;
  const tableResults = [];
  const matResults = [];
  let runId = null;

  try {
    clearViewColsCache();   // pick up any changed view definitions (app enable/update)
    const snapshotMap = await resolveSnapshotMap(db);
    // Engine producing-version stamp (20-bit int from the engine's installed_sha first 5 hex) — global
    // for this run, written onto every locally-produced snapshot row alongside the per-app rev.
    let engineRev = null, engineSha = null;
    try {
      const er = await db.query(`SELECT installed_sha FROM scraper WHERE id='engine'`);
      engineRev = revToInt(er.rows?.[0]?.installed_sha);
      engineSha = fullSha(er.rows?.[0]?.installed_sha);
    } catch { /* engine row absent on a fresh DB */ }
    // EXPORT-TARGET-FIRST ORDERING (2026-09-29, per user: export must never fall behind, UI may lag).
    // The single connection processes one table's ingest window at a time; a heavy from-empty backfill
    // of a table that is NOT an export target (e.g. yad2 realestate_recommendations / vehicles_items —
    // local-only, never pushed to dev-b) would otherwise sit AHEAD of an export-critical table in manifest
    // order and delay it every tick. Sort so tables that ARE a sync_remote export target ingest FIRST,
    // then the rest — the export pipeline drains before any local-only bulk. Cheap: one small read of the
    // enabled export targets, tolerant of the table being absent on an un-configured engine.
    let exportTables = new Set();
    try {
      const er = await db.query(`SELECT snapshot_table FROM sync_remote WHERE enabled = 1`);
      exportTables = new Set((er.rows || []).map(r => r.snapshot_table).filter(Boolean));
    } catch { /* no sync_remote table / export not configured — leave order as manifest gives it */ }
    if (exportTables.size) {
      // Stable partition: export targets keep their relative order, then non-targets keep theirs.
      const isExport = (e) => exportTables.has(e.table);
      snapshotMap.sort((a, b) => (isExport(b) ? 1 : 0) - (isExport(a) ? 1 : 0));
    }
    const materialized = await resolveMaterialized(db);
    if (snapshotMap.length === 0) {
      // No enabled app declares a snapshotMap — nothing to snapshot. (A fresh engine with
      // no app installed, or an app that doesn't snapshot.) Not an error.
      onProgress({ phase: 'done', totalInserted: 0, tables: [], materialized: [] });
      return { runId: null, totalInserted: 0, tables: [], materialized: [] };
    }

    // Open a history row (status 'running') so the UI can show an in-flight run.
    try {
      const hr = await db.query(
        `INSERT INTO snapshot_run_history (trigger, status) VALUES ($1, 'running') RETURNING id`,
        [trigger]
      );
      runId = hr.rows?.[0]?.id ?? null;
    } catch { /* history table missing on an un-migrated DB — proceed without it */ }

    for (let i = 0; i < snapshotMap.length; i++) {
      // PER-TABLE DURATION (2026-11-16, #269): tables_json carries `ms` per table, so a table's ingest time can be
      // measured on every run. slow_op_log only records ops >= 5 s, which cannot show whether a table got under 1 s.
      const tableStart = Date.now();
      let scanStats = null;                                  // chunked scan (#269): windows + longest single INSERT
      // PER-TABLE ISOLATION: a single app's broken snapshotMap entry (e.g. a view/table missing
      // req_id — an app on a pre-req_id schema) must NOT abort the whole run. Before this guard, one
      // such error threw out of the loop → the outer catch ROLLBACK'd and SKIPPED the materialized +
      // rollup phases for EVERY app (this silently broke reactions_lst/comments_lst/the reaction-score
      // materialization for months while a stale yad2 poisoned every tick). Now we skip the broken
      // table, log it LOUDLY (no silent swallow — see the no-hiding-issues rule), and continue.
      try {
      const { view, table, conflict, originField } = snapshotMap[i];
      const cols = await getViewColumns(db, view);
      const colList = cols.map(c => `"${c}"`).join(', ');

      // PER-ROW PRODUCING-VERSION STAMP (2026-10-06). Stamp each locally-written snapshot row with the
      // app collector version AND the engine version that produced it — 20-bit ints = parseInt(first 5
      // hex of the installed_sha, 16). The columns live on the table (added fresh via *_snapshot.TABLE.sql
      // and retrofitted on existing installs by the reconcile in applyScraperPackage), but the VIEW does
      // not emit them, so we APPEND them to the INSERT column list and inject the two int LITERALS into
      // the SELECT. snapRevs (app rev keyed by table) + engineRev are resolved once per run (see below).
      // Both may be null (unknown sha / engine row absent) → inject NULL. Only decorate when the columns
      // actually exist on this table (older table the reconcile has not yet touched → skip, no error).
      const _appRev = snapshotMap[i].producedByAppRev ?? null;
      let _stampCols = '', _stampVals = '';
      try {
        const ti = await db.query(`PRAGMA table_info("${table}")`);
        const _have = new Set((ti.rows || []).map(r => r.name));
        if (_have.has('produced_by_app_rev') && _have.has('produced_by_engine_rev')) {
          _stampCols = `, produced_by_app_rev, produced_by_engine_rev`;
          _stampVals = `, ${_appRev === null ? 'NULL' : _appRev}, ${engineRev === null ? 'NULL' : engineRev}`;
          // FULL-SHA stamps (board #39): only where the reconcile has added the columns. Values are validated
          // 40-hex (fullSha), so inlining them as literals is safe.
          if (_have.has('produced_by_app_sha') && _have.has('produced_by_engine_sha')) {
            const _appSha = snapshotMap[i].producedByAppSha ?? null;
            _stampCols += `, produced_by_app_sha, produced_by_engine_sha`;
            _stampVals += `, ${_appSha ? `'${_appSha}'` : 'NULL'}, ${engineSha ? `'${engineSha}'` : 'NULL'}`;
          }
        }
      } catch { /* table missing — leave undecorated */ }
      const insCols = colList + _stampCols;   // INSERT column list (view cols + the two stamp cols)
      const selVals = colList + _stampVals;    // SELECT list (view cols + the two int literals)

      // SELF-FLOORED VIEW DETECTION (2026-09-30). Some app views carry their OWN progress cursor +
      // batch LIMIT in their SQL — a `r.id > (SELECT MAX(req_id) FROM <this view's snapshot>)` floor
      // that advances as the snapshot fills, plus a `LIMIT N` per pass (FB profile_timeline_posts,
      // comments, reactions, marketplace; IG post_likers, profile_posts, post_tags; WA messages/chats/
      // etc; seloger). These are designed to be called as a plain `SELECT FROM view` and DRAIN
      // themselves batch-by-batch. The WINDOWED ingest below wraps every table in an EXTERNAL
      // `WHERE req_id > lo AND req_id <= hi` window whose cursor advances per-window even when empty —
      // which for a self-floored view DIVERGES from the view's internal floor: the engine cursor races
      // ahead (e.g. to 303k) while the view keeps serving its LIMIT-N batch from its own low floor
      // (162k), so `req_id > 303k` skips every row the view returns and INGEST STOPS ENTIRELY (measured
      // 2026-09-30: fb timeline stuck at req_id 162,248 while captures reached 304k — the backfill was
      // captured to r but never ingested). Detect these and ingest them the ORIGINAL way (plain
      // INSERT...SELECT FROM view, looped, letting the view's own floor+LIMIT drive), skipping the
      // external window. The window path stays for SIMPLE views (yad2) that have no internal floor.
      let selfFloored = false;
      // SCAN CAP (2026-11-22, #269): a self-floored view that also reads _meta 'scan_cap:<table>' as an UPPER bound on
      // r.id is ingested in id windows (see the self-floored path). Opt-in by the view, like scan_floor.
      let scanCapped = false;
      try {
        const vsql = (await db.query(`SELECT sql FROM sqlite_master WHERE type='view' AND name=$1`, [view])).rows?.[0]?.sql || '';
        scanCapped = vsql.includes(`'scan_cap:${table}'`) && vsql.includes(`'scan_floor:${table}'`);
        // The signature: a MAX(req_id)/MAX(r_id) subselect FROM the view's OWN snapshot table.
        selfFloored = new RegExp(`MAX\\((req_id|r_id)\\)\\s+FROM\\s+"?${table}"?`, 'i').test(vsql)
                   || /r\.id\s*>\s*COALESCE\(\(SELECT\s+MAX\((req_id|r_id)\)/i.test(vsql);
      } catch {}

      // WATERMARK BY req_id, NOT seen_at. req_id is the source response's r.id — a monotonic
      // AUTOINCREMENT, so MAX(req_id) is a true forward-only PROGRESS CURSOR. seen_at was a lagging
      // AGGREGATE: when a batch carried rows OLDER than the current MAX(seen_at) (a bulk scroll that
      // landed below newer captures), `seen_at >= MAX(seen_at)-5s` DROPPED exactly those rows → the
      // batch never persisted → the view kept re-emitting it → 0 progress. With the view also capped
      // to an oldest-first BATCH (LIMIT), an unbounded seen_at window was the OOM death-spiral (one
      // SQLITE_NOMEM froze the max → every later run retried an ever-bigger window → snapshot dead
      // ~19h). A req_id floor always advances: every inserted batch raises MAX(req_id) so the next
      // run takes the next slice. ALL snapshot views emit req_id and all tables store it.
      // Peer-IMPORTED rows carry foreign req_ids (another machine's r.id space) — they must NOT set
      // this machine's cursor, or local un-snapshotted responses get skipped. originField filters
      // them out (local/NULL only) exactly as before.
      // CURSOR COLUMN + ORIGIN, DETECTED PER TABLE (2026-10-01). Apps on the pre-req_id schema (yad2
      // realestate/cars: tables AND views carry `r_id`) failed every tick with "no such column: req_id",
      // so those snapshots were frozen since 2026-07-10 while capture kept running. Use req_id when both
      // the table and the view have it, else fall back to the legacy r_id. And apply the local-only
      // origin filter whenever the TABLE has import_source — apps that track provenance without
      // declaring originField (FB/IG/yad2) otherwise let peer-imported foreign ids set our cursor.
      const _tcols = new Set(((await db.query(`PRAGMA table_info("${table}")`)).rows || []).map(c => c.name));
      const cur = (_tcols.has('req_id') && cols.includes('req_id')) ? 'req_id'
                : (_tcols.has('r_id') && cols.includes('r_id')) ? 'r_id' : 'req_id';
      const origin = originField || (_tcols.has('import_source') ? 'import_source' : null);
      const localCond = origin ? ` AND ("${origin}" IS NULL OR "${origin}" = 'local')` : '';
      // EXCLUDE ARTIFICIAL req_ids FROM THE WATERMARK (2026-09-08). Some snapshot tables carry a
      // `req_id_synthetic` flag on rows whose req_id was fabricated (historical rows whose source r
      // capture aged out — see profile_posts_snapshot.TABLE.sql). Those artificial req_ids use a HIGH
      // offset so they never collide with a real r.id; if MAX(req_id) counted them, the ingest cursor
      // (`r.id > baseReqId`) would jump far past every real capture and STOP ingesting forever. Guard
      // it: the column may not exist on every snapshot table, so probe once and only add the exclusion
      // where present.
      let synthCond = '';
      // WATERMARK / CURSOR COLUMN — usually 'req_id', but some app schemas name it 'r_id' (yad2's
      // realestate + vehicles views/tables emit `r.id AS r_id`, while yad2 market + all FB/IG use
      // `req_id`). Both hold the SAME value (the source r.id, a monotonic AUTOINCREMENT progress cursor);
      // only the NAME differs. The old ingest hardcoded `req_id`, so the r_id tables threw
      // "no such column: req_id" and were SKIPPED every tick → they stayed EMPTY and never exported
      // (yad2 realestate/vehicles). Detect the column from the table instead of assuming, so the ingest
      // is naming-agnostic (fixes those tables + any future one) without touching 17 yad2 schema files.
      let idCol = 'req_id';
      try {
        const ti = await db.query(`PRAGMA table_info("${table}")`);
        const cols = ti.rows || [];
        if (cols.some(c => c.name === 'req_id_synthetic')) synthCond = ` AND (req_id_synthetic IS NULL OR req_id_synthetic <> 1)`;
        if (!cols.some(c => c.name === 'req_id') && cols.some(c => c.name === 'r_id')) idCol = 'r_id';
      } catch {}
      // CLAMP THE WATERMARK TO THE LOCAL r.id SPACE (2026-09-29). A LOCAL capture's req_id/r_id is by
      // construction ≤ MAX(id) FROM r (it IS an r.id). A row whose id is HIGHER can only be a P2P
      // PEER-IMPORTED row carrying ANOTHER machine's r.id space (their ids run far past ours). If such a
      // foreign id is allowed into MAX(idCol), the ingest cursor jumps PAST every real local capture and
      // the table STOPS ingesting forever — silently, with no error. This actually happened: the yad2
      // electronics snapshot took 52,458 peer rows with req_ids up to 727,267 while our r.id max was
      // ~197k, so MAX(req_id)=727267 and `req_id > 727267` matched nothing → the table froze at the last
      // pre-peer capture (Sept 26) and its export went stale while fresh captures piled up unseen in the
      // view. The existing guards did NOT catch it: this table has neither `req_id_synthetic` nor an
      // `origin` column, so synthCond/localCond were empty. Clamping to MAX(r.id) is the GENERAL fix —
      // it needs no per-table column and protects every table: only genuinely-local ids can advance the
      // cursor, exactly as intended. (Peer rows still land via ON CONFLICT; they just cannot move the
      // LOCAL ingest cursor.)
      // A SELF-FLOORED view keeps its own cursor (its internal MAX(req_id) floor), so baseReqId is only read on the
      // windowed path below; skip the query for self-floored tables instead of paying for a value nobody uses.
      let baseReqId = 0;
      if (!selfFloored) {
      const rIdMaxRes = await db.query(`SELECT MAX(id) AS mx FROM r`);
      const rIdMax = Number(rIdMaxRes.rows?.[0]?.mx ?? 0) || 0;
      // ORDER BY … DESC LIMIT 1, NOT MAX() (2026-10-22). With the origin/synthetic predicates SQLite cannot use its
      // min/max shortcut: MAX() walked the WHOLE req_id index range and read every row's import_source from the table
      // — 9.6-10.7 s per pass on fb_comments / fb_marketplace_listings, part of a snapshot pass that held the single
      // connection > 115 s (PROBE-FAIL 17:13Z). Walking the index backwards stops at the newest local row: same value.
      // SEARCH ONLY ABOVE WHAT THE LAST PASS ALREADY SEARCHED (2026-11-08). On a table whose rows are all peer imports
      // (e.g. ig_search_posts_snapshot on dev-a) the walk finds no local row and reads the whole index range, checking
      // import_source row by row: 10-16 s returning 0 rows, every tick, part of a snapshot pass that held the
      // connection >115 s (PROBE-FAIL 18:2xZ). Local ids are r.ids, which only grow, so every local row at or below the
      // last pass's rIdMax was already seen and its max is the remembered watermark. Search (prevHi, rIdMax] and fall
      // back to it. Persisted in _meta (snap_local_wm:<table> = "hi:wm") so a restart doesn't pay the full walk again.
      const wmKey = 'snap_local_wm:' + table;
      let prevHi = 0, prevWm = 0;
      try {
        const m = await db.query(`SELECT value FROM _meta WHERE key = $1`, [wmKey]);
        const [h, w] = String(m.rows?.[0]?.value || '').split(':').map(Number);
        if (Number.isFinite(h) && Number.isFinite(w) && h <= rIdMax) { prevHi = h; prevWm = w; }
        // Trust the cache only while its watermark row is still a local row (one index seek). After a restore, the
        // runbook's watermark reset or a restored _meta from another state must fall back to the full walk.
        if (prevWm > 0) {
          const ok = await db.query(`SELECT 1 AS ok FROM "${table}" WHERE "${idCol}" = $1${localCond}${synthCond} LIMIT 1`, [prevWm]);
          if (!ok.rows?.length) { prevHi = 0; prevWm = 0; }
        }
      } catch { prevHi = 0; prevWm = 0; }
      const wmRes = await db.query(
        `SELECT "${idCol}" AS wm FROM "${table}"
          WHERE "${idCol}" IS NOT NULL AND "${idCol}" <= $1 AND "${idCol}" > $2${localCond}${synthCond}
          ORDER BY "${idCol}" DESC LIMIT 1`,
        [rIdMax, prevHi]
      );
      baseReqId = Number(wmRes.rows[0]?.wm ?? 0) || prevWm;
      try {
        await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [wmKey, rIdMax + ':' + baseReqId]);
      } catch {}
      }

      // WINDOWED INGEST (2026-09-29) — never hold the single SQLite connection for one long INSERT.
      // The old code ran ONE `INSERT INTO table SELECT FROM view WHERE req_id > wm` per table. For a
      // heavy view (e.g. ig_post_images/ig_profile_posts parse large JSON out of a multi-GB r), that one
      // statement held the connection 8-13s — and several such tables per tick STACKED to 30-40s, which
      // repeatedly tripped the ext-health SELECT-1/CDP watchdog into restarting Chrome (→ Chrome-149
      // crash-loops). yieldLock() only ran BETWEEN tables, so it could not interrupt a single big INSERT.
      // Fix: walk req_id in bounded WINDOWS and yieldLock() BETWEEN each window, so no single statement
      // holds the lock more than one window's worth. The window is by r.id range (req_id is r.id here),
      // so each INSERT processes at most WINDOW captures' worth of view output. ON CONFLICT still dedupes.
      // Correctness is unchanged: the union of `req_id in (lo,hi]` windows over (baseReqId, rMax] equals
      // the old `req_id > baseReqId`, and re-runs are idempotent via ON CONFLICT.
      let added = 0;
      if (selfFloored) {
        // SELF-FLOORED INGEST (2026-09-30): the view drives its own progress (internal MAX(req_id)
        // floor + LIMIT). Call it plainly — NO external req_id window — and loop: each INSERT drains one
        // of the view's internal batches and raises the snapshot's MAX(req_id), so the view's floor
        // advances and the next call returns the next batch. Stop when a pass inserts 0 rows (caught up)
        // or the per-table time budget is spent (resume next tick). yieldLock() between batches keeps
        // capture/health interleaving. This is exactly how these views ingested BEFORE the windowed
        // change — restored for them while yad2's simple views keep the adaptive-window path below.
        try {
          const BUDGET_MS = 60000;
          const startedAt = Date.now();
          // SCAN FLOOR (2026-11-13, #269). The view's floor is MAX(req_id) of its snapshot, which only moves when a pass
          // INSERTS. A view whose captures mostly repeat what it holds (IG re-sends the same posts on every timeline
          // load) inserts 0 rows for hours, so every tick re-parsed every capture since the last insert: ig_post_images
          // re-read ~740 profile-post payloads (~400 MB of JSON) per tick for 0-1 rows, 7-18 s on the single connection.
          // When a pass is caught up, every capture up to the r.id read here has been examined, so record it as
          // _meta 'scan_floor:<table>'; a view may add it to its floor (an engine without this leaves the key unset and
          // the view keeps its old floor). Captures that land during the pass have higher ids and are read next tick.
          let scanTop = 0;
          try { scanTop = Number((await db.query(`SELECT MAX(id) AS m FROM r`)).rows?.[0]?.m) || 0; } catch {}
          // CHUNKED SCAN (#269): a view reading 'scan_cap:<table>' is walked in id windows; see scanCapIngest.
          let chunked = false;
          if (scanCapped && scanTop) {
            const cr = await scanCapIngest(db, { table, view, insCols, selVals, conflict, scanTop, yieldLock,
              deadline: startedAt + BUDGET_MS,
              onWindow: (n) => { try { onProgress({ phase: 'snapshot', table, view, inserted: added + n, index: i, count: snapshotMap.length, totalInserted: totalInserted + added + n }); } catch {} } });
            chunked = cr.chunked; added += cr.added;
            if (cr.chunked) scanStats = { windows: cr.windows, maxMs: cr.maxMs };
          }
          if (!chunked) for (let pass = 0; pass < 10000; pass++) {
            const t0 = Date.now();
            const insRes = await db.query(
              // `WHERE 1=1` is LOAD-BEARING: without a terminating clause after `FROM "<view>"`, SQLite
              // parses the following `ON CONFLICT` as a table `ON` join-condition ("near \"DO\": syntax
              // error"). The windowed path below has a real WHERE so it never hit this; the self-floored
              // path has no window, so it needs an explicit WHERE to end the FROM before ON CONFLICT.
              `INSERT INTO "${table}" (${insCols})
               SELECT ${selVals} FROM "${view}" WHERE 1=1
               ON CONFLICT ${conflict} DO NOTHING`
            );
            const got = Number(insRes.affectedRows ?? 0);
            added += got;
            if (got === 0) {                                        // caught up
              if (scanTop) await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2)
                                           ON CONFLICT (key) DO UPDATE SET value = excluded.value`, ['scan_floor:' + table, String(scanTop)]);
              break;
            }
            if (Date.now() - startedAt > BUDGET_MS) break;          // yield; resume next tick
            try { onProgress({ phase: 'snapshot', table, view, inserted: added, index: i, count: snapshotMap.length, totalInserted: totalInserted + added }); } catch {}
            await yieldLock();
          }
        } catch (sfErr) {
          try { onProgress({ phase: 'error', table, view, error: sfErr.message, index: i, count: snapshotMap.length }); } catch {}
          throw sfErr;
        }
      } else
      try {
        const rMaxRes = await db.query(`SELECT MAX(id) AS mx FROM r`);
        const rMax = Number(rMaxRes.rows?.[0]?.mx ?? 0) || 0;
        // PER-TABLE ADAPTIVE WINDOW (2026-09-29). A FIXED id-window is wrong because output-rows-per-id
        // varies wildly across views: a FB/IG table emits ~1 row per capture, but the yad2 realestate
        // view explodes each `next/data` response into DOZENS of listing markers (~5 output rows per r.id,
        // measured 32,660 markers in a 12k-id window). So the SAME 12000-id window that keeps a cheap table
        // to ~1s INSERTs blows the realestate INSERT to ~28s (measured in slow_op_log) — the exact hold
        // that wedged the single connection and re-armed the ext-health crash-loop. One window size cannot
        // serve both.
        // FIX: size the window by MEASURED INSERT TIME, not by id count. Start from a persisted per-table
        // window, and after each INSERT nudge it toward a target duration (AIMD): if the INSERT ran long,
        // HALVE the next window (multiplicative decrease — react fast to a heavy table); if it ran short,
        // grow it a bit (additive increase — creep back up on a cheap table). This self-tunes every table
        // to keep each INSERT ≤ ~TARGET_MS regardless of its output-per-id, with no extra probe query.
        const TARGET_MS = 2500;   // aim: no single INSERT holds the connection longer than this
        const MAX_WINDOW = 20000; // never exceed (protects a suddenly-dense table from one huge INSERT)
        const MIN_WINDOW = 100;   // floor. Kept low because window COST is not proportional to id-count:
                                  // the realestate view reads+JSON-parses the full r.v blob of every matched
                                  // capture, and a dense patch of large `next/data` responses can make even a
                                  // 500-id window ~10s (measured). Letting the AIMD shrink to 100 caps a
                                  // pathological window at a couple of seconds. Below this, per-window
                                  // round-trip overhead dominates, so we stop shrinking.
        const WINDOW_KEY = `snap_ingest_window:${table}`;
        // PROACTIVE FIRST WINDOW (2026-09-29): the AIMD adaptation is REACTIVE — it only shrinks AFTER a
        // window's INSERT returns. A never-calibrated heavy table (e.g. yad2 realestate from empty) would
        // pay the FULL cost of one large first window (>40s, a hard wedge) before adaptation could bite.
        // So START at MIN_WINDOW for an uncalibrated table: the first INSERT is guaranteed bounded, and the
        // additive-increase grows it within a few windows to the table's sweet spot. Once calibrated, the
        // persisted value is used directly, so this tiny-first-window cost is paid once per table, ever.
        let WINDOW = MIN_WINDOW;
        try { const wr = await db.query(`SELECT value FROM _meta WHERE key = $1`, [WINDOW_KEY]); const wv = Number(wr.rows?.[0]?.value); if (wv >= MIN_WINDOW && wv <= MAX_WINDOW) WINDOW = wv; } catch {}
        // PERSISTED INGEST CURSOR + PER-TICK WINDOW CAP (2026-09-29). An EMPTY or freshly-reset snapshot
        // has baseReqId=0 (MAX only advances when ROWS are inserted). For a SPARSE view (a window of r
        // with no matching captures inserts nothing), MAX(req_id) does NOT advance — so a plain
        // window-cap would re-process the same low range forever, never progressing, and for an
        // EXPENSIVE view (yad2 realestate/vehicles scan+parse r) it held the connection for MINUTES
        // re-deriving all history each tick → the exact multi-minute wedge that fed the crash-loop.
        // FIX: keep a persisted cursor in _meta that advances by PROCESSED WINDOW POSITION regardless of
        // whether rows landed, and CAP the windows per tick. The walk resumes from max(table watermark,
        // saved cursor) — so it self-corrects if the table has rows beyond the cursor, and a large or
        // sparse backfill fills over several ticks without monopolising one. A caught-up table only has a
        // window or two, so the cap never bites it.
        const CURSOR_KEY = `snap_ingest_cursor:${table}`;
        // PER-TICK TIME BUDGET (replaces the old fixed window COUNT cap). Because windows now vary in size,
        // a fixed count would let a table with tiny windows barely progress while a cheap table with big
        // windows hogs the tick. Cap by wall-clock instead: each table gets up to TICK_BUDGET_MS of INSERT
        // time per tick, then yields to the next table and resumes from its persisted cursor next tick. A
        // caught-up table finishes in one or two windows well under budget, so the cap never bites it; a
        // large from-empty backfill drains over many ticks without monopolising one.
        // EXPORT-PRIORITY (2026-09-29, per user): export must NEVER fall behind — UI/dashboard slowness is
        // acceptable, an unboundedly-growing export queue is a deal-breaker. So the budget is GENEROUS: we
        // drain as much backlog per tick as we can. Safety is preserved not by a small budget but by the
        // SMALL adaptive WINDOW (no single INSERT wedges the connection long enough to trip ext-health /
        // crash-loop Chrome, which would stop capture AND export). yieldLock() between every window lets
        // capture and dashboard reads interleave — they just wait a little. Big budget + small windows =
        // maximum sustained drain without a long hold.
        // EXPORT-AWARE per-tick budget: an export-target table gets the full generous budget so the
        // export pipeline drains as fast as the connection allows (export must not fall behind). A
        // NON-export, local-only table (e.g. yad2 recommendations/items — never pushed anywhere) gets a
        // SMALL budget so its from-empty backfill trickles in over many ticks WITHOUT causing the
        // repeated multi-second SELECT-1 stalls that fired "DB slow" alarms — it has no export deadline,
        // so there is no reason to let it contend hard. Both still drain to completion; the local-only
        // one just does so more slowly and politely.
        const TICK_BUDGET_MS = exportTables.has(table) ? 60000 : 8000;
        let savedCursor = 0;
        try { const cr = await db.query(`SELECT value FROM _meta WHERE key = $1`, [CURSOR_KEY]); savedCursor = Number(cr.rows?.[0]?.value ?? 0) || 0; } catch {}
        // Never let a stale cursor jump PAST real un-ingested rows: cap it at baseReqId's floor only when
        // the table actually has data; for an empty table the cursor is the sole progress record.
        let lo = Math.max(baseReqId, savedCursor);
        let spentMs = 0;
        let winChanged = false;
        while (lo < rMax && spentMs < TICK_BUDGET_MS) {
          const width = Math.min(WINDOW, rMax - lo);
          const hi = lo + width;
          const t0 = Date.now();
          const insRes = await db.query(
            `INSERT INTO "${table}" (${insCols})
             SELECT ${selVals} FROM "${view}"
             WHERE "${idCol}" > $1 AND "${idCol}" <= $2
             ON CONFLICT ${conflict} DO NOTHING`,
            [lo, hi]
          );
          const dtMs = Date.now() - t0;
          spentMs += dtMs;
          added += Number(insRes.affectedRows ?? 0);
          lo = hi;
          // AIMD adaptation: overshot the target → multiplicative DECREASE (halve, react fast to a heavy
          // window); comfortably under → additive INCREASE (creep up on a cheap table). Clamp to bounds.
          // Only adapt on a FULL-width window; a short tail window near rMax would give a misleadingly
          // small time and wrongly inflate the window.
          if (width === WINDOW) {
            let next = WINDOW;
            if (dtMs > TARGET_MS) next = Math.max(MIN_WINDOW, Math.floor(WINDOW / 2));
            else if (dtMs < TARGET_MS * 0.6) next = Math.min(MAX_WINDOW, WINDOW + 1000);
            if (next !== WINDOW) { WINDOW = next; winChanged = true; }
          }
          // Persist the cursor to `hi` EVERY window so a sparse/empty backfill advances even when no rows
          // landed, and a mid-run interruption (Chrome restart) resumes here instead of restarting at 0.
          try { await db.query(`INSERT INTO _meta (key,value) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2`, [CURSOR_KEY, String(lo)]); } catch {}
          if (lo < rMax && spentMs < TICK_BUDGET_MS) {
            // HEARTBEAT between windows (2026-09-29). The offscreen watchdog force-resets the worker
            // after 45s with NO progress message ("worker response lost"). The windowed ingest is
            // intentionally longer (more, smaller INSERTs) than the old single statement, so a heavy
            // table's windows can span >45s — emit a progress heartbeat each window so the watchdog
            // sees the worker IS alive and working, and only a truly hung worker still trips it.
            try { onProgress({ phase: 'snapshot', table, view, inserted: added, index: i, count: snapshotMap.length, totalInserted: totalInserted + added, window: [lo, rMax] }); } catch {}
            await yieldLock();   // release the connection between windows (mid-table)
          }
        }
        // Persist the converged window so the next tick (and next boot) starts already tuned for this table,
        // instead of re-learning from the conservative first guess every time.
        if (winChanged) { try { await db.query(`INSERT INTO _meta (key,value) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2`, [WINDOW_KEY, String(WINDOW)]); } catch {} }
      } catch (winErr) {
        // Fall back to the single-statement form if anything about the windowed path fails, so a table
        // still ingests (correctness over the lock-fairness optimization).
        const insRes = await db.query(
          `INSERT INTO "${table}" (${insCols})
           SELECT ${selVals} FROM "${view}"
           WHERE "${idCol}" > $1
           ON CONFLICT ${conflict} DO NOTHING`,
          [baseReqId]
        );
        added = Number(insRes.affectedRows ?? 0);
      }
      totalInserted += added;
      // ms is the whole table's time; for a chunked scan the lock is released between windows, so the longest single
      // hold is maxMs (what #269's under-1-s bar measures), recorded with the window count.
      tableResults.push({ table, view, inserted: added, ms: Date.now() - tableStart, ...(scanStats || {}) });
      onProgress({ phase: 'snapshot', table, view, inserted: added, index: i, count: snapshotMap.length, totalInserted });
      // Invalidate the seed-histogram cache for this table when it actually grew, so
      // the dashboard recomputes once on next view instead of scanning every poll.
      if (added > 0) await bumpSnapshotTableVersion(db, table);
      await yieldLock();   // let capture inserts / runtimes queries in between tables
      } catch (e) {
        // Skip this ONE app's broken table; the rest of the run + materialized + rollups proceed.
        const t = snapshotMap[i]?.table || `#${i}`;
        log('snapshot', `SKIPPED table '${t}': ${e.message} — app schema likely stale/mismatched; other apps + materialized continue`, 'error');
        // STRUCTURED, GROUPABLE COPY. This exact failure ('no such column: req_id' on
        // ig_following_snapshot) was invisible for ~30 minutes because the run as a WHOLE still
        // reported status 'ok' — the error lived only inside tables_json and a free-text log line.
        // With a stable event key, "which snapshot tables are failing, here and on other installs?"
        // is one GROUP BY instead of archaeology through a JSON blob.
        logEvent({
          scope: 'engine', source: 'snapshot', level: 'error', event: 'snapshot.table.failed',
          msg: e.message,
          fields: { table: t, view: snapshotMap[i]?.view || null },
        });
        tableResults.push({ table: t, view: snapshotMap[i]?.view, inserted: 0, error: e.message, ms: Date.now() - tableStart });
      }
      await new Promise(r => setTimeout(r, 0));  // yield between tables
    }

    if (totalInserted > 0) log('snapshot', `inserted ${totalInserted} rows`);

    // RE-DERIVE PASS (board #20/4/2, #491) — AFTER normal ingest, so new captures are never delayed by it. For views
    // that mark their floor with /*@floor*/…/*@/floor*/, re-run the CURRENT view over older-rev rows whose capture is
    // still in r and rewrite their derived columns in place (UPDATE only; keys, observedAt, req_id and import
    // provenance untouched). Bounded r.id windows, 8 s shared budget per tick, yieldLock between windows. See rederive.js.
    // STEP TIMINGS (2026-12-09, #65): a tick took 20-26 s while its tables summed to 2-4 s, and nothing said where the
    // rest went (FB's db-timeouts land in that gap). Re-derive, each materialization, rollups and aggregates now record
    // their ms in materialized_json; the steps that are not a materialization carry an '@' target and refreshed 0.
    let rederived = [];
    let stepT0 = Date.now();
    try { rederived = await runRederive(db, log, { snapshotMap, engineSha, yieldLock, onProgress }); }
    catch (e) { log('snapshot', `re-derive error: ${e.message}`, 'error'); }
    matResults.push({ target: '@rederive', refreshed: 0, ms: Date.now() - stepT0 });

    // GENERIC materialized-table refresh. Each app declares zero or more materialized
    // tables in its manifest (materialized: [...]); the engine maintains each with the
    // same incremental "latest row per key" pattern. No app-specific logic here.
    //
    // AT MOST ONE HEAVY `sql`-MODE MATERIALIZATION PER TICK — the anti-wedge stagger (2026-08-26).
    // The `sql`-mode materializations are big multi-CTE window-function SELECTs (fb reaction_score
    // measured 12.5s, ig post_liker_score 8.7s) and the SAH-pool VFS is SYNCHRONOUS: while such a
    // SELECT runs, the single worker thread is BLOCKED in WASM and NOTHING — not capture, not a
    // db:query — can interleave (yieldLock cannot interrupt a synchronous call). When several fall
    // due in the same tick (worst on a worker BOOT, when every interval has elapsed at once) they run
    // back-to-back and stack to 20-40s+, which is the recurring ~daily wedge that stalls capture and
    // trips "DB unreachable". Running ONLY THE MOST-OVERDUE sql-materialization per pass — the cheap
    // incremental (`source`-mode) ones are unaffected and all still run — spreads them across the
    // 30-min ticks so no single pass monopolises the thread. Each still honours its own everyMinutes;
    // a deferred one simply runs on the next tick. isSqlMat: a materialization with no `source` view
    // is the SQL/aggregation kind (see refreshMaterialized's `cfg.mode === 'sql'` / resolveMaterialized).
    const isSqlMat = (c) => c && (c.mode === 'sql' || (!c.source && typeof c.sql === 'string'));
    // Order the sql-mats MOST-OVERDUE FIRST so the one that has waited longest is the one that runs.
    let sqlMatLastRun = {};
    try {
      const keys = materialized.filter(isSqlMat).map(c => 'mat_lastrun:' + c.target);
      if (keys.length) {
        const rows = (await db.query(
          `SELECT key, value FROM _meta WHERE key IN (${keys.map((_, i) => `$${i + 1}`).join(',')})`, keys)).rows || [];
        for (const r of rows) sqlMatLastRun[r.key] = Number(r.value) || 0;
      }
    } catch { /* _meta read failed — treat all as never-run (overdue), still capped to one below */ }
    // ONLY A DUE JOB MAY TAKE THE SLOT (2026-10-14). The order used to be "oldest last-run first" among ALL
    // sql-mats, due or not — so a daily one (ig_discovery_score, 1440 min) that ran 13h ago took the single
    // slot, refreshMaterialized then SKIPPED it as not due ('skipped (ran 789min ago, interval 1440min)'),
    // and the slot was wasted. ig_post_liker_score (every 10 min) therefore rebuilt ~once a DAY (log: 19:38,
    // 19:42, 19:53, 20:09, 20:48 on consecutive days), so newly discovered posts — 2,368 topic posts on
    // 10-14 — waited up to a day to enter liker collection. Rank by how overdue each job is RELATIVE TO ITS
    // OWN interval, and only jobs actually due compete; a never-run job counts as maximally overdue.
    const nowMs = Date.now();
    // RANK BY ABSOLUTE TIME PAST DUE, not by the ratio to the interval (2026-10-14, second fix the same day).
    // The ratio favoured SHORT-interval jobs: a 10-min job skipped for one 30-min tick is already 3-6x overdue,
    // while fb_reaction_score (every 360 min) reached only ~4.5x after 27 h — so the IG 10-min jobs kept the
    // single slot and fb_reaction_score still ran ~once a day (last run 10-13 19:48 at 22:35 the next day).
    // Minutes past due treats every job alike: the one that has been due longest goes first.
    const pastDueMs = (c) => {
      const last = sqlMatLastRun['mat_lastrun:' + c.target] || 0;
      const everyMs = Math.max(0, Number(c.everyMinutes) || 0) * 60000;
      return last ? (nowMs - last) - everyMs : Infinity;   // >= 0 means due
    };
    const sqlMatOrder = materialized
      .map((c, i) => ({ c, i }))
      .filter(x => isSqlMat(x.c) && pastDueMs(x.c) >= 0)
      .sort((a, b) => pastDueMs(b.c) - pastDueMs(a.c))
      .map(x => x.i);
    const allowedSqlMat = sqlMatOrder.length ? sqlMatOrder[0] : -1;   // run only the most-overdue one
    let deferredSqlMats = 0;
    for (let i = 0; i < materialized.length; i++) {
      const cfg = materialized[i];
      // Defer every OTHER heavy sql-materialization to a later tick (the cheap source-mode ones and
      // the single allowed sql-mat proceed). refreshMaterialized's own everyMinutes gate still applies.
      if (isSqlMat(cfg) && i !== allowedSqlMat) { deferredSqlMats++; continue; }
      let refreshed = 0;
      const matT0 = Date.now();
      try { refreshed = await refreshMaterialized(db, cfg, log) || 0; }
      catch (e) { log('snapshot', `materialized '${cfg.target}' error: ${e.message}`, 'error'); }
      matResults.push({ target: cfg.target, refreshed, ms: Date.now() - matT0, ...(isSqlMat(cfg) ? { sql: true } : {}) });
      onProgress({ phase: 'materialized', target: cfg.target, refreshed, index: i, count: materialized.length });
      await yieldLock();   // materializations are window-function heavy — yield between each
    }
    if (deferredSqlMats > 0) log('snapshot', `deferred ${deferredSqlMats} heavy sql-materialization(s) to a later tick (anti-wedge stagger; the most-overdue one ran)`);

    // GENERIC ROLLUP jobs — each enabled app may declare rollup:[{table, every, metrics:{name:sql}}].
    // On each cycle, for a rollup whose 'every' interval has elapsed since its last write, run each
    // metric's SQL and append (at, metric, value) rows to the (long-format) target table. This is
    // what records the queue-stats history INSIDE the extension (no dev worker) — see the app's
    // queue_stats_ts table + manifest rollup config.
    stepT0 = Date.now();
    try { await refreshRollups(db, log, yieldLock); } catch (e) { log('snapshot', `rollups error: ${e.message}`, 'error'); }
    matResults.push({ target: '@rollups', refreshed: 0, ms: Date.now() - stepT0 });

    // GENERIC INCREMENTAL AGGREGATES — see refreshAggregates() below.
    stepT0 = Date.now();
    try { await refreshAggregates(db, log, yieldLock); } catch (e) { log('snapshot', `aggregates error: ${e.message}`, 'error'); }
    matResults.push({ target: '@aggregates', refreshed: 0, ms: Date.now() - stepT0 });

    const duration = Date.now() - started;
    if (runId != null) {
      try {
        await db.query(
          `UPDATE snapshot_run_history SET finished_at = CURRENT_TIMESTAMP, duration_ms = $1,
             status = 'ok', total_inserted = $2, tables_json = $3, materialized_json = $4 WHERE id = $5`,
          [duration, totalInserted, JSON.stringify(tableResults), JSON.stringify(matResults), runId]
        );
      } catch { /* history table missing — ignore */ }
    }
    onProgress({ phase: 'done', totalInserted, tables: tableResults, materialized: matResults, durationMs: duration });
    return { runId, totalInserted, tables: tableResults, materialized: matResults, rederived, durationMs: duration };
  } catch (e) {
    log('snapshot', `error: ${e.message}`, 'error');
    try { await db.query('ROLLBACK'); } catch {}
    if (runId != null) {
      try {
        await db.query(
          `UPDATE snapshot_run_history SET finished_at = CURRENT_TIMESTAMP, duration_ms = $1,
             status = 'error', total_inserted = $2, tables_json = $3, error = $4 WHERE id = $5`,
          [Date.now() - started, totalInserted, JSON.stringify(tableResults), e.message, runId]
        );
      } catch {}
    }
    onProgress({ phase: 'error', error: e.message });
    return { runId, totalInserted, tables: tableResults, materialized: matResults, error: e.message };
  }
}

// ---- GENERIC materialized-table refresh ----
// An app declares materialized tables in its manifest (materialized: [{...}]). Each is an
// incremental "one row per key" projection of a snapshot table: for keys with new
// observations since a per-table watermark, upsert the FIRST or LAST sighting per key.
// Fully generic — the engine bakes in no app columns/tables.
//   source, target   — snapshot table → materialized table (tablePrefix applied)
//   key              — uniqueness column (e.g. 'token')
//   direction        — 'last' (latest sighting, observedAt DESC — default) | 'first' (ASC)
//   observedAt       — timestamp column driving the watermark + row pick (e.g. 'seen_at')
//   originField      — local/imported marker; only local rows advance the watermark
//   columns          — source columns copied verbatim into target
//   derived          — { targetCol: sqlExpr } computed columns (expr may reference source
//                      alias 's' and 'agg' (agg.first_seen = MIN(observedAt) per key))
//   watermarkKey     — _meta key holding this table's watermark (defaults to
//                      'mat_wm:<target>')
async function resolveMaterialized(db) {
  const out = [];
  let runtimes = [];
  try { runtimes = await enabledScraperRuntimes(db); } catch { runtimes = []; }
  for (const rt of runtimes) {
    const pfx = rt.manifest?.tablePrefix || '';
    for (const m of (rt.manifest?.materialized || [])) {
      // SQL mode: a full-table-replace aggregation. `sql` is an app-provided SELECT (already
      // tablePrefix-baked in the app's own schema) whose rows fully replace the target table each
      // tick. For aggregations (GROUP BY, window functions) that the incremental "last row per key"
      // projection can't express — e.g. the reaction yield-score components (captured, zero_streak).
      // NOT incremental (recomputes the whole small target); use for small keyed result sets.
      if (m?.sql && m?.target) {
        // OPTIONAL `everyMinutes`: run this SQL job at MOST that often, not on every snapshot tick.
        // Some SQL jobs are RANKING HEURISTICS over the whole history, not incremental projections,
        // so their cost grows with the table forever while their value does not. fb_reaction_score
        // (session/zero-streak scoring over every reaction ever collected) reached 46.6s on ~703k
        // rows and, running every 30 min on the single SQLite connection, was starving capture —
        // observed capture-age climbing to 1.9 min and repeated DB-slow alarms. Its output only
        // feeds a job-priority weight (0.5 ^ zero_streak), which does not need 30-minute freshness.
        // Jobs WITHOUT this key keep the previous every-tick behaviour.
        // OPTIONAL `incremental` {key, source, sourceKey, fullEveryMinutes}: see refreshMaterialized.
        const inc = m.incremental && m.incremental.key && m.incremental.source && m.incremental.sourceKey
          ? { key: m.incremental.key, source: pfx + m.incremental.source, sourceKey: m.incremental.sourceKey,
              fullEveryMinutes: Number(m.incremental.fullEveryMinutes) || 1440 }
          : null;
        out.push({ mode: 'sql', target: pfx + m.target, sql: m.sql, everyMinutes: Number(m.everyMinutes) || 0, incremental: inc });
        continue;
      }
      if (!m?.source || !m?.target || !m?.key) continue;
      out.push({
        mode: 'project',
        source: pfx + m.source,
        target: pfx + m.target,
        key: m.key,
        direction: m.direction === 'first' ? 'first' : 'last',
        observedAt: m.observedAt || 'seen_at',
        originField: m.originField || null,   // optional — see resolveSnapshotMap note
        columns: m.columns || [],
        derived: m.derived || {},
        watermarkKey: m.watermarkKey || ('mat_wm:' + pfx + m.target),
      });
    }
  }
  return out;
}

const _matBatchSize = new Map();   // target -> last adaptive key-batch size (see keyed materialization)

async function refreshMaterialized(db, cfg, log) {
  // SQL mode: run the app's aggregation SELECT and REPLACE the whole target table with its rows.
  // Wrapped in a transaction so the target is never seen half-populated by a concurrent reader.
  if (cfg.mode === 'sql') {
    // Rate-limit gate (see `everyMinutes` in resolveMaterialized). The last-run stamp lives in
    // _meta, NOT in memory: the worker is restarted by every reload/respawn, and an in-memory timer
    // would reset each time — turning "at most every 6 hours" back into "every tick" without anyone
    // noticing. Skipping is silent-but-logged so a stale target is never a mystery.
    const lastRunKey = 'mat_lastrun:' + cfg.target;
    if (cfg.everyMinutes > 0) {
      try {
        const prev = (await db.query(`SELECT value FROM _meta WHERE key = $1`, [lastRunKey])).rows?.[0]?.value;
        if (prev) {
          const ageMin = (Date.now() - Number(prev)) / 60000;
          if (ageMin < cfg.everyMinutes) {
            if (log) log('snapshot', `materialized '${cfg.target}': skipped (ran ${Math.round(ageMin)}min ago, interval ${cfg.everyMinutes}min)`);
            return { refreshed: 0, skipped: true };
          }
        }
      } catch {}
    }
    // STAMP mat_lastrun FOR EVERY SQL-MAT THAT RUNS — NOT ONLY THOSE WITH everyMinutes (2026-09-04).
    // runSnapshot runs ONE sql-mat per tick (the anti-wedge stagger), picking the MOST-OVERDUE by this
    // very stamp. A mat with no everyMinutes never wrote the stamp, so its last-run read as 0 (epoch)
    // FOREVER — it was permanently "most overdue" and monopolised the single slot every tick, starving
    // the others. ig_profile_score (no everyMinutes) thus ran every 30min while ig_post_liker_score
    // (everyMinutes:10) NEVER ran, leaving ig_post_liker_score EMPTY → ig_post_liker_yield empty →
    // claimPostForLikers scored every post at epsilon → NO post ever claimed for likers → IG likers
    // (the #1 metric) sat at ZERO. Stamping unconditionally lets the overdue-sort rotate fairly.
    try {
      // $1/$2 in TEXT ORDER — this worker binds $N by position in the string, not by number.
      await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2)
                      ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
                     [lastRunKey, String(Date.now())]);
    } catch {}
    // INCREMENTAL SQL MATERIALIZATION (2026-10-21). A per-key aggregation (every CTE partitions by the source's key)
    // only changes for keys that got new source rows. ig profile_score grouped all 2.4M post rows on every run: 23 s
    // holding the one connection even with a covering index (slow_op_log 15:39Z), ~33 runs a day. With
    // `incremental`, the engine finds the keys with rows past a ROWID watermark (rowid grows for every new row,
    // P2P-ingested ones too, whose seen_at can be old), replaces each '/*@scope*/' in the SQL with
    // WHERE "<sourceKey>" IN (those keys), and replaces only those keys' target rows. A full rebuild still runs
    // every fullEveryMinutes (default daily) and whenever there is no watermark. An engine without this treats
    // '/*@scope*/' as a comment and runs the full query, so the app SQL is safe on every peer.
    const inc = cfg.incremental;
    let scoped = false, curMax = 0;
    if (inc) {
      const wmKey = 'mat_rowid:' + cfg.target, fullKey = 'mat_full:' + cfg.target;
      const meta = {};
      try { for (const r of (await db.query(`SELECT key, value FROM _meta WHERE key IN ($1, $2)`, [wmKey, fullKey])).rows || []) meta[r.key] = r.value; } catch {}
      curMax = Number((await db.query(`SELECT MAX(rowid) AS m FROM "${inc.source}"`)).rows?.[0]?.m) || 0;
      const wm = Number(meta[wmKey]) || 0;
      const fullDue = !wm || !meta[fullKey] || (Date.now() - Number(meta[fullKey])) / 60000 >= inc.fullEveryMinutes;
      if (!fullDue) {
        if (curMax <= wm) {
          if (log) log('snapshot', `materialized '${cfg.target}' (sql, incremental): no new source rows`);
          return 0;
        }
        await db.query(`CREATE TEMP TABLE IF NOT EXISTS _mat_scope (k TEXT PRIMARY KEY)`);
        await db.query(`DELETE FROM temp._mat_scope`);
        // NOT INDEXED: with an index on the key, SQLite answers DISTINCT by walking that whole index and filtering
        // on rowid (ig_profile_posts_snapshot_page_idx: ~21 s per run for 6 keys). Without it, it reads only the
        // rowid range past the watermark.
        await db.query(`INSERT OR IGNORE INTO temp._mat_scope (k) SELECT DISTINCT "${inc.sourceKey}" FROM "${inc.source}" NOT INDEXED WHERE rowid > ? AND "${inc.sourceKey}" IS NOT NULL`, [wm]);
        scoped = true;
      }
    }
    const sql = scoped
      ? cfg.sql.split('/*@scope*/').join(`WHERE "${inc.sourceKey}" IN (SELECT k FROM temp._mat_scope)`)
      : cfg.sql;
    const rows = (await db.query(sql)).rows || [];
    await db.query('BEGIN');
    try {
      if (scoped) await db.query(`DELETE FROM "${cfg.target}" WHERE "${inc.key}" IN (SELECT k FROM temp._mat_scope)`);
      else await db.query(`DELETE FROM "${cfg.target}"`);
      for (const r of rows) {
        const cols = Object.keys(r);
        if (!cols.length) continue;
        const ph = cols.map((_, i) => `$${i + 1}`).join(', ');
        await db.query(`INSERT INTO "${cfg.target}" (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${ph})`,
                       cols.map(c => r[c]));
      }
      await db.query('COMMIT');
    } catch (e) { try { await db.query('ROLLBACK'); } catch {} ; throw e; }
    if (inc) {
      // Advance the watermark only after the target rows are committed (a failed run redoes the same keys).
      const stamps = [['mat_rowid:' + cfg.target, String(curMax)]];
      if (!scoped) stamps.push(['mat_full:' + cfg.target, String(Date.now())]);
      for (const [k, v] of stamps) {
        await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [k, v]);
      }
    }
    if (log) log('snapshot', `materialized '${cfg.target}' (sql${inc ? (scoped ? ', incremental' : ', full') : ''}): ${rows.length} rows`);
    return rows.length;
  }
  const { source, target, key, direction, observedAt, originField, columns, derived, watermarkKey } = cfg;
  // Origin filter only when declared (see resolveSnapshotMap). No originField → all rows local.
  const local = originField ? `("${originField}" IS NULL OR "${originField}" = 'local')` : `1=1`;
  const ts = `"${observedAt}"`;
  const pickOrder = direction === 'first' ? 'ASC' : 'DESC';   // first vs last sighting per key

  const wmRes = await db.query(`SELECT value FROM _meta WHERE key = $1`, [watermarkKey]);
  if (wmRes.rows.length === 0) {
    // First run: set watermark to current max, skip the full backfill (matches prior behavior).
    const m = await db.query(`SELECT MAX(${ts}) AS m FROM "${source}" WHERE ${local}`);
    const init = m.rows[0]?.m || '1970-01-01T00:00:00Z';
    await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2)
                    ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [watermarkKey, init]);
    if (log) log('snapshot', `materialized '${target}': initialized watermark to ${init}`);
    return;
  }
  const watermark = wmRes.rows[0].value || '1970-01-01T00:00:00Z';
  // ROWID BOUND (2026-10-31). `${ts} > watermark` alone has no index to seek on when the source's only
  // observedAt index leads with the key (yad2 recs: (token, seen_at)), so both probes below walked the whole
  // 14.8M-row index: 13.7 s each, every 30 min, and the post-restart pass blew the 115 s probe. Every row
  // newer than the watermark was inserted after the pass that set it (the watermark was the MAX then), so it
  // lies past the MAX(rowid) read BEFORE that pass's MAX(observedAt): same rows, found by a PK range seek.
  // An index on observedAt would also do it, but building one on a 75 GB table holds the single connection
  // for many minutes. Unknown cursor (first pass) or a rowid that went backwards (table rebuilt) = no bound.
  // Tables only: a VIEW source (fb_reaction_dialog_pages) has no rowid.
  const rwKey = watermarkKey + ':rowid';
  const isTable = (await db.query(`SELECT 1 AS t FROM sqlite_master WHERE type = 'table' AND name = $1`, [source])).rows.length > 0;
  const curRowid = isTable ? Number((await db.query(`SELECT MAX(rowid) AS m FROM "${source}"`)).rows?.[0]?.m) || 0 : 0;
  const rwRes = isTable ? await db.query(`SELECT value FROM _meta WHERE key = $1`, [rwKey]) : { rows: [] };
  const rw = Number(rwRes.rows[0]?.value);
  // An index that LEADS with observedAt (yad2 recs got one 2026-11-01) seeks `${ts} > watermark` directly and reads
  // only the rows seen since the watermark. The rowid range is worse there: P2P ingests append peer rows with OLD
  // observedAt values, so after a 1.8M-row ingest the bounded, NOT INDEXED pass walked every one of those wide rows
  // to discard them (33 s for the MAX, 32 s for the DISTINCT, every 30 min, 2026-12-01). Rowid bound only without one.
  const tsLed = isTable && (await db.query(
    `SELECT 1 AS t FROM pragma_index_list($1) il, pragma_index_info(il.name) ii
      WHERE il.partial = 0 AND ii.seqno = 0 AND ii.name = $2 LIMIT 1`, [source, observedAt])).rows.length > 0;
  const rowBound = isTable && !tsLed && Number.isFinite(rw) && rw > 0 && rw <= curRowid ? ` AND rowid > ${Math.floor(rw)}` : '';
  // NOT INDEXED with the bound: for the DISTINCT the planner prefers the covering (key, observedAt) index and walks
  // all of it (11.2 s measured 08:58Z) instead of the rowid range; the rowid seek is not an index, so it still applies.
  const from = rowBound ? `"${source}" NOT INDEXED` : `"${source}"`;
  const saveRowid = () => isTable && db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2)
                                    ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [rwKey, String(curRowid)]);
  const nr = await db.query(`SELECT MAX(${ts}) AS max_seen FROM ${from} WHERE ${ts} > $1 AND ${local}${rowBound}`, [watermark]);
  const newMax = nr.rows[0]?.max_seen;
  if (!newMax) { await saveRowid(); return; }   // nothing new

  // Keys with new observations since the watermark.
  // `+key` (2026-11-01, dev-a): without the rowid bound (first pass, table rebuilt) a plain DISTINCT key still walks
  // the whole (key, seen_at) index for its order (8.35M entries on yad2 recs, 11.7 s); the unary + keeps that index
  // out of the DISTINCT so the seen_at index (where one exists) serves the range.
  const kr = await db.query(`SELECT DISTINCT +"${key}" AS k FROM ${from} WHERE ${ts} > $1 AND "${key}" IS NOT NULL AND ${local}${rowBound}`, [watermark]);
  const keys = kr.rows.map(r => r.k);

  // Target column list = source columns + derived column names.
  const derivedCols = Object.keys(derived);
  const allTargetCols = [...columns, ...derivedCols];
  const srcSelect = columns.map(c => `s."${c}"`);
  const derivedSelect = derivedCols.map(c => `(${derived[c]})`);
  const selectList = [...srcSelect, ...derivedSelect].join(', ');
  const setClause = allTargetCols.map(c => `"${c}" = excluded."${c}"`).join(', ');

  // BATCH 300 keys, not 5000 (2026-10-03). Each key re-reads that key's FULL history (row-pick +
  // aggregate), ~11ms/key on yad2 realestate tokens — a 5000-key statement held the single DB connection
  // 55-115s (measured 03:45 / 04:19), stalling capture and timing out ext-health's SELECT 1. The worker
  // can only serve other requests BETWEEN statements, so keep each statement ~3s and yield between them.
  // Same total work and same result (each batch is an idempotent upsert).
  // ADAPTIVE (2026-10-03): per-key cost grows as keys accumulate history (300 keys went 5s -> 10-11s in a
  // day), so size each batch from the last one's duration: target ~2s, halve when slow, grow when fast.
  // Remember the learned size PER TARGET across ticks (starting at 300 every tick made the first batch
  // 8-12s once per-key cost passed ~40ms); a new target starts small and grows.
  let BATCH = _matBatchSize.get(target) || 50;
  const TARGET_MS = 2000;
  let count = 0;
  for (let i = 0; i < keys.length; ) {
    const chunk = keys.slice(i, i + BATCH);
    i += chunk.length;
    const _t0 = Date.now();
    // The token list appears in TWO IN-clauses (the row-pick subquery and the aggregate
    // subquery). Each needs its OWN placeholder range, so pass the chunk twice with
    // distinct $-indices ($1..$N and $N+1..$2N).
    const ph1 = chunk.map((_, j) => '$' + (j + 1)).join(', ');
    const ph2 = chunk.map((_, j) => '$' + (chunk.length + j + 1)).join(', ');
    // LAST-ROW PICK READS ONLY THE NEW ROWS (2026-10-08). Every key in `keys` has an observation newer
    // than the watermark, so its newest row is among those — the pick never needs the key's history.
    // Reading each key's FULL history (SELECT * over every past observation) cost ~30 ms/key and grows
    // daily: yad2_realestate_dates_by_token (~7k changed tokens over the 1.34M-row recommendations
    // snapshot) held the DB 3-4 min every 30-min tick (PROBE-FAIL, "worker response lost"). The MIN
    // aggregate below stays full-history — the (key, observedAt) index answers it without table rows.
    // 'first' keeps the full-history pick (the first sighting is in the past by definition).
    const newOnly = pickOrder === 'DESC' ? ` AND ${ts} > $${2 * chunk.length + 1}` : '';
    // ORDER = TEXT ORDER of the placeholders (the worker binds $N by POSITION in the SQL text, not by
    // number): $1..$N (ph1), then the watermark ($2N+1, right after ph1), then $N+1..$2N (ph2).
    const params = pickOrder === 'DESC' ? [...chunk, watermark, ...chunk] : [...chunk, ...chunk];
    await db.query('BEGIN');
    try {
      // First/last row per key (rn=1 over observedAt), joined with per-key aggregates
      // (agg.first_seen = MIN(observedAt)). Upsert on the uniqueness key.
      const res = await db.query(`
        INSERT INTO "${target}" (${allTargetCols.map(c => `"${c}"`).join(', ')})
        SELECT ${selectList}
        FROM (
          SELECT *, ROW_NUMBER() OVER (PARTITION BY "${key}" ORDER BY ${ts} ${pickOrder}) AS _rn
          FROM "${source}" WHERE "${key}" IN (${ph1})${newOnly}
        ) s
        INNER JOIN (
          SELECT "${key}" AS k, MIN(${ts}) AS first_seen
          FROM "${source}" WHERE "${key}" IN (${ph2}) GROUP BY "${key}"
        ) agg ON s."${key}" = agg.k
        WHERE s._rn = 1
        ON CONFLICT ("${key}") DO UPDATE SET ${setClause}
      `, params);
      count += res.affectedRows ?? chunk.length;
      await db.query('COMMIT');
    } catch (e) { try { await db.query('ROLLBACK'); } catch {} throw e; }
    const _dt = Date.now() - _t0;
    if (_dt > TARGET_MS * 1.5) BATCH = Math.max(20, Math.floor(BATCH / 2));
    else if (_dt < TARGET_MS / 2) BATCH = Math.min(1000, BATCH * 2);
    _matBatchSize.set(target, BATCH);
    await new Promise(r => setTimeout(r, 25));   // a real macrotask gap so queued capture/probe requests run
  }

  await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2)
                  ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [watermarkKey, newMax]);
  await saveRowid();
  if (log && count > 0) log('snapshot', `materialized '${target}': ${count} rows from ${keys.length} keys`);
  return count;   // rows upserted this refresh (for snapshot_run_history / UI)
}

// ---- GENERIC ROLLUP (time-series metrics) ----
// An app declares rollup jobs in its manifest:
//   rollup: [{ table: 'queue_stats_ts', every: 30, metrics: { pages_due: '<sql>', ... } }]
// Each job appends LONG-format rows (at, metric, value) to `table` at most once per `every`
// minutes (throttled via a _meta watermark). Each metric's SQL must return a single scalar.
// Fully generic: the engine bakes in no app metrics/tables — the app owns what it records.
// yieldLock (2026-12-09, #65): the step timings showed rollups holding the connection 9.7-15.9 s per tick (runs 3233,
// 3234) with no yield between metrics, while FB's queries timed out behind them (09:18Z, up to 36 s late). Each metric
// now gives the connection back after it runs, and one slower than 1 s is logged with its time so it can be made cheap.
async function refreshRollups(db, log, yieldLock = () => new Promise(r => setTimeout(r, 0))) {
  let runtimes = [];
  try { runtimes = await enabledScraperRuntimes(db); } catch { return; }
  for (const rt of runtimes) {
    const pfx = rt.manifest?.tablePrefix || '';
    for (const job of (rt.manifest?.rollup || [])) {
      if (!job?.table || !job?.metrics || typeof job.metrics !== 'object') continue;
      const target = pfx + job.table;
      const everyMin = Number(job.every) > 0 ? Number(job.every) : 30;
      const wmKey = 'rollup_wm:' + target;

      // Throttle: only write when >= everyMin minutes elapsed since the last write.
      try {
        const wm = await db.query(`SELECT value FROM _meta WHERE key = $1`, [wmKey]);
        const last = wm.rows[0]?.value;
        if (last) {
          const elapsedMin = (Date.now() - Date.parse(String(last).replace(' ', 'T') + (String(last).endsWith('Z') ? '' : 'Z'))) / 60000;
          // 20% slack (2026-10-22): the watermark is stamped when the rollup ENDS, and the snapshot alarm that drives
          // this runs every 30 min from its own previous firing, so the next pass lands a little under 30 min after
          // the stamp. A strict '< everyMin' skipped every other pass: fb/ig queue_stats_ts recorded hourly (30 rows a
          // day, not 48). The slack still stops an extra manual snap:run from adding rows.
          if (elapsedMin < everyMin * 0.8) continue;   // not due yet
        }
      } catch { /* no watermark yet → due */ }

      // Evaluate each metric (single scalar) and append one long-format row per metric. A failed
      // metric writes NULL rather than skipping — so a broken query is visible, not silent.
      let wrote = 0;
      for (const [metric, sql] of Object.entries(job.metrics)) {
        let value = null;
        const mT0 = Date.now();
        try {
          const r = await db.query(String(sql));
          const row = r.rows?.[0];
          if (row) value = Number(Object.values(row)[0]);
          if (!Number.isFinite(value)) value = null;
        } catch (e) { if (log) log('snapshot', `rollup '${target}'.${metric} query error: ${e.message}`, 'warn'); }
        const mMs = Date.now() - mT0;
        if (mMs >= 1000 && log) log('snapshot', `rollup '${target}'.${metric}: ${mMs}ms`, 'warn');
        try {
          await db.query(`INSERT INTO "${target}" (metric, value) VALUES ($1, $2)`, [metric, value]);
          wrote++;
        } catch (e) { if (log) log('snapshot', `rollup '${target}' insert error: ${e.message}`, 'error'); }
        await yieldLock();
      }
      // Advance the watermark to now.
      try {
        await db.query(`INSERT INTO _meta (key, value) VALUES ($1, strftime('%Y-%m-%d %H:%M:%S','now'))
                        ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [wmKey]);
      } catch {}
      if (log && wrote > 0) log('snapshot', `rollup '${target}': recorded ${wrote} metrics`);
    }
  }
}

// ---- GENERIC INCREMENTAL AGGREGATES (2026-10-07) ----
// For summaries over LARGE append-only tables that must never be recomputed from scratch on a tick
// (full GROUP BYs over multi-GB snapshots hold the single connection for minutes). An app declares:
//   aggregates: [{
//     name: 'effort_daily',                 // cursor/_meta namespace
//     batch: 3000, budgetMs: 6000,          // rows per step; wall-clock budget per tick (all sources)
//     resetWhen: '<sql → one truthy scalar>',  // e.g. "target empty but source non-empty" = truncated
//     reset: ['<sql>', ...],                // clear derived tables; then every cursor restarts at 0
//     sources: [{ table: 'x_snapshot', steps: ['<sql with exactly two ? = lo, hi rowid bounds, in that TEXT order>', ...] }],
//       (the worker binds params by TEXT POSITION — never ?1/?2 or a reused placeholder)
//     finalize: ['<sql>', ...],             // run once per tick after the batches (e.g. re-aggregate dirty groups)
//   }]
// Each source is walked by ROWID (monotonic for appends — covers restored and peer-imported rows too,
// unlike capture ids) in bounded batches; the cursor is saved after EVERY batch, so a backlog catches up
// across ticks instead of wedging one. If a source's MAX(rowid) falls below its cursor (table rebuilt /
// truncated) the aggregate resets and re-derives. SQL is used verbatim (write prefixed table names).
async function refreshAggregates(db, log, yieldLock = () => new Promise(r => setTimeout(r, 0))) {
  let runtimes = [];
  try { runtimes = await enabledScraperRuntimes(db); } catch { return; }
  for (const rt of runtimes) {
    for (const ag of (rt.manifest?.aggregates || [])) {
      if (!ag?.name || !Array.isArray(ag.sources) || !ag.sources.length) continue;
      const ns = `agg_wm:${rt.manifest?.tablePrefix || ''}${ag.name}`;
      const batch = Math.max(100, Number(ag.batch) || 3000);
      const budget = Math.max(1000, Number(ag.budgetMs) || 6000);
      const t0 = Date.now();
      const getWm = async (src) => Number((await db.query(`SELECT value FROM _meta WHERE key = $1`, [`${ns}:${src}`])).rows?.[0]?.value) || 0;
      const setWm = (src, v) => db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2)
                                          ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [`${ns}:${src}`, String(v)]);
      const doReset = async (why) => {
        for (const sql of (ag.reset || [])) await db.query(sql);
        for (const s of ag.sources) await setWm(s.table, 0);
        if (log) log('snapshot', `aggregate '${ag.name}': reset (${why}) — re-deriving from sources`, 'warn');
      };
      try {
        let reset = false;
        if (ag.resetWhen) {
          const v = (await db.query(ag.resetWhen)).rows?.[0];
          if (v && Number(Object.values(v)[0])) { await doReset('resetWhen'); reset = true; }
        }
        let processed = 0;
        for (const src of ag.sources) {
          let lo = await getWm(src.table);
          const top = Number((await db.query(`SELECT MAX(rowid) AS m FROM "${src.table}"`)).rows?.[0]?.m) || 0;
          if (lo > top && !reset) { await doReset(`${src.table} shrank below cursor`); reset = true; lo = 0; }
          while (lo < top && Date.now() - t0 < budget) {
            const hiRow = (await db.query(
              `SELECT MAX(rowid) AS h FROM (SELECT rowid FROM "${src.table}" WHERE rowid > ? ORDER BY rowid LIMIT ${batch})`, [lo])).rows?.[0];
            const hi = Number(hiRow?.h) || top;
            for (const sql of (src.steps || [])) await db.query(sql, [lo, hi]);
            await setWm(src.table, hi);
            processed += 1; lo = hi;
            await yieldLock();
          }
        }
        for (const sql of (ag.finalize || [])) await db.query(sql);
        if (log && processed) log('snapshot', `aggregate '${ag.name}': ${processed} batch(es) in ${Date.now() - t0}ms`);
      } catch (e) {
        if (log) log('snapshot', `aggregate '${ag.name}' error: ${e.message}`, 'error');
      }
    }
  }
}
