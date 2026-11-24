#!/usr/bin/env node
// new-app-migration.mjs — scaffold an app schema migration from the schema/ change you just made.
//
//   node tools/new-app-migration.mjs <appDir> --init                 adopt migrations (records the current
//                                                                    schema as version 0 'baseline')
//   node tools/new-app-migration.mjs <appDir> <short_name> [--data] [--destructive "<why>"]
//   node tools/new-app-migration.mjs <appDir> --rebaseline           RESTART the history (#185): epoch+1, one
//                                                                    baseline = the last recorded schema, and the
//                                                                    old migration files DELETED. For an export
//                                                                    tree (the public repo), never the private repo
//                                                                    before the coordinated cutover: installs adopt
//                                                                    the new epoch on their next boot.
//
// Workflow: edit the app's schema/*.TABLE.sql / *.INDEX.sql as usual (it stays the fresh-install
// definition), then run this. It diffs schema/ against the last recorded version, writes
// migrations/NNNN_<short_name>.up.sql + .down.sql (UP = old → new, DOWN = new → old), appends the new
// version to migrations/schema-history.json, and runs the checker. Review the generated SQL — the
// checker executes it, but meaning (e.g. backfilling a new column) is yours.
//   --data          a data-only migration (no schema change): writes empty templates to fill in.
//   --destructive   force "-- @destructive: yes — <why>" (otherwise derived: dropping a table/column
//                   is destructive; adding is not).
// <appDir> may be the ENGINE repo root (sql/schema + sql/migrations): `node tools/new-app-migration.mjs . <name>`.
// Things SQLite cannot do with ALTER (changing a column's type/constraints, UNIQUE changes) are
// written as TODO blocks that the checker refuses until you write the table rebuild.
import { readAppSource, loadSchemaSpec } from './app-schema-lib.mjs';
import { checkApp } from './check-app-migrations.mjs';
import {
  parseMigrationFiles, validateHistory, diffSpecs, isEmptyDiff, columnDef, synthCreateTable, objectName,
  schemaPhase, HISTORY_FILE, bigTableRewrites,
} from '../src/shared/app-schema.js';
import { writeFileSync, mkdirSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';

const die = (m) => { console.error(`new-app-migration: ${m}`); process.exit(1); };
const args = process.argv.slice(2);
const appDir = args[0];
if (!appDir || !existsSync(join(appDir, 'manifest.json'))) die('usage: new-app-migration.mjs <appDir> (--init | --rebaseline | <short_name> [--data] [--destructive "<why>"])');
const flag = (k) => args.includes(k);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };

const src = readAppSource(appDir, null);
const migDirAbs = join(appDir, src.migDir);
const histPath = join(migDirAbs, HISTORY_FILE);
const pkg = parseMigrationFiles(src.fileTexts, src.migDir);

if (flag('--init')) {
  if (pkg.history) die(`${histPath} already exists — this app is already migration-managed`);
  const cur = await loadSchemaSpec(src, null);
  if (cur.errors.length) die(`schema files failed to load:\n  ${cur.errors.join('\n  ')}`);
  mkdirSync(migDirAbs, { recursive: true });
  const history = { format: 1, entries: [{ id: 0, name: 'baseline', destructive: false, createdAt: new Date().toISOString(), spec: cur.spec }] };
  writeFileSync(histPath, JSON.stringify(history, null, 1) + '\n');
  console.log(`[new-app-migration] ${basename(resolve(appDir))}: adopted migrations — baseline = ${Object.keys(cur.spec.tables).length} tables, ${Object.keys(cur.spec.indexes).length} indexes → ${histPath}`);
  process.exit(0);
}

