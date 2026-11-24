#!/usr/bin/env node
// sync-backfill.mjs — push ONLY the rows a sync remote is missing, by diffing identities (2026-10-14).
//
// WHY: sync-push lost rows at 500-row batch boundaries when several rows shared one observedAt (fixed in
// 853c775). A blind re-push can't recover them at scale: snapshot_writer is INSERT-only, so every batch
// containing an already-present row 409s and bisects. classifier granted snapshot_writer SELECT on ONLY the
// unique-key columns (+ synced_by) of the exported tables, so we can read what it holds and send the rest.
//
// SEMANTICS = what sync-push would have sent: identity = the remote's unique key MINUS seen_at (sync-push
// de-dups by that and skips re-sightings by design), so for each identity the remote does not hold at all we
// push its FIRST local sighting. Re-sightings are NOT backfilled (that is a separate decision).
//
// usage: node tools/sync-backfill.mjs <remote_id> <identity_cols comma-separated> [--dry-run]
//   e.g. node tools/sync-backfill.mjs 7 post_pk --dry-run
// Dev tooling only (one-off repair over CDP); the shipped export path is sync-push.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const [remoteId, idColsArg, ...flags] = process.argv.slice(2);
const DRY = flags.includes('--dry-run');
if (!remoteId || !idColsArg) { console.error('usage: sync-backfill.mjs <remote_id> <identity_cols> [--dry-run]'); process.exit(1); }
const idCols = idColsArg.split(',').map((s) => s.trim()).filter(Boolean);
const NOT_PUSHED = new Set(['account_id', 'effort', 'produced_by_app_rev', 'produced_by_engine_rev']);

// db.mjs returns EMPTY output (exit 0, no error) when a result is too large for its CDP round-trip
// (measured: 100k rows x 3 cols -> 0 bytes), so an empty read is an ERROR here, never 'no rows'.
const db = (sql) => {
  const out = execFileSync('node', [join(DIR, 'tools/db.mjs'), '--json', sql], { maxBuffer: 1 << 30 }).toString();
  if (!out.trim()) throw new Error('db.mjs returned no output (result too large?) for: ' + sql.slice(0, 120));
  return JSON.parse(out);
};
const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

const [remote] = db(`SELECT id, name, login_url, email, password, post_url, snapshot_table, login_body_template FROM sync_remote WHERE id = ${Number(remoteId)}`);
if (!remote) { console.error('no such remote'); process.exit(1); }
const table = remote.snapshot_table;
console.log(`[backfill] remote #${remote.id} "${remote.name}" ${table} identity=(${idCols.join(',')})${DRY ? ' DRY-RUN' : ''}`);

// --- login (same template substitution as sync-push) ---
const tpl = (remote.login_body_template || '').trim() || '{"email":EMAIL,"password":PASSWORD}';
const body = tpl.replace(/EMAIL/g, JSON.stringify(remote.email)).replace(/PASSWORD/g, JSON.stringify(remote.password));
const lr = await fetch(remote.login_url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
const lt = await lr.text();
let token; try { const j = JSON.parse(lt); token = j.token || j.jwt || (typeof j === 'string' ? j : null) || (Array.isArray(j) ? (j[0]?.token || j[0]?.jwt) : null); } catch {}
if (!lr.ok || !token) { console.error(`[backfill] login failed HTTP ${lr.status}`); process.exit(1); }
const auth = { Authorization: `Bearer ${token}` };

// --- remote identities (only rows we pushed) ---
const remoteIds = new Set();
const PAGE = 50000;
for (let off = 0; ; off += PAGE) {
  const url = `${remote.post_url}?select=${idCols.join(',')}&synced_by=eq.${encodeURIComponent(remote.email)}&order=${idCols.join(',')}&limit=${PAGE}&offset=${off}`;
  const r = await fetch(url, { headers: auth });
  if (!r.ok) { console.error(`[backfill] remote key read HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`); process.exit(1); }
  const rows = await r.json();
  for (const row of rows) remoteIds.add(idCols.map((c) => String(row[c] ?? '')).join('\u0000'));
  if (rows.length < PAGE) break;
}
console.log(`[backfill] remote holds ${remoteIds.size} identities`);

// --- local identities -> first sighting rowid (chunked by rowid; never a heavy single query) ---
const firstRowid = new Map();
const [{ mx }] = db(`SELECT MAX(rowid) AS mx FROM "${table}"`);
const CH = 20000;   // keep each db.mjs result well under its CDP size limit
for (let lo = 0; lo <= mx; lo += CH) {
  const rows = db(`SELECT rowid AS rid, seen_at, ${idCols.map((c) => `"${c}"`).join(', ')} FROM "${table}" WHERE rowid > ${lo} AND rowid <= ${lo + CH}`);
  for (const row of rows) {
    const k = idCols.map((c) => String(row[c] ?? '')).join('\u0000');
    const prev = firstRowid.get(k);
    if (!prev || String(row.seen_at) < prev.seen_at) firstRowid.set(k, { rid: row.rid, seen_at: String(row.seen_at) });
  }
}
const missing = [...firstRowid.entries()].filter(([k]) => !remoteIds.has(k)).map(([, v]) => v.rid);
console.log(`[backfill] local identities ${firstRowid.size}; MISSING on remote: ${missing.length}`);
if (DRY || !missing.length) process.exit(0);

// --- push the missing rows (same payload rules as sync-push) ---
let inserted = 0, dup = 0, drop = new Set();
const send = async (rows) => {
  const payload = rows.map((row) => { const o = {}; for (const k of Object.keys(row)) if (!NOT_PUSHED.has(k) && !drop.has(k) && k !== 'rid') o[k] = row[k]; o.synced_by = remote.email; return o; });
  for (let attempt = 0; attempt < 12; attempt++) {
    let r;
    try { r = await fetch(remote.post_url, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', Prefer: 'return=minimal' }, body: JSON.stringify(payload) }); }
    catch (e) { await new Promise((res) => setTimeout(res, 2000 * (attempt + 1))); continue; }   // network blip: retry
    if (r.ok) { inserted += rows.length; return; }
    const t = await r.text();
    // PostgREST words PGRST204 two ways: "Could not find the 'x' column ..." / "Column 'x' of relation 'y' does not exist".
    const unknown = (t.match(/Could not find the '([^']+)' column/) || t.match(/Column '([^']+)' of relation/) || [])[1];
    if (r.status === 400 && unknown) { drop.add(unknown); payload.forEach((o) => delete o[unknown]); continue; }
    if (r.status === 409) {
      if (rows.length === 1) { dup++; return; }
      const h = rows.length >> 1; await send(rows.slice(0, h)); await send(rows.slice(h)); return;
    }
    throw new Error(`push HTTP ${r.status}: ${t.slice(0, 200)}`);
  }
};
for (let i = 0; i < missing.length; i += 200) {
  const ids = missing.slice(i, i + 200);
  const rows = db(`SELECT rowid AS rid, * FROM "${table}" WHERE rowid IN (${ids.join(',')})`);
  await send(rows);
  if ((i / 200) % 25 === 0) console.log(`[backfill] ${Math.min(i + 200, missing.length)}/${missing.length} sent (inserted ${inserted}, dup ${dup})`);
}
console.log(`[backfill] DONE remote #${remote.id} ${table}: inserted ${inserted}, already-present ${dup}, dropped cols [${[...drop].join(',')}]`);
