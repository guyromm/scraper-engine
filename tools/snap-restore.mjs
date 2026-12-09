#!/usr/bin/env node
// snap-restore.mjs — MEMORY-SAFE restore of a snapshot backup .data.jsonl.zst into the live DB.
// Streams the file line-by-line (never buffers the whole multi-GB stream), sends SMALL batches over
// ONE persistent CDP connection to the dashboard host page, and inserts DIRECTLY via db:exec-batch
// (bypasses snap:ingest's localOnly refusal — the tables + columns already exist). ON CONFLICT DO
// NOTHING, so it is idempotent/non-destructive. MUST be run inside a memory-capped scope.
//   node tools/snap-restore.mjs <file.data.jsonl.zst> <table> [batchSize]
import WebSocket from 'ws';
import { spawn } from 'node:child_process';

const PORT = process.env.CDP_PORT || '9223';
const FILE = process.argv[2];
const TABLE = process.argv[3];
const BATCH = Number(process.argv[4]) || 500;   // 500 rows ~1MB — small on purpose
if (!FILE || !TABLE) { console.error('usage: snap-restore.mjs <file> <table> [batchSize]'); process.exit(1); }
if (!/^[a-z0-9_]+$/i.test(TABLE)) { console.error('bad table name'); process.exit(1); }

