#!/usr/bin/env node
// check-app-migrations.mjs — the PUSH GATE for app schema changes.
//
//   node tools/check-app-migrations.mjs <appDir> [--rev <commit>] [--base <commit>] [--quiet]
//
// Fails (exit 1) unless the app's schema at <rev> (default: working tree) is fully accounted for by
// migrations:
//   1. the app is migration-managed (migrations/schema-history.json exists — create it once with
//      `node tools/new-app-migration.mjs <appDir> --init`);
//   2. every migration is a PAIR (NNNN_name.up.sql + .down.sql), numbered 0001.. contiguously, and its
//      UP declares "-- @destructive: yes — <why> | no";
//   3. schema-history.json lists exactly those migrations, and its LAST entry equals the schema the
//      schema/ files define — i.e. schema/ was not changed without a migration;
//   4. every migration is EXECUTED against its predecessor schema: UP must produce the next recorded
//      schema, DOWN must restore the previous one, and a migration declared non-destructive must
//      carry every pre-existing row through UP→DOWN unchanged;
//   5. with --base (the already-published commit): no published migration was edited or removed;
//      unless the history's epoch stepped by 1 (a re-baseline), whose entry 0 must equal the base's last schema;
//   6. (engine) an UP that rewrites/scans a big table (`r`) is declared "-- @heavy: yes — <why>".
//
// <appDir> may also be the ENGINE repo root: its package is sql/schema/ + sql/migrations/ (detected by
// tools/app-schema-lib.mjs readAppSource), gated by the same rules — docs/APP-SCHEMA-MIGRATIONS.md.
//
// Wired into: tools/app.mjs push, tools/git-remote-p2p.mjs push, and the app repos' pre-push hook
// (tools/install-app-hooks.sh). Emergency override: ALLOW_UNMIGRATED_SCHEMA=1 (loud, never default).
// See docs/APP-SCHEMA-MIGRATIONS.md.
import { readAppSource, loadSchemaSpec, verifyMigration, packagePrefixer, summarizeCompare } from './app-schema-lib.mjs';
import { parseMigrationFiles, validateHistory, compareSpecs, bigTableRewrites } from '../src/shared/app-schema.js';
import { resolve, basename } from 'node:path';

