#!/usr/bin/env node
// P2P PARITY CHECK (#393): are both collector hosts holding the same snapshot rows?
//
// Per snapshot table and per UTC day of its observedAt (seen_at), this computes the row COUNT and a
// pure-SQL CHECKSUM (a SUM of a per-row hash over the table's snapshotMap conflict key, the key the
// ingest uses). Both hosts run this same file, so equal count + checksum for a day means that day's
// rows are on both sides. Rowids differ between hosts; keys and days do not.
// Each day is split by origin: own rows (import_source NULL or 'local') vs imported, so a mismatch
// shows its direction without sending keys anywhere.
//
// COST: reading the key columns costs ~3.7 s per 100k rows on a big table, so a full rescan every day
// would hold the single DB connection for half an hour. Instead the totals are kept per host in
// .monitor-heartbeats/p2p-parity.json and each run adds only rows with rowid > the last scanned
// maximum. That is exact because the sums are additive and snapshots never delete rows: an in-place
// update keeps its rowid and key, a late arrival with an old seen_at gets a new rowid and is added to
// its old day. The first run is the baseline: it walks every table in small rowid chunks, with a pause
// between chunks and a longer back-off while slow_op_log shows the DB is busy. It can be stopped and
// re-run; it resumes from the saved maximum per table.
//
// Usage: CDP_PORT=9223 node tools/p2p-parity.mjs [--chunk 20000 (max rows/chunk)] [--target-ms 1000] [--pause-ms 1500] [--table NAME]
//          [--max-chunks N]  (stop after N chunks this run; the next run resumes)
//        node tools/p2p-parity.mjs --report [--days 30]   (print the day map from the state file)
// Output of --report: one line per (table, day) with n, cs, n_own, cs_own, for days older than today
// (UTC). The other host's report is compared line by line.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PEER_ID_COLS } from '../src/shared/peer-id-map.js';

// ENGINE_ROOT: the live repo (apps/ is not in git, so a worktree copy of this tool needs it pointed there).
const ROOT = process.env.ENGINE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE = path.join(ROOT, '.monitor-heartbeats', 'p2p-parity.json');
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const CHUNK = +opt('--chunk', 20000);
const PAUSE = +opt('--pause-ms', 1500);
const TARGET_MS = +opt('--target-ms', 1000); // aimed-for time per chunk (db.mjs round trip included)
const ONLY = opt('--table', null);
const MAX_CHUNKS = +opt('--max-chunks', Infinity);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function q(sql) {
  const out = execFileSync('node', [path.join(ROOT, 'tools', 'db.mjs'), '--json', sql],
    { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  const i = out.indexOf('[');
  if (i < 0) throw new Error('db.mjs: ' + out.slice(0, 300));
  return JSON.parse(out.slice(i));
}

// Per-row hash in plain SQL (no custom functions exist in the worker). Each key column contributes its
// length and its first 4 and last 12 characters' code points, each with its own weight. The weights are
// fixed constants, so both hosts compute the identical number. Max ~2e8 per row; the SUM stays far
// below 2^63 for any table size we have.
// A req_id / r_id column is hashed as abs(): an imported row stores the peer's id negated (-ABS(id), snapshot-transfer.js),
// so the same row reads "123" on the host that collected it and "-123" on the other.
export const HASH_VER = 2;
export function rowHash(cols) {
  return '(' + cols.map((c, ci) => {
    const e = PEER_ID_COLS.includes(c) ? `CAST(abs(CAST("${c}" AS INTEGER)) AS TEXT)` : `CAST("${c}" AS TEXT)`;
    const t = [`coalesce(length(${e}),0)*${7 + ci}`];
    for (let i = 1; i <= 12; i++) t.push(`coalesce(unicode(substr(${e},-${i},1)),0)*${(i * 131 + ci * 17) % 997 + 1}`);
    for (let i = 1; i <= 4; i++) t.push(`coalesce(unicode(substr(${e},${i},1)),0)*${(i * 59 + ci * 23) % 991 + 1}`);
    return '(' + t.join('+') + ')';
  }).join('+') + ')';
}

// Tables + keys from the app manifests' snapshotMap (the ingest's own conflict key).
function tables() {
  const out = [];
  for (const slug of fs.readdirSync(path.join(ROOT, 'apps'))) {
    const mf = path.join(ROOT, 'apps', slug, 'manifest.json');
    if (slug.startsWith('.') || !fs.existsSync(mf)) continue;
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    const pfx = m.tablePrefix || '';
    for (const s of (m.snapshotMap || m.snapshots?.tables || [])) {
      if (!s.table || !s.conflict) continue;
      const cols = String(s.conflict).replace(/[()]/g, '').split(',').map((x) => x.trim()).filter(Boolean);
      out.push({ table: pfx + s.table, cols, at: s.observedAt || 'seen_at' });
    }
  }
  return out;
}

function load() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { tables: {} }; } }
function save(st) { fs.mkdirSync(path.dirname(STATE), { recursive: true }); st.updatedAt = new Date().toISOString(); fs.writeFileSync(STATE + '.tmp', JSON.stringify(st)); fs.renameSync(STATE + '.tmp', STATE); }

