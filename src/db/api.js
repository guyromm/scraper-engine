// Database API: thin wrapper that routes SQL queries to the SQLite worker
// via chrome.runtime messaging through the offscreen document.

import { MSG, ensureOffscreen } from '../shared/messaging.js';

const DB_INIT_RETRIES = 5;
const DB_INIT_DELAY = 800;

async function sendWithRetry(msg) {
  for (let i = 0; i < DB_INIT_RETRIES; i++) {
    await ensureOffscreen();
    const result = await chrome.runtime.sendMessage(msg);
    if (result?.error?.includes('not yet ready') || result?.error?.includes("Cannot read properties of null") || result?.error?.includes('database is offline')) {
      await new Promise(r => setTimeout(r, DB_INIT_DELAY * (i + 1)));
      continue;
    }
    return result;
  }
  // Final attempt — let it throw
  await ensureOffscreen();
  return chrome.runtime.sendMessage(msg);
}

/**
 * Execute a SELECT query, returns { rows: [...], columns: [...] }
 */
export async function query(sql, params = []) {
  const result = await sendWithRetry({ type: MSG.DB_QUERY, sql, params });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Execute an INSERT/UPDATE/DELETE, returns { changes: number }
 */
export async function exec(sql, params = []) {
  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage({
    type: MSG.DB_EXEC,
    sql,
    params,
  });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Execute multiple statements in a transaction.
 * @param {Array<{sql: string, params?: any[]}>} statements
 */
export async function execBatch(statements) {
  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage({
    type: MSG.DB_EXEC_BATCH,
    statements,
  });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Ask the engine to re-evaluate and (re)launch worker tabs for all enabled apps.
 * Worker tabs are otherwise launched only once at offscreen boot, so an app's
 * dashboard must call this after it toggles a collection flag (e.g. autocollection
 * ON) so the new worker tab opens immediately instead of waiting for a restart.
 * Idempotent: existing worker tabs are reused, not duplicated.
 */
export async function relaunchWorkers() {
  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage({ type: 'scraper:relaunch-workers' });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Get process logs from the worker.
 */
export async function getLogs() {
  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage({ type: MSG.GET_LOGS });
  if (result?.error) throw new Error(result.error);
  return result.entries || [];
}

/**
 * Get DB status (schema version, size, table counts).
 */
export async function getStatus() {
  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage({ type: MSG.GET_STATUS });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Decode a base64 string to ArrayBuffer.
 */
function b64toAb(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/**
 * Send a binary-safe message via a dedicated port.
 * Extension ports use JSON serialization, so binary data is base64-encoded
 * by the offscreen relay and decoded here.
 * Large dumps are chunked (base64 strings split across messages).
 */
function sendBinaryMessage(msg) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'dashboard-binary' });
    let chunked = null; // { totalLength, chunkCount, ext, parts: string[] }

    port.onMessage.addListener((resp) => {
      // Chunked header
      if (resp._chunked) {
        chunked = { totalLength: resp.totalLength, chunkCount: resp.chunkCount, ext: resp.ext, parts: [] };
        return;
      }
      // Chunk data (base64 string slice)
      if (resp._chunk !== undefined && chunked) {
        chunked.parts.push(resp.data);
        if (chunked.parts.length >= chunked.chunkCount) {
          const b64 = chunked.parts.join('');
          port.disconnect();
          resolve({ _binary: true, dump: b64toAb(b64), ext: chunked.ext });
        }
        return;
      }
      // Non-chunked binary response (base64 encoded)
      if (resp._binary && typeof resp.dump === 'string') {
        port.disconnect();
        resolve({ _binary: true, dump: b64toAb(resp.dump), ext: resp.ext });
        return;
      }
      // Non-binary response
      port.disconnect();
      resolve(resp);
    });
    port.onDisconnect.addListener(() => {
      reject(new Error('port disconnected before response'));
    });
    port.postMessage(msg);
  });
}

/**
 * Dump the entire database as a single zstd-compressed SQLite file.
 * The worker exports the .sqlite file bytes; the offscreen relay base64-chunks
 * them back over the port (handled by sendWithRetry's _binary path).
 * Returns { blob: Blob, size: number, ext: 'sqlite.zst' }
 */
export async function dumpDb() {
  const result = await sendWithRetry({ type: MSG.DB_DUMP });
  if (result?.error) throw new Error(result.error);
  if (!result._binary || !result.dump) throw new Error('dump returned no data');
  const blob = new Blob([result.dump], { type: 'application/octet-stream' });
  return { blob, size: blob.size, ext: result.ext || 'sqlite.zst' };
}

/**
 * Restore the database from a dump file (gzip .sqlite.gz, raw .sqlite, or small
 * .zst). STREAMS the file to an OPFS staging file in chunks, then tells the worker
 * to read it back FROM OPFS (fromOpfs:true) and stream it into the pool.
 *
 * Pass a File (preferred — streamed via file.stream(), never fully in memory) or an
 * ArrayBuffer (back-compat, for small dumps). NEVER call file.arrayBuffer() on a
 * multi-GB file: it throws NotReadableError / OOMs the page. OPFS is origin-scoped,
 * so the staged file is visible to the SQLite worker.
 * @param {File|ArrayBuffer} input — the dump file (preferred) or its bytes
 * @param {function} [onProgress] — optional progress callback
 */
export async function restoreDb(input, onProgress) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('dumps', { create: true });
  const fileHandle = await dir.getFileHandle('yad2-restore-input', { create: true });
  const writable = await fileHandle.createWritable();

  try {
    if (input instanceof Blob) {
      // STREAM the File → OPFS. Pull from file.stream()'s reader so the whole file
      // is never resident in the page; each chunk is written straight to OPFS.
      const total = input.size;
      let written = 0;
      const reader = input.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writable.write(value);
        written += value.byteLength;
        if (onProgress) onProgress({ phase: 'writing', written, total });
      }
    } else {
      // ArrayBuffer back-compat (small dumps): chunk the buffer to OPFS.
      const CHUNK = 50 * 1024 * 1024;
      const src = new Uint8Array(input);
      const total = src.byteLength;
      let written = 0;
      while (written < total) {
        const end = Math.min(written + CHUNK, total);
        await writable.write(src.subarray(written, end));
        written = end;
        if (onProgress) onProgress({ phase: 'writing', written, total });
      }
    }
  } finally {
    await writable.close();
  }

  if (onProgress) onProgress({ phase: 'extracting' });
  const result = await sendWithRetry({ type: MSG.DB_RESTORE, fromOpfs: true });
  if (result?.error) throw new Error(result.error);
  return result;
}

