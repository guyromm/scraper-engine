// Snapshot Transfer: selective dump/analyze/ingest of snapshot tables.
//
// Dump:    SELECT → JSONL → zstd (multi-frame) → OPFS
// Analyze: OPFS → zstd (frame-by-frame) → JSONL → compare against local DB
// Ingest:  OPFS → zstd (frame-by-frame) → JSONL → batch INSERT

import { conflictKeepsOneRowPerKey, conflictKeepsRowPerSighting, parseRule2Tables } from '../shared/range-download.js';
import { zDecompress } from '../shared/zstd-codec.js';
import { iterFrames, StreamDecoder, ZSTD_FRAME_RAW } from '../shared/zstd-frames.js';
import { compressFrame } from '../shared/zstd-write.js';
// Level 3, each frame read back; a frame zstdify cannot decode is written raw instead (see zstd-write.js).
// LEVEL 0 ON THE DB WORKER (2026-10-21, same as agent-a's 3c52dd3): this file compresses on the worker thread that
// owns the ONE connection. Level 3 + read-back + the raw re-write held it 2-3 min per r segment on dev-a (PROBE-FAIL),
// and zstdify's level-3 frames failed their read-back on dev-b every r-export run 11:05-12:45Z ("FSE readNCount:
// truncated input"; nothing corrupt saved, the export verifies). Snap dumps and the r export write raw blocks until the
// compress runs off this thread; seeds (offscreen) keep level 3 behind compressFrame's read-back guard.
// PHASE C-B (2026-10-21): level 3 again, now libzstd (~1 GB/s: a 4 MB frame costs ~5 ms on this thread, not the
// 2-3 min per segment zstdify cost), read back by libzstd in compressFrame.
const zstdCompress = (buf) => compressFrame(buf, {
  onFallback: (err, n) => console.warn(`[worker] zstd level-3 frame failed its read-back (${err}); wrote ${n} bytes raw`) });
import { sqliteNow } from '../db/sqlite-sql.js';
import { applyRederivedRows } from './rederive-upsert.js';
import { commitAncestors } from '../db/scraper-git.js';
import { PEER_ID_COLS, mapPeerId, peerIdKeyCols } from '../shared/peer-id-map.js';
import { zipRowProvenance } from '../shared/zip-groups.js';

// Snapshot tables are NOT hardcoded — they are populated from each ENABLED app's manifest
// (snapshotMap, prefixed by the app's tablePrefix) via refreshSnapshotTables(), called at
// DB-open and whenever an app is enabled/updated. The engine bakes in no app's tables.
// Kept as a mutable module object so the many synchronous consumers below read the live set.
const SNAPSHOT_TABLES = {};

// Parse a manifest conflict tuple like "(id, feedback_target_id, seen_at)" into the KEY
// column list (every column except the observedAt one). Order preserved. This is how an app's
// declared identity becomes the engine's dedup/pagination key with zero hardcoding.
function parseConflictKeyCols(conflict, observedAt) {
  const cols = String(conflict || '')
    .replace(/^\s*\(/, '').replace(/\)\s*$/, '')
    .split(',').map(c => c.trim()).filter(Boolean);
  const keys = cols.filter(c => c !== observedAt);
  return keys.length ? keys : cols;   // degenerate: if the tuple was only observedAt, keep it
}

// The identity metadata for a snapshot table: { keyCols: [...], observedAt }. The ONE place
// every operation asks "what identifies a row in this table?" — never assume token/seen_at.
// Falls back to yad2's historical (token, seen_at) only for a table with no manifest entry
// (e.g. a legacy peer dump), so old data still round-trips.
export function tableKeyMeta(table) {
  const m = SNAPSHOT_TABLES[table];
  if (m?.keyCols?.length) return { keyCols: m.keyCols, observedAt: m.observedAt || 'seen_at' };
  return { keyCols: ['token'], observedAt: 'seen_at' };
}

// ONE ROW PER KEY (2026-11-14). A table whose conflict tuple leaves out observedAt (ig_post_images_snapshot is
// UNIQUE (shortcode, img_idx)) holds ONE row per key: both the local snapshot and the P2P ingest insert ON CONFLICT
// DO NOTHING, so the first sighting is kept and a later one is never applied. A peer row that is merely NEWER
// (same key, later seen_at) therefore cannot land here. The analysis used to count those rows as diff anyway: dev-a
// pulled dev-b's whole ig_post_images data seed (170-205k rows) every ~2 h for 4,211 "newer" rows and inserted 0, six
// times in 24 h. Tables that keep a row per sighting (observedAt is in the tuple) are unaffected.
export function keepsOneRowPerKey(table) {
  const m = SNAPSHOT_TABLES[table];
  if (!m?.conflict) return false;
  return conflictKeepsOneRowPerKey(m.conflict, tableKeyMeta(table).observedAt);
}

// ONE ROW PER SIGHTING (#20/4/2, 2026-11-17): the conflict tuple includes observedAt, so every (key, observedAt) is its
// own row. The ingest then keeps a peer's OLDER or in-between sighting of a key we hold (ON CONFLICT DO NOTHING makes it
// idempotent); before, it skipped every row at or before our newest sighting of the key, in every table, and those
// sightings never moved between peers. See INGEST_RULE_VER.
export function keepsRowPerSighting(table) {
  const m = SNAPSHOT_TABLES[table];
  if (!m?.conflict) return false;
  return conflictKeepsRowPerSighting(m.conflict, tableKeyMeta(table).observedAt);
}
// Rule 2 is applied only to per-sighting tables on the allow-list (_meta.p2p_ingest_rule2_tables, read by
// refreshSnapshotTables; see RULE2_TABLES_DEFAULT): the volume of a full sighting backfill is measured per table first.
export function ingestsMissingSightings(table) {
  return SNAPSHOT_TABLES[table]?.rule2 === true && keepsRowPerSighting(table);
}

// ---- Composite-key SQL builders (from tableKeyMeta) ----
// These replace the old hardcoded `token`/`seen_at` throughout dump/dedup/keyset/ingest so a
// table with ANY key (single `token`, single `id`, composite `(id, feedback_target_id)`, …)
// works with no engine change.

const qcol = (c) => `"${c}"`;                          // quote one identifier
const colList = (cols) => cols.map(qcol).join(', ');   // "a", "b"
// COUNT(DISTINCT …) takes ONE expr in SQLite, so a composite key is concatenated with a
// separator byte (0x1f, never in FB/yad2 ids) before counting distinct.
const distinctKeyExpr = (cols) =>
  cols.length === 1 ? qcol(cols[0]) : cols.map(qcol).join(` || char(31) || `);

// Keyset "row > cursor" tuple comparison for ORDER BY keyCols ASC. Emits the lexicographic
// (k1 > v1) OR (k1 = v1 AND k2 > v2) OR … expansion, pushing values onto `params`. Returns the
// SQL condition string, or '' when no cursor yet. `$n` placeholders are 1-based off params.length.
function keysetAfterSql(keyCols, cursorVals, params) {
  if (!cursorVals || cursorVals.length === 0) return '';
  const ors = [];
  for (let i = 0; i < keyCols.length; i++) {
    const eqs = [];
    for (let j = 0; j < i; j++) { params.push(cursorVals[j]); eqs.push(`${qcol(keyCols[j])} = $${params.length}`); }
    params.push(cursorVals[i]);
    eqs.push(`${qcol(keyCols[i])} > $${params.length}`);
    ors.push('(' + eqs.join(' AND ') + ')');
  }
  return '(' + ors.join(' OR ') + ')';
}

// The dedup subquery (one row per KEY, first=earliest / last=latest observedAt) for a table.
function dedupSrcSql(table, keyCols, observedAt, seenOrder, whereClause) {
  return `(SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY ${colList(keyCols)} `
       + `ORDER BY ${qcol(observedAt)} ${seenOrder}) AS _rn FROM "${table}" ${whereClause}) WHERE _rn = 1)`;
}

// Row-value tuple membership for a COMPOSITE (N-column) key. Builds
//   (k1, k2, …) IN (VALUES ($a,$b),($c,$d),…)
// for `rowCount` rows of `nCols` columns each, placeholders 1-based off startIdx.
// Caller pushes each row's N key values (in keyCols order) contiguously into params.
// Generalizes tupleValues() (which is fixed at 2 cols) to any key arity; a 1-col key
// yields (k1) IN (VALUES ($1),($2),…), still a valid membership test.
//
// ANONYMOUS `?` PLACEHOLDERS, NEVER `$N`, IN THESE BIG LISTS (#37/6). SQLite resolves every `$name` by a linear search
// over the names already seen in the statement, so preparing N of them is O(N^2): a 299-row x 107-column ingest chunk
// (31,993 params) took 2,332 ms to PREPARE with `$1..$31993` and 7 ms with `?` (bind+step ~160 ms either way). On a
// fresh consumer that prepare was 59% of the SQLite worker's CPU during the fb_comments ingest. The worker binds an
// array positionally, so `?` binds exactly as the in-order `$N` did. Every caller's statement takes all its params
// from this list, numbered from 1 (startIdx is kept for the signature).
function keyTupleValues(rowCount, nCols, startIdx) {
  const rows = [];
  for (let i = 0; i < rowCount; i++) {
    const ph = [];
    for (let c = 0; c < nCols; c++) ph.push('?');
    rows.push(`(${ph.join(',')})`);
  }
  return 'VALUES ' + rows.join(',');
}

// `INDEXED BY` for a key-tuple lookup: the index whose leading columns are exactly the key columns,
// preferring the one that continues with observedAt (covering for MIN/MAX and the exact-match test).
// The DB has no sqlite_stat1, so the planner picks among indexes sharing the first column by
// declaration order. On fb_reactions_snapshot it chose (id, seen_at), which is not covering, over the
// unique (id, feedback_target_id, seen_at): every 2000-key batch read table rows from a multi-GB table,
// 8 s each, and dev-b's 389 MB ids analyze left capture 7 min behind (2026-10-22). '' when none fits.
const KEY_INDEX_CACHE = new Map(); // table → { at, clause }
async function keyIndexClause(db, table, keyCols, observedAt) {
  const hit = KEY_INDEX_CACHE.get(table);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.clause;
  let clause = '';
  try {
    const res = await db.query(
      `SELECT il.name AS idx, il."unique" AS uq, ii.seqno AS seq, ii.name AS col
       FROM pragma_index_list(?) il, pragma_index_info(il.name) ii WHERE il.partial = 0 ORDER BY il.name, ii.seqno`, [table]);
    const byIdx = new Map();
    for (const r of res.rows) {
      if (!byIdx.has(r.idx)) byIdx.set(r.idx, { uq: r.uq, cols: [] });
      byIdx.get(r.idx).cols.push(r.col);
    }
    const want = new Set(keyCols);
    let best = null, bestScore = -1;
    for (const [name, { uq, cols }] of byIdx) {
      const lead = cols.slice(0, keyCols.length);
      if (lead.length !== keyCols.length || !lead.every(c => want.has(c))) continue;
      const score = (cols[keyCols.length] === observedAt ? 2 : 0) + (uq ? 1 : 0);
      if (score > bestScore) { best = name; bestScore = score; }
    }
    if (best) clause = ` INDEXED BY "${best.replace(/"/g, '""')}"`;
  } catch { clause = ''; }
  KEY_INDEX_CACHE.set(table, { at: Date.now(), clause });
  return clause;
}

// app-ownership of each snapshot table: table name → { app: slug, prefix }. Lets the
// engine Snapshots view group tables/seeds by app.
const SNAPSHOT_TABLE_APP = {};

// Rebuild SNAPSHOT_TABLES from the installed apps' manifests. Idempotent; safe to re-run.
export async function refreshSnapshotTables(db) {
  let runtimes = [];
  try {
    const { enabledScraperRuntimes } = await import('./scraper-runtime.js');
    runtimes = await enabledScraperRuntimes(db);
  } catch { runtimes = []; }
  for (const k of Object.keys(SNAPSHOT_TABLES)) delete SNAPSHOT_TABLES[k];
  for (const k of Object.keys(SNAPSHOT_TABLE_APP)) delete SNAPSHOT_TABLE_APP[k];
  for (const rt of runtimes) {
    const pfx = rt.manifest?.tablePrefix || '';
    // A table written by a REGISTERED PARSER (manifest.parsers.items, docs/APP-AUTHORING.md 1b) is a snapshot
    // table exactly like a snapshotMap one: same declared (conflict, observedAt) identity, same dump / backup /
    // seed / ingest. Without this, moving a table from a view to a parser silently dropped it from the nightly
    // backup and the Dump screen ("unknown snapshot table").
    const parserTables = (rt.manifest?.raw?.parsers?.items || [])
      .filter((p) => p?.table).map((p) => ({ table: p.table, conflict: p.conflict, observedAt: p.observedAt }));
    for (const s of [...(rt.manifest?.snapshotMap || []), ...parserTables]) {
      if (!s?.table) continue;
      const name = pfx + s.table;
      const conflict = s.conflict || '(token, seen_at)';
      const observedAt = s.observedAt || 'seen_at';
      // Parse the manifest conflict tuple into the app's declared identity: the KEY columns
      // (everything in the tuple except observedAt) + the observedAt column. This is the
      // SINGLE source of truth for a table's identity — dump/dedup/keyset/ingest/analyze all
      // derive from it, so a new app needs NO engine changes (it exports its own key/observedAt
      // via the manifest). No column name is hardcoded anywhere downstream.
      const keyCols = parseConflictKeyCols(conflict, observedAt);
      // "p2p": false (docs/APP-AUTHORING.md): personal/account data (e.g. claim codes read from an inbox) that is never
      // P2P-seeded. It stays in this registry so dumps and backups still cover it; only the P2P view (snap:tables)
      // leaves it out. NOT the old `localOnly` key: it sits on most FB/yad2/IG tables, which ARE shared, and was never
      // read by the engine; honouring it would have switched P2P off for nearly every table.
      SNAPSHOT_TABLES[name] = { conflict, keyCols, observedAt, noP2p: s.p2p === false };
      // producedBySha = the app's installed_sha (CODE VERSION producing this table's rows), so the
      // snapshot catalog can advertise it to peers. null when unknown (older registry row).
      SNAPSHOT_TABLE_APP[name] = { app: rt.slug, prefix: pfx, producedBySha: rt.installedSha || null };
    }
  }
  // ENGINE-OWNED SHAREABLE TABLES. SNAPSHOT_TABLES is otherwise built purely from app manifests,
  // but app_log belongs to the ENGINE (per the requirement: "the engine's logs are shared by the
  // engine, each app's log table by that app"). Registering it here gives it the same dump / seed /
  // ingest machinery every app table gets, with no special-casing downstream.
  //
  // Identity is (id) — a log line is immutable and its autoincrement id is unique per install; the
  // ingest de-dupes on it, and `origin` (below) keeps a peer's lines distinct from our own.
  SNAPSHOT_TABLES['app_log'] = { conflict: '(id)', keyCols: ['id'], observedAt: 'seen_at' };
  // app_log is engine-owned, so its producing version is the ENGINE's installed_sha (engine is not in
  // enabledScraperRuntimes — it has no collector — so read it directly).
  let engineSha = null;
  try {
    const r = await db.query(`SELECT installed_sha FROM scraper WHERE id='engine'`);
    engineSha = r.rows[0]?.installed_sha || null;
  } catch { /* engine row may be absent on a fresh DB */ }
  SNAPSHOT_TABLE_APP['app_log'] = { app: 'engine', prefix: '', producedBySha: engineSha };
  // Rule-2 allow-list (review #128): refreshed with the registry, so widening it takes effect on the next reconcile.
  let rule2 = null;
  try { rule2 = (await db.query(`SELECT value FROM _meta WHERE key = 'p2p_ingest_rule2_tables'`)).rows[0]?.value ?? null; } catch {}
  for (const t of parseRule2Tables(rule2)) if (SNAPSHOT_TABLES[t]) SNAPSHOT_TABLES[t].rule2 = true;

  return Object.keys(SNAPSHOT_TABLES);
}

// The producing app's installed_sha for a snapshot table (the CODE VERSION that made its rows), or
// null if unknown. Populated by refreshSnapshotTables from each enabled runtime's installed_sha.
export function snapshotTableProducedBySha(name) {
  return SNAPSHOT_TABLE_APP[name]?.producedBySha || null;
}

// The snapshot tables grouped by owning app: [{ app, prefix, tables: [name,…] }].
export function snapshotTablesByApp() {
  const byApp = {};
  for (const [name, info] of Object.entries(SNAPSHOT_TABLE_APP)) {
    (byApp[info.app] ||= { app: info.app, prefix: info.prefix, tables: [] }).tables.push(name);
  }
  return Object.values(byApp);
}

// Per-table identity for the P2P seed path: [{ name, keyCols, observedAt }]. The offscreen
// virtual-torrent uses this (via setSnapshotTables) so its seed-dump SQL is key-agnostic —
// the SAME manifest-derived identity the worker uses. One source of truth, both sides.
// "p2p": false TABLES NEVER REACH P2P (2026-12-03). The IG claim-code table was meant to stay local but was seeded,
// because no flag existed that the engine read. The P2P side learns its tables only from snap:tables (seed planner,
// seed-serve gate, data-room routing), so leaving them out there keeps them off P2P.
export function isLocalOnlyTable(name) { return SNAPSHOT_TABLES[name]?.noP2p === true; }
export function snapshotTablesKeyMeta() {
  return Object.entries(SNAPSHOT_TABLES).filter(([name]) => !isLocalOnlyTable(name)).map(([name, m]) => ({
    name, keyCols: m.keyCols || ['token'], observedAt: m.observedAt || 'seen_at', rule2: ingestsMissingSightings(name),
  }));
}

// Backward-compat: peer seeds / dumps produced before the prefix migration stamped rows
// with an UNprefixed `_table` (e.g. "realestate_results_all_snapshot"). Map such a legacy
// name to its current prefixed table so old seeds still ingest. Generic: try to match the
// unprefixed suffix against any registered (prefixed) snapshot table. New dumps already
// stamp the prefixed name and pass through unchanged.
function normalizeTableName(t) {
  if (!t) return t;
  if (SNAPSHOT_TABLES[t]) return t;                 // already current (prefixed)
  for (const name of Object.keys(SNAPSHOT_TABLES)) {
    if (name.endsWith(t) && name.length > t.length && name[name.length - t.length - 1] === '_') return name;
  }
  return t;                                          // unknown — caller's guard rejects it
}

const DUMP_BATCH = 5000;           // max rows per dump batch
const DUMP_BATCH_BYTES = 4 * 1024 * 1024;   // target row-JSON bytes per batch (paced dump)
const DUMP_PAUSE_MS = 30;          // pause after each dump batch so capture interleaves
const ANALYZE_BATCH = 500;
const INGEST_BATCH = 500;
// Each zstd frame compresses at most this much raw JSONL.
// Keeps window size small so standard `zstdcat` works without --long.
const FRAME_RAW_LIMIT = 4 * 1024 * 1024;  // 4MB — zstd runs on the DB worker thread; 32MB frames blocked it for seconds

// ---- Helpers ----

const enc = new TextEncoder();
const dec = new TextDecoder();

const ZSTD_MAGIC = [0x28, 0xB5, 0x2F, 0xFD];

// SQLite has no width_bucket(). Emulate PG's width_bucket(val, lo, hi, n):
// returns 0 for val<lo, n+1 for val>=hi, else floor((val-lo)*n/(hi-lo))+1 in [1,n].
// vExpr/loExpr/hiExpr/nExpr are SQL fragments (column expr or $N placeholders).
function widthBucketExpr(vExpr, loExpr, hiExpr, nExpr) {
  return `CASE
    WHEN ${vExpr} < ${loExpr} THEN 0
    WHEN ${vExpr} >= ${hiExpr} THEN ${nExpr} + 1
    ELSE CAST((${vExpr} - ${loExpr}) * ${nExpr} * 1.0 / (${hiExpr} - ${loExpr}) AS INTEGER) + 1
  END`;
}

// Coerce a value to something sqlite-wasm bind() accepts. Objects/arrays (parsed
// JSON columns like v/images/specification) → JSON text; everything else passes
// through. null/undefined → null.
function toBindable(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'object' && !(val instanceof Uint8Array)) return JSON.stringify(val);
  return val;
}