// Back off while the DB is visibly busy: any slow op over 2 s logged in the last minute.
async function waitQuiet() {
  for (let i = 0; i < 20; i++) {
    const r = q(`SELECT COUNT(*) AS n FROM slow_op_log WHERE id > (SELECT MAX(id) - 200 FROM slow_op_log) AND ts >= datetime('now','-1 minute') AND duration_ms > 2000`);
    if (!r[0]?.n) return;
    await sleep(30000);
  }
}

async function scan() {
  const st = load();
  const present = new Set(q(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%_snapshot'`).map((r) => r.name));
  let chunks = 0;
  for (const t of tables()) {
    if (ONLY && t.table !== ONLY) continue;
    if (!present.has(t.table)) continue;
    const s = (st.tables[t.table] ??= { key: t.cols, hashVer: HASH_VER, maxRowid: 0, days: {} });
    if (JSON.stringify(s.key) !== JSON.stringify(t.cols)) { // re-keyed table: its totals no longer mean the same thing
      console.log(`${t.table}: key changed ${JSON.stringify(s.key)} -> ${JSON.stringify(t.cols)}, rebuilding`);
      Object.assign(s, { key: t.cols, hashVer: HASH_VER, maxRowid: 0, days: {} });
    }
    if ((s.hashVer || 1) !== HASH_VER) {   // only tables whose key has a req_id / r_id column hash differently now
      if (t.cols.some((c) => PEER_ID_COLS.includes(c))) {
        console.log(`${t.table}: row hash v${s.hashVer || 1} -> v${HASH_VER}, rebuilding`);
        Object.assign(s, { maxRowid: 0, days: {} });
      }
      s.hashVer = HASH_VER;
    }
    const top = q(`SELECT MAX(rowid) AS m FROM "${t.table}"`)[0]?.m || 0;
    const h = rowHash(t.cols);
    let chunk = Math.min(CHUNK, 100), fails = 0;   // small first read: a table's row width is unknown until measured
    while (s.maxRowid < top) {
      if (chunks >= MAX_CHUNKS) { save(st); console.log(`stopped after ${chunks} chunks; re-run to resume`); return; }
      await waitQuiet();
      const lo = s.maxRowid, hi = Math.min(lo + chunk, top);
      let rows, ms;
      try {
        const t0 = Date.now();
        rows = q(`SELECT substr("${t.at}",1,10) AS d,
          (import_source IS NULL OR import_source='local') AS own, COUNT(*) AS n, SUM(${h}) AS cs
        FROM "${t.table}" WHERE rowid > ${lo} AND rowid <= ${hi} GROUP BY d, own`);
        ms = Date.now() - t0;
      } catch (e) {
        // Most often db.mjs giving up on a chunk of wide rows: wait, then retry a quarter of it.
        if (++fails > 5) throw e;
        console.log(`${t.table}: chunk ${lo}-${hi} failed (${(String(e.stderr || e.message).trim().split('\n').filter(Boolean).pop() || '').slice(0, 80)}), retrying smaller`);
        chunk = Math.max(10, Math.floor(chunk / 4)); await sleep(60000); continue;
      }
      fails = 0;
      // Rows differ ~100x in width between tables (fb_rgq_snapshot keeps whole responses), so the chunk
      // adapts to keep each read near TARGET_MS of connection time.
      // Grow gently (x1.25 at most): row width can change sharply within one table (fb_rgq_snapshot: a chunk doubled to
      // 7,171 rows after fast reads and the DB interrupted it). Shrink at once when a read is slow.
      chunk = Math.max(50, Math.min(CHUNK, Math.floor(chunk * Math.min(1.25, TARGET_MS / Math.max(ms, 1)))));
      for (const r of rows) {
        const d = (s.days[r.d || 'null'] ??= { n: 0, cs: 0, n_own: 0, cs_own: 0 });
        d.n += r.n; d.cs += r.cs || 0;
        if (r.own) { d.n_own += r.n; d.cs_own += r.cs || 0; }
      }
      s.maxRowid = hi; chunks++;
      if (chunks % 25 === 0) { save(st); console.log(`${t.table}: rowid ${hi}/${top}`); }
      await sleep(PAUSE);
    }
    save(st);
    console.log(`${t.table}: done to rowid ${top}`);
  }
  console.log(`scan complete (${chunks} chunks)`);
}

function report() {
  const st = load();
  const days = +opt('--days', 30);
  const today = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  for (const [t, s] of Object.entries(st.tables).sort()) {
    for (const [d, v] of Object.entries(s.days).sort()) {
      if (d >= today || d < from) continue;
      console.log([t, d, v.n, v.cs, v.n_own, v.cs_own].join('\t'));
    }
  }
}

if (args.includes('--report')) report(); else await scan();
