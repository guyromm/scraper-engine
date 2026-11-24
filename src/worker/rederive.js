// RE-DERIVE PASS (board task #20/4/2, design board #491). When an app's extraction VIEW changes (a new app rev),
// snapshot rows produced earlier keep the OLD view's output: e.g. fb_profile_timeline_posts_snapshot rows ingested
// before facebook migration 0005 have NULL shared_from_* even when their capture was a repost. While the raw capture
// is still in local `r`, the NEW view can be re-run over it and the row's derived columns rewritten IN PLACE.
//
// Rules (the local counterpart of rederive-upsert.js, which applies a PEER's re-derived rows on P2P ingest):
//   - UPDATE only. Never INSERT (a row the new view emits that the snapshot lacks stays absent) and never DELETE.
//   - Never touched: the key columns, observedAt, the ingest cursor column (req_id / r_id), src_req_id, the import
//     provenance (import_source, imported_at, import_peer_id, import_peer_name) and the engine-owned stamp columns
//     other than the three this pass sets (produced_by_app_sha, produced_by_engine_sha, rederived_at).
//   - Only LOCAL rows (import_source NULL/'local'): a peer row's req_id is another machine's r.id, its capture is not
//     in our r. The row must also come from the SAME capture: identity (keys + observedAt) AND req_id = the view row's.
//   - Only rows whose produced_by_app_sha is NULL or differs from the current app sha.
//   - Only rows whose derived values actually CHANGE are written. SQLite rewrites the whole record on any UPDATE
//     (cost = bytes, see [[migration-killed-db-17-rows-lost]]); most timeline posts are original content whose new
//     shared_from_* is NULL anyway, so rewriting them would rewrite GBs to store what is already there. An unchanged
//     row keeps its old stamp, which stays truthful: that rev produced exactly these values.
//
// OPT-IN per view with a text marker around the view's OWN progress floor:
//     AND /*@floor*/ r.id > COALESCE((SELECT MAX(req_id) FROM x_snapshot), 0) /*@/floor*/
// In re-derive mode the span (markers included) becomes `r.id > ? AND r.id <= ?`, a bounded PK window. The column
// defaults to `r.id`; a view whose captures table is aliased differently writes `/*@floor:c.id*/ ... /*@/floor*/`.
// An engine without this pass reads the markers as ordinary comments, so marked view SQL is safe on every peer.
// A view without the marker is not re-derivable and is skipped (logged once per worker session).
//
// THE VIEW'S BATCH LIMIT STAYS. Views like profile_timeline_posts cap each pass to the oldest N captures / ~12 MB of
// bodies; that cap is the memory guard against SQLITE_NOMEM and must apply in re-derive mode too. So a window may be
// TRUNCATED by the view: when it returned rows and their MAX(req_id) is below the window's top, the next window
// resumes AT that req_id (not at the top), so captures the LIMIT cut off are read next. This requires the limit to
// count whole captures (r rows), never output rows: a LIMIT on output rows could cut one capture's rows in half and
// the rest would be skipped. Every marked view must keep its LIMIT on the captures CTE.
//
// PROGRESS: one walk per (table, VIEW TEXT). The cursor is _meta 'rederive_cursor:<table>:<hash of the view SQL>' =
// last r.id done, or 'done'. Keyed by the view text rather than the app sha because app-dev auto-commits mint a new
// sha on every edit: keying by sha would restart a whole-history walk on every commit even when the view never
// changed. A new view text starts a new walk from MIN(r.id); an in-progress walk survives app commits that leave the
// view alone. Windows are bounded by r.id and the time budget is shared by all tables per tick (default 8 s);
// yieldLock() runs between windows.

import { markRederivedTable } from './rederive-upsert.js';

const qc = (c) => `"${String(c).replace(/"/g, '""')}"`;
const NEVER_UPDATE = new Set(['req_id', 'r_id', 'src_req_id', 'import_source', 'imported_at', 'import_peer_id',
  'import_peer_name', 'req_id_synthetic', 'produced_by_app_rev', 'produced_by_engine_rev', 'produced_by_app_sha',
  'produced_by_engine_sha', 'rederived_at']);