function concatBuffers(chunks, totalBytes) {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function getSnapDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('snap-transfer', { create: true });
}

async function readOpfsFile(dir, name) {
  const fh = await dir.getFileHandle(name, { create: false });
  const f = await fh.getFile();
  return new Uint8Array(await f.arrayBuffer());
}

function isZstd(buf) {
  return buf.length >= 4 && buf[0] === ZSTD_MAGIC[0] && buf[1] === ZSTD_MAGIC[1]
    && buf[2] === ZSTD_MAGIC[2] && buf[3] === ZSTD_MAGIC[3];
}

// ---- Streaming zstd helpers ----



/**
 * Iterate over decompressed zstd frames from a buffer (may be raw or zstd).
 * Yields Uint8Array chunks of decompressed data. For raw input, yields once.
 * Each frame is decompressed independently via the public zstdify API, keeping
 * peak memory to ~1 frame's decompressed size.
 */
export function* decompressFrames(buf) {
  if (!isZstd(buf)) {
    yield buf;
    return;
  }
  // FRAME BOUNDARIES BY PARSING the frame/block headers (2026-10-21, src/shared/zstd-frames.js). Splitting on the
  // 4-byte magic only worked because every writer emitted raw blocks (zstdify level 0 = no compression); a
  // compressed block can contain those bytes by chance and would have been cut mid-frame.
  for (const frame of iterFrames(buf)) yield zDecompress(frame);
}

/**
 * Parse JSONL from a zstd-compressed or raw buffer, calling `onRow` for each
 * parsed line. Handles line splits across frame boundaries. Yields between
 * frames so the event loop isn't blocked.
 */
// yieldFn (optional): called between decompressed frames. Pass the worker's DB-lock yield: parsing touches no
// table, and a bare setTimeout(0) yields the EVENT LOOP but keeps holding the DB MUTEX — a P2P ingest parsing a
// ~330k-row file held the single connection ~6 min (2026-10-17 16:49-16:56: capture, probes, UI all timed out).
async function forEachJsonlRow(buf, onRow, yieldFn) {
  let leftover = ''; // partial line from previous frame
  for (const chunk of decompressFrames(buf)) {
    const text = leftover + dec.decode(chunk);
    const lines = text.split('\n');
    // Last element is either '' (if chunk ended with \n) or a partial line
    leftover = lines.pop();
    for (const line of lines) {
      if (line.length === 0) continue;
      // onRow may return a promise (snapshotAnalyze classifies a full window before parsing goes on): await it,
      // so a big file is never parsed faster than it is consumed. Anything else it returns is ignored.
      const p = onRow(JSON.parse(line));
      if (p && typeof p.then === 'function') await p;
    }
    // Yield between frames — the DB lock too when the caller provides yieldFn
    if (yieldFn) await yieldFn(); else await new Promise(r => setTimeout(r, 0));
  }
  // Flush leftover
  if (leftover.length > 0) {
    const p = onRow(JSON.parse(leftover));
    if (p && typeof p.then === 'function') await p;
  }
}

// ---- Catalog ----

/**
 * Return lightweight metadata for each snapshot table (row count, time range).
 * Used by the P2P catalog exchange — no data is dumped, no OPFS writes.
 */
// Cached per-table row counts, keyed by table name → { rows, ver }. COUNT(*) on a snapshot table
// is a FULL SCAN in SQLite (no reltuples estimate); on the large tables (e.g. a 757k-row yad2
// snapshot) that's 10-15s EACH. snapshotCatalog runs on the P2P heartbeat EVERY 30s, so an
// uncached full-COUNT over every table wedged the single connection continuously — even at idle,
// independent of snapshot/collector (the real DB-slow root cause). Cache the count and only re-COUNT
// a table when its snaptbl_ver counter changed (bumped in snapshot.js whenever the table grows),
// so an unchanged table costs one cheap _meta lookup instead of a full scan.
// A CHANGED table is counted INCREMENTALLY (2026-11-29): snapshot tables are append-only, so the count is the last count
// plus the rows above the last counted rowid (a rowid seek). The full COUNT(*) re-ran on every change of every big table
// (8-14 s each on the yad2 real-estate tables, several times an hour while P2P ingests) and on every restart, since the
// cache lived only in memory. {rows, maxRowid} is now kept in _meta ('snaptbl_count:<table>'), so a full count runs once
// per table per DB, and again only if the table shrank below the counted rowid (rebuilt or rows deleted by hand).
const _catalogCountCache = new Map();   // name → { rows, ver }

async function catalogRowCount(db, name) {
  const key = `snaptbl_count:${name}`;
  let prev = null;
  try { prev = JSON.parse((await db.query(`SELECT value FROM _meta WHERE key = $1`, [key])).rows[0]?.value || 'null'); } catch {}
  const top = Number((await db.query(`SELECT MAX(rowid) AS m FROM "${name}"`)).rows[0]?.m) || 0;
  let rows;
  if (prev && Number.isFinite(prev.rows) && Number.isFinite(prev.maxRowid) && top >= prev.maxRowid) {
    // A big new range is counted as the rowid difference, never by COUNT(*): that reads every leaf page of those rows,
    // and the yad2 real-estate rows are wide (39 s for one rule-2 ingest's range, 2026-12-01). It must not depend on
    // the table being gap-free: a table with a few old gaps took the exact path over a 1.8M-row range on 2026-12-02 and
    // held the connection about 12 minutes, which stopped capture. This count is only the catalog's advertised size,
    // so the rowid difference (exact for appended rows, a slight over-count where new rows were replaced) is enough.
    // Small ranges keep the exact count.
    const big = top - prev.maxRowid > 100000;
    rows = prev.rows + (top > prev.maxRowid
      ? (big ? top - prev.maxRowid
        : Number((await db.query(`SELECT COUNT(*) AS c FROM "${name}" WHERE rowid > $1`, [prev.maxRowid])).rows[0]?.c) || 0)
      : 0);
  } else {
    rows = Number((await db.query(`SELECT COUNT(*) AS c FROM "${name}"`)).rows[0]?.c) || 0;
  }
  try {
    await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [key, JSON.stringify({ rows, maxRowid: top })]);
  } catch { /* best effort: the next catalog counts incrementally from the last stored value, or fully */ }
  return rows;
}

async function tableVersion(db, name) {
  try {
    const r = await db.query(`SELECT value FROM _meta WHERE key = $1`, [`snaptbl_ver:${name}`]);
    return r.rows[0]?.value ?? '0';
  } catch { return '0'; }
}

export async function snapshotCatalog(db) {
  const tables = [];
  // Engine code version (global for this instance) — advertised alongside each table's app version so
  // a receiving peer knows BOTH the app collector version AND the engine version that produced the data.
  let engineSha = null;
  try {
    const er = await db.query(`SELECT installed_sha FROM scraper WHERE id='engine'`);
    engineSha = er.rows[0]?.installed_sha || null;
  } catch { /* engine row absent on a fresh DB */ }
  for (const name of Object.keys(SNAPSHOT_TABLES)) {
    let rows;
    const ver = await tableVersion(db, name);
    const cached = _catalogCountCache.get(name);
    if (cached && cached.ver === ver) {
      rows = cached.rows;                       // unchanged since last catalog → reuse (no scan)
    } else {
      try {
        rows = await catalogRowCount(db, name);
      } catch {
        _catalogCountCache.delete(name);
        continue;  // table missing
      }
      _catalogCountCache.set(name, { rows, ver });
    }
    if (rows === 0) continue;
    // producedBySha / producedByEngineSha: the app collector version AND the engine version that made
    // these rows, advertised so a receiving peer knows which code produced the data (not just which
    // peer sent it).
    tables.push({ name, rows, minSeen: null, maxSeen: null, producedBySha: snapshotTableProducedBySha(name), producedByEngineSha: engineSha });
  }
  return { tables };
}

// ---- Dump ----

// tables: array of { table: string, mode: 'all'|'first'|'last' }
// DUMP CANCEL (2026-10-26). The nightly backup's disk guard killed its node reader at 19 GB free, but the dump
// call it had started kept running inside the extension and wrote a 3.5 GB staging file into OPFS (worst case: the
// largest table, ~30 GB) on a nearly full disk, where a full disk wipes the DB. snap:dump-cancel stops the
// in-flight dump at the next batch boundary and discards its partial staging files.
let _dumpCancel = false;
export function cancelSnapshotDump() { _dumpCancel = true; }

export async function snapshotDump(db, tables, timeRange, log, onProgress, yieldLock) {
  _dumpCancel = false;
  // yieldLock (optional): release the worker DB mutex between batches so an
  // in-flight ingest / health checks interleave. No-op fallback if absent.
  const yield_ = typeof yieldLock === 'function' ? yieldLock : (() => new Promise(r => setTimeout(r, 0)));
  const dir = await getSnapDir();
  const files = [];
  // Per-table rowid range of what this call exported ('all' mode only): { table, fromRowid, toRowid, rows }.
  // A caller chains INCREMENTAL exports by passing the previous toRowid as the next sinceRowid.
  const ranges = [];

  // Clear ALL stale *.jsonl.zst files from snap-transfer/ before writing. This dir is shared with
  // analyze/ingest, which leave large input files (analyze-*, ingest-*) behind; without this a dump
  // accumulates GBs and the dashboard (which used to read the whole dir) would download unrelated
  // leftovers. After this, the only *.jsonl.zst present are THIS dump's outputs.
  try {
    const stale = [];
    for await (const [name, handle] of dir) {
      if (handle.kind !== 'file' || !(name.endsWith('.data.jsonl.zst') || name.endsWith('.ids.jsonl.zst'))) continue;
      // A P2P download staged for analyze/ingest (`<peer>_<seed>__<table>.<flavor>.jsonl.zst`) is not a leftover: the
      // offscreen still owns it (its analyze or ingest may be queued or running). Deleting it made the nightly
      // backup's dumps fail every range pull that landed during the backup ("A requested file or directory could
      // not be found", 12-03 03:23, 06:27, 06:47Z). The P2P side removes its own files after use.
      if (/^[A-Za-z0-9]+_\d+__/.test(name)) continue;
      stale.push(name);
    }
    for (const name of stale) { try { await dir.removeEntry(name); } catch {} }
    if (stale.length) log('snap-dump', `cleared ${stale.length} stale transfer file(s) before dump`);
  } catch {}

  for (const { table, mode, sinceRowid } of tables) {
    if (!SNAPSHOT_TABLES[table]) throw new Error(`unknown snapshot table: ${table}`);
    // INCREMENTAL EXPORT (2026-10-16): mode 'all' + sinceRowid => only rows with rowid in (sinceRowid, cutoff],
    // paged by rowid (an index-only walk), where cutoff = MAX(rowid) fixed NOW. Snapshot tables are append-only,
    // so successive exports chained on the returned toRowid cover every row exactly once (a row inserted during
    // an export lands in the next one; a duplicate is harmless — every import is ON CONFLICT DO NOTHING).
    // The time range is ignored here: an incremental is defined by rowid, not by observedAt (peer-imported
    // rows carry old observedAt values). This is the SAME path the nightly backup uses, so the backup
    // exercises the user-facing export every night.
    const incremental = mode === 'all' && sinceRowid != null && sinceRowid !== '' && Number.isFinite(Number(sinceRowid));
    const cutoff = mode === 'all' ? Number((await db.query(`SELECT COALESCE(MAX(rowid), 0) AS m FROM "${table}"`, [])).rows[0]?.m || 0) : null;
    const fromRowid = incremental ? Math.max(0, Math.floor(Number(sinceRowid))) : 0;

    // The table's DECLARED identity (manifest conflict) — never assume token/seen_at.
    const { keyCols, observedAt } = tableKeyMeta(table);

    log('snap-dump', `starting dump of ${table} (mode: ${mode}${incremental ? `, rowid ${fromRowid}..${cutoff}` : ''})`);

    // Build WHERE clause
    const whereParts = [];
    const whereParams = [];
    if (timeRange?.from) {
      whereParams.push(timeRange.from);
      whereParts.push(`${qcol(observedAt)} >= $${whereParams.length}`);
    }
    if (timeRange?.to) {
      whereParams.push(timeRange.to);
      whereParts.push(`${qcol(observedAt)} <= $${whereParams.length}`);
    }
    const where = whereParts.length > 0 ? 'WHERE ' + whereParts.join(' AND ') : '';

    // For first/last: one row per KEY (first = earliest observedAt, last = latest).
    // PG `DISTINCT ON (keyCols) ... ORDER BY keyCols, observedAt <dir>` → SQLite
    // ROW_NUMBER() OVER (PARTITION BY keyCols ORDER BY observedAt <dir>) = 1.
    const seenOrder = mode === 'first' ? 'ASC' : 'DESC';
    const useDistinct = mode === 'first' || mode === 'last';
    // Build the deduped source subquery (one row per KEY) for count/range/batch.
    const dedupSrc = (whereClause) => dedupSrcSql(table, keyCols, observedAt, seenOrder, whereClause);

    // Count rows
    // PACED DUMP (2026-10-08). The daily backup froze capture for minutes: a full COUNT(*) per table
    // (seconds on a 3M-row table) just for a progress number, 5000-row batches of ~5KB JSON rows (~25MB
    // read+serialized per hold), and 32MB zstd frames compressed ON THE DB WORKER THREAD. Backups are
    // non-negotiable, so nothing here skips or truncates data — it only interleaves: the progress total
    // is a cheap MAX(rowid) ESTIMATE for whole-table dumps (the loop ends on a short batch, not on the
    // count), batches are sized by BYTES (~4MB), frames are 4MB, and each batch is followed by a short
    // pause so queued capture writes run. The dump finishes later, never smaller.
    let countSql;
    const exactCount = !incremental && (useDistinct || !!where);
    if (incremental) {
      countSql = `SELECT MAX(0, $1 - $2) AS c`;   // estimate for progress only (rowid gaps make it an upper bound)
    } else if (useDistinct) {
      countSql = `SELECT COUNT(*) AS c FROM ${dedupSrc(where)} t`;
    } else if (where) {
      countSql = `SELECT COUNT(*) AS c FROM "${table}" ${where}`;
    } else {
      countSql = `SELECT MAX(rowid) AS c FROM "${table}"`;   // estimate for progress only
    }
    const countResult = await db.query(countSql, incremental ? [cutoff, fromRowid] : whereParams);
    const totalRows = countResult.rows[0]?.c || 0;
    log('snap-dump', `${table}: ${totalRows} rows to dump`);

    if (totalRows === 0) {
      // toRowid is the REAL current MAX(rowid): below fromRowid means the table was reset/wiped since the chain's
      // last export — the caller must start a new full export, not trust the chain.
      if (mode === 'all') ranges.push({ table, fromRowid, toRowid: cutoff, rows: 0, incremental });
      onProgress({ op: 'dump', table, rows: 0, totalRows: 0, phase: 'done' });
      continue;
    }

    // Stream rows → chunked-compress → append to OPFS file. An incremental's files carry their rowid range so
    // a chain of them never collides on disk or in a download folder.
    const rangeTag = incremental ? `.r${fromRowid}-${cutoff}` : '';
    const idsName = `${table}${rangeTag}.ids.jsonl.zst`;
    const dataName = `${table}${rangeTag}.data.jsonl.zst`;

    const idsFh = await dir.getFileHandle(idsName, { create: true });
    const dataFh = await dir.getFileHandle(dataName, { create: true });
    const idsW = await idsFh.createWritable();
    const dataW = await dataFh.createWritable();

    let idsRawChunks = [];
    let idsRawBytes = 0;
    let dataRawChunks = [];
    let dataRawBytes = 0;

    async function flushIds() {
      if (idsRawBytes === 0) return;
      const raw = concatBuffers(idsRawChunks, idsRawBytes);
      const compressed = zstdCompress(raw);
      await idsW.write(compressed);
      idsRawChunks = [];
      idsRawBytes = 0;
    }

    async function flushData() {
      if (dataRawBytes === 0) return;
      const raw = concatBuffers(dataRawChunks, dataRawBytes);
      const compressed = zstdCompress(raw);
      await dataW.write(compressed);
      dataRawChunks = [];
      dataRawBytes = 0;
    }

    // Keyset pagination. Cursor is the last emitted row's key values (+ observedAt
    // for the 'all' path, which sorts observedAt DESC as its final tie-breaker).
    let processedRows = 0;
    let lastKeyVals = null;   // array of keyCol values from the last row, or null
    let lastSeenAt = null;
    let lastRid = fromRowid;   // incremental cursor

    // First batch is small (row size is unknown until we read some), then sized by BYTES after each batch
    // (see PACED DUMP above). The floor is 1 row, not 200: fb_rgq_snapshot rows average ~650KB of raw
    // response JSON, so the old 1000-row first batch read ~650MB and the 200-row floor ~130MB per hold, and
    // the weekly full backup held the DB 10-13 min with every query queued behind it (2026-11-19, 11-26).
    let batchSize = 20;
    while (exactCount ? processedRows < totalRows : true) {
      const params = [...whereParams];
      let batchSql;

      if (incremental) {
        // rowid > cursor AND rowid <= cutoff, in rowid order: a range walk on the table's own b-tree.
        batchSql = `SELECT rowid AS _rid, * FROM "${table}" WHERE rowid > $1 AND rowid <= $2 ORDER BY rowid LIMIT ${batchSize}`;
        params.length = 0; params.push(lastRid, cutoff);
      } else if (useDistinct) {
        // One row per KEY (ROW_NUMBER dedup), keyset-paginated on the key alone
        // since the output has exactly one row per key. The dedup runs over the
        // FULL table per batch then filters key > cursor + LIMIT; acceptable since
        // first/last dumps are far rarer than 'all'.
        let keysetWhere = where;
        if (lastKeyVals !== null) {
          const keysetCond = keysetAfterSql(keyCols, lastKeyVals, params);
          keysetWhere = where ? `${where} AND ${keysetCond}` : `WHERE ${keysetCond}`;
        }
        batchSql = `SELECT * FROM ${dedupSrc(keysetWhere)} t ORDER BY ${colList(keyCols)} LIMIT ${batchSize}`;
      } else {
        // All rows — keyset paginate on (keyCols, observedAt DESC) to MATCH the
        // (key, observedAt DESC) btree index every table has. An ORDER BY that
        // matched no index full-sorted the whole table per batch (~951k rows →
        // ~20s/batch), which on the big realestate tables built sustained WASM
        // error-stack pressure → ERRORDATA_STACK_SIZE → Aborted(). Snapshot tables
        // are append-only, so key-order paging is stable and complete. (key,
        // observedAt DESC) is a unique index so the tuple is a strict total order.
        // The cursor tuple compares keyCols ASC then observedAt DESC (note the '<'
        // on the observedAt leg because that column sorts descending).
        let keysetWhere = where;
        if (lastKeyVals !== null) {
          const ors = [];
          for (let i = 0; i < keyCols.length; i++) {
            const eqs = [];
            for (let j = 0; j < i; j++) { params.push(lastKeyVals[j]); eqs.push(`${qcol(keyCols[j])} = $${params.length}`); }
            params.push(lastKeyVals[i]);
            eqs.push(`${qcol(keyCols[i])} > $${params.length}`);
            ors.push('(' + eqs.join(' AND ') + ')');
          }
          // Same key, strictly-older observedAt (DESC continuation within a key).
          const eqs = [];
          for (let j = 0; j < keyCols.length; j++) { params.push(lastKeyVals[j]); eqs.push(`${qcol(keyCols[j])} = $${params.length}`); }
          params.push(lastSeenAt);
          eqs.push(`${qcol(observedAt)} < $${params.length}`);
          ors.push('(' + eqs.join(' AND ') + ')');
          const keysetCond = '(' + ors.join(' OR ') + ')';
          keysetWhere = where ? `${where} AND ${keysetCond}` : `WHERE ${keysetCond}`;
        }
        batchSql = `SELECT * FROM "${table}" ${keysetWhere} ORDER BY ${colList(keyCols)}, ${qcol(observedAt)} DESC LIMIT ${batchSize}`;
      }

      const result = await db.query(batchSql, params);
      let dataRawBytesBatch = 0;
      if (result.rows.length === 0) break;

      for (const row of result.rows) {
        // The first/last dedup subquery exposes a _rn helper column — never part of
        // the wire record. Drop it before serializing.
        if ('_rn' in row) delete row._rn;
        if ('_rid' in row) { lastRid = row._rid; delete row._rid; }   // incremental cursor, never on the wire
        // ID line carries the table's ACTUAL key columns (by name) + observedAt, so
        // any-arity key round-trips. yad2's keyCols=['token']/observedAt='seen_at'
        // therefore emits {token, seen_at} exactly as before — old dumps still parse.
        const idObj = { _table: table, _type: 'id' };
        for (const c of keyCols) idObj[c] = row[c];
        idObj[observedAt] = row[observedAt];
        const idsLine = enc.encode(JSON.stringify(idObj) + '\n');
        const dataLine = enc.encode(JSON.stringify({ _table: table, _type: 'record', ...row }) + '\n');

        idsRawChunks.push(idsLine);
        idsRawBytes += idsLine.byteLength;
        dataRawChunks.push(dataLine);
        dataRawBytes += dataLine.byteLength;
        dataRawBytesBatch += dataLine.byteLength;

        if (idsRawBytes >= FRAME_RAW_LIMIT) await flushIds();
        if (dataRawBytes >= FRAME_RAW_LIMIT) await flushData();
      }

      if (!result.rows.length) break;     // whole-table mode: no more rows
      const lastRow = result.rows[result.rows.length - 1];
      lastKeyVals = keyCols.map(c => lastRow[c]);
      lastSeenAt = lastRow[observedAt];
      processedRows += result.rows.length;
      const gotFull = result.rows.length >= batchSize;
      // Size the next batch to ~4MB of row JSON (bounded 1..5000 rows).
      const avgBytes = Math.max(1, (dataRawBytesBatch || 0) / result.rows.length);
      batchSize = Math.max(1, Math.min(DUMP_BATCH, Math.floor(DUMP_BATCH_BYTES / avgBytes)));

      onProgress({ op: 'dump', table, rows: processedRows, totalRows, phase: 'query' });
      await yield_(DUMP_PAUSE_MS);  // release the DB mutex between batches and stay off it briefly so queued capture writes run
      if (_dumpCancel) {
        try { await idsW.abort(); } catch {}
        try { await dataW.abort(); } catch {}
        for (const n of [idsName, dataName]) { try { await dir.removeEntry(n); } catch {} }
        log('snap-dump', `${table}: dump CANCELLED after ${processedRows} rows — partial staging files discarded`);
        throw new Error(`dump cancelled (${table}, ${processedRows} rows written, discarded)`);
      }
      if (!exactCount && !gotFull) break;  // short batch = end of table
    }

    // Flush remaining
    onProgress({ op: 'dump', table, rows: processedRows, totalRows, phase: 'compress-ids' });
    await flushIds();
    await idsW.close();

    onProgress({ op: 'dump', table, rows: processedRows, totalRows, phase: 'compress-data' });
    await flushData();
    await dataW.close();

    const idsFile = await (await idsFh.getFile()).size;
    const dataFile = await (await dataFh.getFile()).size;
    log('snap-dump', `${idsName}: ${(idsFile / 1e6).toFixed(1)}MB (${processedRows} rows)`);
    log('snap-dump', `${dataName}: ${(dataFile / 1e6).toFixed(1)}MB`);

    files.push(
      { name: idsName, size: idsFile },
      { name: dataName, size: dataFile },
    );
    if (mode === 'all') ranges.push({ table, fromRowid, toRowid: cutoff, rows: processedRows, incremental });

    onProgress({ op: 'dump', table, rows: processedRows, totalRows, phase: 'done' });
  }

  return { ready: true, files, ranges };
}

