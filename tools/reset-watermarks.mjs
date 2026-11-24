#!/usr/bin/env node
// reset-watermarks.mjs — after a snapshot RESTORE into a FRESH r, the restored rows carry req_ids
// from the OLD r id-space (millions), while the fresh r starts at id ~1. The snapshot ingest cursor
// is MAX(req_id) per table, so `WHERE req_id > <millions>` blocks ALL new materialization until the
// fresh r grows past the old max — the "NEW REACTIONS DEAD" catastrophe (2026-09-01).
//
// FIX: for every *_snapshot table that has a req_id column, set req_id = NULL wherever
// CAST(req_id AS INTEGER) > MAX(r.id). With a fresh/empty r (MAX = 0) this clears ALL restored
// req_ids, dropping each table's watermark to 0 so new small-id captures flow in immediately.
// NULL (not 0) is used so the rows are excluded from MAX(req_id) entirely (WHERE req_id IS NOT NULL).
// Idempotent: re-running only touches rows still above the current MAX(r.id).
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const DB = join(HERE, 'db.mjs');

function q(sql) {
  const r = spawnSync('node', [DB, '--json', sql], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000, env: process.env });
  try { return JSON.parse(r.stdout || '[]'); } catch { return []; }
}
function exec(sql) {
  const r = spawnSync('node', [DB, sql], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000, env: process.env });
  return r.stdout + (r.stderr || '');
}

const maxR = Number(q(`SELECT COALESCE(MAX(id),0) m FROM r`)[0]?.m ?? 0);
console.log(`[reset-watermarks] MAX(r.id) = ${maxR} — clearing any restored req_id above it`);

const tables = q(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%\\_snapshot' ESCAPE '\\' ORDER BY name`).map(r => r.name).filter(Boolean);
let touched = 0;
for (const t of tables) {
  const hasReq = q(`SELECT COUNT(*) c FROM pragma_table_info('${t}') WHERE name='req_id'`)[0]?.c;
  if (!hasReq) { console.log(`  ${t}: no req_id — skip`); continue; }
  const before = q(`SELECT MAX(CAST(req_id AS INTEGER)) w, COUNT(*) n FROM "${t}"`)[0] || {};
  if (before.w == null) { console.log(`  ${t}: watermark already NULL (n=${before.n})`); continue; }
  if (Number(before.w) <= maxR) { console.log(`  ${t}: wm=${before.w} <= ${maxR} — OK, no reset`); continue; }
  // Clear req_ids above MAX(r.id) so they no longer set the cursor.
  exec(`UPDATE "${t}" SET req_id = NULL WHERE CAST(req_id AS INTEGER) > ${maxR}`);
  const after = q(`SELECT MAX(CAST(req_id AS INTEGER)) w FROM "${t}"`)[0]?.w;
  console.log(`  ${t}: wm ${before.w} -> ${after == null ? 'NULL' : after}  (RESET)`);
  touched++;
}
console.log(`[reset-watermarks] done — reset ${touched} table(s). New captures will now materialize.`);
