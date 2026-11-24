// SQLite-WASM database wrapper with a PGlite-compatible query() surface.
//
// Replaces PGlite (Postgres-in-WASM). Uses @sqlite.org/sqlite-wasm 3.53 with the
// OPFS SyncAccessHandle Pool VFS ("opfs-sahpool"): a fully SYNCHRONOUS, durable,
// single-file-per-db OPFS backend that runs inside this dedicated worker. No
// async WAL flush, no XLogBeginInsert, no STACK_SIZE — the PGlite failure classes
// that plagued the Postgres-on-OPFS approach do not exist here.
//
// The exported db object mimics the subset of PGlite's API the codebase uses:
//   db.query(sql, params) -> { rows: [...], fields: [{name}], affectedRows: n }
//   db.exec(sql)          -> run a multi-statement script (DDL)
//   db.close()
// Params use $1..$N (the codebase's existing style, via pgParams in the worker).

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';

// Canonical DB file path within the SAH pool. Single source of truth shared by the
// worker (open), dump (export), and restore (import).
export const DB_PATH = '/yad2.sqlite';

let _sqlite3 = null;     // the sqlite3 namespace
let _poolUtil = null;    // OpfsSAHPool utility (for wipe/import/export)

// One-time module init. Loads the WASM and installs the OPFS SAH pool VFS.
export async function initSqlite() {
  if (_sqlite3) return _sqlite3;
  _sqlite3 = await sqlite3InitModule({
    // print/printErr go to console; quiet by default
    print: (...a) => console.log('[sqlite]', ...a),
    printErr: (...a) => console.error('[sqlite]', ...a),
  });
  return _sqlite3;
}

// Open (or create) the database on the OPFS SAH pool VFS.
// dbName is a path within the pool, e.g. "/yad2.sqlite".
// Returns a wrapper with the PGlite-compatible surface.
export async function openSqliteDb(dbName = DB_PATH, { capacity = 16, onSlowOp = null, slowThresholdMs = 5000 } = {}) {
  const sqlite3 = await initSqlite();
  // Install / acquire the SAH pool VFS. capacity = max number of files the pool
  // pre-allocates sync access handles for (db + journal/temp). 16 is generous for
  // a single DB; SQLite in this VFS uses a handful of files, not the ~970 PGlite
  // initdb created (which is why PGlite needed the whole strip-template-DBs hack).
  if (!_poolUtil) {
    _poolUtil = await sqlite3.installOpfsSAHPoolVfs({
      name: 'opfs-sahpool',
      initialCapacity: capacity,
      // clearOnInit:false — persist across reloads (this is the durable store)
      clearOnInit: false,
    });
  }
  const oo1 = sqlite3.oo1;
  const db = new _poolUtil.OpfsSAHPoolDb(dbName);

  // Pragmas: SQLite WAL mode is NOT used with the SAH-pool VFS (it's a single
  // synchronous file); journal_mode=TRUNCATE/DELETE with synchronous=NORMAL gives
  // durable, fast single-writer behavior. foreign_keys off (schema has none).
  db.exec(`PRAGMA journal_mode = TRUNCATE;`);
  db.exec(`PRAGMA synchronous = NORMAL;`);
  db.exec(`PRAGMA temp_store = MEMORY;`);
  db.exec(`PRAGMA cache_size = -16000;`); // ~16MB page cache

  registerFunctions(db);

  // QUERY WATCHDOG via sqlite3_progress_handler (2026-09-29). The SAH-pool VFS is synchronous and
  // single-threaded, so while a statement runs the worker is BLOCKED and cannot be interrupted from a
  // message — a runaway/erroneous query (an accidental full scan, a bad join) holds the ONE connection
  // indefinitely, which reads as a "wedge" and historically was only ever cleared by killing Chrome.
  // sqlite3_progress_handler installs a callback SQLite invokes every N VM opcodes DURING execution, on
  // this same thread, mid-query. Returning non-zero makes SQLite abort the statement with SQLITE_INTERRUPT
  // — cancelling just that query, no Chrome restart, no effect on the DB file or any other statement.
  // We use it as a TIME ceiling: abort a statement that has run past `_deadlineAt`. The ceiling is
  // generous (set per-query in wrap(), default high) so honest heavy work — snapshot ingest windows,
  // legitimate large reads — completes untouched; only a query running FAR longer than anything should
  // trips it. `_watch` is shared with wrap() so query() can set the per-statement deadline.
  const _watch = { deadlineAt: 0, tripped: 0, force: false };
  try {
    const capi = sqlite3.capi;
    if (capi?.sqlite3_progress_handler && db.pointer) {
      // N opcodes between callbacks: small enough to react within ~tens of ms, large enough to be cheap.
      capi.sqlite3_progress_handler(db.pointer, 20000, () => {
        // Abort the running statement if (a) a manual interrupt was requested, or (b) it has exceeded
        // the time ceiling. Either returns 1 → SQLITE_INTERRUPT on THIS statement only.
        if (_watch.force) { _watch.tripped++; return 1; }
        if (_watch.deadlineAt && Date.now() > _watch.deadlineAt) { _watch.tripped++; return 1; }
        return 0;
      }, 0);
    }
  } catch (e) { try { console.warn('[sqlite] progress_handler not installed:', e?.message); } catch {} }

  return wrap(db, oo1, { onSlowOp, slowThresholdMs, watch: _watch });
}