// ---- Dump Preview ----
// Returns per-table row counts and expected filenames for the given dump settings,
// without actually performing the dump.

export async function snapshotDumpPreview(db, tables, timeRange) {
  const results = {};
  for (const { table, mode, sinceRowid } of tables) {
    if (!SNAPSHOT_TABLES[table]) continue;

    const { keyCols, observedAt } = tableKeyMeta(table);

    // Incremental (mode 'all' + sinceRowid): count the rowid range only — a b-tree range walk, never the table.
    if (mode === 'all' && sinceRowid != null && sinceRowid !== '' && Number.isFinite(Number(sinceRowid))) {
      const from = Math.max(0, Math.floor(Number(sinceRowid)));
      const r = (await db.query(`SELECT COUNT(*) AS c, MIN(${qcol(observedAt)}) AS mn, MAX(${qcol(observedAt)}) AS mx, MAX(rowid) AS hi FROM "${table}" WHERE rowid > $1`, [from])).rows[0] || {};
      const to = Number(r.hi || from);
      results[table] = {
        count: Number(r.c || 0),
        minTs: r.mn ? new Date(r.mn).toISOString() : null,
        maxTs: r.mx ? new Date(r.mx).toISOString() : null,
        idsFile: `${table}.r${from}-${to}.ids.jsonl.zst`,
        dataFile: `${table}.r${from}-${to}.data.jsonl.zst`,
      };
      continue;
    }

    const whereParts = [];
    const whereParams = [];
    if (timeRange?.from) {
      whereParams.push(timeRange.from);
      whereParts.push(`${qcol(observedAt)} >= $${whereParams.length}`);
    }
    if (timeRange?.to) {
      whereParams.push(timeRange.to);
      whereParts.push(`${qcol(observedAt)} <= $${whereParams.length}`);
    }
    const where = whereParts.length > 0 ? 'WHERE ' + whereParts.join(' AND ') : '';

    const useDistinct = mode === 'first' || mode === 'last';
    let countSql, rangeSql;
    if (useDistinct) {
      const seenOrder = mode === 'first' ? 'ASC' : 'DESC';
      const dedup = `${dedupSrcSql(table, keyCols, observedAt, seenOrder, where)}`;
      countSql = `SELECT COUNT(*) AS c FROM ${dedup} t`;
      rangeSql = `SELECT MIN(${qcol(observedAt)}) AS mn, MAX(${qcol(observedAt)}) AS mx FROM ${dedup} t`;
    } else {
      countSql = `SELECT COUNT(*) AS c FROM "${table}" ${where}`;
      rangeSql = `SELECT MIN(${qcol(observedAt)}) AS mn, MAX(${qcol(observedAt)}) AS mx FROM "${table}" ${where}`;
    }

    const countResult = await db.query(countSql, whereParams);
    const count = countResult.rows[0]?.c || 0;

    let minTs = null, maxTs = null;
    if (count > 0) {
      const rangeResult = await db.query(rangeSql, whereParams);
      minTs = rangeResult.rows[0]?.mn || null;
      maxTs = rangeResult.rows[0]?.mx || null;
    }

    // Build filename with time range and mode info
    const fmtTs = (ts) => {
      if (!ts) return '';
      const d = new Date(ts);
      return d.toISOString().slice(0, 10); // YYYY-MM-DD
    };
    const rangeFrom = timeRange?.from ? fmtTs(timeRange.from) : (minTs ? fmtTs(minTs) : '');
    const rangeTo = timeRange?.to ? fmtTs(timeRange.to) : (maxTs ? fmtTs(maxTs) : '');
    const rangeStr = rangeFrom && rangeTo ? `${rangeFrom}_${rangeTo}` : '';
    const modeStr = mode !== 'all' ? `.${mode}` : '';
    const baseName = rangeStr ? `${table}${modeStr}.${rangeStr}` : `${table}${modeStr}`;

    results[table] = {
      count,
      minTs: minTs ? new Date(minTs).toISOString() : null,
      maxTs: maxTs ? new Date(maxTs).toISOString() : null,
      idsFile: `${baseName}.ids.jsonl.zst`,
      dataFile: `${baseName}.data.jsonl.zst`,
    };
  }
  return results;
}

// ---- Analyze ----

// Accepts multiple files by name from OPFS snap-transfer/.
// Each JSONL record must have a `_table` field identifying its snapshot table.
// Both .ids.jsonl.zst and .data.jsonl.zst are accepted — only _table plus the
// table's declared key columns + observedAt are used. Results are per table.

// compareOnly (2026-10-20, docs/P2P-RANGE-SEEDS.md CL-8): classify the file's keys against the local table and nothing
// else — skip the whole-table COUNT / COUNT(DISTINCT key), MIN/MAX(observedAt) and local-histogram scans. A closed range
// analysis needs only new/newer/older/same; N ranges of one table would otherwise be N full-table scans on the single
// connection. localTotal* / localOnly* / localHist come back null; fileHist is bucketed over the file's own time span.
const KEY_BATCH = 2000;            // phase-1 keys per lookup (was 5000): a shorter hold per batch
const BIG_TABLE_ROWS = 500_000;    // above this, a file comparison skips the whole-table totals/histogram

