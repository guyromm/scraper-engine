// Virtual torrent creation and chunk store for snapshot data.
//
// Creates WebTorrent-compatible torrents from DB query results without
// writing persistent dump files to OPFS. The seeder streams data from the DB,
// computes torrent metadata (piece hashes), then serves pieces on demand.
//
// Flow:
// 1. Stream DB → JSONL → zstd → accumulate in memory
// 2. createTorrent(buffer) → torrent metadata (infohash, piece hashes)
// 3. Seed using MemoryChunkStore (holds buffer in JS heap, not OPFS)
// 4. When seeding stops, buffer is freed
//
// Determinism guarantee: same table contents → same SELECT order → same JSONL
// → same zstd frames (zstdify WASM is deterministic) → same piece hashes
// → same infohash.
//
// The `queryFn` parameter is injected by the caller so this module works in
// both the dashboard (query via chrome.runtime) and offscreen (direct worker).

import createTorrent from 'create-torrent';
import { compressFrame } from './zstd-write.js';
import { zstdReady } from './zstd-codec.js';
import { ZSTD_FRAME_RAW } from './zstd-frames.js';
// Level 3, each frame read back; a frame zstdify cannot decode is written raw instead (see zstd-write.js).
const zstdCompress = (buf) => compressFrame(buf, {
  onFallback: (err, n) => console.warn(`[seed] zstd level-3 frame failed its read-back (${err}); wrote ${n} bytes raw`) });

const enc = new TextEncoder();

// Valid snapshot tables are populated from app manifests at runtime (setSnapshotTables),
// NOT hardcoded — this shared module carries no app's table list. Empty by default; the
// worker/offscreen fills it from the enabled apps' manifests. Each entry carries the table's
// DECLARED identity ({ keyCols, observedAt }) so the seed-dump SQL is key-agnostic (no
// hardcoded token/seen_at) — a new app seeds correctly from its manifest with no engine edit.
const SNAPSHOT_TABLES = {};
// Accepts either an array of names (legacy — key defaults to yad2's token/seen_at) OR an array
// of { name, keyCols, observedAt } from the worker's snap:tables. Backward-compatible.
export function setSnapshotTables(entries) {
  for (const k of Object.keys(SNAPSHOT_TABLES)) delete SNAPSHOT_TABLES[k];
  for (const e of (entries || [])) {
    if (typeof e === 'string') SNAPSHOT_TABLES[e] = { keyCols: ['token'], observedAt: 'seen_at' };
    else if (e?.name) SNAPSHOT_TABLES[e.name] = { keyCols: e.keyCols?.length ? e.keyCols : ['token'], observedAt: e.observedAt || 'seen_at', rule2: e.rule2 === true };
  }
}
// Identity for a seed table — the ONE place the dump asks "what keys this table?".
function vtKeyMeta(table) {
  const m = SNAPSHOT_TABLES[table];
  return (m && m.keyCols) ? { keyCols: m.keyCols, observedAt: m.observedAt } : { keyCols: ['token'], observedAt: 'seen_at' };
}
const _vq = (c) => `"${c}"`;
const _vcolList = (cols) => cols.map(_vq).join(', ');

// RE-DERIVED ROWS IN THE ids FLAVOR (board #20/4/2 part 3, 2026-11-14, option (A) agreed with agent-b in #2518).
// A re-derive rewrites a row in place: key, observedAt and rowid stay, so an ids row (key + observedAt) looked the
// same before and after and no peer ever pulled the improved values. An ids row now also carries rederived_at
// WHEN IT IS SET; snapshotAnalyze counts a key the peer already holds as 'revised' when ours is newer, and the normal
// data pull + the ancestry upsert bring it over. The field is OMITTED when NULL, so a never-re-derived row's ids line is
// byte-identical to before: only frames holding a re-derived row change, and older peers just see one extra field.
const RD_COL = 'rederived_at';
async function _hasRederivedCol(queryFn, table) {
  try {
    const r = await queryFn(`SELECT 1 AS x FROM pragma_table_info($1) WHERE name = $2`, [table, RD_COL]);
    return !!(r.rows && r.rows.length);
  } catch { return false; }
}
const _idsCols = (keyCols, observedAt, rd) => `${_vcolList(keyCols)}, ${_vq(observedAt)}${rd ? `, ${_vq(RD_COL)}` : ''}`;
// An ids row drops rederived_at when it is NULL (see above). Mutates and returns the row.
const _idsTrim = (row) => { if (row[RD_COL] == null) delete row[RD_COL]; return row; };