export async function checkApp(appDir, { rev = null, base = null } = {}) {
  const errors = [], warnings = [], notes = [];
  const src = readAppSource(appDir, rev);
  const app = src.manifest?.engine ? 'engine' : basename(resolve(appDir));
  if (!src.manifest) return { skipped: `${app}: no manifest.json — not an engine app`, errors, warnings, notes };
  if (!src.manifest.engineApi) return { skipped: `${app}: manifest has no engineApi — not an engine app`, errors, warnings, notes };

  const pkg = parseMigrationFiles(src.fileTexts, src.migDir);
  if (!pkg.history && !pkg.migrations.length) {
    errors.push(`${app} is not migration-managed (no ${src.migDir}/schema-history.json). Adopt once with:\n      node tools/new-app-migration.mjs ${appDir} --init`);
    return { errors, warnings, notes };
  }
  errors.push(...pkg.errors, ...validateHistory(pkg.history, pkg.migrations));
  if (errors.length) return { errors, warnings, notes };

  const entries = pkg.history.entries;
  const prefix = src.manifest.tablePrefix || '';
  const xf = packagePrefixer(src, pkg.history);

  // (3) schema/ must equal the last recorded version
  const cur = await loadSchemaSpec(src, pkg.history);
  for (const e of cur.errors) errors.push(`schema file failed to load: ${e}`);
  const last = entries[entries.length - 1];
  const drift = compareSpecs(last.spec, cur.spec, { label: 'schema/' });
  if (drift.errors.length) {
    errors.push(`schema/ was changed without a migration (it no longer matches schema-history entry ${last.id} '${last.name}'):\n${summarizeCompare(drift.errors)}\n    → create one: node tools/new-app-migration.mjs ${appDir} <short_name>`);
  }

  // (4) execute every migration
  // APP SNAPSHOT TABLES ARE BIG (2026-11-01). Apps declare no bigTables, so an index build on a multi-GB *_snapshot
  // passed this gate and every push path, then ran unattended on each peer (yad2 0006: 711 s on dev-b's ~75 GB
  // recommendations snapshot, no capture meanwhile). Every *_snapshot table now counts, for migrations created after
  // this rule (published ones are immutable, so they are not re-judged). Such a migration needs
  // "-- @heavy: yes — <why>" and then waits for consent on each peer where the table is big.
  const SNAPSHOT_RULE_SINCE = '2026-11-01T21:00:00Z';
  const snapTables = Object.keys(cur.spec?.tables || last.spec?.tables || {}).filter((t) => /_snapshot$/.test(t));
  for (let i = 1; i < entries.length; i++) {
    const mig = pkg.migrations[i - 1];
    const bigTables = String(entries[i].createdAt || '') >= SNAPSHOT_RULE_SINCE ? [...new Set([...(src.manifest.bigTables || []), ...snapTables])] : (src.manifest.bigTables || []);
    // A table this migration CREATES is empty when its UP runs, so its indexes cost nothing (2026-11-02: facebook 0010
    // creating group_posts_snapshot + 3 indexes was refused as heavy). Only tables of the previous version can be big.
    const prevTables = new Set(Object.keys(entries[i - 1].spec?.tables || {}));
    const upBig = bigTables.filter((t) => prevTables.has(t) || !snapTables.includes(t));
    const r = await verifyMigration({ prev: entries[i - 1].spec, next: entries[i].spec, mig, prefix, xf });
    errors.push(...r.errors); warnings.push(...r.warnings);
    // (4b) BIG-TABLE REWRITES must be declared @heavy — they wait for consent instead of running
    //      unattended at boot, where they would hold the single DB connection for the whole table.
    const tg = `${String(mig.id).padStart(4, '0')}_${mig.name}`;
    const upHits = bigTableRewrites(mig.up || '', upBig);
    if (upHits.length && !mig.heavy) errors.push(`${tg}: UP rewrites/scans a big table but is not declared heavy:\n${upHits.map((h) => '      - ' + h).join('\n')}\n    → prefer an additive change + a resumable background backfill (see r.op / r.app in src/db/migrations.js); if the rewrite is truly needed add "-- @heavy: yes — <what and why>" (it will then wait for consent on every peer)`);
    const downHits = bigTableRewrites(mig.down || '', bigTables);
    if (downHits.length) warnings.push(`${tg}: DOWN rewrites a big table (${downHits.join('; ')}) — a rollback will hold the DB for the whole table`);
  }
  notes.push(`${app}: schema version ${last.id} ('${last.name}'), ${pkg.migrations.length} migration(s) verified (${pkg.migrations.filter((m) => m.destructive).length} destructive)`);

  // (5) immutability of what is already published
  if (base) {
    const bsrc = readAppSource(appDir, base);
    const bpkg = parseMigrationFiles(bsrc.fileTexts, bsrc.migDir);
    const bEpoch = Number(bpkg.history?.epoch || 0), nEpoch = Number(pkg.history?.epoch || 0);
    const bents0 = bpkg.history?.entries || [];
    if (nEpoch < bEpoch) errors.push(`schema-history epoch went DOWN (${bEpoch} -> ${nEpoch}); an epoch never decreases`);
    else if (nEpoch > bEpoch) {
      // A RE-BASELINE (#185): the published migrations are retired as a whole, so (5) does not apply to them.
      // What must hold instead: the new history's entry 0 equals the base's LAST schema exactly, so every
      // install at the base's head adopts the new history in place (the runner matches live tables to it).
      // Anything else would block the re-baseline on those installs.
      if (nEpoch !== bEpoch + 1) errors.push(`schema-history epoch jumped ${bEpoch} -> ${nEpoch}; a re-baseline steps it by exactly 1`);
      const bLast = bents0[bents0.length - 1];
      if (!bLast || !entries[0] || JSON.stringify(entries[0].spec) !== JSON.stringify(bLast.spec)) {
        errors.push(`re-baseline: the new baseline (entry 0) must equal the published schema at the base's last entry ${bLast ? `${bLast.id} ('${bLast.name}')` : ''} exactly; installs at the base's head would not match it and their re-baseline would block`);
      }
      notes.push(`re-baseline: epoch ${bEpoch} -> ${nEpoch}; ${bpkg.migrations.length} published migration(s) retired, baseline = base entry ${bLast?.id}`);
      return { errors, warnings, notes, label: app };
    }
    const now = new Map(pkg.migrations.map((m) => [m.id, m]));
    for (const bm of bpkg.migrations) {
      const tag = `${String(bm.id).padStart(4, '0')}_${bm.name}`;
      const m = now.get(bm.id);
      if (!m) errors.push(`published migration ${tag} was removed (published migrations are permanent — add a new migration instead)`);
      else if (m.name !== bm.name || m.up !== bm.up || m.down !== bm.down) errors.push(`published migration ${tag} was modified (published migrations are permanent — peers already ran it; add a new migration instead)`);
    }
    const bents = bpkg.history?.entries || [];
    for (const be of bents) {
      const e = entries[be.id];
      if (!e || JSON.stringify(e.spec) !== JSON.stringify(be.spec)) errors.push(`published schema-history entry ${be.id} ('${be.name}') was modified or removed`);
    }
  }
  return { errors, warnings, notes, label: app };
}

// ---- CLI ----
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const args = process.argv.slice(2);
  const appDir = args.find((a) => !a.startsWith('--'));
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const quiet = args.includes('--quiet');
  if (!appDir) { console.error('usage: check-app-migrations.mjs <appDir> [--rev <commit>] [--base <commit>] [--quiet]'); process.exit(2); }
  const r = await checkApp(appDir, { rev: opt('--rev'), base: opt('--base') });
  if (r.skipped) { if (!quiet) console.log(`[migrations] skipped — ${r.skipped}`); process.exit(0); }
  for (const w of r.warnings) console.log(`[migrations] warning: ${w}`);
  if (r.errors.length) {
    console.error(`[migrations] ✗ ${r.label || basename(resolve(appDir))}${opt('--rev') ? '@' + opt('--rev').slice(0, 10) : ''}: migration check FAILED — not publishable:`);
    for (const e of r.errors) console.error(`  ✗ ${e}`);
    if (process.env.ALLOW_UNMIGRATED_SCHEMA === '1') {
      console.error('[migrations] !!! ALLOW_UNMIGRATED_SCHEMA=1 — OVERRIDDEN. Peers that pull this rev will NOT get these schema changes. !!!');
      process.exit(0);
    }
    process.exit(1);
  }
  if (!quiet) for (const n of r.notes) console.log(`[migrations] ✓ ${n}`);
  process.exit(0);
}