// ---- Snapshot Transfer ----

/**
 * Dump selected snapshot tables to OPFS as JSONL.zst files.
 * Worker writes output to OPFS snap-transfer/ directory.
 */
export async function snapDump(tables, timeRange) {
  const result = await sendWithRetry({
    type: MSG.SNAP_DUMP,
    tables,
    timeRange: timeRange || null,
  });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Analyze uploaded .jsonl.zst files against local DB.
 * Caller must write files to OPFS snap-transfer/ first.
 * Each JSONL row has _table and _type meta fields.
 * @param {string[]} filenames — names of files in OPFS snap-transfer/
 */
export async function snapAnalyze(filenames) {
  const result = await sendWithRetry({ type: MSG.SNAP_ANALYZE, filenames });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Ingest .data.jsonl.zst files into snapshot tables.
 * Caller must write files to OPFS snap-transfer/ first.
 * Each JSONL row has _table meta field to route to the correct table.
 * @param {string[]} filenames — names of files in OPFS snap-transfer/
 * @param {object} opts — { includeOlder: bool, includeSame: bool }
 */
/**
 * Run an incremental snapshot NOW (UI "Run now"). trigger='manual'. Live per-table progress
 * arrives as `snap:run-progress` runtime broadcasts (the caller listens separately); this
 * resolves with the final { totalInserted, tables:[...], materialized:[...], durationMs }.
 */
export async function snapRun(trigger = 'manual') {
  const r = await sendWithRetry({ type: 'snap:run', trigger });
  if (r?.error) throw new Error(r.error);
  return r;
}

/** Past snapshot runs (most-recent first) for the status UI. */
export async function snapHistory(limit = 50) {
  const r = await sendWithRetry({ type: 'snap:history', limit });
  if (r?.error) throw new Error(r.error);
  return r?.runs || [];
}

/** Manifest-driven snapshot table names (all enabled apps). */
export async function snapTables() {
  const r = await sendWithRetry({ type: 'snap:tables' });
  if (r?.error) throw new Error(r.error);
  return r?.tables || [];
}

/** Snapshot tables grouped by owning app: [{ app, prefix, tables: [name,…] }]. */
export async function snapTablesByApp() {
  const r = await sendWithRetry({ type: 'snap:tables' });
  if (r?.error) throw new Error(r.error);
  return r?.byApp || [];
}

export async function snapIngest(filenames, opts) {
  const result = await sendWithRetry({ type: MSG.SNAP_INGEST, filenames, opts });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * STREAMING ingest — no OPFS staging, no whole-file RAM. Reads the File as a stream in
 * THIS (dashboard) context, decodes zstd frames + JSONL incrementally, and posts small
 * row batches to the worker. Peak memory ≈ one frame + one batch, regardless of file size.
 * @param {File} file            a *.jsonl.zst (or raw .jsonl) snapshot export
 * @param {object} [opts]        { includeOlder?, includeSame? }
 * @param {(p) => void} [onProgress]  { parsed, records, inserted, skipped, bytes, total }
 */
export async function snapIngestStream(file, opts = {}, onProgress = () => {}) {
  const { streamJsonlRecords } = await import('../shared/snapshot-stream.js');
  // Unique-ish session id without Math.random (blocked in some contexts): time+size+name.
  const sessionId = `str-${Date.now()}-${file.size}-${file.name}`;
  let inserted = 0, skipped = 0, failed = 0;

  const begin = await sendWithRetry({ type: 'snap:ingest-batch-begin', sessionId, opts, provenance: null });
  if (begin?.error) throw new Error(begin.error);

  try {
    const stats = await streamJsonlRecords(file.stream(), async (rows) => {
      const r = await sendWithRetry({ type: 'snap:ingest-batch', sessionId, rows });
      if (r?.error) throw new Error(r.error);
      inserted = r.inserted ?? inserted;
      skipped = r.skipped ?? skipped;
      failed = r.failed ?? failed;
    }, {
      batchSize: 2000,
      onProgress: (p) => onProgress({ ...p, inserted, skipped, failed, total: file.size }),
    });

    const end = await sendWithRetry({ type: 'snap:ingest-batch-end', sessionId });
    if (end?.error) throw new Error(end.error);
    return { ...end, ...stats };
  } catch (e) {
    try { await sendWithRetry({ type: 'snap:ingest-batch-abort', sessionId }); } catch {}
    throw e;
  }
}

/**
 * Preview a dump: per-table row counts and expected filenames for the given settings.
 * @param {{ table: string, mode: string }[]} tables
 * @param {object|null} timeRange — { from?, to? }
 */
export async function snapDumpPreview(tables, timeRange) {
  const result = await sendWithRetry({
    type: MSG.SNAP_DUMP_PREVIEW,
    tables,
    timeRange: timeRange || null,
  });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Get a dump histogram for a snapshot table (first appearance vs updates).
 * @param {string} table — snapshot table name
 * @param {object|null} timeRange — { from?, to? }
 * @param {string} mode — 'all' | 'first' | 'last'
 * @param {number} [buckets=500]
 */
export async function snapDumpHistogram(table, timeRange, mode, buckets) {
  const result = await sendWithRetry({
    type: MSG.SNAP_DUMP_HISTOGRAM,
    table, timeRange: timeRange || null, mode, buckets,
  });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Get lightweight catalog metadata for all snapshot tables.
 * Returns { tables: [{ name, rows, minSeen, maxSeen }] }
 */
export async function snapCatalog() {
  const result = await sendWithRetry({ type: MSG.SNAP_CATALOG });
  if (result?.error) throw new Error(result.error);
  return result;
}

// ---- Seed Management ----

export async function seedCreate(opts) {
  const result = await sendWithRetry({ type: MSG.SNAP_SEED_CREATE, ...opts });
  if (result?.error) throw new Error(result.error);
  return result;
}

export async function seedGet(id) {
  const result = await sendWithRetry({ type: MSG.SNAP_SEED_GET, seedId: id });
  if (result?.error) throw new Error(result.error);
  return result;
}

export async function seedDelete(id) {
  const result = await sendWithRetry({ type: MSG.SNAP_SEED_DELETE, seedId: id });
  if (result?.error) throw new Error(result.error);
  return result;
}

export async function seedList() {
  const result = await sendWithRetry({ type: MSG.SNAP_SEED_LIST });
  if (result?.error) throw new Error(result.error);
  return result;
}

export async function seedHistogram(id, buckets) {
  const result = await sendWithRetry({ type: MSG.SNAP_SEED_HISTOGRAM, seedId: id, buckets });
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Write a file to OPFS snap-transfer/ directory (for analyze/ingest input).
 */
export async function writeSnapTransferInput(filename, file, onProgress) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('snap-transfer', { create: true });
  const fh = await dir.getFileHandle(filename, { create: true });
  const writable = await fh.createWritable();
  const CHUNK = 10 * 1024 * 1024; // 10MB
  const total = file.size;
  let written = 0;
  try {
    while (written < total) {
      const end = Math.min(written + CHUNK, total);
      // Read the chunk with a bounded retry. slice().arrayBuffer() reads from the OS file
      // lazily, so a transiently-unavailable backing file (NotReadableError: "The requested
      // file could not be read…" — e.g. the file was still being written by zstd/pv when
      // selected, or briefly relocked) would otherwise abort the whole restore mid-batch.
      // Retry a few times with backoff before giving up on this file.
      let buf = null, lastErr = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try { buf = await file.slice(written, end).arrayBuffer(); lastErr = null; break; }
        catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 250 * (attempt + 1))); }
      }
      if (lastErr) {
        throw new Error(`read failed for ${file.name} at byte ${written}/${total} after retries: ${lastErr.message || lastErr.name || lastErr}. ` +
          `The source file may still be being written (zstd/pv) or was moved — ensure it's fully written, then re-select it.`);
      }
      await writable.write(buf);
      written = end;
      if (onProgress) onProgress({ written, total });
    }
    await writable.close();
  } catch (e) {
    // Don't leave a truncated OPFS input behind — abort so a re-upload starts clean.
    try { await writable.abort(); } catch {}
    throw e;
  }
}

/**
 * Read dump output files from OPFS snap-transfer/ for download.
 * Returns array of { name, blob, size }.
 */
export async function readSnapTransferOutputs() {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('snap-transfer', { create: false });
  const files = [];
  for await (const [name, handle] of dir) {
    if (handle.kind === 'file' && (name.endsWith('.ids.jsonl.zst') || name.endsWith('.data.jsonl.zst'))) {
      const file = await handle.getFile();
      files.push({ name, blob: file, size: file.size });
    }
  }
  return files;
}
