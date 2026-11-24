#!/usr/bin/env node
// restore-config.mjs — counterpart to backup-config.mjs. Reads config-backup.json and restores the
// target/config tables + config _meta keys into the live extension DB via db.mjs (db:exec-batch).
// Uses INSERT OR IGNORE for target tables (never clobbers newer rows), and _meta upserts for config
// keys. Does NOT touch the scraper registry (apps are enabled separately) beyond a safety no-op.
//
// Usage: node tools/restore-config.mjs <backupDir-or-config-backup.json>
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const IN = process.argv[2];
if (!IN) { console.error('usage: restore-config.mjs <backupDir|config-backup.json>'); process.exit(1); }
const FILE = existsSync(IN) && statSync(IN).isDirectory() ? join(IN, 'config-backup.json') : IN;
if (!existsSync(FILE)) { console.error('not found:', FILE); process.exit(1); }
const HERE = dirname(fileURLToPath(import.meta.url));
const DB = join(HERE, 'db.mjs');
const cfg = JSON.parse(readFileSync(FILE, 'utf8'));

// run a batch of SQL statements through db.mjs exec-batch (one CDP round-trip, one transaction).
// The worker's execBatch destructures { sql, params } per statement, so wrap bare SQL strings.
function execBatch(stmts) {
  if (!stmts.length) return;
  const statements = stmts.map((s) => typeof s === 'string' ? { sql: s, params: [] } : s);
  const payload = JSON.stringify({ type: 'db:exec-batch', statements });
  const r = spawnSync('node', [join(HERE, 'ext-msg.mjs'), '-'], { input: payload, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120000, env: process.env });
  if (r.status !== 0) { console.error('exec-batch failed:', (r.stderr || r.stdout || '').slice(0, 300)); }
  return r.stdout;
}

const sqlLit = (v) => v === null || v === undefined ? 'NULL' : (typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

let total = 0;
// Skip the scraper registry (apps are enabled via scraper:enable, which sets installed_sha/enabled
// correctly). Restoring it here could stamp a stale enabled/sha. All the rest are pure config data.
const SKIP = new Set(['scraper']);
for (const [table, rows] of Object.entries(cfg.tables || {})) {
  if (SKIP.has(table) || !rows.length) continue;
  const cols = Object.keys(rows[0]);
  const stmts = rows.map((row) => {
    const vals = cols.map((c) => sqlLit(row[c])).join(',');
    return `INSERT OR IGNORE INTO "${table}" (${cols.map(c => `"${c}"`).join(',')}) VALUES (${vals})`;
  });
  // chunk to keep each batch modest
  for (let i = 0; i < stmts.length; i += 200) execBatch(stmts.slice(i, i + 200));
  console.log(`  ${table}: restored ${rows.length} rows (INSERT OR IGNORE)`);
  total += rows.length;
}

// _meta config keys — upsert (config, not data; safe to set current)
const metaStmts = Object.entries(cfg.metaConfig || {}).map(([k, v]) =>
  `INSERT INTO _meta (key,value) VALUES (${sqlLit(k)},${sqlLit(v)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
if (metaStmts.length) { execBatch(metaStmts); console.log(`  _meta: set ${metaStmts.length} config keys`); }

console.log(`[restore-config] done — ${total} config rows + ${metaStmts.length} meta keys from ${FILE}`);