export async function snapshotAnalyze(db, filenames, log, onProgress, { keepFiles = false, yieldLock = null, compareOnly = false, fromPeer = false } = {}) {
  // yieldLock (optional, 2026-10-17): release the worker DB mutex while parsing and between compare batches,
  // so a big P2P analyze (2.3M ids) never holds the single connection for minutes.
  const yieldDb = typeof yieldLock === 'function' ? (() => yieldLock(5)) : null;
  // CAPTURE FIRST (2026-10-20, board #403). A key-lookup batch is followed by an equal stretch OFF the lock, so an
  // analyze holds at most ~half the connection: capture inserts queued behind a batch run in the gap instead of
  // waiting for the next one. A 5 ms yield after a 2 s batch still left capture ~5 min behind on dev-b.
  const pacedQuery = async (sql, params) => {
    const t0 = Date.now();
    const res = await db.query(sql, params);
    const held = Date.now() - t0;
    if (yieldLock) await yieldLock(Math.min(Math.max(5, held), 5000));
    else await new Promise(r => setTimeout(r, 0));
    return res;
  };
  const localOnly = !filenames || filenames.length === 0;

  const breakdown = {}; // { tableName: { id: N, record: N } }
  let totalFileRows = 0;
  const tables = {};
  const NUM_BUCKETS = 500;

  if (localOnly) {
    // No files — analyze all snapshot tables from local DB only
    log('snap-analyze', 'local-only mode — no input files');
    const tableNames = Object.keys(SNAPSHOT_TABLES);
    for (let ti = 0; ti < tableNames.length; ti++) {
      const tableName = tableNames[ti];
      const { keyCols, observedAt } = tableKeyMeta(tableName);
      const localTotalResult = await db.query(
        `SELECT COUNT(*) AS total_rows, COUNT(DISTINCT ${distinctKeyExpr(keyCols)}) AS total_tokens FROM "${tableName}"`
      );
      const localTotalRows = localTotalResult.rows[0]?.total_rows || 0;
      const localTotalTokens = localTotalResult.rows[0]?.total_tokens || 0;
      onProgress({ op: 'analyze', phase: 'compare', table: tableName, compared: 0, tableTotal: 0, tableIndex: ti, tableCount: tableNames.length });

      const localRangeResult = await db.query(
        `SELECT MIN(unixepoch(${qcol(observedAt)})) AS mn, MAX(unixepoch(${qcol(observedAt)})) AS mx FROM "${tableName}"`
      );
      const localMinEpoch = localRangeResult.rows[0]?.mn != null ? Number(localRangeResult.rows[0].mn) * 1000 : Infinity;
      const localMaxEpoch = localRangeResult.rows[0]?.mx != null ? Number(localRangeResult.rows[0].mx) * 1000 : -Infinity;

      let localHist = null;
      if (localMinEpoch < localMaxEpoch) {
        const localHistResult = await db.query(
          `SELECT ${widthBucketExpr(`unixepoch(${qcol(observedAt)})`, '$1', '$2', '$3')} AS bucket,
                  COUNT(*) AS c
           FROM "${tableName}"
           GROUP BY 1 ORDER BY 1`,
          [localMinEpoch / 1000, localMaxEpoch / 1000, NUM_BUCKETS]
        );
        localHist = new Array(NUM_BUCKETS).fill(0);
        for (const r of localHistResult.rows) {
          let idx = r.bucket - 1;
          if (idx < 0) idx = 0;
          if (idx >= NUM_BUCKETS) idx = NUM_BUCKETS - 1;
          localHist[idx] += r.c;
        }
      }

      const tableResult = {
        localOnly: true,
        localTotalRows,
        localTotalTokens,
        localHist,
        histRange: localMinEpoch < localMaxEpoch ? [localMinEpoch, localMaxEpoch] : null,
        numBuckets: NUM_BUCKETS,
      };
      tables[tableName] = tableResult;
      onProgress({ op: 'analyze', phase: 'table-done', table: tableName, result: tableResult, tableIndex: ti, tableCount: tableNames.length });
      log('snap-analyze', `${tableName}: local-only — ${localTotalRows} rows, ${localTotalTokens} tokens`);
    }
    onProgress({ op: 'analyze', phase: 'done' });
    return { totalFileRows, breakdown, tables };
  }

  // ---- File comparison mode — STREAMED IN WINDOWS (2026-10-22) ----
  // This used to hold the WHOLE file in memory several times over before classifying anything: every parsed id as
  // {keyVals, seen_at}, a Set of every key|seen_at pair, the deduped copy, a Map + array of every unique key, a Map of
  // every key found locally and one {ts, type} object per row. Fine at 2.3M ids; dev-b's yad2 recommendations .ids seed
  // (~4.8M rows, 50.7 MB compressed) took dev-a's offscreen renderer to 3.4 GB and killed it (V8 OOM 10-21 23:16:59Z,
  // 73 s after the download finished; capture and the DB went down with it, and the 2-hourly analyze would repeat it).
  // Now each table's ids are classified WINDOW rows at a time as the file is parsed (same key lookups, same exact-match
  // check, same counts). What survives a window is the counts plus each row's (ts, class) in typed arrays (9 bytes a
  // row), which the histogram needs once the whole file's time range is known.
  // Two whole-file Sets remain, only where their answer is used: pair dedup across files when several files are
  // analysed together (an .ids + .data upload repeats every pair; a single file is deduped within each window), and the
  // distinct keys found locally for localOnlyTokens, which compare-only (big) tables do not report.
  const WINDOW = 50_000;
  const TYPES = ['new', 'newer', 'older', 'same', 'middle'];
  const multiFile = filenames.length > 1;
  const states = new Map();   // table → per-table streaming state
  const stateFor = (table) => {
    let st = states.get(table);
    if (!st) {
      st = {
        table, pending: [], cmpOnly: null, meta: tableKeyMeta(table),
        seenPairs: multiFile ? new Set() : null, foundKeys: null,
        counts: { new: 0, newer: 0, older: 0, same: 0, middle: 0 }, revised: 0, hasRd: null,
        tsRanges: { new: [Infinity, -Infinity], newer: [Infinity, -Infinity], older: [Infinity, -Infinity], same: [Infinity, -Infinity], middle: [Infinity, -Infinity] },
        ts: new Float64Array(1 << 14), ty: new Uint8Array(1 << 14), n: 0, inputRows: 0,
      };
      states.set(table, st);
    }
    return st;
  };
  const record = (st, ts, type) => {
    if (st.n === st.ts.length) {
      const ts2 = new Float64Array(st.ts.length * 2); ts2.set(st.ts); st.ts = ts2;
      const ty2 = new Uint8Array(st.ty.length * 2); ty2.set(st.ty); st.ty = ty2;
    }
    st.ts[st.n] = ts; st.ty[st.n] = TYPES.indexOf(type); st.n++;
    st.counts[type]++;
    const r = st.tsRanges[type];
    if (ts < r[0]) r[0] = ts;
    if (ts > r[1]) r[1] = ts;
  };

  // Classify one window of a table's ids against the local table.
  async function processWindow(st) {
    const tableName = st.table;
    const { keyCols, observedAt } = st.meta;
    if (st.cmpOnly === null) {
      // BIG TABLES COMPARE ONLY (2026-10-20, board #403). The totals (COUNT + COUNT DISTINCT over the composite key),
      // local MIN/MAX(seen_at) and histogram are single whole-table statements that cannot yield: on a 2.2M-row
      // fb_reactions they held the one connection long enough that the DB answered nothing for ~1 min and capture
      // ran 5 min late on dev-b. A file comparison of a big table now skips them (MAX(rowid) is a PK seek); the
      // key classification, which is what decides the download, is unchanged.
      st.cmpOnly = !!compareOnly;
      if (!st.cmpOnly) {
        try {
          const mr = await db.query(`SELECT MAX(rowid) AS m FROM "${tableName}"`);
          if (Number(mr.rows[0]?.m) > BIG_TABLE_ROWS) {
            st.cmpOnly = true;
            log('snap-analyze', `${tableName}: ${mr.rows[0].m} rows > ${BIG_TABLE_ROWS}, compare-only (no whole-table totals/histogram)`);
          }
        } catch {}
      }
      if (!st.cmpOnly) st.foundKeys = new Set();
    }
    const win = st.pending;
    st.pending = [];

    // PEER ID MAPPING (#12, src/shared/peer-id-map.js). A peer's file is looked up the way the ingest will store it:
    // a positive source id as -id. A negative one is a relayed row; when it is OUR row coming home, the ingest maps it
    // back to +id (origin = us). The .ids line carries no provenance (seed frames are hash-pinned, so it cannot be
    // added), so the analysis recognises our row by the exact sighting instead: we hold (key with +id, observedAt).
    // The KEY alone is not enough: every machine numbers its own r.id, so with a third peer our local 7 and that
    // peer's relayed -7 share a key while being different rows. An echo carries its original's exact observedAt.
    // Peer files only: a manual compare of our own export keeps its ids as stored.
    if (fromPeer) {
      if (st.idIdx === undefined) st.idIdx = peerIdKeyCols(keyCols).map((c) => keyCols.indexOf(c));
      const tupleCols = [...keyCols, observedAt];
      for (const i of st.idIdx) {
        const relayed = [];
        for (const r of win) {
          const n = Number(r.keyVals[i]);
          if (n > 0) r.keyVals[i] = -n;
          else if (n < 0 && r.seen_at != null) relayed.push(r);
        }
        const homeKey = (kv) => kv.map((v, j) => (j === i ? -Number(v) : v));
        const tupleOf = (vals) => vals.map((v, j) => (j === i ? Number(v) : String(v))).join('\x1f');
        for (let t = 0; t < relayed.length; t += KEY_BATCH) {
          const batch = relayed.slice(t, t + KEY_BATCH);
          const params = [];
          for (const r of batch) { for (const v of homeKey(r.keyVals)) params.push(v); params.push(r.seen_at); }
          const res = await pacedQuery(
            `SELECT ${colList(tupleCols)} FROM "${tableName}"${await keyIndexClause(db, tableName, keyCols, observedAt)}
             WHERE (${colList(tupleCols)}) IN (${keyTupleValues(batch.length, tupleCols.length, 1)})`, params);
          const held = new Set((res.rows || []).map((x) => tupleOf(tupleCols.map((c) => x[c]))));
          for (const r of batch) {
            const hk = homeKey(r.keyVals);
            if (held.has(tupleOf([...hk, r.seen_at]))) r.keyVals[i] = hk[i];
          }
        }
      }
    }

    // JS composite-key string: join the key column values with 0x1f (the same
    // separator distinctKeyExpr uses in SQL), so a single-col key ['token'] stays
    // just the token and a composite key is unambiguous.
    const rowKey = (r) => r.keyVals.join('\x1f');

    // Deduplicate ids — uploading both .ids + .data files doubles every pair
    const pairs = st.seenPairs || new Set();
    const ids = win.filter(r => {
      // A NULL in the identity can never match a local row, so it would classify as 'new' on every
      // compare, and ingest refuses it (splitNullKeyRows) — the download it triggers inserts nothing.
      // Count it apart instead (2026-10-30: 1,165 Oct-4 shortcode-NULL likers re-pulled 122 MB each cycle).
      if (r.seen_at == null || r.keyVals.some(v => v == null)) { st.nullKey = (st.nullKey || 0) + 1; return false; }
      const key = rowKey(r) + '|' + r.seen_at;
      if (pairs.has(key)) return false;
      pairs.add(key);
      return true;
    });
    st.inputRows += ids.length;

    // Phase 1: local min/max observedAt for this window's distinct keys, in batches of KEY_BATCH.
    const uniqKeys = new Map(); // k → keyVals
    for (const r of ids) { const k = rowKey(r); if (!uniqKeys.has(k)) uniqKeys.set(k, r.keyVals); }
    const allKeys = [...uniqKeys.values()];
    const localMap = new Map();               // k(string) → {min, max}
    // MIN/MAX PER KEY BY INDEX SEEK (2026-12-02). The GROUP BY form read every stored sighting of every key in the batch.
    // Rule 2 keeps every sighting, so a yad2 listing carries ~1,400 rows: 200 keys read 281,562 rows (778 ms) and a
    // 2,000-key batch held the DB 5-11 s, several times per analysis, every ~30 min (dev-b slow_op_log). With the key
    // index (key cols, then observedAt) a correlated MIN and MAX are two seeks per key: the same 200 keys in 175 ms,
    // identical results. Without such an index a per-key subquery would scan once per key, so the GROUP BY stays there.
    const idxClause = await keyIndexClause(db, tableName, keyCols, observedAt);
    const kCols = keyCols.map((c, i) => `k${i}`);
    const keyEq = (alias) => keyCols.map((c, i) => `${alias}.${qcol(c)} = k.${kCols[i]}`).join(' AND ');
    for (let t = 0; t < allKeys.length; t += KEY_BATCH) {
      const keyBatch = allKeys.slice(t, t + KEY_BATCH);
      const params = [];
      for (const kv of keyBatch) for (const v of kv) params.push(v);
      const localResult = await pacedQuery(idxClause
        ? `WITH k(${kCols.join(', ')}) AS (${keyTupleValues(keyBatch.length, keyCols.length, 1)})
           SELECT * FROM (SELECT ${keyCols.map((c, i) => `k.${kCols[i]} AS ${qcol(c)}`).join(', ')},
             (SELECT MIN(a.${qcol(observedAt)}) FROM "${tableName}" a${idxClause} WHERE ${keyEq('a')}) AS min_seen,
             (SELECT MAX(b.${qcol(observedAt)}) FROM "${tableName}" b${idxClause} WHERE ${keyEq('b')}) AS max_seen
           FROM k) WHERE min_seen IS NOT NULL`
        : `SELECT ${colList(keyCols)}, MIN(${qcol(observedAt)}) AS min_seen, MAX(${qcol(observedAt)}) AS max_seen
         FROM "${tableName}" WHERE (${colList(keyCols)}) IN (${keyTupleValues(keyBatch.length, keyCols.length, 1)}) GROUP BY ${colList(keyCols)}`,
        params
      );
      for (const r of localResult.rows) {
        const k = keyCols.map(c => r[c]).join('\x1f');
        localMap.set(k, { min: new Date(r.min_seen).getTime(), max: new Date(r.max_seen).getTime() });
        if (st.foundKeys) st.foundKeys.add(k);
      }
    }

    // Phase 2: Classify rows. Only need exact-match query for rows that fall
    // within [local.min, local.max] (could be "same" or "middle").
    // New tokens and newer/older rows are classified without DB queries.
    const EXACT_BATCH = 2000;
    let pendingExact = []; // rows needing exact-match check

    async function flushExact() {
      if (pendingExact.length === 0) return;
      const batch = pendingExact;
      pendingExact = [];

      // Match on the composite (keyCols…, observedAt) tuple. PG's
      // `INNER JOIN (VALUES ...) AS v(...)` (column-aliased VALUES) isn't valid in
      // SQLite, so use a row-value tuple membership test.
      const tupleParams = [];
      for (let j = 0; j < batch.length; j++) {
        for (const v of batch[j].keyVals) tupleParams.push(v);
        tupleParams.push(batch[j].seen_at_raw);
      }
      const exactResult = await pacedQuery(
        `SELECT DISTINCT ${colList(keyCols)}, ${qcol(observedAt)} FROM "${tableName}"${await keyIndexClause(db, tableName, keyCols, observedAt)}
         WHERE (${colList(keyCols)}, ${qcol(observedAt)}) IN (${keyTupleValues(batch.length, keyCols.length + 1, 1)})`,
        tupleParams
      );
      const exactSet = new Set(
        exactResult.rows.map(r => keyCols.map(c => r[c]).join('\x1f') + '|' + new Date(r[observedAt]).getTime())
      );
      for (const row of batch) record(st, row.ts, exactSet.has(row.k + '|' + row.ts) ? 'same' : 'middle');
      await countRevised(batch.filter((row) => row.rd != null && exactSet.has(row.k + '|' + row.ts)));
    }

    // REVISED (board #20/4/2 part 3, 2026-11-14, option (A) with agent-b, #2518): a row we already hold ('same') whose
    // peer copy carries a NEWER rederived_at than ours (ours NULL = older) was re-derived by the peer after we got it.
    // It stays 'same' in the counts and histogram (identity is unchanged) and is counted apart as revisedCount, which the
    // data/range download gates add to new + newer, so the data pull brings it and the ancestry upsert applies it.
    // Only when BOTH sides have the column: a peer without it sends no rederived_at (row.rd null, never queried), and
    // a local table without it counts nothing. The lookup is one tuple-IN seek over the rows that carry a stamp.
    async function countRevised(rows) {
      if (!rows.length) return;
      if (st.hasRd === null) {
        try {
          const c = await db.query(`SELECT 1 AS x FROM pragma_table_info(?) WHERE name = 'rederived_at'`, [tableName]);
          st.hasRd = !!c.rows.length;
        } catch { st.hasRd = false; }
      }
      if (!st.hasRd) return;
      for (let j = 0; j < rows.length; j += EXACT_BATCH) {
        const part = rows.slice(j, j + EXACT_BATCH);
        const ps = [];
        for (const r of part) { for (const v of r.keyVals) ps.push(v); ps.push(r.seen_at_raw); }
        const res = await pacedQuery(
          `SELECT ${colList(keyCols)}, ${qcol(observedAt)}, rederived_at FROM "${tableName}"${await keyIndexClause(db, tableName, keyCols, observedAt)}
           WHERE (${colList(keyCols)}, ${qcol(observedAt)}) IN (${keyTupleValues(part.length, keyCols.length + 1, 1)})`, ps);
        const ours = new Map(res.rows.map((r) => [keyCols.map((c) => r[c]).join('\x1f') + '|' + new Date(r[observedAt]).getTime(), r.rederived_at]));
        for (const r of part) {
          const k = r.k + '|' + r.ts;
          if (!ours.has(k)) continue;
          const mine = ours.get(k);
          if (mine == null || String(mine) < String(r.rd)) st.revised++;
        }
      }
    }

    for (let i = 0; i < ids.length; i++) {
      const row = ids[i];
      const ts = new Date(row.seen_at).getTime();
      const k = rowKey(row);
      const local = localMap.get(k);
      if (!local) record(st, ts, 'new');                 // new key — no DB query needed
      else if (ts > local.max) record(st, ts, 'newer');
      else if (ts < local.min) record(st, ts, 'older');
      else {
        // Within [min, max] — need exact-match check
        pendingExact.push({ k, keyVals: row.keyVals, seen_at_raw: row.seen_at, ts, rd: row.rd });
        if (pendingExact.length >= EXACT_BATCH) await flushExact();
      }
    }
    await flushExact();
    onProgress({ op: 'analyze', phase: 'compare', table: tableName, compared: st.inputRows, tableTotal: st.inputRows, tableIndex: [...states.keys()].indexOf(tableName), tableCount: states.size });
    if (yieldDb) await yieldDb(); else await new Promise(r => setTimeout(r, 0));
  }

  const dir = await getSnapDir();
  for (let fi = 0; fi < filenames.length; fi++) {
    const filename = filenames[fi];
    onProgress({ op: 'analyze', phase: 'read', file: filename, fileIndex: fi, fileCount: filenames.length });
    const buf = await readOpfsFile(dir, filename);
    log('snap-analyze', `${filename}: ${(buf.byteLength / 1e6).toFixed(1)}MB on disk`);

    onProgress({ op: 'analyze', phase: 'decompress', file: filename, fileIndex: fi, fileCount: filenames.length });
    await forEachJsonlRow(buf, (row) => {
      const table = normalizeTableName(row._table);
      const type = row._type || 'unknown';
      if (!table || !SNAPSHOT_TABLES[table]) {
        throw new Error(`row missing or unknown _table field in ${filename}`);
      }
      if (!breakdown[table]) breakdown[table] = { id: 0, record: 0 };
      if (type === 'id') breakdown[table].id++;
      else if (type === 'record') breakdown[table].record++;
      // Read the id's key generically: pull whatever columns the table DECLARES
      // as its key (+ observedAt) by name. Old yad2 dumps stamp {token, seen_at},
      // and yad2's keyCols=['token']/observedAt='seen_at', so keyVals=[row.token]
      // and observedAt=row.seen_at — old dumps round-trip unchanged.
      const st = stateFor(table);
      const { keyCols, observedAt } = st.meta;
      st.pending.push({ keyVals: keyCols.map(c => row[c]), seen_at: row[observedAt], rd: row.rederived_at ?? null });
      totalFileRows++;
      // A full window is classified before parsing goes on (forEachJsonlRow awaits a returned promise).
      if (st.pending.length >= WINDOW) return processWindow(st);
    }, yieldDb || undefined);
    for (const st of states.values()) if (st.pending.length) await processWindow(st);

    onProgress({ op: 'analyze', phase: 'parsed', file: filename, fileIndex: fi, fileCount: filenames.length, totalFileRows });
    // Clean up input file (unless caller wants to keep it for subsequent ingest)
    if (!keepFiles) {
      try { await dir.removeEntry(filename); } catch {}
    }
  }
  log('snap-analyze', `parsed ${totalFileRows} rows from ${filenames.length} file(s)`);

  // Per-table totals and histograms, from the streamed classification.
  const tableNames = [...states.keys()];
  for (let ti = 0; ti < tableNames.length; ti++) {
    const st = states.get(tableNames[ti]);
    const tableName = st.table;
    const { keyCols, observedAt } = st.meta;
    const cmpOnly = st.cmpOnly;
    const localTotalResult = cmpOnly ? null : await db.query(
      `SELECT COUNT(*) AS total_rows, COUNT(DISTINCT ${distinctKeyExpr(keyCols)}) AS total_tokens FROM "${tableName}"`
    );
    const localTotalRows = cmpOnly ? null : (localTotalResult.rows[0]?.total_rows || 0);
    const localTotalTokens = cmpOnly ? null : (localTotalResult.rows[0]?.total_tokens || 0);
    const { new: newTokenCount, newer: newerCount, older: olderCount, same: sameCount, middle: middleCount } = st.counts;

    log('snap-analyze', `${tableName}: ${st.foundKeys ? st.foundKeys.size + ' keys found locally' : 'compare-only'}`);

    // Flatten ts ranges — replace Infinity with null
    const cleanRanges = {};
    for (const [k, [lo, hi]] of Object.entries(st.tsRanges)) {
      cleanRanges[k] = lo <= hi ? [lo, hi] : null;
    }

    // Determine combined min/max from file data + local DB for width_bucket
    let fileMin = Infinity, fileMax = -Infinity;
    for (const r of Object.values(st.tsRanges)) {
      if (r[0] < fileMin) fileMin = r[0];
      if (r[1] > fileMax) fileMax = r[1];
    }

    // Query local min/max (skipped in compareOnly: the histogram then spans the file only)
    const localRangeResult = cmpOnly ? null : await db.query(
      `SELECT MIN(unixepoch(${qcol(observedAt)})) AS mn, MAX(unixepoch(${qcol(observedAt)})) AS mx FROM "${tableName}"`
    );
    const localMinEpoch = localRangeResult?.rows[0]?.mn != null ? Number(localRangeResult.rows[0].mn) * 1000 : Infinity;
    const localMaxEpoch = localRangeResult?.rows[0]?.mx != null ? Number(localRangeResult.rows[0].mx) * 1000 : -Infinity;

    const globalMin = Math.min(fileMin, localMinEpoch);
    const globalMax = Math.max(fileMax, localMaxEpoch);

    let fileHist = null; // array of NUM_BUCKETS {new,newer,older,same,middle}
    let localHist = null; // array of NUM_BUCKETS counts

    if (globalMin < globalMax && st.n > 0) {
      const epochMin = globalMin / 1000; // seconds
      const epochMax = globalMax / 1000;
      const binWidthMs = (globalMax - globalMin) / NUM_BUCKETS;

      // Bucket file data with JS equivalent of width_bucket
      fileHist = new Array(NUM_BUCKETS);
      for (let i = 0; i < NUM_BUCKETS; i++) fileHist[i] = { new: 0, newer: 0, older: 0, same: 0, middle: 0 };
      for (let i = 0; i < st.n; i++) {
        let idx = Math.floor((st.ts[i] - globalMin) / binWidthMs);
        if (idx >= NUM_BUCKETS) idx = NUM_BUCKETS - 1;
        if (!(idx >= 0)) idx = 0;   // also catches NaN (an unparseable seen_at)
        fileHist[idx][TYPES[st.ty[i]]]++;
      }

      // Local histogram via width_bucket
      // width_bucket returns 1-based, 0 = below min, NUM_BUCKETS+1 = above max
      if (!cmpOnly) {
        const localHistResult = await db.query(
          `SELECT ${widthBucketExpr(`unixepoch(${qcol(observedAt)})`, '$1', '$2', '$3')} AS bucket,
                  COUNT(*) AS c
           FROM "${tableName}"
           GROUP BY 1 ORDER BY 1`,
          [epochMin, epochMax, NUM_BUCKETS]
        );
        localHist = new Array(NUM_BUCKETS).fill(0);
        for (const r of localHistResult.rows) {
          let idx = r.bucket - 1; // convert 1-based to 0-based
          if (idx < 0) idx = 0;
          if (idx >= NUM_BUCKETS) idx = NUM_BUCKETS - 1;
          localHist[idx] += r.c;
        }
      }
    }

    const localOnlyTokens = localTotalTokens == null ? null : localTotalTokens - st.foundKeys.size;
    const localOnlyRecords = localTotalRows == null ? null : localTotalRows - sameCount;

    const tableResult = {
      totalInputRows: st.inputRows,
      newTokenCount,
      newerCount,
      // The newer rows an ingest can actually apply: none when the table keeps one row per key (keepsOneRowPerKey).
      // The data-pull gates (rangeDiff, minDiffRows) read this; newerCount stays the raw classification for the UI.
      newerIngestableCount: keepsOneRowPerKey(tableName) ? 0 : newerCount,
      olderCount,
      sameCount,
      middleCount,
      revisedCount: st.revised || 0,
      // Older + in-between sightings: rows we LACK in a per-sighting table (the ingest keeps them, rule 2), and what the
      // data-pull gates count for them (tableDiff). 0 elsewhere: there they are stale copies the ingest skips.
      missingSightingsCount: ingestsMissingSightings(tableName) ? olderCount + middleCount : 0,
      missingSightingsCounted: ingestsMissingSightings(tableName),
      nullKeyCount: st.nullKey || 0,
      localTotalRows,
      localTotalTokens,
      localOnlyTokens,
      localOnlyRecords,
      tsRanges: cleanRanges,
      fileHist,
      localHist,
      histRange: globalMin <= globalMax ? [globalMin, globalMax] : null,
      numBuckets: NUM_BUCKETS,
    };
    tables[tableName] = tableResult;
    states.delete(tableName);   // release this table's arrays before the next one's queries

    onProgress({ op: 'analyze', phase: 'table-done', table: tableName, result: tableResult, tableIndex: ti, tableCount: tableNames.length });
    log('snap-analyze', `${tableName}: new=${newTokenCount} newer=${newerCount}${keepsOneRowPerKey(tableName) && newerCount ? ' (not ingestable: one row per key)' : ''} older=${olderCount} same=${sameCount} middle=${middleCount}${tableResult.revisedCount ? ` revised=${tableResult.revisedCount}` : ''}${tableResult.nullKeyCount ? ` nullKey=${tableResult.nullKeyCount} (not ingestable)` : ''}`);
  }
  onProgress({ op: 'analyze', phase: 'done' });
  return { totalFileRows, breakdown, tables };
}

// ---- Ingest ----

// Reads _table from each JSONL row to determine the target table.
// Accepts multiple files by name from OPFS snap-transfer/.
// Only records (_type != 'id') are ingested; id-only rows are skipped.

// FIT INCOMING ROWS TO THE LOCAL TABLE (2026-09-30). A peer's rows can carry columns our table lacks:
// (a) the engine's own PROVENANCE columns, which this importer stamps on every row but which an app's
// schema may not declare (instagram tables don't) — every IG peer import failed with "no column named
// import_peer_id"; (b) columns a NEWER app schema added that this instance's older table never got
// (fb_reactions_snapshot.post_feedback_id). One unknown column failed the WHOLE batch — no P2P data
// landed at all. Now: provenance columns are engine-owned and are ADDED if missing (nullable TEXT, safe);
// any other unknown column is DROPPED from the rows and reported (the schema reconcile in
// applyScraperPackage is what adds app-declared columns; a column neither side declares is not ours).
// Dropped values are NOT recoverable later (ON CONFLICT DO NOTHING keeps the first copy): a receiver on
// an older app schema should upgrade the app (its migrations add the columns) to keep them — the seed
// catalog's producedBySha says which app rev produced a table. See docs/APP-SCHEMA-MIGRATIONS.md.
const PROVENANCE_COLS = ['imported_at', 'import_peer_id', 'import_peer_name', 'import_source'];
// 'YYYY-MM-DD HH:MM:SS' UTC — the same text format as SQLite CURRENT_TIMESTAMP, so it compares lexically with
// the column's own default and with seed cutoffs.
// ROWS FROM A CONSUMER ZIP CHILD (#37, the maintainer #5391): the subtree ids and our own name for zipRowProvenance, or null for
// any other sender (real trust group peers keep today's rules exactly).
async function zipIngestCtx(db, provenance) {
  if (!provenance?.zipId) return null;
  return { ids: new Set((provenance.zipPeerIds || []).map(String).concat(String(provenance.peerId))), self: await selfPeerName(db) };
}
function _arrivalStamp() { return new Date().toISOString().slice(0, 19).replace('T', ' '); }
// Does this table carry the P2P provenance columns? Seeded tables normally do (the engine adds them to
// every app snapshot table), but app_log is seeded too and records provenance in its own `origin`
// column — the seed queries assumed imported_at and failed on it ("no such column: imported_at",
// Snapshots view, 2026-10-08). Without them every row is local: no cutoff filter, src='local'.
const _provCache = new Map();
const HISTOGRAM_FRESH_MIN = 360;   // 30→360 2026-10-09: a 30-min expiry still re-ran 15-28 s scans twice an hour (slow_op_log 09:12, 09:44)
async function hasProvenanceCols(db, table) {
  if (_provCache.has(table)) return _provCache.get(table);
  let ok = false;
  try { const r = await db.query(`SELECT 1 FROM pragma_table_info(?) WHERE name = 'imported_at'`, [table]); ok = !!r.rows?.length; } catch {}
  if (ok) _provCache.set(table, ok);   // cache positives only: a column added later must be picked up
  return ok;
}
// This install's P2P display name, for mapPeerId's "origin us" test (cached 60 s; a reset mints a new name).
let _selfName = { at: 0, name: null };
async function selfPeerName(db) {
  if (Date.now() - _selfName.at < 60_000) return _selfName.name;
  let name = null;
  try { name = (await db.query(`SELECT value FROM _meta WHERE key = 'p2p_display_name'`)).rows?.[0]?.value || null; } catch {}
  _selfName = { at: Date.now(), name };
  return name;
}
const _fitWarned = new Set();
async function fitRowsToTable(db, tableName, rows, log) {
  const colsOf = async () => new Set(((await db.query(
    `SELECT name FROM pragma_table_info('${tableName.replace(/'/g, "''")}')`))?.rows || []).map(r => r.name));
  let local = await colsOf();
  if (!local.size) return { dropped: [] };
  const incoming = new Set();
  for (const r of rows) for (const k of Object.keys(r)) incoming.add(k);
  let added = false;
  for (const c of PROVENANCE_COLS) {
    if (incoming.has(c) && !local.has(c)) {
      try { await db.query(`ALTER TABLE "${tableName}" ADD COLUMN "${c}" TEXT`); added = true; }
      catch (e) { if (!/duplicate column/i.test(String(e?.message || e))) throw e; }
    }
  }
  if (added) local = await colsOf();
  // FOREIGN req_id → NEGATIVE (2026-09-30). req_id is the SOURCE machine's r.id. Snapshot ingest uses
  // MAX(req_id) as the local progress cursor (engine snapshot.js AND app views' own
  // `r.id > (SELECT MAX(req_id) FROM <snapshot>)` floor — the IG likers view has one with NO origin
  // filter, and FB/IG declare no originField). A peer's larger r.id space pushed MAX(req_id) past every
  // local capture: ig_post_likers MAX 256114 vs local r max 159345 → local likers/reactions silently
  // stopped snapshotting for hours. Storing foreign ids as -ABS(id) keeps them (reversible, still
  // unique per source row) but below every local id, so every MAX(req_id) floor stays local.
  // 2026-11-23 (#12): the same rule maps OUR OWN row coming home (negative, origin = us) back to its original id,
  // so it lands on the original (skipped as 'same') instead of beside it as an echo. See src/shared/peer-id-map.js.
  const self = await selfPeerName(db);
  for (const idCol of PEER_ID_COLS) {        // r_id: legacy-schema apps (yad2) use it as the cursor
    if (!local.has(idCol)) continue;
    for (const r of rows) {
      if (r.import_source !== 'peer' || r[idCol] == null) continue;
      const v = mapPeerId(r[idCol], r.import_peer_name, self);
      if (Number(v) > 0 && Number(r[idCol]) < 0) {
        // Ours: it is a local row again, as it was before it left (provenance of a local row is NULL/'local').
        r.import_source = 'local'; r.import_peer_id = null; r.import_peer_name = null; r.imported_at = null;
      }
      r[idCol] = v;
    }
  }
  const dropped = [...incoming].filter(c => !local.has(c));
  if (dropped.length) {
    for (const r of rows) for (const c of dropped) delete r[c];
    const key = tableName + ':' + dropped.join(',');
    if (log && !_fitWarned.has(key)) {
      _fitWarned.add(key);
      log('p2p', `ingest ${tableName}: dropping ${dropped.length} column(s) the local table lacks: ${dropped.join(', ')}`);
    }
  }
  return { dropped };
}