if (flag('--rebaseline')) {
  if (!pkg.history) die(`not migration-managed — nothing to re-baseline (use --init)`);
  const verr = [...pkg.errors, ...validateHistory(pkg.history, pkg.migrations)];
  if (verr.length) die(`existing migrations are invalid — fix them first:\n  ${verr.join('\n  ')}`);
  const ents = pkg.history.entries, last = ents[ents.length - 1];
  // The baseline must be the last RECORDED schema, byte for byte (the checker and every install's adopt match
  // compare against it), and schema/ must not hold an unrecorded change on top of it.
  const cur = await loadSchemaSpec(src, pkg.history);
  if (cur.errors.length) die(`schema files failed to load:\n  ${cur.errors.join('\n  ')}`);
  if (!isEmptyDiff(diffSpecs(last.spec, cur.spec))) die(`schema/ differs from the last recorded version (${last.id} '${last.name}') — record that change as a migration first, then re-baseline`);
  const epoch = Number(pkg.history.epoch || 0) + 1;
  const removed = [];
  for (const f of readdirSync(migDirAbs)) if (/^\d{4}_[a-z0-9_]+\.(up|down)\.sql$/.test(f)) { unlinkSync(join(migDirAbs, f)); removed.push(f); }
  const history = { format: 1, epoch, entries: [{ id: 0, name: 'baseline', destructive: false, createdAt: new Date().toISOString(), spec: last.spec }] };
  writeFileSync(histPath, JSON.stringify(history, null, 1) + '\n');
  console.log(`[new-app-migration] ${basename(resolve(appDir))}: re-baselined to epoch ${epoch} — baseline = entry ${last.id} ('${last.name}'), ${removed.length} old migration file(s) removed`);
  process.exit(0);
}

const name = args[1];
if (!name || name.startsWith('--')) die('give a short_name (lowercase, digits, underscores), e.g. add_dry_visits');
if (!/^[a-z0-9][a-z0-9_]*$/.test(name)) die(`bad name '${name}' — lowercase letters, digits, underscores`);
if (!pkg.history) die(`not migration-managed yet — run: node tools/new-app-migration.mjs ${appDir} --init`);
const verr = [...pkg.errors, ...validateHistory(pkg.history, pkg.migrations)];
if (verr.length) die(`existing migrations are invalid — fix them first:\n  ${verr.join('\n  ')}`);

const entries = pkg.history.entries;
const prev = entries[entries.length - 1].spec;
const cur = await loadSchemaSpec(src, pkg.history);
if (cur.errors.length) die(`schema files failed to load:\n  ${cur.errors.join('\n  ')}`);
const next = cur.spec;
const ch = diffSpecs(prev, next);
if (isEmptyDiff(ch) && !flag('--data')) die('schema/ matches the last recorded version — nothing to migrate (use --data for a data-only migration)');

const q = (n) => `"${n}"`;
const tableDdl = (t) => {   // the exact CREATE from schema/ for a new table
  for (const [p, txt] of Object.entries(src.fileTexts)) if (schemaPhase(p) === 'TABLE' && objectName(txt) === t) return txt.replace(/^--[^\n]*\(SQLite\)\s*\n/, '').trim().replace(/;\s*$/, '');
  return synthCreateTable(t, next.tables[t]);
};
const up = [], down = [], todo = [];
const dropped = [];

// UP: drop/replace indexes first (DROP COLUMN fails while an index uses the column)
for (const i of [...ch.dropIndexes, ...ch.changedIndexes]) { up.push(`DROP INDEX IF EXISTS ${q(i)}`); }
for (const [t, c] of ch.dropColumns) { up.push(`ALTER TABLE ${q(t)} DROP COLUMN ${q(c)}`); dropped.push(`column ${t}.${c}`); }
for (const t of ch.dropTables) { up.push(`DROP TABLE ${q(t)}`); dropped.push(`table ${t}`); }
for (const t of ch.addTables) up.push(tableDdl(t));
for (const [t, c] of ch.addColumns) up.push(`ALTER TABLE ${q(t)} ADD COLUMN ${columnDef(c, next.tables[t].columns[c], { forAlter: true })}`);
for (const i of [...ch.addIndexes, ...ch.changedIndexes]) up.push(next.indexes[i].ddl);
for (const [t, c] of ch.changedColumns) todo.push(`column ${t}.${c} changed: ${JSON.stringify(prev.tables[t].columns[c])} → ${JSON.stringify(next.tables[t].columns[c])}`);
for (const t of ch.uniquesChanged) todo.push(`UNIQUE constraints of ${t} changed: ${JSON.stringify(prev.tables[t].uniques)} → ${JSON.stringify(next.tables[t].uniques)}`);