const FLOOR_RE = /\/\*@floor(?::([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?))?\*\/[\s\S]*?\/\*@\/floor\*\//g;

// cyrb53: a 53-bit string hash, sync and dependency-free (the cursor key only needs to tell view texts apart).
export function hashText(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

// The SELECT body of a stored `CREATE VIEW name [(cols)] AS <select>` statement.
export function viewSelectBody(createSql) {
  const m = /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(?:[^"]|"")+"|\[[^\]]+\]|`[^`]+`|[^\s(]+)\s*(?:\([^)]*\)\s*)?AS\s+/i.exec(createSql || '');
  if (!m) return null;
  return createSql.slice(m[0].length).replace(/;\s*$/, '');
}

// Replace every /*@floor*/…/*@/floor*/ span with a bounded r.id window. Returns { sql, params: per-span [lo, hi]
// count } or null when the view carries no marker. Each span yields `<col> > ? AND <col> <= ?`, so the bind list is
// [lo, hi] repeated once per span, in TEXT order (the worker binds by position).
export function substituteFloor(selectSql) {
  let n = 0;
  const sql = String(selectSql).replace(FLOOR_RE, (_m, col) => { n++; const c = col || 'r.id'; return `${c} > ? AND ${c} <= ?`; });
  return n ? { sql, spans: n } : null;
}

const _loggedUnmarked = new Set();   // views already reported as not re-derivable this worker session

async function metaGet(db, key) {
  try { return (await db.query(`SELECT value FROM _meta WHERE key = ?`, [key])).rows?.[0]?.value ?? null; } catch { return null; }
}
async function metaSet(db, key, value) {
  await db.query(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, String(value)]);
}
function parseKeyCols(conflict, observedAt) {
  const cols = String(conflict || '').replace(/^\s*\(/, '').replace(/\)\s*$/, '').split(',').map((c) => c.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const keys = cols.filter((c) => c !== observedAt);
  return keys.length ? keys : cols;
}

/**
 * Run one tick of the re-derive pass over every snapshotMap entry.
 *   db       — { query(sql, params) -> { rows, affectedRows } }
 *   log      — log(source, msg, level?)
 *   opts     — { snapshotMap: [{view, table, conflict, observedAt, producedByAppSha}], engineSha, yieldLock,
 *                budgetMs = 8000, window = 2000, maxWindows = Infinity (per call, all tables), onProgress }
 * Returns [{ table, windows, updated, cursor, top, done }] for the tables it worked on.
 */
export async function runRederive(db, log, opts = {}) {
  const snapshotMap = opts.snapshotMap || [];
  const engineSha = opts.engineSha || null;
  const yieldLock = typeof opts.yieldLock === 'function' ? opts.yieldLock : (() => new Promise((r) => setTimeout(r, 0)));
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const budgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 8000;
  const WINDOW = Number(opts.window) > 0 ? Math.floor(Number(opts.window)) : 2000;
  const maxWindows = Number(opts.maxWindows) > 0 ? Number(opts.maxWindows) : Infinity;
  let windowsTotal = 0;
  const started = Date.now();
  const results = [];
  const unmarked = [];

  for (const ent of snapshotMap) {
    if (Date.now() - started >= budgetMs || windowsTotal >= maxWindows) break;
    const { view, table } = ent;
    const appSha = ent.producedByAppSha || null;
    if (!view || !table || !appSha) continue;   // no stamp to write: cannot tell re-derived rows from old ones
    try {
      const vsql = (await db.query(`SELECT sql FROM sqlite_master WHERE type = 'view' AND name = ?`, [view])).rows?.[0]?.sql;
      if (!vsql) continue;
      const body = viewSelectBody(vsql);
      const sub = body && substituteFloor(body);
      if (!sub) { if (!_loggedUnmarked.has(view)) { _loggedUnmarked.add(view); unmarked.push(view); } continue; }

      const tcols = new Set(((await db.query(`PRAGMA table_info(${qc(table)})`)).rows || []).map((c) => c.name));
      if (!tcols.has('produced_by_app_sha')) continue;
      const vcols = ((await db.query(`PRAGMA table_info(${qc(view)})`)).rows || []).map((c) => c.name);
      const observedAt = ent.observedAt || 'seen_at';
      const keyCols = parseKeyCols(ent.conflict, observedAt);
      const idCol = (tcols.has('req_id') && vcols.includes('req_id')) ? 'req_id'
                  : (tcols.has('r_id') && vcols.includes('r_id')) ? 'r_id' : null;
      const ident = [...keyCols, observedAt];
      if (!idCol || ident.some((c) => !tcols.has(c) || !vcols.includes(c))) {
        log('snapshot', `re-derive ${table}: skipped — identity/req_id columns missing on table or view`, 'warn');
        continue;
      }
      const skip = new Set([...ident, ...NEVER_UPDATE]);
      const derived = vcols.filter((c) => !skip.has(c) && tcols.has(c));
      if (!derived.length) continue;

      const hash = hashText(vsql);
      const cursorKey = `rederive_cursor:${table}:${hash}`;
      const saved = await metaGet(db, cursorKey);
      if (saved === 'done') continue;
      if (saved == null) {
        // A new view text: forget walks of earlier texts of this table (they can never resume).
        const pfx = `rederive_cursor:${table}:`;
        try { await db.query(`DELETE FROM _meta WHERE substr(key, 1, ?) = ? AND key <> ?`, [pfx.length, pfx, cursorKey]); } catch {}
      }

      // Bounds: MIN/MAX of r are PK endpoint lookups; MAX(idCol) is the table's req_id index endpoint. Rows below
      // MIN(r.id) lost their capture and cannot be re-derived; ids above MAX(r.id) are foreign (peer) ids.
      const rb = (await db.query(`SELECT MIN(id) AS lo, MAX(id) AS hi FROM r`)).rows?.[0] || {};
      const rMin = Number(rb.lo) || 0, rMax = Number(rb.hi) || 0;
      if (!rMax) continue;
      const tMax = Number((await db.query(`SELECT MAX(${qc(idCol)}) AS m FROM ${qc(table)}`)).rows?.[0]?.m) || 0;
      const top = Math.min(rMax, tMax);
      let lo = Math.max(Number(saved) || 0, rMin - 1);

      const localCond = tcols.has('import_source') ? ` AND (t.import_source IS NULL OR t.import_source = 'local')` : '';
      const staleCond = ` AND (t.produced_by_app_sha IS NULL OR t.produced_by_app_sha <> ?)`;
      const tmp = `_rederive_rows`;
      const selCols = [...new Set([...ident, idCol, ...derived])];
      const setParts = derived.map((c) => `${qc(c)} = s.${qc(c)}`);
      setParts.push(`produced_by_app_sha = ?`);
      if (tcols.has('produced_by_engine_sha')) setParts.push(`produced_by_engine_sha = ?`);
      if (tcols.has('rederived_at')) setParts.push(`rederived_at = CURRENT_TIMESTAMP`);
      const changedCond = derived.map((c) => `t.${qc(c)} IS NOT s.${qc(c)}`).join(' OR ');
      // `?` order = TEXT order: SET (app sha [, engine sha]) then the stale-check sha.
      const updSql = `UPDATE ${qc(table)} AS t SET ${setParts.join(', ')}
        FROM temp.${tmp} AS s
        WHERE ${ident.map((c) => `t.${qc(c)} = s.${qc(c)}`).join(' AND ')}
          AND t.${qc(idCol)} = s.${qc(idCol)}${localCond}${staleCond}
          AND (${changedCond})`;
      const updParams = tcols.has('produced_by_engine_sha') ? [appSha, engineSha, appSha] : [appSha, appSha];

      let windows = 0, updated = 0, done = false;
      while (Date.now() - started < budgetMs) {
        if (lo >= top) { done = true; break; }
        if (windowsTotal >= maxWindows) break;
        windowsTotal++;
        const hi = Math.min(lo + WINDOW, top);
        windows++;
        // Anything stale in this window? A req_id index range seek bounded by the window, never a table walk.
        const any = await db.query(
          `SELECT 1 AS x FROM ${qc(table)} AS t WHERE t.${qc(idCol)} > ? AND t.${qc(idCol)} <= ?${localCond}${staleCond} LIMIT 1`,
          [lo, hi, appSha]);
        let next = hi;
        if (any.rows?.length) {
          await db.query(`DROP TABLE IF EXISTS temp.${tmp}`);
          const params = [];
          for (let k = 0; k < sub.spans; k++) params.push(lo, hi);
          await db.query(`CREATE TEMP TABLE ${tmp} AS SELECT ${selCols.map(qc).join(', ')} FROM (${sub.sql})`, params);
          const mx = (await db.query(`SELECT MAX(${qc(idCol)}) AS m, COUNT(*) AS n FROM temp.${tmp}`)).rows?.[0] || {};
          if (Number(mx.n) > 0) {
            const res = await db.query(updSql, updParams);
            const nUp = Number(res.affectedRows ?? res.changes ?? 0);
            updated += nUp;
            // ids seeds of this table built before ids rows carried rederived_at get re-cut once (#20/4/2 part 3).
            if (nUp && tcols.has('rederived_at')) { try { await markRederivedTable((sql, p) => db.query(sql, p), table); } catch {} }
            // The view's own batch LIMIT may have cut this window short: resume at the last capture it returned.
            const m = Number(mx.m) || 0;
            if (m > lo && m < hi) next = m;
          }
          await db.query(`DROP TABLE IF EXISTS temp.${tmp}`);
        }
        lo = next;
        await metaSet(db, cursorKey, lo);
        try { onProgress({ phase: 'rederive', table, view, updated, window: [lo, top] }); } catch {}
        await yieldLock();
      }
      if (done) await metaSet(db, cursorKey, 'done');
      if (windows) log('snapshot', `re-derive ${table}: windows ${windows}, rows updated ${updated}, cursor ${done ? 'done' : lo}/${top}`);
      results.push({ table, windows, updated, cursor: lo, top, done });
    } catch (e) {
      try { await db.query(`DROP TABLE IF EXISTS temp._rederive_rows`); } catch {}
      log('snapshot', `re-derive ${table} error: ${e.message}`, 'error');
      results.push({ table, error: e.message });
    }
  }
  if (unmarked.length) log('snapshot', `re-derive: ${unmarked.length} view(s) carry no /*@floor*/ marker, not re-derivable: ${unmarked.join(', ')}`);
  return results;
}