export async function snapshotIngest(db, filenames, opts, log, onProgress, provenance, yieldLock) {
  const { includeOlder = false, includeSame = false } = opts || {};
  // yieldLock (optional): called between batches to release the worker's DB mutex
  // so other queued ops (a seed-dump, health checks) interleave. No-op if absent.
  const yield_ = typeof yieldLock === 'function' ? yieldLock : (() => new Promise(r => setTimeout(r, 0)));
  // provenance: { peerId, peerName } — set on every inserted row if present
  // { ..., zipId, zipPeerIds } when the sender is a CONSUMER ZIP CHILD of ours (#37): see zipRowProvenance.
  const zip = await zipIngestCtx(db, provenance);
  let zipDropped = 0;

  const dir = await getSnapDir();

  // Parse all files, group rows by table
  const rowsByTable = {}; // { tableName: [row, ...] }
  let totalRows = 0;
  let totalParsed = 0;  // all JSONL rows including id-only
  let skippedIdOnly = 0;

  for (const filename of filenames) {
    log('snap-ingest', `reading ${filename}`);
    const buf = await readOpfsFile(dir, filename);
    log('snap-ingest', `${filename}: ${(buf.byteLength / 1e6).toFixed(1)}MB on disk`);

    // Heartbeat during the parse phase. Decompressing + JSON.parsing a large file
    // (100k+ rows) runs BEFORE the chunked-insert loop emits any progress — a silent
    // window that trips the offscreen 45s watchdog ("worker response lost") on big
    // seeds. Emit a snap:progress every ~20k rows so the watchdog clock is pushed
    // back (the offscreen treats snap:progress as a heartbeat).
    let _parseHeartbeat = 0;
    await forEachJsonlRow(buf, (row) => {
      const table = normalizeTableName(row._table);
      if (!table || !SNAPSHOT_TABLES[table]) {
        throw new Error(`row missing or unknown _table field in ${filename}`);
      }
      totalParsed++;
      // Heartbeat every 5k parsed rows (was 20k). A 12k-row file (e.g. fb_comments.data) has
      // FEWER than 20k rows, so at 20k it emitted ZERO parse-phase heartbeats — if decompress+parse
      // took >45s under residual load the watchdog fired before the insert loop began. 5k emits a
      // couple of heartbeats even for a small file, keeping the parse window alive.
      if (++_parseHeartbeat >= 5000) {
        _parseHeartbeat = 0;
        try { onProgress({ op: 'ingest', phase: 'parse', table, processed: totalParsed, total: 0 }); } catch {}
      }
      // Skip id-only rows — only records have the full column set
      if (row._type === 'id') { skippedIdOnly++; return; }
      // Strip meta fields before insert
      delete row._table;
      delete row._type;
      // Provenance. Snapshot exports carry each row's import_source/import_peer_id/
      // import_peer_name (…row in the dump), so we must NOT blindly rebrand every imported
      // row to the last hop — that destroys the origin chain and, on a manual restore of
      // our OWN saved snapshots, flattens everything to 'manual'. Rules:
      if (provenance?.peerId) {
        // ARRIVAL TIME (2026-10-19, board task #20). imported_at = when the row reached THIS host. The sender's
        // value was passed through, and for rows it collected itself that is NULL, so peer rows carried no arrival
        // time at all: P2P freshness (capture -> ingested on the peer) could not be measured, and seedCreate's
        // `imported_at <= cutoff` exclusion never applied to them. Stamp it here, UTC, CURRENT_TIMESTAMP format.
        row.imported_at = _arrivalStamp();
        const zd = zip ? zipRowProvenance(row, zip.ids, zip.self) : null;
        if (zd === 'drop') { zipDropped++; return; }
        // Ingesting from a live peer (the sender). Establish who the row's origin is
        // RELATIVE TO US:
        if (zd === 'keep' || (!zip && row.import_source === 'peer' && row.import_peer_id)) {
          // Sender relayed it from a third party — keep the TRANSITIVE origin as-is.
        } else {
          // Sender scraped it ('local') or it was un-provenanced — to us the origin is
          // the sender. (A 'manual' row on the sender likewise becomes 'from this peer'.)
          row.import_peer_id = provenance.peerId;
          row.import_peer_name = provenance.peerName || null;
          row.import_source = 'peer';
        }
      } else if (!row.import_source) {
        // Manual/file ingest with a bare row (no embedded provenance) = user file import.
        row.import_source = 'manual';
      }
      // else: manual restore of a row that ALREADY has provenance → preserve it verbatim
      // (this is our own exported data coming home — 'local'/'peer'/'manual' all kept).
      if (!rowsByTable[table]) rowsByTable[table] = [];
      rowsByTable[table].push(row);
      totalRows++;
    }, () => yield_(5));   // release the DB lock between frames (parsing touches no table)

    // Clean up input file
    try { await dir.removeEntry(filename); } catch {}
  }

  log('snap-ingest', `parsed ${totalParsed} rows (${totalRows} records, ${skippedIdOnly} id-only skipped) from ${filenames.length} file(s)`
    + (zip ? `; zip ${provenance.zipId}: ${zipDropped} row(s) claiming to originate here refused` : ''));

  if (totalRows === 0) {
    return { total: 0, totalParsed, skippedIdOnly, inserted: 0, skipped: 0, skippedOlder: 0, skippedSame: 0 };
  }

  let totalInserted = 0;
  let totalSkipped = 0;
  let skippedOlder = 0;
  let skippedSame = 0;
  let alreadyExist = 0;  // ON CONFLICT DO NOTHING (already in DB)
  let skippedNullKey = 0; // NULL in the declared identity: undedupable, refused (splitNullKeyRows)
  let processed = 0;
  // Best-effort failure tracking: a chunk that throws is caught, its rows counted
  // as failed, and the reason recorded — ingest CONTINUES with the next chunk.
  // Safe because each INSERT is ON CONFLICT <key> DO NOTHING (idempotent, key = the
  // table's declared conflict tuple), so a re-ingest retries only rows that never landed.
  let totalFailed = 0;
  const failErrors = [];  // [{ table, chunkStart, rows, error }]
  const tableStats = {}; // per-table breakdown

  for (let [tableName, allRows] of Object.entries(rowsByTable)) {
    await fitRowsToTable(db, tableName, allRows, log);
    const { conflict } = SNAPSHOT_TABLES[tableName];
    // The table's DECLARED identity (manifest conflict) drives dedup/compare — never
    // assume token/seen_at. yad2 keyCols=['token']/observedAt='seen_at' keeps old behavior.
    const { keyCols, observedAt } = tableKeyMeta(tableName);
    // Rule 2: keep older/in-between sightings, only for an allow-listed table and only when the caller says the free-space
    // guard is up (opts.missingSightings, set by the offscreen per ingest). INGEST_RULE_VER in range-download.js.
    const perSighting = ingestsMissingSightings(tableName) && opts?.missingSightings === true;
    const rowKey = (r) => keyCols.map(c => r[c]).join('\x1f');
    const nk = splitNullKeyRows(allRows, keyCols, observedAt);
    if (nk.refused) {
      skippedNullKey += nk.refused; totalSkipped += nk.refused;
      log('snap-ingest', `${tableName}: refused ${nk.refused} rows with a NULL in the key (${[...keyCols, observedAt].join(',')}) — undedupable, would re-insert on every delivery`, 'warn');
      allRows = nk.ok;
    }
    if (allRows.length === 0) { tableStats[tableName] = { total: nk.refused, inserted: 0, skippedOlder: 0, skippedSame: 0, alreadyExist: 0, skippedNullKey: nk.refused, failed: 0 }; continue; }
    // Discover columns from first row (fitRowsToTable above already limited them to the local table)
    const columns = Object.keys(allRows[0]);

    // COLUMN-AWARE batch size. The multi-row INSERT binds (rows × columns) parameters, and SQLite
    // caps the number of bound variables per statement at SQLITE_MAX_VARIABLE_NUMBER (32766 in
    // modern builds). A fixed 500-row batch overflows that for WIDE tables: fb_comments_snapshot
    // has ~110 columns → 500×110 = 55,000 params → "too many SQL variables", the whole chunk fails
    // (observed: comments stuck at 274, 12000 failed). Cap the batch so rows×columns stays under a
    // safe ceiling (leave headroom below 32766 for the dedup probes' params too). Narrow tables
    // (reactions ~34 cols, posts ~20) are unaffected — they keep the full INGEST_BATCH.
    const SQLITE_VAR_LIMIT = 32000;   // conservative — real cap is 32766
    const effBatch = Math.max(1, Math.min(INGEST_BATCH, Math.floor(SQLITE_VAR_LIMIT / Math.max(1, columns.length))));

    const ts = { total: allRows.length + nk.refused, inserted: 0, skippedOlder: 0, skippedSame: 0, alreadyExist: 0, skippedNullKey: nk.refused, failed: 0 };

    for (let i = 0; i < allRows.length; i += effBatch) {
      const chunkRows = allRows.slice(i, i + effBatch);
      let rows = chunkRows;
      try {

      // Heartbeat BEFORE the chunk's work, not just after. The dedup SELECTs below (the
      // localMax + exact-duplicate probes) are the SLOW part of a chunk; on a busy/large table
      // the very FIRST chunk can take >45s, tripping the offscreen watchdog BEFORE the post-insert
      // onProgress at the bottom ever fires — the ingest gets force-reset after only a few hundred
      // rows and every retry re-fails at the same spot (observed: fb_comments stuck at 242). A
      // heartbeat here proves liveness at the START of each chunk so a slow dedup can't look hung.
      try { onProgress({ op: 'ingest', phase: 'chunk-start', table: tableName, processed: i, inserted: totalInserted, skipped: totalSkipped, total: totalRows }); } catch {}

      // Pre-filter: skip older/same rows unless opts say to include them
      if (!includeOlder || !includeSame) {
        const uniqKeys = new Map();  // k → keyVals
        for (const r of rows) { const k = rowKey(r); if (!uniqKeys.has(k)) uniqKeys.set(k, keyCols.map(c => r[c])); }
        const keyList = [...uniqKeys.values()];

        // Get local max observedAt per key
        const keyParams = [];
        for (const kv of keyList) for (const v of kv) keyParams.push(v);
        const localResult = await db.query(
          `SELECT ${colList(keyCols)}, MAX(${qcol(observedAt)}) AS max_seen FROM "${tableName}"${await keyIndexClause(db, tableName, keyCols, observedAt)}
           WHERE (${colList(keyCols)}) IN (${keyTupleValues(keyList.length, keyCols.length, 1)}) GROUP BY ${colList(keyCols)}`,
          keyParams
        );
        const localMaxMap = new Map();
        for (const r of localResult.rows) {
          localMaxMap.set(keyCols.map(c => r[c]).join('\x1f'), new Date(r.max_seen).getTime());
        }

        // Also check for exact duplicates if not includeSame
        let exactSet = new Set();
        if (!includeSame) {
          const tupleParams = [];
          for (const row of rows) { for (const c of keyCols) tupleParams.push(row[c]); tupleParams.push(row[observedAt]); }
          const exactResult = await db.query(
            `SELECT DISTINCT ${colList(keyCols)}, ${qcol(observedAt)} FROM "${tableName}"${await keyIndexClause(db, tableName, keyCols, observedAt)}
             WHERE (${colList(keyCols)}, ${qcol(observedAt)}) IN (${keyTupleValues(rows.length, keyCols.length + 1, 1)})`,
            tupleParams
          );
          exactSet = new Set(
            exactResult.rows.map(r => keyCols.map(c => r[c]).join('\x1f') + '|' + new Date(r[observedAt]).getTime())
          );
        }

        const filtered = [];
        for (const row of rows) {
          const rowTs = new Date(row[observedAt]).getTime();
          const k = rowKey(row);
          const key = k + '|' + rowTs;
          const localMax = localMaxMap.get(k);

          if (!includeSame && exactSet.has(key)) {
            skippedSame++;
            ts.skippedSame++;
            totalSkipped++;
            continue;
          }
          if (!includeOlder && !perSighting && localMax !== undefined && rowTs < localMax) {
            skippedOlder++;
            ts.skippedOlder++;
            totalSkipped++;
            continue;
          }
          filtered.push(row);
        }
        rows = filtered;
      }

      // Batch INSERT
      if (rows.length > 0) {
        const params = [];
        const valueRows = [];
        for (const row of rows) {
          const rowPlaceholders = [];
          for (const col of columns) {
            // SQLite bind() only accepts string/number/null/bigint/Uint8Array — NOT
            // objects/arrays. The JSON columns (v, images, specification, …) arrive
            // from a peer's JSONL as PARSED JS objects (PGlite's jsonb accepted those;
            // SQLite stores them as TEXT). Stringify any object/array so they bind as
            // JSON text — otherwise every chunk fails with "Unsupported bind()
            // argument type: object" and 0 rows import.
            params.push(toBindable(row[col]));
            rowPlaceholders.push('?');   // `?`, not `$N`: see keyTupleValues (O(N^2) prepare, #37/6)
          }
          valueRows.push(`(${rowPlaceholders.join(',')})`);
        }

        const sql = `INSERT INTO "${tableName}" (${columns.map(c => `"${c}"`).join(',')})
          VALUES ${valueRows.join(',')}
          ON CONFLICT ${conflict} DO NOTHING`;

        const result = await db.query(sql, params);
        const inserted = result.affectedRows ?? 0;
        totalInserted += inserted;
        ts.inserted += inserted;
        const conflictSkipped = rows.length - inserted;
        totalSkipped += conflictSkipped;
        alreadyExist += conflictSkipped;
        ts.alreadyExist += conflictSkipped;
      }

      // Count actual lines processed (including skipped)
      processed = Math.min(i + INGEST_BATCH, allRows.length);
      onProgress({ op: 'ingest', table: tableName, processed, inserted: totalInserted, skipped: totalSkipped, total: totalRows });

      } catch (err) {
        // Best-effort: this chunk failed — count its rows as failed, record the
        // reason, and CONTINUE with the next chunk. Idempotent ON CONFLICT means
        // a later re-ingest retries only the rows that never committed.
        totalFailed += chunkRows.length;
        ts.failed += chunkRows.length;
        const reason = err?.message || String(err);
        // Keep the error list bounded; dedupe identical reasons with a count.
        const existing = failErrors.find(e => e.table === tableName && e.error === reason);
        if (existing) { existing.rows += chunkRows.length; existing.chunks++; }
        else if (failErrors.length < 20) failErrors.push({ table: tableName, chunkStart: i, rows: chunkRows.length, chunks: 1, error: reason });
        log('snap-ingest', `chunk @${i} (${chunkRows.length} rows) FAILED: ${reason}`, 'error');
      }

      await yield_();  // release DB mutex between batches (interleave w/ dump etc.)
    }

    tableStats[tableName] = ts;
    // Invalidate the seed-histogram cache for this table if ingest added rows.
    if (ts.inserted > 0) { try { await bumpSnapshotTableVersion(db, tableName); } catch {} }
  }

  log('snap-ingest', `ingest done: ${totalInserted} inserted, ${totalSkipped} skipped (${skippedOlder} older, ${skippedSame} same-ts filtered, ${alreadyExist} already exist, ${skippedNullKey} NULL-key refused), ${totalFailed} FAILED out of ${totalRows}`);

  return { total: totalRows, totalParsed, skippedIdOnly, inserted: totalInserted, skipped: totalSkipped, skippedOlder, skippedSame, alreadyExist, skippedNullKey, failed: totalFailed, errors: failErrors, tableStats };
}

// A row with a NULL anywhere in the table's declared identity (keyCols + observedAt) can never be
// deduplicated: the dedup probes match with = / IN and the UNIQUE conflict index treats every NULL as
// distinct, so EACH re-delivery of the same row inserts it again. Measured 2026-10-23: ~10M historical
// ig_post_likers_snapshot rows with shortcode NULL (Oct-4 unattributed likers) re-inserted on every
// peer seed and re-served back out, a peer-to-peer amplification loop that grew dev-a's DB ~3 GB/h.
// Such rows are refused at ingest, counted (skippedNullKey) and logged — never silently inserted.
function splitNullKeyRows(rows, keyCols, observedAt) {
  const ok = []; let refused = 0;
  for (const r of rows) {
    if (r[observedAt] == null || keyCols.some(c => r[c] == null)) refused++;
    else ok.push(r);
  }
  return { ok, refused };
}

// ---- Streaming ingest (no OPFS staging) ----
// The dashboard streams a snapshot file (file.stream() → incremental zstd-frame decode →
// JSONL) and posts BATCHES of already-parsed RECORD rows here, one snap:ingest-batch
// message per batch, then snap:ingest-batch-end to finish. This avoids ever copying the
// (multi-GB) file into OPFS or holding it whole in RAM. A per-session accumulator carries
// running totals across batches; ingestBatchInto() runs the SAME dedup+insert as the OPFS
// path above.
const _ingestSessions = new Map();  // sessionId → accumulator

export function ingestBatchBegin(sessionId, opts, provenance) {
  _ingestSessions.set(sessionId, {
    opts: opts || {}, provenance: provenance || null,
    total: 0, totalParsed: 0, skippedIdOnly: 0,
    inserted: 0, skipped: 0, skippedOlder: 0, skippedSame: 0, alreadyExist: 0, skippedNullKey: 0,
    failed: 0, errors: [], tableStats: {}, touched: new Set(), nullKeyLogged: new Set(),
    // INGEST TIMING (board #37/6, 2026-11-21): where a slow ingest spends its time, in ms, summed over the session.
    // Returned by ingestBatchEnd and logged by the caller. Logging only; nothing here changes what is ingested.
    timing: { group: 0, fit: 0, lookup: 0, insert: 0, bind: 0, rederive: 0, lockWait: 0, chunks: 0, slowestChunkMs: 0, slowestChunkRows: 0 },
  });
}