// Register application-defined SQL functions. SQLite has no built-in regex, but the
// dashboard's effort/coverage query needs PG-style regexp_match with capture groups
// and alternation. We provide JS UDFs so that SQL can stay close to the PG original:
//   re_capture(text, pattern, group) → the Nth capture group, or NULL (PG
//      regexp_match(text, pattern))[group]; default group=1, flags are JS 'i'-less)
//   re_test(text, pattern)          → 1 if pattern matches, else 0  (PG `~`)
//   re_replace(text, pattern, repl) → global replace (PG regexp_replace, 'g')
// Patterns are JS RegExp syntax (the PG patterns used here are compatible: char
// classes, alternation, (?:...) non-capturing groups, capture groups).
function registerFunctions(db) {
  const reCache = new Map();
  const getRe = (pattern, flags) => {
    const key = flags + '\x00' + pattern;
    let re = reCache.get(key);
    if (!re) { re = new RegExp(pattern, flags); reCache.set(key, re); }
    return re;
  };
  db.createFunction('re_capture', (ctx, text, pattern, group) => {
    if (text == null || pattern == null) return null;
    try {
      const m = getRe(String(pattern), '').exec(String(text));
      if (!m) return null;
      const g = group == null ? 1 : Number(group);
      return m[g] == null ? null : m[g];
    } catch { return null; }
  }, { arity: -1, deterministic: true });
  db.createFunction('re_test', (ctx, text, pattern) => {
    if (text == null || pattern == null) return 0;
    try { return getRe(String(pattern), '').test(String(text)) ? 1 : 0; }
    catch { return 0; }
  }, { arity: 2, deterministic: true });
  db.createFunction('re_replace', (ctx, text, pattern, repl) => {
    if (text == null) return null;
    try { return String(text).replace(getRe(String(pattern), 'g'), repl == null ? '' : String(repl)); }
    catch { return text; }
  }, { arity: 3, deterministic: true });

  // ---- Encoding UDFs (SQLite has no base64/url decode; JS does) ----
  // url_decode(text)  → decodeURIComponent, or NULL on malformed input (PG decodeuricomponent)
  // b64_decode(text)  → decode a base64/base64url string to its UTF-8 text (atob + UTF-8 fixup),
  //                     NULL on malformed input. Used e.g. to decode Facebook's
  //                     feedbackTargetID ("feedback:<id>" base64) from the request body.
  db.createFunction('url_decode', (ctx, text) => {
    if (text == null) return null;
    try { return decodeURIComponent(String(text)); } catch { return null; }
  }, { arity: 1, deterministic: true });
  db.createFunction('b64_decode', (ctx, text) => {
    if (text == null) return null;
    try {
      // base64url → base64, pad to a multiple of 4.
      let s = String(text).replace(/-/g, '+').replace(/_/g, '/');
      while (s.length % 4) s += '=';
      const bin = atob(s);
      // atob yields a binary string; decode as UTF-8 so multi-byte ids/text come back correct.
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    } catch { return null; }
  }, { arity: 1, deterministic: true });
}