const DUMP_BATCH = 5000;                       // max rows per seed batch
const SEED_BATCH_BYTES = 2 * 1024 * 1024;      // target row-JSON bytes per batch (paced seed stream)
const SEED_FIRST_DATA_BATCH = 5;                // first data batch, before any row size is known
const SEED_BATCH_PAUSE_MS = 50;                // pause between batches so capture interleaves
const FRAME_RAW_LIMIT = ZSTD_FRAME_RAW;   // 4 MB raw per zstd frame (was 32 MB of raw blocks, see zstd-frames.js)

// WebTorrent trackers. A seeder and a downloader only meet if they share at least ONE working
// tracker, so this list must be the same on every instance. The announce list is NOT part of the
// info-hash: changing it keeps existing seeds' identity; they just announce on the new trackers.
// 2026-09-29: the previous two (wss://tracker.btorrent.xyz — no response; wss://tracker.files.fm:7073
// — 403 on WebSocket upgrade, direct and via proxy) had both been dead since ~07-12, so NO snapshot
// data moved between peers for 2.5 months (downloads ended "no peers found (tracker)" while CODE sync
// over Trystero/Nostr kept working, so it looked healthy). Verified 101 Switching Protocols direct + via proxy:
const WT_TRACKERS = [
  ['wss://tracker.openwebtorrent.com'],
  ['wss://tracker.webtorrent.dev'],
];

// ---- Helpers ----