export async function ingestBatch(db, sessionId, rows, log, onProgress, yieldLock) {
  const acc = _ingestSessions.get(sessionId);
  if (!acc) throw new Error(`no ingest session ${sessionId} (call begin first)`);
  const yield_ = typeof yieldLock === 'function' ? yieldLock : (() => new Promise(r => setTimeout(r, 0)));
  const { includeOlder = false, includeSame = false } = acc.opts;
  const provenance = acc.provenance;
  const tm = acc.timing;
  if (acc.zip === undefined) acc.zip = await zipIngestCtx(db, provenance);
  const zip = acc.zip;
  let _t = Date.now();

  // Group this batch by target table, stamping provenance per row (SAME rules as the
  // OPFS ingest path — preserve embedded provenance, else attribute to the sender/manual).
  const rowsByTable = {};
  for (const row of rows) {
    acc.totalParsed++;
    if (provenance?.peerId) {
      row.imported_at = _arrivalStamp();   // arrival on THIS host (see the OPFS ingest path)
      const zd = zip ? zipRowProvenance(row, zip.ids, zip.self) : null;
      if (zd === 'drop') { acc.zipDropped = (acc.zipDropped || 0) + 1; acc.skipped++; continue; }
      if (zd === 'stamp' || (!zip && !(row.import_source === 'peer' && row.import_peer_id))) {
        row.import_peer_id = provenance.peerId;
        row.import_peer_name = provenance.peerName || null;
        row.import_source = 'peer';
      }
    } else if (!row.import_source) {
      row.import_source = 'manual';
    }
    const target = normalizeTableName(row._table);   // dashboard keeps _table for routing
    if (!target || !SNAPSHOT_TABLES[target]) continue;
    delete row._table; delete row._type;
    (rowsByTable[target] ||= []).push(row);
    acc.total++;
  }
  tm.group += Date.now() - _t;

  for (let [tableName, allRows] of Object.entries(rowsByTable)) {
    _t = Date.now();
    await fitRowsToTable(db, tableName, allRows, log);
    tm.fit += Date.now() - _t;
    const { conflict } = SNAPSHOT_TABLES[tableName];
    // Declared identity (manifest conflict); yad2 keyCols=['token']/observedAt='seen_at'.
    const { keyCols, observedAt } = tableKeyMeta(tableName);
    const perSighting = ingestsMissingSightings(tableName) && acc.opts?.missingSightings === true;   // rule 2, as above
    const rowKey = (r) => keyCols.map(c => r[c]).join('\x1f');
    const ts = acc.tableStats[tableName] ||= { total: 0, inserted: 0, skippedOlder: 0, skippedSame: 0, alreadyExist: 0, skippedNullKey: 0, failed: 0 };
    ts.total += allRows.length;
    const nk = splitNullKeyRows(allRows, keyCols, observedAt);
    if (nk.refused) {
      acc.skippedNullKey += nk.refused; acc.skipped += nk.refused; ts.skippedNullKey = (ts.skippedNullKey || 0) + nk.refused;
      if (!acc.nullKeyLogged.has(tableName)) {
        acc.nullKeyLogged.add(tableName);
        log('snap-ingest', `${tableName}: refusing rows with a NULL in the key (${[...keyCols, observedAt].join(',')}) — undedupable, would re-insert on every delivery (total in the ingest result)`, 'warn');
      }
      allRows = nk.ok;
      if (allRows.length === 0) { acc.touched.add(tableName); continue; }
    }
    // Column-aware chunk, as in the non-stream path: rows x columns bound variables must stay under
    // SQLite's 32766 cap, or a wide table (e.g. ~107-col fb_comments) fails EVERY 500-row chunk.
    const nCols = Math.max(1, Object.keys(allRows[0] || {}).length);
    const batch = Math.max(1, Math.min(INGEST_BATCH, Math.floor(32000 / nCols)));
    for (let i = 0; i < allRows.length; i += batch) {
      const chunkRows = allRows.slice(i, i + batch);
      let rowsC = chunkRows;
      const rederive = [];
      const tChunk = Date.now();
      try {
        const columns = Object.keys(chunkRows[0]);
        _t = Date.now();
        if (!includeOlder || !includeSame) {
          const uniqKeys = new Map();
          for (const r of rowsC) { const k = rowKey(r); if (!uniqKeys.has(k)) uniqKeys.set(k, keyCols.map(c => r[c])); }
          const keyList = [...uniqKeys.values()];
          const keyParams = [];
          for (const kv of keyList) for (const v of kv) keyParams.push(v);
          const localResult = await db.query(
            `SELECT ${colList(keyCols)}, MAX(${qcol(observedAt)}) AS max_seen FROM "${tableName}"${await keyIndexClause(db, tableName, keyCols, observedAt)}
             WHERE (${colList(keyCols)}) IN (${keyTupleValues(keyList.length, keyCols.length, 1)}) GROUP BY ${colList(keyCols)}`,
            keyParams);
          const localMaxMap = new Map();
          for (const r of localResult.rows) localMaxMap.set(keyCols.map(c => r[c]).join('\x1f'), new Date(r.max_seen).getTime());
          let exactSet = new Set();
          if (!includeSame) {
            const tupleParams = [];
            for (const r of rowsC) { for (const c of keyCols) tupleParams.push(r[c]); tupleParams.push(r[observedAt]); }
            const exactResult = await db.query(
              `SELECT DISTINCT ${colList(keyCols)}, ${qcol(observedAt)} FROM "${tableName}"${await keyIndexClause(db, tableName, keyCols, observedAt)} WHERE (${colList(keyCols)}, ${qcol(observedAt)}) IN (${keyTupleValues(rowsC.length, keyCols.length + 1, 1)})`,
              tupleParams);
            exactSet = new Set(exactResult.rows.map(r => keyCols.map(c => r[c]).join('\x1f') + '|' + new Date(r[observedAt]).getTime()));
          }
          const filtered = [];
          for (const row of rowsC) {
            const rowTs = new Date(row[observedAt]).getTime();
            const k = rowKey(row);
            const key = k + '|' + rowTs;
            const localMax = localMaxMap.get(k);
            // A row we already hold, but stamped by a (possibly newer) app commit: a RE-DERIVATION candidate for the
            // ancestry upsert below (board #39 part 4), not a plain duplicate.
            if (!includeSame && exactSet.has(key) && row.produced_by_app_sha) { rederive.push(row); continue; }
            if (!includeSame && exactSet.has(key)) { acc.skippedSame++; ts.skippedSame++; acc.skipped++; continue; }
            if (!includeOlder && !perSighting && localMax !== undefined && rowTs < localMax) { acc.skippedOlder++; ts.skippedOlder++; acc.skipped++; continue; }
            filtered.push(row);
          }
          rowsC = filtered;
        }
        tm.lookup += Date.now() - _t;
        _t = Date.now();
        if (rowsC.length > 0) {
          const columns2 = Object.keys(rowsC[0]);
          const params = []; const valueRows = [];
          for (const row of rowsC) {
            const ph = [];
            for (const col of columns2) { params.push(toBindable(row[col])); ph.push('?'); }   // `?`, not `$N`: see keyTupleValues (#37/6)
            valueRows.push(`(${ph.join(',')})`);
          }
          const sql = `INSERT INTO "${tableName}" (${columns2.map(c => `"${c}"`).join(',')}) VALUES ${valueRows.join(',')} ON CONFLICT ${conflict} DO NOTHING`;
          tm.bind += Date.now() - _t;   // building params (toBindable stringifies object columns) + the SQL text; the rest of insert is SQLite
          const result = await db.query(sql, params);
          const inserted = result.affectedRows ?? 0;
          acc.inserted += inserted; ts.inserted += inserted;
          const cs = rowsC.length - inserted;
          acc.skipped += cs; acc.alreadyExist += cs; ts.alreadyExist += cs;
        }
        tm.insert += Date.now() - _t;
        _t = Date.now();
        // ANCESTRY UPSERT (board #39 part 4): replace the derived columns of rows we already hold when the peer's
        // copy was produced by a DESCENDANT of the commit that produced ours (rederive-upsert.js). Same/older/forked/
        // unknown commits leave our row as it is.
        if (rederive.length) {
          const app = SNAPSHOT_TABLE_APP[tableName]?.app;
          if (app && app !== 'engine') {
            const r = await applyRederivedRows(async (sql, p) => db.query(sql, p), tableName, rederive,
              { keyCols, observedAt, app, ancestorsOf: (sha) => commitAncestors(db, app, sha) });
            acc.rederived = (acc.rederived || 0) + r.updated; ts.rederived = (ts.rederived || 0) + r.updated;
            acc.skippedSame += r.kept; ts.skippedSame += r.kept; acc.skipped += r.kept;
          } else { acc.skippedSame += rederive.length; ts.skippedSame += rederive.length; acc.skipped += rederive.length; }
        }
        tm.rederive += Date.now() - _t;
      } catch (err) {
        acc.failed += chunkRows.length; ts.failed += chunkRows.length;
        const reason = err?.message || String(err);
        const ex = acc.errors.find(e => e.table === tableName && e.error === reason);
        if (ex) { ex.rows += chunkRows.length; ex.chunks++; }
        else if (acc.errors.length < 20) acc.errors.push({ table: tableName, rows: chunkRows.length, chunks: 1, error: reason });
        log('snap-ingest', `stream chunk ${tableName} (${chunkRows.length} rows) FAILED: ${reason}`, 'error');
      }
      const chunkMs = Date.now() - tChunk;
      tm.chunks++;
      if (chunkMs > tm.slowestChunkMs) { tm.slowestChunkMs = chunkMs; tm.slowestChunkRows = chunkRows.length; }
      _t = Date.now();
      await yield_();
      tm.lockWait += Date.now() - _t;   // time spent re-queued behind other DB work (capture, probes)
    }
    acc.touched.add(tableName);
  }
  if (onProgress) onProgress({ op: 'ingest', phase: 'stream', processed: acc.totalParsed, inserted: acc.inserted, skipped: acc.skipped, total: 0 });
  return { inserted: acc.inserted, skipped: acc.skipped, failed: acc.failed, total: acc.total };
}

export function ingestBatchAbort(sessionId) {
  _ingestSessions.delete(sessionId);
}

export async function ingestBatchEnd(db, sessionId) {
  const acc = _ingestSessions.get(sessionId);
  if (!acc) throw new Error(`no ingest session ${sessionId}`);
  for (const t of acc.touched) { try { await bumpSnapshotTableVersion(db, t); } catch {} }
  _ingestSessions.delete(sessionId);
  return {
    total: acc.total, totalParsed: acc.totalParsed, skippedIdOnly: acc.skippedIdOnly,
    inserted: acc.inserted, skipped: acc.skipped, skippedOlder: acc.skippedOlder,
    skippedSame: acc.skippedSame, alreadyExist: acc.alreadyExist, skippedNullKey: acc.skippedNullKey, failed: acc.failed,
    // Rows we held whose peer copy came from a DESCENDANT commit and replaced our derived columns (the ancestry upsert).
    // They are neither inserted nor skipped, so without this the counts do not add up to the file (#20/4/2: 171k
    // of a 220k-row range were in none of the reported counters).
    rederived: acc.rederived || 0,
    errors: acc.errors, tableStats: acc.tableStats, timing: acc.timing,
  };
}

// ---- Seed Management ----

/**
 * Create a new seed definition. Records the current moment as imported_at_cutoff
 * so that rows imported after this point are excluded from the seed's content.
 *
 * @returns {{ id: number, rowCount: number }}
 */
export async function seedCreate(db, { table, flavor = 'data', timeFrom, timeTo, rangeLo, rangeHi, closed = false }) {
  if (!SNAPSHOT_TABLES[table]) throw new Error(`unknown snapshot table: ${table}`);
  if (flavor !== 'data' && flavor !== 'ids') throw new Error(`invalid flavor: ${flavor}`);

  // Snapshot the current moment — rows with imported_at > this are excluded.
  // MUST use the SQLite CURRENT_TIMESTAMP format ('YYYY-MM-DD HH:MM:SS') so it
  // compares lexically against imported_at (which defaults to CURRENT_TIMESTAMP);
  // an ISO 'T'/'Z' string would sort wrong and mis-window the seed.
  const cutoff = sqliteNow();

  // RANGE SEED (docs/P2P-RANGE-SEEDS.md CL-2): explicit rowid bounds chosen by the caller's planner. No MAX(rowid)
  // and no COUNT — a rowid-range COUNT walks the range's leaf pages on the single connection. row_count is the
  // upper-bound estimate (hi-lo+1) until the stream reports the exact count (seedUpdateMeta rowCount).
  if (rangeLo != null) {
    const lo = Number(rangeLo), hi = Number(rangeHi);
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 1 || hi < lo) throw new Error(`invalid range ${rangeLo}..${rangeHi}`);
    const ins = await db.query(
      `INSERT INTO p2p_seeds (table_name, flavor, imported_at_cutoff, row_count, max_rowid, range_lo, range_closed)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [table, flavor, cutoff, hi - lo + 1, hi, lo, closed ? 1 : 0]
    );
    return { id: ins.rows[0].id, rowCount: hi - lo + 1 };
  }
  const { observedAt } = tableKeyMeta(table);

  // Count matching rows
  const prov = await hasProvenanceCols(db, table);
  // ($1 IS NOT NULL) keeps the cutoff param in place — this worker binds $N by TEXT POSITION.
  const whereParts = [prov ? '(imported_at IS NULL OR imported_at <= $1)' : '($1 IS NOT NULL)'];
  const params = [cutoff];
  if (timeFrom) {
    params.push(timeFrom);
    whereParts.push(`${qcol(observedAt)} >= $${params.length}`);
  }
  if (timeTo) {
    params.push(timeTo);
    whereParts.push(`${qcol(observedAt)} <= $${params.length}`);
  }
  // FAST PATH — avoid a FULL TABLE SCAN for the common "whole table, nothing imported" case.
  //
  // The general form `WHERE (imported_at IS NULL OR imported_at <= $1)` cannot use any index
  // (`imported_at` is unindexed, and on a locally-scraped DB it is NULL for EVERY row, so an index
  // on it would be single-valued and useless anyway). That forces `SCAN <table>`: measured 1968ms on
  // fb_reactions_snapshot (204k rows) versus 147ms for a bare COUNT(*) that a covering index serves —
  // a 13x difference, and far worse on the 691k-row yad2 tables.
  //
  // autoCreateSeeds() runs this for EVERY snapshot table x 2 flavors at P2P startup, back to back,
  // each holding the single SQLite mutex for its whole scan. That is what starved the connection so
  // badly that trivial `SELECT value FROM _meta WHERE key=?` calls queued 25-125s, which blew
  // autoLaunchWorkerTabs()'s 30s budget and left the COLLECTOR COMPLETELY DEAD (no worker tabs) for
  // over an hour with autocollect ON. See the p2p-starves-worker-tab-launch investigation.
  //
  // When there is no time window, `imported_at <= <now>` is true for every imported row and the
  // IS NULL branch covers the rest — i.e. the predicate matches EVERY row already in the table, so a
  // bare COUNT(*) is exactly equivalent and an index can serve it. (The cutoff only matters for rows
  // written AFTER this moment, which by definition are not counted here either way.)
  //
  // Do NOT "probe" with `WHERE imported_at IS NOT NULL LIMIT 1` to decide this: when NO row matches,
  // LIMIT 1 cannot short-circuit and scans the WHOLE table — measured 23473ms, an order of magnitude
  // WORSE than the 1968ms scan it was meant to avoid. Measure before optimising.
  // Row cutoff the seed will stream under (p2p_seeds.max_rowid — see the column comment). MAX(rowid)
  // is a single b-tree seek.
  const maxRowid = (await db.query(`SELECT MAX(rowid) AS m FROM "${table}"`, [])).rows[0]?.m ?? 0;

  let rowCount;
  if (!timeFrom && !timeTo) {
    const fast = await db.query(`SELECT COUNT(*) AS cnt FROM "${table}"`, []);
    rowCount = fast.rows[0].cnt;
  } else {
    const countResult = await db.query(
      `SELECT COUNT(*) AS cnt FROM "${table}" WHERE ${whereParts.join(' AND ')}`,
      params
    );
    rowCount = countResult.rows[0].cnt;
  }

  // Insert seed record
  const insertResult = await db.query(
    `INSERT INTO p2p_seeds (table_name, flavor, time_from, time_to, imported_at_cutoff, row_count, max_rowid)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [table, flavor, timeFrom || null, timeTo || null, cutoff, rowCount, maxRowid]
  );

  return { id: insertResult.rows[0].id, rowCount };
}

/**
 * Delete a seed by ID. Hard delete — used only for explicit user-requested
 * removal. Auto-reseed uses seedRetire() instead so counters are preserved.
 */
export async function seedDelete(db, id) {
  await db.query('DELETE FROM p2p_seeds WHERE id = $1', [id]);
  return { ok: true };
}

/**
 * Retire a seed: stop advertising it but KEEP the row (and its serve counters
 * + p2p_seed_peers entries). Used by auto-reseed so per-seed download/peer
 * history accumulates across reseeds instead of being wiped.
 */
export async function seedRetire(db, id) {
  // `?` IN TEXT ORDER (2026-10-11). This was `SET retired_at = $2 WHERE id = $1` with [id, now]: the worker
  // binds $N by TEXT POSITION, so it set retired_at = id and matched id = <timestamp> — a silent no-op.
  // NO seed was ever retired: every table/flavor kept 13-14 live FULL copies (each re-seed re-exports the
  // whole table), all re-activated with OPFS caches rebuilt — ~25 GB of OPFS growth overnight on dev-b.
  await db.query('UPDATE p2p_seeds SET retired_at = ? WHERE id = ? AND retired_at IS NULL', [sqliteNow(), id]);
  return { ok: true };
}

/**
 * List LIVE seeds (retired_at IS NULL), newest first. Consumers (auto-create,
 * auto-reseed) must only see currently-advertised seeds; retired rows are kept
 * for stats and queried directly from p2p_seeds.
 */
export async function seedList(db) {
  const result = await db.query('SELECT * FROM p2p_seeds WHERE retired_at IS NULL ORDER BY created_at DESC');
  return { seeds: result.rows };
}

/**
 * Get a single seed by ID.
 */
export async function seedGet(db, id) {
  const result = await db.query('SELECT * FROM p2p_seeds WHERE id = $1', [id]);
  if (result.rows.length === 0) throw new Error(`seed ${id} not found`);
  const seed = result.rows[0];
  // A seed created before p2p_seeds.max_rowid existed: pin its row cutoff NOW, so serving it streams
  // under the covering-index rowid bound instead of the unindexed imported_at predicate. This widens
  // such a seed to include rows imported between its old imported_at_cutoff and this pin — real snapshot
  // rows the consumer dedups by key; the old predicate already admitted every local row landed since.
  if (seed.max_rowid == null) {
    const table = normalizeTableName(seed.table_name);
    const m = (await db.query(`SELECT MAX(rowid) AS m FROM "${table}"`, [])).rows[0]?.m ?? 0;
    const whole = !seed.time_from && !seed.time_to;
    // m is MAX(rowid) under this same lock hold, so a bare COUNT(*) (index-served) counts exactly rowid <= m.
    const cnt = whole ? (await db.query(`SELECT COUNT(*) AS c FROM "${table}"`, [])).rows[0].c : seed.row_count;
    await db.query('UPDATE p2p_seeds SET max_rowid = $1, row_count = $2 WHERE id = $3 AND max_rowid IS NULL', [m, cnt, id]);
    seed.max_rowid = m; seed.row_count = cnt;
  }
  return seed;
}

/**
 * Update seed metadata after torrent creation (infohash, byte_size).
 */
// Record what a built seed actually is (2026-10-19: this existed but nothing called it, so p2p_seeds.infohash and
// byte_size were always NULL). rowCount (optional) replaces a range seed's hi-lo+1 estimate with the streamed count.
export async function seedUpdateMeta(db, id, { infohash, byteSize, rowCount = null }) {
  await db.query(
    'UPDATE p2p_seeds SET infohash = ?, byte_size = ?, row_count = COALESCE(?, row_count) WHERE id = ?',
    [infohash ?? null, byteSize ?? null, rowCount, id]
  );
  return { ok: true };
}

// Mark a seed as a range: adopt a legacy full seed as closed range [1..max_rowid], or close an open tail
// (docs/P2P-RANGE-SEEDS.md D2/D5). Same id, cache and infohash — never a rebuild.
export async function seedSetRange(db, id, { rangeLo = null, closed }) {
  await db.query(
    'UPDATE p2p_seeds SET range_lo = COALESCE(?, range_lo), range_closed = ? WHERE id = ? AND retired_at IS NULL',
    [rangeLo, closed ? 1 : 0, id]
  );
  return { ok: true };
}

/**
 * Compute a time-bucketed histogram comparing seed rows vs local rows.
 *
 * Returns { buckets: [{ t, seedCount, localCount }], seedTotal, localTotal }
 * where t is the bucket start timestamp (ISO string).
 */