// ---- Slow-op instrumentation ----
// The SAH-pool VFS is single-connection + synchronous, so ANY op blocks the worker
// (and the mutex) for its full duration. We time every op through wrap() and report
// slow ones to a sink passed into openSqliteDb (stored on the connection closure — NOT
// module-level state, which can duplicate across bundle chunks and silently break the
// wiring). The sink must NOT call this db.query synchronously (recursion) — the worker
// buffers + flushes slow-op rows separately.
// Classify by leading SQL verb.
function classifyOp(sql) {
  const m = /^\s*(\w+)/.exec(sql || '');
  const verb = (m ? m[1] : '').toUpperCase();
  if (verb === 'SELECT' || verb === 'PRAGMA' || verb === 'EXPLAIN' || verb === 'WITH') return 'read';
  if (verb === 'CREATE' || verb === 'DROP' || verb === 'ALTER') return 'ddl';
  if (verb === 'BEGIN' || verb === 'COMMIT' || verb === 'ROLLBACK') return 'tx';
  return 'write';                // INSERT/UPDATE/DELETE/REPLACE/VACUUM/etc.
}

// Wrap an oo1 DB with the PGlite-compatible query()/exec() surface.
function wrap(db, oo1, slow = {}) {
  const { onSlowOp = null, slowThresholdMs = 5000, watch = null } = slow;
  // Per-statement time ceiling for the progress-handler watchdog. A query that runs longer than this is
  // aborted with SQLITE_INTERRUPT rather than holding the single connection indefinitely. Generous by
  // design: it is a runaway-query backstop, NOT a performance limit — legitimate heavy ops finish well
  // under it. Overridable via _meta-free env in future; a constant is enough for now.
  const QUERY_CEILING_MS = 45000;
  // ONE EXEMPTION (#188/1, 2026-11-11): an explicit whole-DB PRAGMA quick_check / integrity_check is a deliberate,
  // scheduled maintenance read that holds the connection by design (run off-peak from tools/db-quick-check.sh). At
  // 45 s it was aborted every time (11-11 00:01Z: SQLITE_INTERRUPT after 46 s), so it could never complete. It gets a
  // 4 h ceiling; every other statement keeps 45 s.
  // SECOND FORM (#188/1, 2026-11-14): the same check written straight into _meta in ONE statement,
  //   INSERT OR REPLACE INTO _meta(key, value) SELECT 'db_quick_check', json_object(...) FROM pragma_quick_check
  // so the result outlives its reply. The 11-12 00:00Z run took ~45 min and its reply was dropped by the relay's 45 s
  // watchdog ('worker response lost'), so the answer was lost. Written to _meta, it is read back once the worker frees.
  // Only an INSERT OR REPLACE into _meta whose source is pragma_quick_check / pragma_integrity_check matches.
  const MAINT_CHECK_RE = /^\s*(?:PRAGMA\s+(?:quick_check|integrity_check)\b|INSERT\s+OR\s+REPLACE\s+INTO\s+_meta\b[\s\S]*\bFROM\s+pragma_(?:quick_check|integrity_check)\b)/i;
  const MAINT_CEILING_MS = 4 * 3600 * 1000;
  const armWatch = (sql) => {
    if (!watch) return;
    // If a manual interrupt was requested, keep the deadline in the past so the NEXT statement also
    // aborts immediately? No — a manual interrupt targets the CURRENTLY running statement only; clear
    // the force flag when arming a fresh statement so a one-shot cancel does not abort everything after.
    watch.force = false;
    watch.deadlineAt = Date.now() + (MAINT_CHECK_RE.test(sql || '') ? MAINT_CEILING_MS : QUERY_CEILING_MS);
  };
  const disarmWatch = () => { if (watch) watch.deadlineAt = 0; };
  const reportSlow = (sql, label, started, rows) => {
    if (!onSlowOp) return;
    const ms = Date.now() - started;
    if (ms < slowThresholdMs) return;
    try { onSlowOp({ kind: classifyOp(sql), label: label || null, sqlHead: String(sql).replace(/\s+/g, " ").slice(0, 400), durationMs: ms, rows: rows ?? null }); } catch {}
  };
  return {
    _raw: db,

    // Ask the progress-handler watchdog to abort the CURRENTLY-running statement (a one-shot manual
    // cancel — the "kill this one query, not the browser" path). The next progress callback (within
    // ~tens of ms of VM work) returns 1 and SQLite raises SQLITE_INTERRUPT on that statement only; the
    // arming of the NEXT statement clears the flag. No effect if nothing is running or the handler is
    // unavailable. Returns whether a watchdog is present to honour it.
    forceInterrupt() { if (watch) { watch.force = true; return true; } return false; },
    _watch: watch,

    // PGlite-compatible: returns { rows, fields, affectedRows }.
    // params are $1..$N positional (array). sqlite-wasm binds $1 from an array by
    // 1-based index, matching the existing pgParams() output.
    // `_label` (optional 3rd arg) tags the op in the slow-op log; ignored by SQLite.
    async query(sql, params = [], _label) {
      const started = Date.now();
      const rows = [];
      let fields = null;
      armWatch(sql);   // arm the runaway-query watchdog for this statement
      try {
        db.exec({
          sql,
          bind: params && params.length ? params : undefined,
          rowMode: 'object',
          // columnNames is populated by sqlite-wasm with the result column names
          columnNames: (fields = []),
          callback: (row) => { rows.push(row); },
        });
      } finally {
        disarmWatch();
      }
      // affectedRows: changes() reflects the last INSERT/UPDATE/DELETE.
      const affectedRows = db.changes(false, false);
      // changes() is NOT reset by a SELECT — it still holds the last write's count — so a read reports
      // its result-row count (a 1300-row seed batch was logged as rows=1).
      reportSlow(sql, _label, started, classifyOp(sql) === 'read' ? rows.length : affectedRows);
      return {
        rows,
        fields: (fields || []).map((name) => ({ name })),
        affectedRows,
      };
    },

    // Run a DDL / multi-statement script (no params, no result rows).
    // NOT watchdog-armed: DDL/migrations/VACUUM are rare, controlled, and can legitimately run long
    // (a VACUUM over a multi-GB DB); aborting one mid-way is riskier than letting it finish. The
    // watchdog guards the runtime query() path, which is where runaway/erroneous scans actually wedge.
    async exec(sql, _label) {
      const started = Date.now();
      db.exec(sql);
      reportSlow(sql, _label || 'exec', started, null);
      return { rows: [], fields: [], affectedRows: 0 };
    },

    async close() {
      try { db.close(); } catch {}
    },
  };
}

