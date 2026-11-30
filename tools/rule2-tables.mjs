#!/usr/bin/env node
// RULE-2 ALLOW-LIST EDITOR (#393, review #128): which per-sighting tables also ingest a peer's OLDER / in-between
// sightings (_meta.p2p_ingest_rule2_tables, a JSON array; see RULE2_TABLES_DEFAULT in src/shared/range-download.js).
// The list is per host and was edited by hand with SQL; this tool checks each table before it goes on the list:
// it must exist in the live DB and be per-sighting by its app manifest (the conflict tuple includes observedAt),
// because rule 2 does nothing for any other table. It prints the list before and after. Every added table re-analyses
// all of a peer's ranges and pulls the missing sightings; the p2p-node free-space guard (p2p_rule2_min_headroom_bytes)
// holds those back while OPFS headroom is low.
//
// Usage: node tools/rule2-tables.mjs                       (print the list)
//        node tools/rule2-tables.mjs --add T [T ...]       (add tables; full live names, e.g. yad2_vehicles_cars_results_all_snapshot)
//        node tools/rule2-tables.mjs --remove T [T ...]
//        add --dry-run to print the new list without writing it.
// CDP_PORT picks the instance, as for tools/db.mjs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRule2Tables, conflictKeepsRowPerSighting } from '../src/shared/range-download.js';

const ROOT = process.env.ENGINE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const listAfter = (flag) => { const i = args.indexOf(flag); if (i < 0) return []; const out = []; for (const a of args.slice(i + 1)) { if (a.startsWith('--')) break; out.push(a); } return out; };
const add = listAfter('--add'), remove = listAfter('--remove');

function db(sql, params) {
  const a = [path.join(ROOT, 'tools', 'db.mjs'), '--json'];
  let tmp = null;
  if (params) { tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rule2-')), 'p.json'); fs.writeFileSync(tmp, JSON.stringify(params)); a.push('--params-file', tmp); }
  try {
    const out = execFileSync('node', [...a, sql], { encoding: 'utf8', timeout: 60000 });
    const i = out.indexOf('[');
    return i >= 0 ? JSON.parse(out.slice(i)) : [];
  } finally { if (tmp) fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); }
}

// Live table name -> { conflict, observedAt } from the app manifests' snapshotMap (prefix applied), as the ingest sees it.
function manifestTables() {
  const out = new Map();
  for (const slug of fs.readdirSync(path.join(ROOT, 'apps'))) {
    const mf = path.join(ROOT, 'apps', slug, 'manifest.json');
    if (slug.startsWith('.') || !fs.existsSync(mf)) continue;
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    for (const s of (m.snapshotMap || m.snapshots?.tables || [])) if (s.table && s.conflict) out.set((m.tablePrefix || '') + s.table, { conflict: s.conflict, observedAt: s.observedAt || 'seen_at' });
  }
  return out;
}

const raw = db(`SELECT value FROM _meta WHERE key = 'p2p_ingest_rule2_tables'`)[0]?.value ?? null;
const before = parseRule2Tables(raw);
console.log(`now (${raw == null ? 'unset, default' : 'set'}): ${JSON.stringify(before)}`);
if (!add.length && !remove.length) process.exit(0);

const mt = manifestTables();
const live = new Set(db(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%_snapshot'`).map((r) => r.name));
const bad = [];
for (const t of add) {
  const m = mt.get(t);
  if (!live.has(t)) bad.push(`${t}: no such table in the live DB`);
  else if (!m) bad.push(`${t}: no app manifest declares it`);
  else if (!conflictKeepsRowPerSighting(m.conflict, m.observedAt)) bad.push(`${t}: not per-sighting (conflict ${m.conflict}), rule 2 does nothing for it`);
}
if (bad.length) { console.error('refused:\n  ' + bad.join('\n  ')); process.exit(1); }

const after = [...new Set([...before.filter((t) => !remove.includes(t)), ...add])];
console.log(`new: ${JSON.stringify(after)}`);
if (dry) { console.log('dry run, nothing written'); process.exit(0); }
db(`INSERT INTO _meta (key, value) VALUES ('p2p_ingest_rule2_tables', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [JSON.stringify(after)]);
const check = parseRule2Tables(db(`SELECT value FROM _meta WHERE key = 'p2p_ingest_rule2_tables'`)[0]?.value ?? null);
console.log(`written: ${JSON.stringify(check)}`);
console.log('takes effect on the next snapshot-registry refresh (snap:tables); ranges analysed before are re-analysed under rule 2');
