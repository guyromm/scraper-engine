// Node-side helpers for app schema migrations: load an app's schema (working tree or a git commit)
// into an in-memory SQLite exactly as the engine would (same prefixing, same statement splitter —
// src/shared/app-schema.js), and VERIFY migrations by executing them. Used by
// tools/check-app-migrations.mjs (the push gate) and tools/new-app-migration.mjs (the scaffolder).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  objectName, schemaPhase, makePrefixer, splitStatements, introspectSpec, compareSpecs, buildFromSpec,
  historyObjectNames, parseMigrationFiles, MIGRATIONS_DIR_DEFAULT,
} from '../src/shared/app-schema.js';

// node:sqlite prints an ExperimentalWarning on load — noise in a CLI/hook. Drop the default printer
// BEFORE loading it (a static import would be hoisted above this line).
process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

// ---- source access ----

export const ENGINE_SCHEMA_DIR = 'sql/schema';
export const ENGINE_MIGRATIONS_DIR = 'sql/migrations';
// Tables too big to rewrite at boot: an engine migration that rewrites one must declare @heavy.
export const ENGINE_BIG_TABLES = ['r'];
export function engineManifest() {
  return { engine: true, engineApi: 'engine', scraperId: 'engine', tablePrefix: '',
    schema: { dir: ENGINE_SCHEMA_DIR }, migrations: { dir: ENGINE_MIGRATIONS_DIR }, bigTables: ENGINE_BIG_TABLES };
}