function concatBuffers(chunks, totalBytes) {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

// ---- SQL builders ----

/**
 * @param {string} table
 * @param {object} [timeRange] — { from?, to? }
 * @param {Array|null} lastKey — keyset cursor: the last row's [..keyCol values.., observedAt value] (null = first batch)
 * @param {number} limit
 * @param {object} [opts] — { importedAtCutoff?, maxRowid?, flavor? }
 */
// NULL-safe keyset legs — see keyEqLeg/keyGtLeg in snapshot-transfer.js (2026-10-16): a NULL key value made
// `col > NULL` match nothing, so seeds of ig_post_likers / yad2_realestate_results stopped after batch one.
function _keyEq(col, v, params) {
  if (v === null || v === undefined) return `${col} IS NULL`;
  params.push(v); return `${col} = $${params.length}`;
}
function _keyGt(col, v, params) {
  if (v === null || v === undefined) return `${col} IS NOT NULL`;
  params.push(v); return `${col} > $${params.length}`;
}

function buildBatchSql(table, timeRange, lastKey, limit, opts = {}) {
  const { keyCols, observedAt } = vtKeyMeta(table);
  const params = [];
  const whereParts = [];

  // Row cutoff (p2p_seeds.max_rowid): rowid is in every index entry, so this keeps the ids flavor a
  // COVERING index read. The imported_at fallback below needs the table row for every streamed row
  // (5000 random lookups per ids batch, ~6s holding the single connection) — used only when no rowid
  // cutoff is known.
  if (opts.maxRowid != null) {
    params.push(opts.maxRowid);
    whereParts.push(`rowid <= $${params.length}`);
  } else if (opts.importedAtCutoff) {
    // imported_at cutoff: exclude rows imported after the seed's creation.
    // NULL imported_at = pre-migration row, always included.
    params.push(opts.importedAtCutoff);
    whereParts.push(`(imported_at IS NULL OR imported_at <= $${params.length})`);
  }

  if (timeRange?.from) {
    params.push(timeRange.from);
    whereParts.push(`${_vq(observedAt)} >= $${params.length}`);
  }
  if (timeRange?.to) {
    params.push(timeRange.to);
    whereParts.push(`${_vq(observedAt)} <= $${params.length}`);
  }
  // Keyset paginate by (keyCols…, observedAt DESC) to MATCH the (key…, observedAt DESC)
  // btree index every snapshot table has. The previous ORDER BY (observedAt, key) matched no
  // index, so each 5000-row seed batch full-sorted the whole table (~950k rows → multi-second
  // per batch, starving everything). Tables are append-only and (key…, observedAt) is UNIQUE,
  // so this is a stable total order. Cursor = last row's [..keyVals.., observedAt]. The
  // condition is the lexicographic keyCols-ASC OR-chain plus a same-key observedAt<cursor leg.
  if (lastKey !== null) {
    const ors = [];
    for (let i = 0; i < keyCols.length; i++) {
      const eqs = [];
      for (let j = 0; j < i; j++) eqs.push(_keyEq(_vq(keyCols[j]), lastKey[j], params));
      eqs.push(_keyGt(_vq(keyCols[i]), lastKey[i], params));
      ors.push('(' + eqs.join(' AND ') + ')');
    }
    // final leg: all key cols equal, observedAt strictly less (DESC continuation)
    const eqAll = keyCols.map((c, j) => _keyEq(_vq(c), lastKey[j], params));
    params.push(lastKey[keyCols.length]);   // the observedAt cursor value
    ors.push('(' + eqAll.concat(`${_vq(observedAt)} < $${params.length}`).join(' AND ') + ')');
    whereParts.push('(' + ors.join(' OR ') + ')');
  }

  const where = whereParts.length > 0 ? 'WHERE ' + whereParts.join(' AND ') : '';
  const orderBy = `${_vcolList(keyCols)}, ${_vq(observedAt)} DESC`;
  const selectCols = opts.flavor === 'ids' ? _idsCols(keyCols, observedAt, opts._rd) : '*';
  const sql = `SELECT ${selectCols} FROM "${table}" ${where} ORDER BY ${orderBy} LIMIT ${limit}`;
  return { sql, params, keyCols, observedAt };
}

// ---- Streaming generator ----

/**
 * Stream a snapshot table as JSONL → multi-frame zstd compressed bytes.
 * Yields Uint8Array chunks of zstd-compressed data.
 *
 * @param {function} queryFn — (sql, params) → { rows }
 * @param {string} table — snapshot table name
 * @param {object} [timeRange] — { from?, to? } ISO timestamps
 * @param {function} [onProgress] — (rowsProcessed) callback
 * @param {object} [opts] — { importedAtCutoff?, maxRowid?, minRowid?, flavor? }  (minRowid: inclusive lower rowid of
 *   a RANGE seed, docs/P2P-RANGE-SEEDS.md — only with maxRowid)
 * @returns {AsyncGenerator<Uint8Array>}
 */
async function* streamTableAsZstdJsonl(queryFn, table, timeRange, onProgress, opts = {}) {
  // Keyset cursor is the last row's [..keyCol values.., observedAt value] — key-agnostic.
  let lastKey = null;
  let rawChunks = [];
  let rawBytes = 0;
  let totalRows = 0;
  const rowType = opts.flavor === 'ids' ? 'id' : 'record';
  if (opts.flavor === 'ids') opts = { ...opts, _rd: await _hasRederivedCol(queryFn, table) };
  // PACED SEED STREAM (2026-10-08) — same scheme as the paced backup dump (snapshot-transfer.js PACED
  // DUMP). A fixed 5000-row batch is fine for narrow yad2 rows but on wide IG rows (ig_profile_posts,
  // 1.48M rows) each `SELECT *` batch held the single DB connection for 7-14 s, and the seeds the
  // import-column fix unblocked would have kept doing that for hours (FB collector db-timeouts,
  // "worker response lost" on the dashboard). Size each batch by the BYTES the previous one produced
  // (target SEED_BATCH_BYTES) and pause briefly between batches so capture interleaves. Nothing is
  // skipped — a big table just takes longer to seed.
  // THE FIRST DATA BATCH STARTS SMALL TOO (2026-11-20). It was a fixed 500 rows before any size was known, and fb_rgq rows
  // carry a whole group-feed response (~600-800 KB): its 500-row first batch was ~400 MB of rows, cloned out of the worker
  // and JSON-encoded here. dev-b's offscreen hit V8 OOM at 20:36:52Z cutting an 842-row fb_rgq delta while a 38 MB fb_rgq
  // download was being ingested (capture down ~6 min). It was cut to 50 rows then; see below for why that was still too many.
  // NO 50-ROW FLOOR (2026-12-04). The 50-row floor still overshot on the widest rows: fb_marketplace_listing_details
  // carries a ~3.8 MB detail response per row, so every batch was 50 rows = ~190 MB of rows, about 100x SEED_BATCH_BYTES.
  // Cloned out of the worker, JSON-escaped and encoded here, that put ~1.3 GB in the worker heap and ~1.1 GB in the
  // offscreen heap (heap-watch 09:32Z 12-04, spike profiles: W.onmessage + this generator). The first data batch is 5 rows and
  // the byte sizing may go down to 1 row; narrow tables grow back to DUMP_BATCH after the first batch.
  let batchSize = opts.flavor === 'ids' ? DUMP_BATCH : SEED_FIRST_DATA_BATCH;
  // STREAM PROFILE (2026-10-21, board #36/#499): where seed building spends its time, so on-demand serving can be
  // sized from measured numbers. Reported once at the end through opts.onStats (never throws).
  const st = { rows: 0, rawBytes: 0, zBytes: 0, batches: 0, queryMs: 0, encodeMs: 0, compressMs: 0, pauseMs: 0, t0: Date.now() };
  const _now = () => (globalThis.performance ? performance.now() : Date.now());
  // LEVEL PER SEED (2026-10-21, #36): zstdify level 3 runs ~1 MB/s in the browser (ig_search_posts.data: 87 MB in 91 s),
  // so a multi-GB table would hold the offscreen (which also runs WebRTC) for hours. opts.zstdLevel lets the builder
  // write big seeds raw (level 0) until a pinned libzstd/WASM encoder replaces zstdify's (agent-a, board #578).
  const zc = (buf) => { const a = _now(); const out = opts.zstdLevel === 0 ? compressFrame(buf, { level: 0 }) : zstdCompress(buf); st.compressMs += _now() - a; st.zBytes += out.byteLength; return out; };
  const report = () => { try { opts.onStats?.({ ...st, wallMs: Date.now() - st.t0 }); } catch {} };

  // ROWID PAGING FOR A FROZEN SEED (2026-10-16). Key-order keyset paging reads rows at random spots of the
  // table: ig_profile_posts data batches of ~1,000-1,400 rows took 9-11 s EACH, back to back, and starved the
  // single connection (PROBE-FAIL: DB unreachable >115 s). A seed is frozen at max_rowid, so page
  // `rowid > last AND rowid <= max_rowid ORDER BY rowid` — a sequential walk of the table b-tree. Row order
  // inside the seed file is irrelevant to analyze/ingest (they key on keyCols). __rid is stripped before encoding.
  if (opts.maxRowid != null && !timeRange?.from && !timeRange?.to) {
    const { keyCols, observedAt } = vtKeyMeta(table);
    const cols = opts.flavor === 'ids' ? _idsCols(keyCols, observedAt, opts._rd) : '*';
    // A RANGE seed starts at its own lower bound (same sequential rowid seek, no new index).
    let lastRid = opts.minRowid != null ? Number(opts.minRowid) - 1 : 0;
    // FRAME INDEX (board #36, docs/P2P-SEED-SERVING.md §2): each emitted frame is reported with the rowid span of the
    // rows inside it and the seed's pinned column list, so regenerateFrame() can rebuild exactly those bytes from the
    // DB later instead of a seed being kept as a file copy.
    let frameLo = null, pinnedCols = null;
    const emit = (buf) => { const out = zc(buf); try { opts.onFrame?.({ ridLo: frameLo, ridHi: lastRid, cols: pinnedCols, bytes: out }); } catch {} frameLo = null; return out; };
    // BYTE-BOUNDED DATA BATCHES (2026-12-06, board #7466). Sizing a batch from the PREVIOUS batch's average
    // still overshot when row sizes change inside a table: fb_rgq on a peer at 07:42Z 12-06 got a 414-row batch (2 MB / ~5 KB
    // of small rows) that then hit full group-feed rows (~600 KB each), ~250 MB, heap spike to 512 MB. So each data batch
    // is now CUT BY BYTES before it is read: one probe sums octet_length() of every column over the next rowids and
    // returns the last rowid whose running total starts under SEED_BATCH_BYTES (always at least one row). octet_length()
    // reads only the record header, never the value or its overflow pages (measured: 1.8 GB of 300 KB rows, 0.01 s vs
    // 1.7 s for length()), so the probe costs a b-tree walk over at most DUMP_BATCH rows.
    // ONLY ON TEXT AND BLOB VALUES (2026-12-06, board #7466). octet_length() of an INTEGER or REAL converts it to text, so
    // SQLite loads the value, and a number stored after a big overflowed column means walking that column's whole overflow
    // chain: on dev-b the probe over fb_marketplace_listing_details (~3.8 MB response per row, integer columns after it)
    // held the connection 11.0 s at 12:32Z and 9.6 s at 13:03Z. typeof() reads only the header too, so numbers count as
    // 8 bytes and NULLs as 0 (measured on 300 rows of 3.8 MB: 484 ms -> 1 ms, same byte total for the text).
    let lenExpr = null;
    if (opts.flavor !== 'ids') {
      try {
        const ti = await queryFn(`SELECT name FROM pragma_table_info($1)`, [table]);
        const names = (ti.rows || []).map((r) => r.name).filter(Boolean);
        if (names.length) lenExpr = names.map((n) => { const q = `"${String(n).replace(/"/g, '""')}"`;
          return `CASE WHEN typeof(${q}) IN ('text','blob') THEN octet_length(${q}) WHEN typeof(${q}) = 'null' THEN 0 ELSE 8 END`; }).join(' + ');
      } catch { lenExpr = null; }   // fall back to the previous-batch sizing below
    }
    while (true) {
      let _t = _now();
      let hiRid = opts.maxRowid, lim = batchSize;
      if (lenExpr) {
        const cut = await queryFn(
          `SELECT MAX(rid) AS hi FROM (SELECT rid, b, SUM(b) OVER (ORDER BY rid ROWS UNBOUNDED PRECEDING) AS cum
             FROM (SELECT rowid AS rid, ${lenExpr} AS b FROM "${table}" WHERE rowid > $1 AND rowid <= $2 ORDER BY rowid LIMIT ${DUMP_BATCH}))
           WHERE cum - b < ${SEED_BATCH_BYTES}`,
          [lastRid, opts.maxRowid]);
        const hi = _okRows(cut, 'batch cut')[0]?.hi;
        if (hi == null) { st.queryMs += _now() - _t; break; }
        hiRid = hi; lim = DUMP_BATCH;
      }
      const result = await queryFn(
        `SELECT rowid AS "__rid", ${cols} FROM "${table}" WHERE rowid > $1 AND rowid <= $2 ORDER BY rowid LIMIT ${lim}`,
        [lastRid, hiRid]);
      st.queryMs += _now() - _t; st.batches++;
      if (_okRows(result, 'rowid batch').length === 0) break;
      let batchBytes = 0;
      _t = _now();
      for (const row of result.rows) {
        lastRid = row.__rid; delete row.__rid;
        if (frameLo == null) frameLo = lastRid;
        if (!pinnedCols) pinnedCols = Object.keys(row);   // SELECT order at creation = the seed's pinned columns
        if (rowType === 'id') _idsTrim(row);              // after pinning: rederived_at stays a pinned column
        const line = enc.encode(JSON.stringify({ _table: table, _type: rowType, ...row }) + '\n');
        rawChunks.push(line); rawBytes += line.byteLength; batchBytes += line.byteLength;
        if (rawBytes >= FRAME_RAW_LIMIT) { st.encodeMs += _now() - _t; yield emit(concatBuffers(rawChunks, rawBytes)); rawChunks = []; rawBytes = 0; _t = _now(); }
      }
      st.encodeMs += _now() - _t;
      totalRows += result.rows.length; st.rows += result.rows.length; st.rawBytes += batchBytes;
      if (onProgress) onProgress(totalRows);
      const perRow = batchBytes / result.rows.length || 1;
      batchSize = Math.max(1, Math.min(DUMP_BATCH, Math.floor(SEED_BATCH_BYTES / perRow)));
      _t = _now(); await new Promise(r => setTimeout(r, SEED_BATCH_PAUSE_MS)); st.pauseMs += _now() - _t;
    }
    if (rawBytes > 0) yield emit(concatBuffers(rawChunks, rawBytes));
    report();
    return;
  }

  while (true) {
    const { sql, params, keyCols, observedAt } = buildBatchSql(table, timeRange, lastKey, batchSize, opts);
    const result = await queryFn(sql, params);
    if (_okRows(result, 'key batch').length === 0) break;
    let batchBytes = 0;

    for (const row of result.rows) {
      const line = enc.encode(
        JSON.stringify({ _table: table, _type: rowType, ...(rowType === 'id' ? _idsTrim({ ...row }) : row) }) + '\n'
      );
      rawChunks.push(line);
      rawBytes += line.byteLength;
      batchBytes += line.byteLength;

      if (rawBytes >= FRAME_RAW_LIMIT) {
        yield zstdCompress(concatBuffers(rawChunks, rawBytes));
        rawChunks = [];
        rawBytes = 0;
      }
    }

    const lastRow = result.rows[result.rows.length - 1];
    lastKey = [...keyCols.map((c) => lastRow[c]), lastRow[observedAt]];
    totalRows += result.rows.length;

    if (onProgress) onProgress(totalRows);

    // Next batch: aim for SEED_BATCH_BYTES of row JSON (clamped), then a short pause so the queued
    // capture/collector queries get the connection between batches.
    const perRow = batchBytes / result.rows.length || 1;
    batchSize = Math.max(1, Math.min(DUMP_BATCH, Math.floor(SEED_BATCH_BYTES / perRow)));
    await new Promise(r => setTimeout(r, SEED_BATCH_PAUSE_MS));
  }

  // Flush remaining
  if (rawBytes > 0) {
    yield zstdCompress(concatBuffers(rawChunks, rawBytes));
  }
}

// A FAILED QUERY IS NOT THE END OF THE TABLE (2026-12-09, #393/3). The offscreen's watchdog answers a lost worker reply
// with a RESOLVED { error: 'watchdog: worker response lost' } (no rows), and a worker SQL error comes back the same way.
// The stream loops read "no rows" as "range exhausted", so a reply lost mid-build (a restart closing the DB, a wedge)
// ended the seed early as if complete: gma6 served short data files that peers ingested as whole ranges (yad2 real
// estate #17349: ~6,200 of 58,208 rows; cars #15211, hulyo #16114 and others, 10-19..12-03). Every stream query now
// throws on an error reply, so the build fails, its .part file is aborted and the seed is cut again later.
function _okRows(result, what) {
  if (!result || result.error || !Array.isArray(result.rows)) {
    throw new Error(`seed stream ${what}: ${result?.error || 'no rows array in the reply'}`);
  }
  return result.rows;
}

// ---- On-demand frame regeneration (board #36, docs/P2P-SEED-SERVING.md §3) ----

/**
 * Rebuild ONE frame of a rowid-paged seed from the DB: the rows rowid in [ridLo, ridHi], the pinned columns in their
 * creation order, encoded and compressed exactly as streamTableAsZstdJsonl did. The caller checks the result against
 * the frame's recorded SHA-1; a mismatch (a row changed or vanished, a codec change) means the seed must be retired,
 * never served approximately.
 */
export async function regenerateFrame(queryFn, table, { ridLo, ridHi, cols, flavor }) {
  await zstdReady();
  const rowType = flavor === 'ids' ? 'id' : 'record';
  const result = await queryFn(
    `SELECT ${cols.map(_vq).join(', ')} FROM "${table}" WHERE rowid >= $1 AND rowid <= $2 ORDER BY rowid`, [ridLo, ridHi]);
  const parts = []; let n = 0;
  for (const row of _okRows(result, 'frame regen')) {
    const o = {}; for (const c of cols) o[c] = row[c];   // the pinned key order, whatever order the driver returns
    if (rowType === 'id') _idsTrim(o);                    // exactly as the stream wrote it (NULL rederived_at omitted)
    const line = enc.encode(JSON.stringify({ _table: table, _type: rowType, ...o }) + '\n');
    parts.push(line); n += line.byteLength;
  }
  return zstdCompress(concatBuffers(parts, n));
}

export async function sha1Hex(bytes) {
  const d = await crypto.subtle.digest('SHA-1', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- In-memory chunk store (abstract-chunk-store interface) ----

/**
 * Chunk store backed by an in-memory Uint8Array buffer.
 * Used as `preloadedStore` when seeding — WebTorrent reads pieces from it
 * without touching disk or OPFS.
 */
class MemoryBufferStore {
  constructor(chunkLength, opts = {}) {
    this.chunkLength = chunkLength;
    this.buffer = opts.buffer; // Uint8Array — the full file data
    this.closed = false;
    this.length = opts.length ?? opts.buffer?.byteLength ?? 0;
  }

  get(index, opts, callback) {
    if (typeof opts === 'function') { callback = opts; opts = {}; }
    if (this.closed) {
      console.warn(`[MemStore] get(${index}): store is closed`);
      return queueMicrotask(() => callback(new Error('store is closed')));
    }
    if (!this.buffer) {
      console.warn(`[MemStore] get(${index}): buffer is null`);
      return queueMicrotask(() => callback(new Error('store buffer is null')));
    }

    const offset = opts?.offset || 0;
    const length = opts?.length || this.chunkLength;
    const start = index * this.chunkLength + offset;
    const end = Math.min(start + length, this.buffer.byteLength);

    if (start >= this.buffer.byteLength) {
      console.warn(`[MemStore] get(${index}): out of range start=${start} bufLen=${this.buffer.byteLength}`);
      return queueMicrotask(() => callback(new Error(`chunk ${index} out of range (start=${start}, bufLen=${this.buffer.byteLength})`)));
    }

    // Return a copy as Uint8Array — avoids Buffer polyfill issues in browser
    // and ensures bittorrent-protocol gets a proper buffer it can send on the wire.
    const chunk = this.buffer.slice(start, end);
    queueMicrotask(() => callback(null, chunk));
  }

  put(index, buffer, callback) {
    // No-op — data is already in the buffer
    queueMicrotask(() => callback(null));
  }

  close(callback) {
    this.closed = true;
    this.buffer = null;
    queueMicrotask(() => callback(null));
  }

  destroy(callback) {
    this.closed = true;
    this.buffer = null;
    queueMicrotask(() => callback(null));
  }
}

// ---- Public API ----

/**
 * Create a torrent from a snapshot table by streaming SQLite data.
 *
 * Returns { torrentBuf, dataBuffer, totalBytes } where:
 * - torrentBuf: Uint8Array of .torrent file (metadata)
 * - dataBuffer: Uint8Array of the full zstd-compressed JSONL data
 * - totalBytes: total size of the data
 *
 * @param {function} queryFn — (sql, params) → { rows }
 * @param {string} table — snapshot table name
 * @param {object} [timeRange] — { from?, to? }
 * @param {function} [onProgress] — (rowsProcessed) callback
 * @param {object} [opts] — { importedAtCutoff?, maxRowid?, flavor? }
 */
export async function createVirtualTorrent(queryFn, table, timeRange, onProgress, opts = {}) {
  await zstdReady();   // libzstd WASM for the frames (compressFrame writes raw if it is not ready)
  // Gate only if a table set has been registered (setSnapshotTables). Empty = permissive:
  // the caller (manifest-aware) is responsible for passing a valid table.
  if (Object.keys(SNAPSHOT_TABLES).length && !SNAPSHOT_TABLES[table]) {
    throw new Error(`unknown snapshot table: ${table}`);
  }

  const flavor = opts.flavor || 'data';
  const suffix = flavor === 'ids' ? 'ids' : 'data';

  // FILE-BACKED SEED (2026-10-16). Accumulating the whole seed in ONE in-memory buffer — and keeping it for
  // as long as the seed is served — put every seed's full bytes in the offscreen renderer at once. Once the
  // NULL-key fix made yad2_realestate_results/recs full-size (multi-GB each), the offscreen document
  // crashed (DB down, capture dead ~15 min, 2026-10-16 12:17). With opts.writable/getFile the stream goes
  // straight to an OPFS file, the torrent is hashed FROM that File, and pieces are served by slicing it.
  // REUSE A COMPLETE CACHE FILE (2026-10-19). opts.existingFile = a seed-cache .zst whose .torrent marker is missing
  // (Chrome restarted between the stream's close() and the marker write). OPFS createWritable only replaces the
  // target on close(), so an existing .zst is always a COMPLETE stream: hash it instead of re-exporting the table
  // (dev-b: a 39 GB recommendations seed was re-streamed from the DB into a 2nd copy for exactly this reason).
  if (opts.existingFile) {
    const file = opts.existingFile;
    if (!file.size) throw new Error(`table ${table}: cached seed file is empty`);
    const name = `${table}.${suffix}.jsonl.zst`;
    const torrentBuf = await new Promise((resolve, reject) => {
      createTorrent(file, { name, announceList: WT_TRACKERS, createdBy: 'yad2-intercept-p2p' },
        (err, buf) => (err ? reject(err) : resolve(buf)));
    });
    return { torrentBuf, file, totalBytes: file.size };
  }
  if (opts.writable && opts.getFile) {
    let total = 0, rows = 0;   // rows: exact streamed row count, returned so the seed row records it
    const prog = (n) => { rows = n; if (onProgress) onProgress(n); };
    for await (const chunk of streamTableAsZstdJsonl(queryFn, table, timeRange, prog, opts)) {
      await opts.writable.write(chunk);
      total += chunk.byteLength;
    }
    await opts.writable.close();
    if (total === 0) throw new Error(`table ${table} has no data to seed`);
    const file = await opts.getFile();
    const name = `${table}.${suffix}.jsonl.zst`;
    const torrentBuf = await new Promise((resolve, reject) => {
      createTorrent(file, { name, announceList: WT_TRACKERS, createdBy: 'yad2-intercept-p2p' },
        (err, buf) => (err ? reject(err) : resolve(buf)));
    });
    return { torrentBuf, file, totalBytes: total, rows };
  }

  // Pass 1: Stream data, accumulate full buffer
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of streamTableAsZstdJsonl(queryFn, table, timeRange, onProgress, opts)) {
    chunks.push(chunk);
    totalBytes += chunk.byteLength;
  }

  if (totalBytes === 0) {
    throw new Error(`table ${table} has no data to seed`);
  }

  const dataBuffer = concatBuffers(chunks, totalBytes);
  dataBuffer.name = `${table}.${suffix}.jsonl.zst`;

  // Create torrent metadata (hashes all pieces)
  const torrentBuf = await new Promise((resolve, reject) => {
    createTorrent(dataBuffer, {
      name: dataBuffer.name,
      announceList: WT_TRACKERS,
      createdBy: 'yad2-intercept-p2p',
    }, (err, buf) => {
      if (err) reject(err);
      else resolve(buf);
    });
  });

  return { torrentBuf, dataBuffer, totalBytes };
}

/**
 * Create a preloaded chunk store from a data buffer.
 * Used with WebTorrent's `preloadedStore` option when seeding.
 *
 * @param {number} chunkLength — piece length (from torrent metadata)
 * @param {Uint8Array} buffer — the full file data
 */
export function createPreloadedStore(chunkLength, buffer) {
  return new MemoryBufferStore(chunkLength, { buffer });
}

/** Chunk store over a File (OPFS seed cache): each piece is read by slicing the file on demand, so a
 *  multi-GB seed never sits in memory. Same abstract-chunk-store interface as MemoryBufferStore. */
class FileSliceStore {
  constructor(chunkLength, file) { this.chunkLength = chunkLength; this.file = file; this.length = file.size; this.closed = false; }
  get(index, opts, callback) {
    if (typeof opts === 'function') { callback = opts; opts = {}; }
    if (this.closed || !this.file) return queueMicrotask(() => callback(new Error('store is closed')));
    const start = index * this.chunkLength + (opts?.offset || 0);
    const end = Math.min(start + (opts?.length || this.chunkLength), this.file.size);
    if (start >= this.file.size) return queueMicrotask(() => callback(new Error(`chunk ${index} out of range`)));
    this.file.slice(start, end).arrayBuffer().then((ab) => callback(null, new Uint8Array(ab)), (err) => callback(err));
  }
  put(index, buffer, callback) { queueMicrotask(() => callback(null)); }
  close(callback) { this.closed = true; this.file = null; queueMicrotask(() => callback(null)); }
  destroy(callback) { this.closed = true; this.file = null; queueMicrotask(() => callback(null)); }
}
export function createFileStore(chunkLength, file) {
  return new FileSliceStore(chunkLength, file);
}

export { SNAPSHOT_TABLES, WT_TRACKERS };
/** ON-DEMAND chunk store (board #36, docs/P2P-SEED-SERVING.md §3): serves a seed's pieces by regenerating the 1-2
 *  frames that overlap each piece from the DB (frames = [{frame_no, byte_offset, byte_len, sha1, ...}] sorted by offset;
 *  regen(frame) → Promise<Uint8Array>). Each regenerated frame must match its SHA-1, or get() fails and onMismatch fires
 *  (the caller retires the seed): bytes that do not match are never served. A small LRU of frames absorbs neighbouring
 *  piece requests; it caches frames, never a seed. Same abstract-chunk-store interface as FileSliceStore. */
class OnDemandStore {
  constructor(chunkLength, { length, frames, regen, onMismatch, lruFrames = 4 }) {
    this.chunkLength = chunkLength; this.length = length; this.frames = frames; this.regen = regen;
    this.onMismatch = onMismatch; this.lruMax = lruFrames; this.lru = new Map(); this.closed = false;
    // IN-FLIGHT FRAMES (#37/2 (b), 2026-11-14): a wire keeps many 16 KB block requests in flight, so get() calls for
    // the same uncached frame overlap. Each one regenerated the frame again (rows re-read from the DB, re-encoded,
    // re-compressed, and each regen then paused by the serve throttle): ~20 regens per ~320 KB frame, seed #1722
    // (58.7 MB) served at ~0.05 MB/s. Callers for a frame being regenerated now share its one promise.
    this.inflight = new Map();
  }
  _frameAt(off) {   // binary search: the frame containing byte offset off
    let lo = 0, hi = this.frames.length - 1;
    while (lo <= hi) { const m = (lo + hi) >> 1, f = this.frames[m];
      if (off < Number(f.byte_offset)) hi = m - 1; else if (off >= Number(f.byte_offset) + Number(f.byte_len)) lo = m + 1; else return m; }
    return -1;
  }
  async _frameBytes(i) {
    if (this.lru.has(i)) { const b = this.lru.get(i); this.lru.delete(i); this.lru.set(i, b); return b; }
    if (this.inflight.has(i)) return this.inflight.get(i);
    const p = this._regenFrame(i);
    this.inflight.set(i, p);
    try { return await p; } finally { this.inflight.delete(i); }
  }
  async _regenFrame(i) {
    const f = this.frames[i];
    const b = await this.regen(f);
    if (b.byteLength !== Number(f.byte_len) || await sha1Hex(b) !== f.sha1) {
      try { this.onMismatch?.(f); } catch {}
      throw new Error(`frame ${f.frame_no} no longer matches its hash (rows changed); seed must be re-cut`);
    }
    this.lru.set(i, b); while (this.lru.size > this.lruMax) this.lru.delete(this.lru.keys().next().value);
    return b;
  }
  get(index, opts, callback) {
    if (typeof opts === 'function') { callback = opts; opts = {}; }
    if (this.closed) return queueMicrotask(() => callback(new Error('store is closed')));
    const start = index * this.chunkLength + (opts?.offset || 0);
    const end = Math.min(start + (opts?.length || this.chunkLength), this.length);
    if (start >= this.length) return queueMicrotask(() => callback(new Error(`chunk ${index} out of range`)));
    (async () => {
      const out = new Uint8Array(end - start); let pos = start;
      while (pos < end) {
        const i = this._frameAt(pos); if (i < 0) throw new Error(`no frame covers byte ${pos}`);
        const f = this.frames[i], b = await this._frameBytes(i);
        const fOff = Number(f.byte_offset), take = Math.min(end, fOff + b.byteLength) - pos;
        out.set(b.subarray(pos - fOff, pos - fOff + take), pos - start); pos += take;
      }
      return out;
    })().then((b) => callback(null, b), (e) => callback(e));
  }
  put(index, buffer, callback) { queueMicrotask(() => callback(null)); }
  close(callback) { this.closed = true; this.lru.clear(); this.inflight.clear(); queueMicrotask(() => callback(null)); }
  destroy(callback) { this.closed = true; this.lru.clear(); this.inflight.clear(); queueMicrotask(() => callback(null)); }
}
export function createOnDemandStore(chunkLength, opts) { return new OnDemandStore(chunkLength, opts); }

export { streamTableAsZstdJsonl as _streamTableAsZstdJsonl };   // tests only (tools/test-seed-frames.mjs)