// DOWN: exact inverse, reverse order
for (const i of [...ch.addIndexes, ...ch.changedIndexes]) down.push(`DROP INDEX IF EXISTS ${q(i)}`);
for (const [t, c] of ch.addColumns) down.push(`ALTER TABLE ${q(t)} DROP COLUMN ${q(c)}`);
for (const t of ch.addTables) down.push(`DROP TABLE ${q(t)}`);
for (const t of ch.dropTables) down.push('-- recreated from the recorded schema (column comments / CHECK constraints are not preserved)\n' + synthCreateTable(t, prev.tables[t]));
for (const [t, c] of ch.dropColumns) down.push(`ALTER TABLE ${q(t)} ADD COLUMN ${columnDef(c, prev.tables[t].columns[c], { forAlter: true })}`);
for (const i of [...ch.dropIndexes, ...ch.changedIndexes]) down.push(prev.indexes[i].ddl);

const destructiveWhy = opt('--destructive') || (dropped.length ? `drops ${dropped.join(', ')} — the down recreates the structure but not its data` : '');
const destructive = !!destructiveWhy;
const id = entries.length;
const base = `${String(id).padStart(4, '0')}_${name}`;
const todoBlock = todo.length ? `-- TODO: SQLite cannot ALTER these — write a table rebuild (CREATE <t>__new …; INSERT INTO <t>__new SELECT …; DROP TABLE <t>; ALTER TABLE <t>__new RENAME TO <t>; recreate its indexes), and the inverse in the down:\n${todo.map((t) => `--   ${t}`).join('\n')}\n` : '';
const dataTodo = flag('--data') && isEmptyDiff(ch) ? '-- TODO: write the data migration (UPDATE / INSERT …)\n' : '';
const header = `-- @destructive: ${destructive ? `yes — ${destructiveWhy}` : 'no'}\n-- @description: ${name} (generated by tools/new-app-migration.mjs — review before publishing)\n`;
// A generated UP that rewrites a big table (engine: r) is left with a TODO the checker refuses: either
// restructure it (additive + background backfill) or declare "-- @heavy: yes — <why>" and remove the TODO.
const heavyHits = bigTableRewrites(up.join(';\n'), src.manifest?.bigTables || []);
const heavyTodo = heavyHits.length ? `-- TODO: this UP rewrites/scans a big table — on a peer it would hold the DB for the whole table:\n${heavyHits.map((h) => `--   ${h}`).join('\n')}\n-- Prefer an additive change + resumable background backfill; otherwise add "-- @heavy: yes — <why>" (waits for consent) and delete this TODO.\n` : '';
const body = (stmts) => stmts.map((s) => s + ';').join('\n\n') + (stmts.length ? '\n' : '');
mkdirSync(migDirAbs, { recursive: true });
writeFileSync(join(migDirAbs, `${base}.up.sql`), header + heavyTodo + todoBlock + dataTodo + body(up));
writeFileSync(join(migDirAbs, `${base}.down.sql`), `-- down of ${base}: restores schema version ${id - 1} ('${entries[id - 1].name}')\n` + todoBlock + (flag('--data') && isEmptyDiff(ch) ? '-- TODO: undo the data migration\n' : '') + body(down));
pkg.history.entries.push({ id, name, destructive, createdAt: new Date().toISOString(), spec: next });
writeFileSync(histPath, JSON.stringify(pkg.history, null, 1) + '\n');
console.log(`[new-app-migration] wrote ${src.migDir}/${base}.up.sql + .down.sql (${up.length} up / ${down.length} down statement(s), destructive=${destructive ? 'yes' : 'no'}) and history entry ${id}`);
if (todo.length || dataTodo || heavyTodo) console.log('[new-app-migration] contains TODO — fill it in; the checker will refuse it until then');

const r = await checkApp(appDir, {});
for (const w of r.warnings) console.log(`[migrations] warning: ${w}`);
if (r.errors.length) { console.error('[migrations] checker:'); for (const e of r.errors) console.error(`  ✗ ${e}`); process.exit(1); }
for (const n of r.notes) console.log(`[migrations] ✓ ${n}`);