async function findHost() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  let host = list.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
  if (!host) {
    const ext = list.find(t => (t.url || '').startsWith('chrome-extension://'));
    if (!ext) throw new Error('no extension on CDP');
    const extid = new URL(ext.url).host;
    const bwsUrl = (await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl;
    const b = new WebSocket(bwsUrl); await new Promise(r => b.on('open', r));
    b.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: `chrome-extension://${extid}/src/dashboard-host/host.html#/?scope=engine&tab=config` } }));
    await new Promise(r => setTimeout(r, 2500)); b.close();
    const l2 = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    host = l2.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
  }
  return host.webSocketDebuggerUrl;
}
const ws = new WebSocket(await findHost(), { maxPayload: 64 * 1024 * 1024 });
let cid = 0; const pend = new Map();
ws.on('message', d => { const m = JSON.parse(d.toString()); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const cdp = (method, params) => new Promise((res, rej) => { const i = ++cid; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); setTimeout(() => { if (pend.has(i)) { pend.delete(i); rej(new Error('cdp timeout ' + method)); } }, 120000); });
await new Promise(r => ws.on('open', r));
await cdp('Runtime.enable', {});

let cols = null;
// The target table's actual columns. A backup taken on a NEWER app schema carries columns this install
// lacks; inserting them fails the whole batch with "no such column". Keep only the local ones (and say
// which were dropped). See docs/APP-SCHEMA-MIGRATIONS.md.
async function localColumns() {
  const payload = JSON.stringify({ type: 'db:query', sql: `PRAGMA table_info("${TABLE}")`, params: [] });
  const expr = `(async()=>{try{const r=await chrome.runtime.sendMessage(${payload});return JSON.stringify(r);}catch(e){return JSON.stringify({error:String(e&&e.message||e)});}})()`;
  const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  try { const v = JSON.parse(res?.result?.result?.value); return new Set((v.rows || []).map(r => r.name)); } catch { return new Set(); }
}
// Insert one batch of rows via db:exec-batch. The batch JSON is embedded in the evaluated expression
// — kept small by BATCH rows AND MAX_BATCH_BYTES (wide rows make a row count meaningless). Returns the engine result.
async function insertBatch(rows) {
  if (!cols) {
    const incoming = Object.keys(rows[0]).filter(k => k !== '_table' && k !== '_type');
    const known = await localColumns();
    cols = known.size ? incoming.filter(c => known.has(c)) : incoming;
    const dropped = incoming.filter(c => !cols.includes(c));
    if (dropped.length) console.log(`[snap-restore] ${TABLE}: dropping ${dropped.length} column(s) this install's table lacks (backup is from a newer app schema): ${dropped.join(', ')}`);
  }
  const colList = cols.map(c => `"${c}"`).join(',');
  const ph = '(' + cols.map(() => '?').join(',') + ')';
  const statements = rows.map(r => ({ sql: `INSERT INTO "${TABLE}" (${colList}) VALUES ${ph} ON CONFLICT DO NOTHING`, params: cols.map(c => r[c] ?? null) }));
  const payload = JSON.stringify({ type: 'db:exec-batch', statements });
  const expr = `(async()=>{try{const r=await chrome.runtime.sendMessage(${payload});return JSON.stringify(r);}catch(e){return JSON.stringify({error:String(e&&e.message||e)});}})()`;
  const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  // cdp() returns the FULL CDP message; Runtime.evaluate nests result.result.value.
  const val = res?.result?.result?.value;
  try { return JSON.parse(val); } catch { return { error: 'bad', raw: JSON.stringify(res.result || res).slice(0, 150) }; }
}

// Run plain SQL statements (e.g. the ALTER for a missing column) through the same db:exec-batch channel.
async function execStatements(sqls) {
  const payload = JSON.stringify({ type: 'db:exec-batch', statements: sqls.map(sql => ({ sql, params: [] })) });
  const expr = `(async()=>{try{const r=await chrome.runtime.sendMessage(${payload});return JSON.stringify(r);}catch(e){return JSON.stringify({error:String(e&&e.message||e)});}})()`;
  const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  try { return JSON.parse(res?.result?.result?.value); } catch { return { error: 'bad' }; }
}

console.log(`[snap-restore] ${FILE.split('/').pop()} → ${TABLE}, batch=${BATCH}`);
const zstd = spawn('zstd', ['-dc', FILE]);   // streamed; stdout is line-read, never buffered whole
// BACK-PRESSURE (2026-10-28): this used readline's async iterator, which keeps queueing lines while the loop
// awaits a flush (rl.pause() does not stop it) — rss grew ~6.5 MB per 1k rows (707 -> 871 MB in 25k rows of
// fb_comments), so a multi-million-row table would have blown the memory cap. Iterating the Readable itself
// pulls ONE chunk at a time: decompression can never outrun ingestion.
zstd.stdout.setEncoding('utf8');
let batch = [], batchBytes = 0, total = 0, done = 0, ok = true;
// BYTE CAP per batch (2026-10-28). A row count alone is not a size: fb_profile_timeline_posts rows average
// ~35 KB, so 500 of them were one ~18 MB Runtime.evaluate. That swamped Chrome's CDP endpoint (/json/version
// stopped answering), ext-health read it as Chrome down and restarted it mid-restore. Flush at BATCH rows
// or MAX_BATCH_BYTES of source JSON, whichever comes first.
const MAX_BATCH_BYTES = Number(process.env.SNAP_RESTORE_MAX_BATCH_BYTES) || 2 * 1024 * 1024;
// A BUSY DB IS NOT A FAILED BATCH (2026-10-29): right after an r restore the snapshot ingest re-derives the
// restored range with 7-14 s writes back to back, and a batch queued behind them passed the 120 s CDP
// timeout, which aborted the whole table at 50k of 187k rows. The timed-out request is still queued in the
// offscreen and runs later; the inserts are ON CONFLICT DO NOTHING, so re-sending the batch after a pause
// is idempotent. Give up after 5 timeouts in a row (the DB is then really stuck, not busy).
async function insertBatchQueued(rows) {
  for (let tries = 1; ; tries++) {
    try { return await insertBatch(rows); }
    catch (e) {
      if (!/cdp timeout/.test(String(e && e.message)) || tries >= 5) throw e;
      console.error(`[snap-restore] batch timed out (DB busy), retry ${tries}/4 in 60 s`);
      await new Promise(r => setTimeout(r, 60000));
    }
  }
}
async function flush() {
  if (!batch.length) return true;
  const rows = batch; batch = []; batchBytes = 0;
  let r = await insertBatchQueued(rows);
  // SCHEMA DRIFT (2026-10-05): backup rows can carry columns the freshly-instantiated table lacks
  // (peer provenance columns, a dropped `ts`, legacy `rid`). One such batch used to abort the WHOLE
  // table. Add the missing column (nullable TEXT — additive, keeps the backed-up value) and retry.
  for (let tries = 0; r.error && tries < 20; tries++) {
    const m = String(r.error).match(/has no column named ([A-Za-z0-9_]+)/);
    if (!m) break;
    console.error(`[snap-restore] adding missing column ${TABLE}.${m[1]} and retrying the batch`);
    await execStatements([`ALTER TABLE "${TABLE}" ADD COLUMN "${m[1]}" TEXT`]);
    r = await insertBatchQueued(rows);
  }
  // db:exec-batch returns { results: [{changes:N}, ...] } on success, or { error } on failure.
  if (r.error) { console.error('[snap-restore] batch error:', JSON.stringify(r).slice(0, 200)); return false; }
  if (!Array.isArray(r.results)) { console.error('[snap-restore] unexpected reply:', JSON.stringify(r).slice(0, 150)); return false; }
  done += rows.length;
  if (Math.floor(total / 25000) !== Math.floor((total - rows.length) / 25000)) {
    const fm = process.memoryUsage().rss / 1e6;
    console.log(`  ${total} sent, node rss ${fm.toFixed(0)}MB`);
  }
  return true;
}
const takeLine = async (line) => {
  if (!line.trim()) return true;
  let rec; try { rec = JSON.parse(line); } catch { return true; }
  batch.push(rec); total++; batchBytes += line.length;
  if (batch.length < BATCH && batchBytes < MAX_BATCH_BYTES) return true;
  const good = await flush(); await new Promise(r => setTimeout(r, 40));
  return good;
};
let tail = '';
outer: for await (const chunk of zstd.stdout) {
  const parts = (tail + chunk).split('\n');
  tail = parts.pop() ?? '';
  for (const line of parts) { ok = await takeLine(line); if (!ok) { zstd.kill(); break outer; } }
}
if (ok && tail) ok = await takeLine(tail);
if (ok) ok = await flush();   // final partial batch
console.log(`[snap-restore] DONE ${TABLE}: ${total} read, ${done} sent, ok=${ok}`);
process.exit(ok ? 0 : 1);