// ---- OPFS-level DB management (replaces the PGlite tar dump/restore) ----
// SQLite is a single file in the SAH pool, so backup/restore is a byte copy.

// Export the DB file as a Uint8Array (for dump/backup).
// Release the pool's OPFS SyncAccessHandles so a reloading extension can re-acquire them. The handles are
// exclusive: if the old worker still holds them when chrome.runtime.reload() spins up the new one, its
// createSyncAccessHandle fails and the DB stays offline until Chrome is restarted. Call only after every
// DB on the pool is closed (pauseVfs refuses otherwise).
export function releaseSqlitePool() {
  if (!_poolUtil?.pauseVfs) return false;
  _poolUtil.pauseVfs();
  return true;
}

export function exportDb(wrapped) {
  const sqlite3 = _sqlite3;
  return sqlite3.capi.sqlite3_js_db_export(wrapped._raw.pointer);
}

// Import bytes into a DB file in the pool (for restore). Overwrites if present.
export async function importDb(dbName, bytes) {
  if (!_poolUtil) throw new Error('SAH pool not initialized');
  return _poolUtil.importDb(dbName, bytes);
}

// Wipe a DB file from the pool.
export async function wipeDb(dbName) {
  if (!_poolUtil) return;
  try { _poolUtil.unlink(dbName); } catch {}
}

// SAFE partial disk reclaim: drop UNUSED pool slots (capacity beyond what's in use).
// The SAH pool grows its capacity as files are created and never shrinks on its own;
// after a runaway it can hold thousands of empty slots (each = an OPFS backing file).
// reduceCapacity() removes ONLY currently-unused slots — it cannot touch a slot
// holding live DB data — so it's safe to call on the live DB. Keeps a small headroom
// above the in-use count for journals/temp. Returns {capacityBefore, capacityAfter,
// fileCount, removed}.
export async function reduceUnusedCapacity(headroom = 16) {
  if (!_poolUtil) throw new Error('SAH pool not initialized');
  const capacityBefore = _poolUtil.getCapacity();
  const fileCount = _poolUtil.getFileCount();   // slots holding a named file
  const target = fileCount + headroom;
  if (target >= capacityBefore) {
    return { capacityBefore, capacityAfter: capacityBefore, fileCount, removed: 0 };
  }
  const removed = await _poolUtil.reduceCapacity(capacityBefore - target);
  return { capacityBefore, capacityAfter: _poolUtil.getCapacity(), fileCount, removed };
}