// Read the files that matter (manifest.json, schema dir, migrations dir) from the working tree (rev
// null) or from a commit. Returns { manifest, fileTexts: {repoRelPath: text}, schemaDir, migDir }.
export function readAppSource(repoDir, rev = null) {
  const read = (p) => {
    if (rev) {
      try { return execFileSync('git', ['-C', repoDir, 'show', `${rev}:${p}`], { encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch { return null; }
    }
    const abs = join(repoDir, p);
    return existsSync(abs) ? readFileSync(abs, 'utf8') : null;
  };
  const mtext = read('manifest.json');
  let manifest = null;
  try { manifest = mtext ? JSON.parse(mtext) : null; } catch { manifest = null; }
  // THE ENGINE REPO IS A PACKAGE TOO (2026-10-08): its manifest.json is the CHROME EXTENSION manifest
  // (no engineApi), and its schema is sql/schema/ (unprefixed engine core) + sql/migrations/. A synthetic
  // app manifest lets the same checker/scaffolder/verifier handle it.
  if (!manifest?.engineApi && read(`${ENGINE_SCHEMA_DIR}/_meta.TABLE.sql`) != null) manifest = engineManifest();
  const schemaDir = String(manifest?.schema?.dir || 'schema').replace(/\/$/, '');
  const migDir = String(manifest?.migrations?.dir || MIGRATIONS_DIR_DEFAULT).replace(/\/$/, '');
  const list = (dir) => {
    if (rev) {
      try {
        return execFileSync('git', ['-C', repoDir, 'ls-tree', '-r', '--name-only', rev, '--', dir + '/'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
          .split('\n').filter(Boolean);
      } catch { return []; }
    }
    const abs = join(repoDir, dir);
    if (!existsSync(abs)) return [];
    const out = [];
    for (const f of readdirSync(abs)) { const p = join(abs, f); if (statSync(p).isFile()) out.push(relative(repoDir, p)); }
    return out;
  };
  const fileTexts = {};
  for (const p of [...list(schemaDir), ...list(migDir)]) { const t = read(p); if (t != null) fileTexts[p] = t; }
  return { manifest, fileTexts, schemaDir, migDir };
}

// ---- in-memory DB ----

export function memDb() {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    q: async (sql) => db.prepare(sql).all(),
    exec: async (sql) => { db.exec(sql); },
    run: (sql, params) => db.prepare(sql).run(...params),
    close: () => db.close(),
  };
}

// The prefixer the engine would build for this package: schema object names + every name the
// schema history ever declared (so a migration that drops/renames an old table is prefixed too).
export function packagePrefixer(src, history) {
  const names = new Set();
  for (const [p, t] of Object.entries(src.fileTexts)) if (p.startsWith(src.schemaDir + '/') && schemaPhase(p)) { const n = objectName(t); if (n) names.add(n); }
  for (const n of historyObjectNames(history)) names.add(n);
  return makePrefixer(src.manifest?.tablePrefix || '', names);
}

// Execute the app's TABLE + INDEX/CONSTRAINT files (views are irrelevant to the stored schema) into a
// fresh in-memory DB with the engine's prefixing, then introspect. Returns { spec, tables, errors }.
export async function loadSchemaSpec(src, history = null) {
  const prefix = src.manifest?.tablePrefix || '';
  const xf = packagePrefixer(src, history);
  const files = Object.entries(src.fileTexts).filter(([p]) => p.startsWith(src.schemaDir + '/') && schemaPhase(p));
  const errors = [];
  const tables = [];
  const m = memDb();
  try {
    for (const phase of ['TABLE', 'INDEX']) {
      for (const [p, t] of files.filter(([fp]) => schemaPhase(fp) === phase).sort((a, b) => a[0].localeCompare(b[0]))) {
        if (phase === 'TABLE') { const n = objectName(t); if (n) tables.push(n); }
        try { for (const s of splitStatements(xf(t))) await m.exec(s); }
        catch (e) { errors.push(`${p}: ${e.message}`); }
      }
    }
    const spec = await introspectSpec(m.q, { prefix, tables });
    return { spec, tables, errors };
  } finally { m.close(); }
}

// ---- verification ----

function seedValue(type) {
  const t = String(type || '').toUpperCase();
  if (t.includes('INT')) return 7;
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB') || t.includes('NUM') || t.includes('DEC')) return 1.5;
  if (t.includes('BLOB')) return new Uint8Array([0]);
  return 'seed';
}

// Insert one synthetic row into every table of `spec` (prefixed). Returns the set of tables seeded.
function seedRows(m, spec, prefix) {
  const seeded = [];
  for (const [t, v] of Object.entries(spec.tables)) {
    const cols = Object.keys(v.columns);
    if (!cols.length) continue;
    try {
      m.run(`INSERT INTO "${prefix + t}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`, cols.map((c) => seedValue(v.columns[c].type)));
      seeded.push(t);
    } catch { /* CHECK / FK constraints the synthetic row can't satisfy — table not round-trip-checked */ }
  }
  return seeded;
}
function readRows(m, spec, prefix, tables) {
  const out = {};
  for (const t of tables) {
    const cols = Object.keys(spec.tables[t].columns);
    try { out[t] = JSON.stringify(m.db.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(',')} FROM "${prefix + t}"`).all()); }
    catch (e) { out[t] = `ERR ${e.message}`; }
  }
  return out;
}

/**
 * Verify ONE migration by executing it: build `prev` (its spec), seed a row per table, run UP and
 * require the schema to equal `next`, run DOWN and require it to equal `prev`; for a migration
 * declared NON-destructive, every seeded row must also survive the up→down round trip unchanged.
 * Returns { errors, warnings }.
 */
export async function verifyMigration({ prev, next, mig, prefix, xf }) {
  const errors = [], warnings = [];
  const tag = `${String(mig.id).padStart(4, '0')}_${mig.name}`;
  const m = memDb();
  try {
    await buildFromSpec(m.exec, prev, prefix);
    const seeded = seedRows(m, prev, prefix);
    const before = readRows(m, prev, prefix, seeded);
    const allTables = [...new Set([...Object.keys(prev.tables), ...Object.keys(next.tables)])];
    try { for (const s of splitStatements(xf(mig.up))) await m.exec(s); }
    catch (e) { errors.push(`${tag}: UP failed: ${e.message}`); return { errors, warnings }; }
    const afterUp = await introspectSpec(m.q, { prefix, tables: allTables });
    const cu = compareSpecs(next, afterUp, { label: `${tag} after UP` });
    errors.push(...cu.errors); warnings.push(...cu.warnings);
    try { for (const s of splitStatements(xf(mig.down))) await m.exec(s); }
    catch (e) { errors.push(`${tag}: DOWN failed: ${e.message}`); return { errors, warnings }; }
    const afterDown = await introspectSpec(m.q, { prefix, tables: allTables });
    const cd = compareSpecs(prev, afterDown, { label: `${tag} after DOWN` });
    errors.push(...cd.errors); warnings.push(...cd.warnings);
    if (!mig.destructive) {
      const after = readRows(m, prev, prefix, seeded);
      for (const t of seeded) {
        if (before[t] !== after[t]) errors.push(`${tag}: declared NON-destructive, but data in ${t} did not survive UP→DOWN (before ${before[t]} / after ${after[t]}). Mark it "-- @destructive: yes — <why>" or fix the down.`);
      }
    }
    if (!errors.length && mig.destructive === false && /\b(DROP\s+TABLE|DROP\s+COLUMN|DELETE\s+FROM)\b/i.test(mig.up)) {
      warnings.push(`${tag}: UP contains DROP/DELETE but is declared non-destructive — the round-trip check passed, but double-check`);
    }
  } finally { m.close(); }
  return { errors, warnings };
}

// Short human summary of a spec diff (for error messages).
export function summarizeCompare(errors, max = 12) {
  const shown = errors.slice(0, max).map((e) => '    - ' + e).join('\n');
  return errors.length > max ? `${shown}\n    … and ${errors.length - max} more` : shown;
}

export { parseMigrationFiles };