// Per-snapshot-table change counter, stored in _meta as 'snaptbl_ver:<table>'.
// Bumped by any path that inserts rows into a snapshot table (snapshot job, P2P
// ingest). seed_histogram_cache stores the version it was computed at, so a cache
// hit is two sub-ms _meta/cache reads instead of three full-table scans. Reading a
// missing key yields 0; the first bump makes it 1, invalidating any stale cache.
export async function bumpSnapshotTableVersion(db, table) {
  await db.query(
    `INSERT INTO _meta (key, value) VALUES ($1, '1')
     ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
    [`snaptbl_ver:${table}`]
  );
}

async function getSnapshotTableVersion(db, table) {
  const r = await db.query(`SELECT value FROM _meta WHERE key = $1`, [`snaptbl_ver:${table}`]);
  return r.rows.length ? Number(r.rows[0].value) || 0 : 0;
}

// IN-FLIGHT GUARD (2026-11-11): the Snapshots page re-polls every seed's histogram each ~50 s. A big table's
// histogram took longer than the 45 s query ceiling, was interrupted before it could cache, and every poll queued
// another full scan: ~100 queued scans held the single connection 20:00-20:21Z (capture dead ~20 min). Now one
// computation per seed at a time; polls meanwhile get the last cached result (any age) or a pending marker.
// ONE AT A TIME ACROSS ALL SEEDS (2026-11-28): one computation PER SEED still let a Snapshots page showing many
// seeds start them all at once. Each re-queued for the lock after every chunk, so a capture write waited behind
// one chunk of EVERY running histogram: 116 requests in 15 min, DB unanswered 15:46-16:14Z on dev-b. Now only
// one histogram computes at a time; every other poll gets its cached chart or a pending marker.
// ADAPTIVE CHUNKS (same day): a fixed 100k-rowid window of a wide table (fb_profile_timeline_posts_snapshot,
// ~10 KB a row) read ~1 GB, about 10 s per statement with the lock held. The window now adapts so each
// statement takes about HISTOGRAM_TARGET_MS, and the lock is released for HISTOGRAM_PAUSE_MS between chunks.
const _histInFlight = new Set();
const HISTOGRAM_STALE_OK_MIN = 360;   // serve a cached chart up to 6 h old without recomputing
const HISTOGRAM_CHUNK_MIN = 500, HISTOGRAM_CHUNK_MAX = 100000, HISTOGRAM_CHUNK_START = 2000;  // rowid window bounds
const HISTOGRAM_TARGET_MS = 300;      // aimed-for time per chunk statement
const HISTOGRAM_PAUSE_MS = 50;        // time off the lock between chunks, so queued capture writes run
const HISTOGRAM_WAIT_MS = 20000;      // longest a caller waits; a longer first compute answers `pending` and finishes in the background

// Run `fn(a, b)` over [lo..hi] in rowid windows sized to take ~HISTOGRAM_TARGET_MS each, pausing between them.
async function histogramChunks(lo, hi, pause, fn) {
  let size = HISTOGRAM_CHUNK_START;
  for (let a = lo; a <= hi; ) {
    const b = Math.min(hi, a + size - 1);
    const t0 = Date.now();
    await fn(a, b);
    const ms = Date.now() - t0;
    a = b + 1;
    const f = ms > 0 ? Math.min(4, HISTOGRAM_TARGET_MS / ms) : 4;
    size = Math.max(HISTOGRAM_CHUNK_MIN, Math.min(HISTOGRAM_CHUNK_MAX, Math.round(size * f)));
    await pause(HISTOGRAM_PAUSE_MS);
  }
}

export async function seedHistogram(db, id, numBuckets = 30, yieldLock = null) {
  const seed = await seedGet(db, id);
  // p2p_seeds.table_name may be a legacy UNprefixed name (e.g. for seeds created
  // before the yad2_ prefix migration). Resolve it to the live prefixed table BEFORE
  // any query/cache/version use.
  const table = normalizeTableName(seed.table_name);
  const { observedAt } = tableKeyMeta(table);
  const prov = await hasProvenanceCols(db, table);
  const pause = typeof yieldLock === 'function' ? yieldLock : (async () => {});

  // Cache fast-path: unchanged table, or computed recently enough (a months-wide 30-bucket chart needs no
  // per-tick freshness). See the 2026-10-08 note: re-polled full scans starved capture.
  const tableVersion = await getSnapshotTableVersion(db, table);
  let stale = null;
  try {
    const cached = await db.query(
      `SELECT result_json, (table_version = ? OR computed_at >= datetime('now', ?)) AS fresh
         FROM seed_histogram_cache WHERE seed_id = ? AND num_buckets = ?`,
      [tableVersion, `-${HISTOGRAM_STALE_OK_MIN} minutes`, id, numBuckets]);
    if (cached.rows.length) {
      stale = JSON.parse(cached.rows[0].result_json);
      if (Number(cached.rows[0].fresh)) return stale;
    }
  } catch { /* cache table absent on an un-migrated DB → compute live */ }

  const key = id + ':' + numBuckets;
  const pendingResult = () => (stale ? { ...stale, pending: true } : { buckets: [], seedTotal: 0, localTotal: 0, pending: true });
  if (_histInFlight.size) return pendingResult();
  _histInFlight.add(key);
  // A first chart over a 1-2M-row seed takes minutes (chunked, the lock released between chunks), longer than a caller
  // can hold a request open (the web relay gives up at 180 s: "snap:seed-histogram: timeout"). After HISTOGRAM_WAIT_MS
  // the caller gets `pending`; the compute goes on, writes seed_histogram_cache, and the caller's next poll reads it.
  const run = computeSeedHistogram(db, id, numBuckets, seed, table, observedAt, prov, pause, tableVersion)
    .catch((e) => { console.warn(`[seed-histogram] seed ${id}: ${e.message}`); throw e; })
    .finally(() => _histInFlight.delete(key));
  let timer;
  const wait = new Promise((res) => { timer = setTimeout(() => res(null), HISTOGRAM_WAIT_MS); });
  run.catch(() => {});   // a background failure after the caller left must not be an unhandled rejection
  try {
    const r = await Promise.race([run, wait]);
    return r ?? pendingResult();
  } finally {
    clearTimeout(timer);
  }
}

async function computeSeedHistogram(db, id, numBuckets, seed, table, observedAt, prov, pause, tableVersion) {
  const { imported_at_cutoff: cutoff, time_from: tFrom, time_to: tTo } = seed;
  {
    // rowid bounds (cheap), then CHUNKED passes over [lo..hi] with the lock released between chunks.
    // A seed holds only rowids range_lo (NULL = 1) .. max_rowid, so its chart scans that window, not the table.
    // Two scalar subqueries, not MIN(rowid), MAX(rowid) in one SELECT: SQLite's min/max shortcut applies only to a lone
    // MIN or MAX, so the combined form scanned the whole table (11 s on a 28.7M-row yad2 table, a histogram timeout).
    const rb = await db.query(`SELECT (SELECT MIN(rowid) FROM "${table}") AS lo, (SELECT MAX(rowid) FROM "${table}") AS hi`);
    let lo = Number(rb.rows[0]?.lo), hi = Number(rb.rows[0]?.hi);
    if (seed.range_lo != null && Number(seed.range_lo) > lo) lo = Number(seed.range_lo);
    if (seed.max_rowid != null && Number(seed.max_rowid) < hi) hi = Number(seed.max_rowid);
    if (rb.rows[0]?.lo == null || !Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
      const empty = { buckets: [], seedTotal: 0, localTotal: 0 };
      await writeHistogramCache(db, id, numBuckets, tableVersion, empty);
      return empty;
    }

    // Time-range filter (`?` placeholders, bound in TEXT ORDER — this worker binds positionally).
    const timeWhere = [];
    const timeParams = [];
    if (tFrom) { timeParams.push(tFrom); timeWhere.push(`${qcol(observedAt)} >= ?`); }
    if (tTo) { timeParams.push(tTo); timeWhere.push(`${qcol(observedAt)} <= ?`); }
    const timeFilter = timeWhere.length > 0 ? ' AND ' + timeWhere.join(' AND ') : '';

    // Pass 1: the epoch range (seed range when set, else the table's), chunked. unixepoch() on both sides
    // keeps the UTC handling consistent with the bucket expression (the old JS Date parse was local-time).
    let startEpoch = null, endEpoch = null, rangeStart = null, rangeEnd = null;
    if (tFrom && tTo) {
      const r = await db.query(`SELECT unixepoch(?) AS s, unixepoch(?) AS e`, [tFrom, tTo]);
      startEpoch = r.rows[0].s; endEpoch = r.rows[0].e; rangeStart = tFrom; rangeEnd = tTo;
    } else {
      await histogramChunks(lo, hi, pause, async (a, b) => {
        const r = await db.query(
          `SELECT MIN(${qcol(observedAt)}) AS mn, MAX(${qcol(observedAt)}) AS mx FROM "${table}" WHERE rowid BETWEEN ? AND ?`,
          [a, b]);
        const { mn, mx } = r.rows[0] || {};
        if (mn && (!rangeStart || mn < rangeStart)) rangeStart = mn;
        if (mx && (!rangeEnd || mx > rangeEnd)) rangeEnd = mx;
      });
      if (tFrom) rangeStart = tFrom;
      if (tTo) rangeEnd = tTo;
      if (!rangeStart || !rangeEnd) {
        const empty = { buckets: [], seedTotal: 0, localTotal: 0 };
        await writeHistogramCache(db, id, numBuckets, tableVersion, empty);
        return empty;
      }
      const r = await db.query(`SELECT unixepoch(?) AS s, unixepoch(?) AS e`, [rangeStart, rangeEnd]);
      startEpoch = r.rows[0].s; endEpoch = r.rows[0].e;
    }
    const adjustedEnd = endEpoch <= startEpoch ? startEpoch + 1 : endEpoch;

    // Pass 2: per bucket and provenance source, all rows (local series) and rows inside the seed's imported_at
    // cutoff (seed series), summed over rowid chunks.
    const bucketExpr = widthBucketExpr(`unixepoch(${qcol(observedAt)})`, String(startEpoch), String(adjustedEnd + 0.001), String(numBuckets));
    const histSql = `
      SELECT ${bucketExpr} AS b,
      ${prov ? `COALESCE(import_source, 'local')` : `'local'`} AS src,
      COUNT(*) AS cnt,
      ${prov ? `SUM(CASE WHEN imported_at IS NULL OR imported_at <= ? THEN 1 ELSE 0 END)` : `COUNT(*)`} AS seed_cnt
      FROM "${table}"
      WHERE rowid BETWEEN ? AND ? ${timeFilter}
      GROUP BY b, src`;
    const seedMap = new Map();
    const localBySource = new Map();
    await histogramChunks(lo, hi, pause, async (a, b) => {
      const params = [...(prov ? [cutoff] : []), a, b, ...timeParams];
      const res = await db.query(histSql, params);
      for (const r of res.rows) {
        seedMap.set(r.b, (seedMap.get(r.b) || 0) + Number(r.seed_cnt || 0));
        if (!localBySource.has(r.b)) localBySource.set(r.b, { local: 0, peer: 0, manual: 0 });
        const entry = localBySource.get(r.b);
        if (r.src === 'peer') entry.peer += Number(r.cnt);
        else if (r.src === 'manual') entry.manual += Number(r.cnt);
        else entry.local += Number(r.cnt);
      }
    });

    const bucketWidth = (adjustedEnd - startEpoch) / numBuckets;
    const buckets = [];
    let seedTotal = 0, localTotal = 0, peerTotal = 0, manualTotal = 0;
    for (let i = 1; i <= numBuckets; i++) {
      const t = new Date((startEpoch + (i - 1) * bucketWidth) * 1000).toISOString();
      const seedCount = seedMap.get(i) || 0;
      const src = localBySource.get(i) || { local: 0, peer: 0, manual: 0 };
      const localCount = src.local + src.peer + src.manual;
      seedTotal += seedCount; localTotal += src.local; peerTotal += src.peer; manualTotal += src.manual;
      buckets.push({ t, seedCount, localCount, scrapedCount: src.local, peerCount: src.peer, manualCount: src.manual });
    }
    // rangeEnd as a UTC ISO string (from endEpoch) so the UI parses it the same way as the bucket `t` values.
    const rangeEndIso = new Date(endEpoch * 1000).toISOString();
    const result = { buckets, seedTotal, localTotal: localTotal + peerTotal + manualTotal, scrapedTotal: localTotal, peerTotal, manualTotal, rangeStart, rangeEnd: rangeEndIso };
    await writeHistogramCache(db, id, numBuckets, tableVersion, result);
    return result;
  }
}

// Memoize a computed histogram against the table version it reflects. Best-effort:
// a failure here (e.g. cache table absent) must not break the (already-computed) result.
async function writeHistogramCache(db, id, numBuckets, tableVersion, result) {
  try {
    await db.query(
      `INSERT INTO seed_histogram_cache (seed_id, num_buckets, table_version, result_json, computed_at)
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
       ON CONFLICT (seed_id, num_buckets)
         DO UPDATE SET table_version = excluded.table_version,
                       result_json   = excluded.result_json,
                       computed_at    = excluded.computed_at`,
      [id, numBuckets, tableVersion, JSON.stringify(result)]
    );
  } catch { /* cache unavailable — non-fatal */ }
}

// ---- Dump Histogram ----

/**
 * Compute a time-bucketed histogram of a snapshot table showing first
 * appearances (earliest observedAt per key) vs updates (subsequent rows).
 *
 * @param {object} db — SQLite db handle
 * @param {string} table — snapshot table name
 * @param {object|null} timeRange — { from?, to? } ISO strings
 * @param {string} mode — 'all' | 'first' | 'last'
 * @param {number} numBuckets — bucket count (default 500)
 * @returns {{ histRange, numBuckets, hist: {first, update}[], totalFirst, totalUpdate }}
 */
export async function snapshotDumpHistogram(db, table, timeRange, mode, numBuckets = 500) {
  if (!SNAPSHOT_TABLES[table]) throw new Error(`unknown snapshot table: ${table}`);

  const { keyCols, observedAt } = tableKeyMeta(table);

  // Build WHERE clause
  const conds = [];
  const params = [];
  if (timeRange?.from) {
    params.push(timeRange.from);
    conds.push(`${qcol(observedAt)} >= $${params.length}`);
  }
  if (timeRange?.to) {
    params.push(timeRange.to);
    conds.push(`${qcol(observedAt)} <= $${params.length}`);
  }
  const where = conds.length > 0 ? 'WHERE ' + conds.join(' AND ') : '';

  // Get time range of the data (epoch seconds)
  const rangeResult = await db.query(
    `SELECT unixepoch(MIN(${qcol(observedAt)})) AS mn,
            unixepoch(MAX(${qcol(observedAt)})) AS mx
     FROM "${table}" ${where}`, params
  );
  const mn = rangeResult.rows[0]?.mn;
  const mx = rangeResult.rows[0]?.mx;
  if (mn == null || mx == null) {
    return { histRange: null, numBuckets, hist: [], totalFirst: 0, totalUpdate: 0 };
  }

  // Pad range slightly so max value falls inside last bucket
  const lo = mn;
  const hi = mx + 0.001;
  const histRange = [mn * 1000, mx * 1000]; // ms for JS

  // For first/last mode (deduplicated per key), we only have one row per
  // key — everything is a "first". Only 'all' mode has repeat observations.
  if (mode === 'first' || mode === 'last') {
    // All rows are unique per key
    const allParams = [...params, lo, hi, numBuckets];
    const seenOrder = mode === 'first' ? 'ASC' : 'DESC';
    const result = await db.query(`
      SELECT ${widthBucketExpr(`unixepoch(${qcol(observedAt)})`, `$${params.length + 1}`, `$${params.length + 2}`, `$${params.length + 3}`)} AS bucket,
             COUNT(*) AS c
      FROM (
        SELECT ${qcol(observedAt)} FROM (
          SELECT ${qcol(observedAt)}, ROW_NUMBER() OVER (PARTITION BY ${colList(keyCols)} ORDER BY ${qcol(observedAt)} ${seenOrder}) AS _rn
          FROM "${table}" ${where}
        ) WHERE _rn = 1
      ) t
      GROUP BY 1 ORDER BY 1
    `, allParams);

    const hist = new Array(numBuckets);
    let totalFirst = 0;
    for (let i = 0; i < numBuckets; i++) hist[i] = { first: 0, update: 0 };
    for (const row of result.rows) {
      const b = row.bucket;
      if (b >= 1 && b <= numBuckets) {
        hist[b - 1].first = row.c;
        totalFirst += row.c;
      }
    }
    return { histRange, numBuckets, hist, totalFirst, totalUpdate: 0 };
  }

  // 'all' mode: rank rows per key by observedAt, rn=1 is first appearance
  const allParams = [...params, lo, hi, numBuckets];
  const result = await db.query(`
    WITH ranked AS (
      SELECT ${qcol(observedAt)},
             ROW_NUMBER() OVER (PARTITION BY ${colList(keyCols)} ORDER BY ${qcol(observedAt)}) AS rn
      FROM "${table}" ${where}
    )
    SELECT ${widthBucketExpr(`unixepoch(${qcol(observedAt)})`, `$${params.length + 1}`, `$${params.length + 2}`, `$${params.length + 3}`)} AS bucket,
           COUNT(*) FILTER (WHERE rn = 1) AS first_seen,
           COUNT(*) FILTER (WHERE rn > 1) AS updates
    FROM ranked
    GROUP BY 1 ORDER BY 1
  `, allParams);

  const hist = new Array(numBuckets);
  let totalFirst = 0;
  let totalUpdate = 0;
  for (let i = 0; i < numBuckets; i++) hist[i] = { first: 0, update: 0 };
  for (const row of result.rows) {
    const b = row.bucket;
    if (b >= 1 && b <= numBuckets) {
      hist[b - 1].first = row.first_seen;
      hist[b - 1].update = row.updates;
      totalFirst += row.first_seen;
      totalUpdate += row.updates;
    }
  }
  return { histRange, numBuckets, hist, totalFirst, totalUpdate };
}

// ---- r BACKUP / RETIREMENT EXPORT ----
// STREAMS `r` to a zstd-compressed JSONL file in OPFS. Peak memory is ONE chunk, never the export:
// rows are pulled in bounded id windows, serialised, appended to a raw buffer, and as soon as that
// buffer passes CHUNK_RAW it is compressed, written and dropped. That is the only way this can work
// at all — `r` is ~128 GB and v averages ~100 KB, so anything that accumulates rows dies with
// SQLITE_NOMEM (already hit exactly that on the histogram).
//
// TWO MODES, one code path: 'backup' exports and verifies and KEEPS every row; 'retire' does the
// identical export+verify and only then deletes. The delete is a separate step that cannot be
// reached unless verification passed — `r` is the source of truth and deletion is irreversible.
//
// The ledger row (r_retirement) is the progress channel: updated as it goes, so a closed tab or a
// crash still leaves a discoverable record of exactly how far the job got.
// WINDOW IS SIZED IN BYTES, NOT ROWS. Row counts are meaningless here because row size varies by
// two orders of magnitude between apps — MEASURED: whatsapp ~7 KB/row, yad2 ~264 KB/row (max 1.6 MB).
// A fixed 500-row window is 3.5 MB for one app and ~130 MB for the other, and the big one silently
// dies crossing the worker boundary (the yad2 export sat at 0 bytes for 400s with no error).
// So: pick the row count per job from the app's actual average, floor 25 / cap 500.
export async function rExportRun(db, jobId, log, { window = 0, chunkRaw = ZSTD_FRAME_RAW, onChunk = null } = {}, acquireLock) {
  const lock = typeof acquireLock === 'function' ? acquireLock : null;
  const q = async (sql, params = []) => {
    const rel = lock ? await lock() : null;
    try { return await db.query(sql, params); } finally { if (rel) rel(); }
  };

  // STAGE MARKERS. Every earlier hang left the row on 'pending' with no clue which of the four
  // pre-write steps stalled (ledger read / filter / window sizing / writable open). Recording each
  // one turns "it's stuck" into "it's stuck HERE" without another guess-and-rebuild cycle.
  const mark = async (what) => {
    // ? PLACEHOLDERS IN TEXT ORDER (2026-09-05). This worker binds params by the POSITION a
    // placeholder appears in the SQL TEXT, IGNORING the $N number (verified: `SELECT $2 a,$1 b` with
    // ['FIRST','SECOND'] returns a='FIRST'). The old `SET phase_detail=$2 WHERE id=$1` with
    // [jobId, what] therefore bound phase_detail=jobId and id=what → matched NO row → EVERY progress
    // update silently no-opped, so a WORKING export looked frozen on 'pending' with a NULL
    // phase_detail. Params now go in text order: phase_detail first, then id.
    try { await q(`UPDATE r_retirement SET phase_detail=? WHERE id=?`, [what, String(jobId)]); } catch {}
  };

  const jr = await q(`SELECT * FROM r_retirement WHERE id = $1`, [String(jobId)]);
  const job = jr.rows?.[0];
  if (!job) throw new Error(`no r_retirement row #${jobId}`);
  await mark('read ledger');

  // Build the row filter ONCE from the job's recorded selection.
  const where = ['id > $1', 'id <= $2'];
  const apps = job.apps ? JSON.parse(job.apps) : null;
  const origins = job.origins ? JSON.parse(job.origins) : null;
  // BARE COLUMNS, NEVER COALESCE. Wrapping the column defeats the index: MEASURED on the live DB,
  //   COALESCE(app,…) IN (…)  ->  SEARCH r USING COVERING INDEX r_rollup_idx (id>? AND id<?)
  //   app IN (…)              ->  SEARCH r USING COVERING INDEX r_app_id_idx (app=? AND id>? AND id<?)
  // The first scans the WHOLE id range (476k ids to find 3.5k rows — 7-15s per 100-row window and
  // the job looked hung); the second seeks straight to the matching rows. The backfill has filled
  // `app` for every row, so the NULL branch COALESCE existed for is dead weight. `IS NULL` is kept
  // only so an explicit '(unattributed)' selection still works on a partially-backfilled DB.
  const inList = (vals) => vals.map(v => `'${String(v).replace(/'/g, "''")}'`).join(',');
  if (apps?.length) {
    const real = apps.filter(a => a !== '(unattributed)');
    const wantNull = apps.length !== real.length;
    const parts = [];
    if (real.length) parts.push(`app IN (${inList(real)})`);
    if (wantNull) parts.push(`app IS NULL`);
    where.push(`(${parts.join(' OR ')})`);
  }
  if (origins?.length) {
    const real = origins.filter(o => o !== 'local');
    const parts = [];
    if (real.length) parts.push(`origin IN (${inList(real)})`);
    if (origins.includes('local')) parts.push(`(origin = 'local' OR origin IS NULL)`);
    where.push(`(${parts.join(' OR ')})`);
  }
  const filter = where.join(' AND ');

  // DESTINATION: OPFS file, or a STREAM of chunks handed to the caller.
  //
  // OPFS CANNOT HOLD A REAL BACKUP. Measured on this install: the origin quota is 15.8 GB and
  // navigator.storage.persist() is DENIED, against 102 GB of `r` (facebook 45.8, yad2 30.9,
  // instagram 25.5). Chrome does not error on an oversized write — it SILENTLY STALLS, which is why
  // large jobs sat in 'pending' with no message while a 26.8 MB one succeeded. Disk free space is
  // irrelevant; the browser caps the origin.
  //
  // So `onChunk` streams each compressed chunk out as it is produced — the page pipes it to a
  // download and nothing accumulates anywhere. That is also the only route a SHIPPED extension has:
  // a real user has no OPFS inspector and no CDP.
  await mark('built filter');
  const name = `r-backup-${jobId}.jsonl.zst`;
  const streaming = typeof onChunk === 'function';
  let dir = null, fh = null, w = null;
  if (!streaming) {
    dir = await getSnapDir();
    fh = await dir.getFileHandle(name, { create: true });
    w = await fh.createWritable();
  }

  let raw = [], rawBytes = 0, written = 0, outBytes = 0, windowsDone = 0;
  const flush = async () => {
    if (!rawBytes) return;
    const buf = concatBuffers(raw, rawBytes);
    // LEVEL 0 FOR THE r EXPORT (2026-10-21). It runs IN THE DB WORKER, so every compress blocks the one SQLite
    // connection: after phase B the r backup's catch-up (level 3 + read-back + raw re-write of the many frames
    // zstdify fails on) held it 2-3 min per 250-row segment and capture stalled (PROBE-FAIL 12:39Z). Raw blocks cost
    // nothing; the r backups were raw until today. Compress them off the DB thread if they are to shrink.
    const comp = zstdCompress(buf);
    if (streaming) await onChunk(comp);
    else await w.write(comp);
    outBytes += comp.length;
    raw = []; rawBytes = 0;      // DROP the buffer — this is what keeps memory flat.
  };

  await mark(streaming ? 'destination: stream' : 'destination: opfs file');
  // Size the window from the selection's OWN average row, targeting ~8 MB per query.
  if (!window) {
    const TARGET = 8 * 1024 * 1024;
    // READ THE AVERAGE FROM THE ROLLUP, NEVER FROM `r`. AVG(nbytes) over a selection is a full
    // aggregate — MEASURED at 3+ MINUTES for one app — and it runs BEFORE the job can write a byte,
    // so the job sits in 'pending' looking dead. r_volume_ts already holds n and bytes per
    // (day, app, origin); dividing those is instant and accurate enough to size a window.
    let avg = 100 * 1024;
    try {
      const conds = [];
      if (apps?.length) conds.push(`app IN (${inList(apps)})`);
      if (origins?.length) conds.push(`origin IN (${inList(origins)})`);
      const a = await q(`SELECT SUM(bytes) b, SUM(n) n FROM r_volume_ts
                          ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''}`);
      const b = Number(a.rows?.[0]?.b), n = Number(a.rows?.[0]?.n);
      if (Number.isFinite(b) && Number.isFinite(n) && n > 0 && b > 0) avg = b / n;
    } catch {}
    window = Math.max(25, Math.min(500, Math.floor(TARGET / avg)));
    log?.('r-export', `job #${jobId}: avg row ${(avg / 1024).toFixed(0)}KB → window ${window} rows`);
  }

  await q(`UPDATE r_retirement SET status='writing', started_at=datetime('now'),
                  phase_detail='starting (window ' || ? || ' rows)' WHERE id=?`,
          [String(window), String(jobId)]);

  try {
    let cursor = Number(job.id_from) || 0;
    const hi = Number(job.id_to) || 0;
    while (cursor < hi) {
      // SEEK BY ROWS FOUND, NOT BY ID SPAN. Windowing `cursor + window` walks the id range in fixed
      // steps, so a selective filter (one app spread thinly across 476k ids) runs ~950 near-empty
      // queries to find 3.5k rows and looks completely stuck. Instead: ask for the next `window`
      // MATCHING rows wherever they are, and advance the cursor to the last id actually returned.
      // The index does the skipping; empty stretches cost nothing.
      const res = await q(`SELECT * FROM r WHERE ${filter} ORDER BY id LIMIT ${window}`,
                          [String(cursor), String(hi)]);
      const rows = res.rows || [];
      if (!rows.length) break;                       // no more matches — done
      const next = Number(rows[rows.length - 1].id); // advance past what we just took
      for (const row of rows) {
        const line = new TextEncoder().encode(JSON.stringify(row) + '\n');
        raw.push(line); rawBytes += line.length;
        written++;
      }
      if (rawBytes >= chunkRaw) await flush();
      cursor = next;
      // Progress in the ledger — the UI polls this, so a long export is never a blank screen.
      // COUNT WINDOWS, not `written % N`: `written` advances by whole windows, so a modulo band can
      // be stepped straight over and the counter then NEVER updates. That is exactly what happened —
      // rows_written sat at 0 through a multi-GB export and I had to infer progress from `du`.
      windowsDone++;
      // HEARTBEAT EVERY WINDOW. The offscreen watchdog resets the worker if a message goes ~45s
      // without a peep, and a long export cannot answer in that time — it was being torn down
      // mid-run, leaving the ledger on 'pending' with no error ('watchdog: worker response lost').
      // snap:progress is the heartbeat the watchdog already understands (snap:ingest does exactly
      // this every ~20k rows), so emit one per window and the export survives for as long as it
      // genuinely needs.
      try {
        self.postMessage({ type: 'snap:progress', op: 'r-export', jobId,
                           phase: 'writing', written, bytes: outBytes });
      } catch {}
      // Update on the FIRST window too, not only every 20th — a job smaller than the interval
      // otherwise finishes with rows_written still 0 and the ledger says 'writing' forever, which
      // is exactly what made a WORKING 26.8MB export look like a hung job.
      if (windowsDone === 1 || windowsDone % 20 === 0) {
        // ? in TEXT ORDER — each ? consumes the next param (this worker binds by position, not $N).
        await q(`UPDATE r_retirement SET rows_written=?, export_bytes=?,
                        phase_detail='writing ' || ? || ' rows, id ' || ? || '/' || ? WHERE id=?`,
                [String(written), String(outBytes), String(written), String(cursor), String(hi), String(jobId)]);
      }
      await new Promise(r => setTimeout(r, 0));   // yield between windows so capture interleaves
    }
    await flush();
    if (streaming) {
      await q(`UPDATE r_retirement SET status='done', rows_written=?, rows_verified=?,
                      export_bytes=?, export_path='(streamed to download)', finished_at=datetime('now'),
                      phase_detail='streamed ' || ? || ' rows to download — no rows deleted' WHERE id=?`,
              [String(written), String(written), String(outBytes), String(written), String(jobId)]);
      log?.('r-export', `job #${jobId}: streamed ${written} rows (${(outBytes / 1e6).toFixed(1)}MB) to download`);
      return { ok: true, rows: written, verified: written, bytes: outBytes, streamed: true };
    }
    await w.close();

    const f = await fh.getFile();
    await q(`UPDATE r_retirement SET status='verifying', rows_written=?, export_bytes=?,
                    export_path=?, phase_detail='verifying' WHERE id=?`,
            [String(written), String(f.size), name, String(jobId)]);

    // VERIFY BY READING THE FILE BACK — an export that cannot be read back is not a backup, and in
    // retire mode this is the ONLY thing standing between the data and a DELETE.
    //
    // STREAMED, CHUNK BY CHUNK. The obvious `await f.arrayBuffer()` then decompress would pull the
    // ENTIRE export into memory — on a ~100 GB backup that is instant death, and it would undo the
    // whole point of streaming the write. Each written chunk is an independent zstd frame (we called
    // zstdCompress per chunk), so they are read back and decompressed one at a time and only the
    // line count is kept.
    let verified = 0;
    {
      // DECODE FRAME-BY-FRAME VIA decompressFrames() (2026-09-05). The write side calls zstdCompress()
      // per flushed chunk, so the file is a CONCATENATION of independent zstd frames. The previous
      // verify accumulated 8 MB reads and retried zstdDecompress on an EVER-GROWING buffer on every
      // decode throw — for a multi-frame ~900 MB file that is O(n²) and never completes (observed: stuck
      // in 'verifying', rows_verified=0, for minutes; capture stayed alive because the JS loop holds no
      // DB lock). decompressFrames() (defined above) splits on the frame magic and decompresses each
      // frame ONCE, bounding peak memory to a single frame's plaintext — the same helper the JSONL
      // restore path uses. We only need the line (row) count, so count 0x0A across the frames.
      const all = new Uint8Array(await f.arrayBuffer());
      for (const plain of decompressFrames(all)) {
        for (let i = 0; i < plain.length; i++) if (plain[i] === 0x0A) verified++;
      }
    }
    if (verified !== written) {
      throw new Error(`verify FAILED: wrote ${written} rows, read back ${verified}`);
    }

    // BACKUP STOPS HERE. Only mode='retire' proceeds, and ONLY because verification just passed —
    // that check is the single thing standing between this data and an irreversible DELETE.
    if (job.mode !== 'retire') {
      await q(`UPDATE r_retirement SET status='done', rows_verified=?, finished_at=datetime('now'),
                      phase_detail='backup complete — no rows deleted' WHERE id=?`,
              [String(verified), String(jobId)]);
      log?.('r-export', `job #${jobId}: ${written} rows → ${name} (${(f.size / 1e6).toFixed(1)}MB), verified, NOT deleted`);
      return { ok: true, rows: written, verified, bytes: f.size, path: name, deleted: 0 };
    }

    // ---- DELETE (retire mode only) ----
    // Bounded batches with the lock released between them, so capture keeps running. The predicate is
    // the SAME filter the export used, over the SAME pinned id bounds, so nothing can be deleted that
    // was not just written and read back.
    await q(`UPDATE r_retirement SET status='deleting', rows_verified=?,
                    phase_detail='deleting (export verified: ' || ? || ' rows)' WHERE id=?`,
            [String(verified), String(verified), String(jobId)]);
    let deleted = 0;
    const DEL_BATCH = 2000;
    for (;;) {
      const res = await q(
        `DELETE FROM r WHERE id IN (SELECT id FROM r WHERE ${filter} ORDER BY id LIMIT ${DEL_BATCH})`,
        [String(job.id_from), String(job.id_to)]);
      const n = Number(res.affectedRows ?? 0);
      if (!n) break;
      deleted += n;
      await q(`UPDATE r_retirement SET rows_deleted=?, phase_detail='deleted ' || ? || '/' || ? WHERE id=?`,
              [String(deleted), String(deleted), String(written), String(jobId)]);
      await new Promise(r => setTimeout(r, 0));
    }
    await q(`UPDATE r_retirement SET status='done', rows_deleted=?, finished_at=datetime('now'),
                    phase_detail='retired — ' || ? || ' rows exported, verified and deleted' WHERE id=?`,
            [String(deleted), String(deleted), String(jobId)]);
    log?.('r-export', `job #${jobId}: RETIRED ${deleted} rows (export ${name}, ${verified} verified)`, 'warn');
    return { ok: true, rows: written, verified, bytes: f.size, path: name, deleted };
  } catch (e) {
    try { if (w) await w.close(); } catch {}
    await q(`UPDATE r_retirement SET status='error', error=?, finished_at=datetime('now') WHERE id=?`,
            [String(e?.message || e), String(jobId)]);
    throw e;
  }
}

// ---- r IMPORT (restore from a backup produced by rExportRun) ----
// A BACKUP YOU CANNOT RESTORE IS NOT A BACKUP. This reads the streamed zstd JSONL back and re-inserts
// rows, and it is what makes the export trustworthy enough to ever justify a delete.
//
// STREAMED, like the export: read a slice → decompress that frame → split lines → insert a bounded
// batch → drop it. Never holds the file.
//
// IDENTITY ON RE-IMPORT is the whole subtlety. Rows carry the id they had on their ORIGIN install,
// but that id means nothing here — every peer's `r` starts at 1, and 34 tables/views join on r.id as
// req_id, so reusing a foreign id would silently corrupt those joins. So:
//   * importing OUR OWN backup (origin='local'): keep the original id, so existing joins still
//     resolve. ON CONFLICT DO NOTHING makes re-import idempotent.
//   * importing a PEER's rows: let the local id autoincrement and preserve true identity in
//     (origin, src_id), which r_origin_src_uidx enforces.
export async function rImportRun(db, fileName, log, { batch = 200, asOrigin = null } = {}, acquireLock) {
  const lock = typeof acquireLock === 'function' ? acquireLock : null;
  const q = async (sql, params = []) => {
    const rel = lock ? await lock() : null;
    try { return await db.query(sql, params); } finally { if (rel) rel(); }
  };

  const dir = await getSnapDir();
  const fh = await dir.getFileHandle(fileName, { create: false });
  const f = await fh.getFile();

  // Columns that actually exist locally — an older/newer backup must not break the insert.
  const colsRes = await q(`PRAGMA table_info(r)`);
  const localCols = new Set((colsRes.rows || []).map(c => c.name));

  let inserted = 0, skipped = 0, lines = 0, failed = 0;   // failed = rows the DB itself rejected
  const pending = [];

  const flush = async () => {
    if (!pending.length) return;
    // Build column list from the FIRST row of this batch, intersected with what exists locally.
    const cols = Object.keys(pending[0]).filter(c => localCols.has(c));
    const keepId = !asOrigin;             // own backup keeps ids; peer import lets them autoincrement
    const useCols = keepId ? cols : cols.filter(c => c !== 'id');
    const ph = '(' + useCols.map(() => '?').join(',') + ')';
    const params = [];
    const values = [];
    for (const row of pending) {
      values.push(ph);
      for (const c of useCols) {
        let v = row[c];
        if (c === 'origin' && asOrigin) v = asOrigin;
        if (c === 'src_id' && asOrigin) v = row.id ?? row.src_id ?? null;
        params.push(v ?? null);
      }
    }
    // DO NOTHING, never REPLACE: a restore must not overwrite rows that already exist locally.
    // ONE BAD BATCH MUST NOT ABORT A MULTI-HOUR RESTORE. A single unexpected value (a column type
    // that changed, a row from a newer schema, a too-long field) would otherwise throw and lose all
    // remaining work with no record of how far it got. So a failed batch is RETRIED ROW BY ROW: the
    // good rows still land, the genuinely bad ones are counted and skipped, and the import carries
    // on. Same principle as the snapshot ingest's per-table isolation — degrade, never abort.
    try {
      await q(`INSERT INTO r (${useCols.map(c => `"${c}"`).join(',')}) VALUES ${values.join(',')}
               ON CONFLICT DO NOTHING`, params);
      inserted += pending.length;
    } catch (batchErr) {
      let ok = 0;
      for (const row of pending) {
        try {
          const one = useCols.map(c => {
            let v = row[c];
            if (c === 'origin' && asOrigin) v = asOrigin;
            if (c === 'src_id' && asOrigin) v = row.id ?? row.src_id ?? null;
            return v ?? null;
          });
          await q(`INSERT INTO r (${useCols.map(c => `"${c}"`).join(',')})
                   VALUES (${useCols.map(() => '?').join(',')}) ON CONFLICT DO NOTHING`, one);
          ok++;
        } catch (rowErr) {
          failed++;
          if (failed <= 5) log?.('r-import', `row skipped: ${String(rowErr?.message || rowErr).slice(0, 120)}`, 'warn');
        }
      }
      inserted += ok;
      log?.('r-import', `batch failed (${batchErr?.message?.slice(0, 80)}) — recovered ${ok}/${pending.length} row-by-row`, 'warn');
    }
    pending.length = 0;
  };

  const CHUNK_READ = 8 * 1024 * 1024;
  let off = 0, tail = '';
  const dec = new TextDecoder();
  // FRAMES BY PARSING (2026-10-21): the old loop retried the decoder on a growing buffer until it stopped throwing,
  // which only worked with zstdify. StreamDecoder (libzstd per frame, raw-only giant frames streamed) feeds the text
  // decoder in stream mode, so a chunk boundary inside a multi-byte character is safe.
  const decoded = [];
  const zs = new StreamDecoder((u8) => decoded.push(u8), { decompress: zDecompress });
  const parseText = async (text) => {
    const parts = (tail + text).split('\n');
    tail = parts.pop() ?? '';              // last element may be a partial line
    for (const line of parts) {
      if (!line.trim()) continue;
      lines++;
      try { pending.push(JSON.parse(line)); }
      catch { skipped++; continue; }
      if (pending.length >= batch) await flush();
    }
  };

  while (off < f.size) {
    const slice = new Uint8Array(await f.slice(off, Math.min(off + CHUNK_READ, f.size)).arrayBuffer());
    off += slice.length;
    zs.push(slice);
    for (const u8 of decoded.splice(0)) await parseText(dec.decode(u8, { stream: true }));
    await new Promise(r => setTimeout(r, 0));   // yield so capture interleaves
  }
  // A TRUNCATED FILE (killed export, full disk, power cut) ends inside a frame: report what was recovered — a partial
  // restore is a result, not a failure.
  try { zs.end(); } catch (e) { log?.('r-import', `truncated/corrupt tail after ${lines} line(s) (${e.message}) — ${inserted} rows recovered so far`, 'warn'); }
  await parseText(dec.decode());
  if (tail.trim()) { lines++; try { pending.push(JSON.parse(tail)); } catch { skipped++; } }
  await flush();

  log?.('r-import', `${fileName}: ${lines} line(s), ${inserted} inserted, ${skipped} unparseable, ${failed} rejected`);
  return { ok: true, lines, inserted, skipped, failed };
}
