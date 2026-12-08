#!/usr/bin/env node
// restore-r-offline.mjs — restore a raw `r` NDJSON.zst backup (from backup-r-offline.mjs / the extension's r-backup)
// into a target SQLite DB. Used for the offline DR drill, restore tests, and recovering `r` into a rebuilt DB.
// Streams the NDJSON and inserts with BOUND PARAMETERS through node:sqlite. Idempotent (INSERT OR IGNORE on the id PK).
// Does NOT touch the live extension — target is a plain sqlite file path.
//
// WHY BOUND PARAMETERS (2026-12-08, restore test on #188/2): the old version built SQL text and piped it to the sqlite3
// CLI, which ends a string at a NUL byte. 417 captured rows of 11-30 carry NULs in their bodies, so 26 of 197 segments
// failed with "Parse error near …" and their rows could not be restored. It also skipped unparsable lines silently.
// Now: lines split on "\n" only (JSON escapes every other control char), every value is bound, an unparsable line is
// counted and makes the run exit 2, so a restore can never look complete while it lost rows.
//
// Usage: node tools/restore-r-offline.mjs <backup.ndjson.zst> <target.sqlite>
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const BAK = process.argv[2], TARGET = process.argv[3];
if (!BAK || !TARGET) { console.error('usage: restore-r-offline.mjs <backup.ndjson.zst> <target.sqlite>'); process.exit(1); }

const COLS = ['id','ts','req_h','resp_h','s','v','url','method','page_url','tab_id','browser_ip','user_agent','req_body','op','app','origin','src_id','nbytes'];
const db = new DatabaseSync(TARGET);
db.exec(`CREATE TABLE IF NOT EXISTS r (id INTEGER PRIMARY KEY NOT NULL, ts TEXT, req_h TEXT, resp_h TEXT, s INTEGER, v TEXT, url text, method text, page_url text, tab_id INTEGER, browser_ip text, user_agent text, req_body TEXT, op TEXT, app TEXT, origin TEXT NOT NULL DEFAULT 'local', src_id INTEGER, nbytes INTEGER);`);
const ins = db.prepare(`INSERT OR IGNORE INTO r (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`);
const val = (o, c) => { const v = o[c]; if (v === undefined || v === null) return c === 'origin' ? 'local' : null;
  return (typeof v === 'object') ? JSON.stringify(v) : (typeof v === 'boolean' ? (v ? 1 : 0) : v); };

const zstd = spawn('zstd', ['-dc', BAK]);
let zerr = ''; zstd.stderr.on('data', (d) => { zerr += d; });
let total = 0, bad = 0, inBatch = 0, rest = Buffer.alloc(0);
db.exec('BEGIN');
const take = (buf) => {
  if (!buf.length) return;
  const s = buf.toString('utf8');
  if (!s.trim()) return;
  let o; try { o = JSON.parse(s); } catch { bad++; return; }
  ins.run(...COLS.map((c) => val(o, c))); total++;
  if (++inBatch >= 2000) { db.exec('COMMIT'); db.exec('BEGIN'); inBatch = 0; }
};
for await (const chunk of zstd.stdout) {
  let buf = rest.length ? Buffer.concat([rest, chunk]) : chunk, i;
  while ((i = buf.indexOf(10)) !== -1) { take(buf.subarray(0, i)); buf = buf.subarray(i + 1); }
  rest = Buffer.from(buf);
}
take(rest);
db.exec('COMMIT');
const code = await new Promise((res) => (zstd.exitCode !== null ? res(zstd.exitCode) : zstd.on('close', res)));
const n = db.prepare('SELECT COUNT(*) AS n FROM r').get().n;
console.log(`[restore-r-offline] restored ${total} rows → ${TARGET} (table now has ${n} rows)${bad ? `; ${bad} UNPARSABLE lines` : ''}`);
if (code !== 0) { console.error(`[restore-r-offline] zstd failed (${code}): ${zerr.slice(0, 200)}`); process.exit(1); }
if (bad) process.exit(2);
