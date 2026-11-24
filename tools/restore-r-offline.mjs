#!/usr/bin/env node
// restore-r-offline.mjs — restore a raw `r` NDJSON.zst backup (from backup-r-offline.mjs) into a
// target SQLite DB. Used for the offline DR drill and for recovering `r` into a rebuilt DB.
// Streams the NDJSON, builds batched INSERTs, applies via sqlite3. Idempotent (INSERT OR IGNORE on
// the id PK). Does NOT touch the live extension — target is a plain sqlite file path.
//
// Usage: node tools/restore-r-offline.mjs <backup.ndjson.zst> <target.sqlite>
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const BAK = process.argv[2], TARGET = process.argv[3];
if (!BAK || !TARGET) { console.error('usage: restore-r-offline.mjs <backup.ndjson.zst> <target.sqlite>'); process.exit(1); }

const COLS = ['id','ts','req_h','resp_h','s','v','url','method','page_url','tab_id','browser_ip','user_agent','req_body','op','app','origin','src_id','nbytes'];
const lit = (v) => v === null || v === undefined ? 'NULL' : (typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

// ensure the r table exists on the target
const CREATE = `CREATE TABLE IF NOT EXISTS r (id INTEGER PRIMARY KEY NOT NULL, ts TEXT, req_h TEXT, resp_h TEXT, s INTEGER, v TEXT, url text, method text, page_url text, tab_id INTEGER, browser_ip text, user_agent text, req_body TEXT, op TEXT, app TEXT, origin TEXT NOT NULL DEFAULT 'local', src_id INTEGER, nbytes INTEGER);`;
spawnSync('sqlite3', [TARGET, CREATE], { encoding: 'utf8' });

const zstd = spawn('zstd', ['-dc', BAK]);
const rl = createInterface({ input: zstd.stdout, crlfDelay: Infinity });

let batch = [], total = 0;
function flush() {
  if (!batch.length) return;
  const sql = 'BEGIN;\n' + batch.map(o =>
    `INSERT OR IGNORE INTO r (${COLS.join(',')}) VALUES (${COLS.map(c => lit(o[c])).join(',')});`
  ).join('\n') + '\nCOMMIT;\n';
  const r = spawnSync('sqlite3', [TARGET], { input: sql, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) { console.error('batch failed:', (r.stderr || '').slice(0, 300)); process.exit(1); }
  batch = [];
}

for await (const line of rl) {
  if (!line.trim()) continue;
  let o; try { o = JSON.parse(line); } catch { continue; }
  batch.push(o); total++;
  if (batch.length >= 500) flush();
}
flush();
const cnt = spawnSync('sqlite3', ['-readonly', TARGET, 'SELECT COUNT(*) FROM r'], { encoding: 'utf8' });
console.log(`[restore-r-offline] restored ${total} rows → ${TARGET} (table now has ${(cnt.stdout || '').trim()} rows)`);
