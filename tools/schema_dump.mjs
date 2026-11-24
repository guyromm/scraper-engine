#!/usr/bin/env node
// Regenerate sql/schema/*.sql from the LIVE SQLite database (round-trips with the
// build: migrations.js builds the DB FROM these files, schema_dump writes them back
// FROM the DB). Reads each object's exact CREATE statement from sqlite_master.
//
// The sql/schema files are now SQLite-native (no dialect translation). Some files
// are NAME ALIASES — e.g. items_all_snapshot_token_idx.INDEX.sql holds the index
// `vehicles_cars_items_all_snapshot_token_idx`, and r.r_pkey.CONSTRAINT.sql holds a
// unique index `r_pkey`. To keep the round-trip stable, this tool rewrites EACH
// EXISTING file in place: it parses the object name out of the file's current CREATE
// statement, fetches that object's live DDL, and overwrites the file. New objects in
// the DB that have no file are reported (add a file by hand to track them).
//
// Usage:
//   ./pg_schema_dump            # rewrite sql/schema/*.sql from the live DB
//   ./pg_schema_dump --stdout   # print would-be output, write nothing
//   ./pg_schema_dump --check    # exit 1 if any file is stale (CI guard)

import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, readdirSync, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DB_TOOL = join(__dirname, 'db.mjs');
const stdoutMode = process.argv.includes('--stdout');
const checkMode = process.argv.includes('--check');

function query(sql) {
  const raw = execFileSync('node', [DB_TOOL, '--json', sql], { encoding: 'utf8', cwd: ROOT });
  return JSON.parse(raw);
}

// APP OWNERSHIP IS DATA-DRIVEN, not hardcoded. Every installed app declares its table_prefix
// in the `scraper` table; a live DB object whose name starts with that prefix is that app's
// and belongs in apps/<slug>/schema/ (de-prefixed), NEVER in the engine's sql/schema/. This is
// how we keep app schema out of the engine — the OLD version hardcoded only 'yad2_', so a
// second app (facebook, fb_) leaked its fb_* tables into sql/schema/. Longest-prefix-first so
// a more specific prefix wins. 'engine_' is the engine's own repo prefix — its objects are
// engine-core and stay in sql/schema/ (mapped to slug 'engine' but dir = EXT_DIR).
const EXT_DIR = join(ROOT, 'sql', 'schema');   // extension-level (r, _meta, log, p2p_*, …)
function loadAppPrefixes() {
  let rows = [];
  try { rows = query(`SELECT id, table_prefix FROM scraper WHERE table_prefix IS NOT NULL AND table_prefix != ''`); }
  catch { rows = []; }
  // [{ prefix, slug, dir }], longest prefix first. 'engine' routes to sql/schema (engine-core).
  return rows
    .filter(r => r.table_prefix)
    .map(r => ({ prefix: r.table_prefix, slug: r.id, dir: r.id === 'engine' ? EXT_DIR : join(ROOT, 'apps', r.id, 'schema') }))
    .sort((a, b) => b.prefix.length - a.prefix.length);
}
const APP_PREFIXES = loadAppPrefixes();
// Which app owns a live object name? → { prefix, slug, dir } or null (engine-core, sql/schema).
function ownerOf(name) {
  for (const p of APP_PREFIXES) if (p.prefix !== 'engine_' && name.startsWith(p.prefix)) return p;
  return null;
}

// SAFETY NET against DB→git leakage. The routing above is data-driven (scraper.table_prefix), but
// if the dump runs at a bad moment — the scraper row not yet populated, an app mid-(un)install, a
// racy read — APP_PREFIXES can be INCOMPLETE, and an app object then falls through ownerOf()==null
// and gets written VERBATIM (still fb_/yad2_-prefixed) into the engine's sql/schema/. That is
// exactly how fb_* objects leaked into sql/schema/ (2026-07-20). So NEVER write an engine-core file
// whose name carries a prefix that looks like an app namespace. This list is a static backstop of
// KNOWN app prefixes; it does NOT depend on the live scraper table being complete. Engine-owned
// prefixes (engine_) and truly-unprefixed engine objects (r, _meta, log, p2p_*) are allowed.
const KNOWN_APP_PREFIXES = ['fb_', 'yad2_'];
// A name is "app-shaped" if it starts with a known app prefix. Such an object must be app-owned;
// if ownerOf() failed to route it (incomplete APP_PREFIXES), that is a HARD ERROR, not a silent
// write to the engine dir.
function looksAppOwned(name) {
  return KNOWN_APP_PREFIXES.some(p => name.startsWith(p));
}
// Guard called before writing ANY object to the ENGINE schema dir. Throws (aborts the whole dump,
// mutating nothing further) if the object looks app-owned but wasn't routed to an app dir — so a
// partial/racy scraper read can never silently pollute engine git again.
function assertNotAppLeak(name, dir) {
  if (dir === EXT_DIR && looksAppOwned(name)) {
    throw new Error(
      `REFUSING to write app-owned object '${name}' into the engine schema dir (sql/schema/). ` +
      `Its name carries a known app prefix (${KNOWN_APP_PREFIXES.find(p => name.startsWith(p))}), so it belongs in apps/<slug>/schema/. ` +
      `This usually means the live scraper table was not fully populated when the dump ran ` +
      `(app mid-install or a racy read) → APP_PREFIXES was incomplete. Re-run the dump once the ` +
      `extension is fully booted and every app is registered. NOTHING was written.`
    );
  }
}
// De-prefix an object's DDL for an app's unprefixed source file (strip every occurrence of the
// app's prefix). Engine-core objects (no owner) are left verbatim.
const stripPrefix = (sql, prefix) => sql.split(prefix).join('');

// Schema roots to scan for EXISTING files: sql/schema + every installed app's schema dir.
const SCHEMA_DIRS = [EXT_DIR, ...APP_PREFIXES.filter(p => p.slug !== 'engine').map(p => p.dir)];

// App-owned objects are PREFIXED (yad2_, fb_, …) in the live DB, but apps/<slug>/schema/*
// files stay UNPREFIXED source (applyScraperPackage applies the prefix at instantiate). So a
// file in an app dir naming `foo` resolves to the live `<prefix>foo`, and the written-back DDL
// has the prefix stripped. The prefix is derived from the file's containing app dir.

// Live objects: name → { type, sql } from sqlite_master (sql is the exact CREATE).
function liveObjects() {
  const rows = query(
    "SELECT name, type, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL"
  );
  const map = new Map();
  for (const r of rows) map.set(r.name, { type: r.type, sql: r.sql });
  return map;
}

// The app whose schema dir a file lives in (so we know its prefix). null = engine (sql/schema).
function appForDir(dir) { return APP_PREFIXES.find(p => p.dir === dir && p.slug !== 'engine') || null; }

// Resolve a file's object name to a live object. A file in an app dir resolves to the live
// PREFIXED name (`<prefix>foo`); an engine file resolves to the bare name.
function resolveLive(live, objName, dir) {
  const app = appForDir(dir);
  if (app && live.has(app.prefix + objName)) return { liveName: app.prefix + objName, obj: live.get(app.prefix + objName) };
  if (live.has(objName)) return { liveName: objName, obj: live.get(objName) };
  return { liveName: null, obj: null };
}

// Parse the object name a file currently defines (from its CREATE statement).
function objectNameInFile(text) {
  const m = text.match(/CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW)(?:\s+IF\s+NOT\s+EXISTS)?\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
  return m ? m[1] : null;
}

// Normalize a CREATE statement into the file's canonical form: a header comment +
// the live DDL + trailing semicolon. We re-add IF NOT EXISTS for TABLE and INDEX (sqlite_master
// strips it) to keep the build idempotent. VIEWs are canonically written WITHOUT IF NOT EXISTS in
// this repo (the instantiator creates them once on a fresh DB), so we do NOT add it back for views
// — matching the source convention keeps the dump a NO-OP instead of churning view files.
// (Corollary rule, enforced in CLAUDE.md: view source files must use plain `CREATE VIEW`, not
// `CREATE VIEW IF NOT EXISTS`, or every dump would rewrite them to drop it.)
function fileBody(fname, obj) {
  let sql = obj.sql.trim().replace(/;\s*$/, '');
  // SQLite's ALTER TABLE RENAME re-quotes the object name in the stored DDL
  // (CREATE TABLE "foo"). Strip those quotes around the leading object name so the
  // dumped file matches the unquoted source form → stable, no-churn round-trip.
  sql = sql.replace(/^(CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW)(?:\s+IF\s+NOT\s+EXISTS)?\s+)"([A-Za-z_][A-Za-z0-9_]*)"/i,
    (_m, head, name) => head + name);
  if (/^CREATE\s+TABLE\s/i.test(sql) && !/IF\s+NOT\s+EXISTS/i.test(sql)) {
    sql = sql.replace(/^CREATE\s+TABLE\s+/i, 'CREATE TABLE IF NOT EXISTS ');
  } else if (/^CREATE\s+(UNIQUE\s+)?INDEX\s/i.test(sql) && !/IF\s+NOT\s+EXISTS/i.test(sql)) {
    sql = sql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+/i, (m, u) => `CREATE ${u || ''}INDEX IF NOT EXISTS `);
  }
  const label = fname.replace(/\.[A-Z]+\.sql$/, '');
  return `-- ${label} (SQLite)\n${sql};\n`;
}

const live = liveObjects();
// Gather { f, dir } across all schema roots (a file is rewritten back into its dir).
const files = [];
for (const dir of SCHEMA_DIRS) {
  let entries;
  try { entries = readdirSync(dir); } catch { continue; } // dir may not exist
  for (const f of entries) {
    if (/\.(TABLE|INDEX|CONSTRAINT|VIEW)\.sql$/.test(f)) files.push({ f, dir });
  }
}
const seen = new Set();
let written = 0, stale = 0, missing = 0, unparsed = 0, upToDate = 0, checked = 0;
const verbose = process.argv.includes('--verbose') || process.argv.includes('-v');

for (const { f, dir } of files) {
  checked++;
  const path = join(dir, f);
  const cur = readFileSync(path, 'utf8');
  const objName = objectNameInFile(cur);
  if (!objName) { console.error(`! ${f}: could not parse object name — SKIPPED (not checked!)`); unparsed++; continue; }
  const { liveName, obj } = resolveLive(live, objName, dir);
  if (!obj) {
    // The schema files must MIRROR the live DB (the DB is the source of truth — build reads
    // these files back into it). A file whose object is NOT in the live DB is stale (dropped
    // object, renamed, or an app schema no longer instantiated) → REMOVE it so disk == live.
    // (--stdout/--check don't mutate the tree; they report the would-be deletion.)
    missing++;
    if (stdoutMode) { console.log(`--- ${f} (${objName}) WOULD DELETE (not in live DB) ---`); continue; }
    if (checkMode)  { console.error(`STALE (would delete): ${f} — object '${objName}' not in live DB`); stale++; continue; }
    try { unlinkSync(path); console.log(`deleted: ${f} (object '${objName}' not in live DB)`); }
    catch (e) { console.error(`! ${f}: object '${objName}' not in live DB — delete failed: ${e.message}`); }
    continue;
  }
  seen.add(liveName);   // mark the LIVE (possibly prefixed) name as accounted for
  // Leak guard: a file in the ENGINE dir (sql/schema/) whose LIVE object is app-shaped (fb_*, yad2_*)
  // is a pre-existing leak (e.g. the fb_*.sql files a bad dump wrote here). Abort loudly so a
  // re-dump doesn't perpetuate it — the file must be deleted / moved to apps/<slug>/schema/ instead.
  assertNotAppLeak(liveName, dir);
  // De-prefix ONLY when the file belongs to an app dir (a prefixed object dumped back to its
  // unprefixed source file). Never strip from engine objects — that would mangle legitimate
  // prefix text in their comments.
  const fileApp = appForDir(dir);
  const obj2 = { type: obj.type, sql: (fileApp && liveName.startsWith(fileApp.prefix)) ? stripPrefix(obj.sql, fileApp.prefix) : obj.sql };
  const body = fileBody(f, obj2);
  if (stdoutMode) { console.log(`--- ${f} (${objName}) ---\n${body}`); continue; }
  if (body !== cur) {
    stale++;
    if (!checkMode) { writeFileSync(path, body); written++; }
    console.log(`${checkMode ? 'STALE' : 'wrote'}: ${f} (${objName})`);
  } else {
    upToDate++;
    if (verbose) console.log(`ok   : ${f} (${objName})`);
  }
}

// GROUND RULE: every live DB entity MUST have a backing .sql file (so an app is
// instantiatable from the filesystem and round-trips through git). So for any live
// object NOT already matched to a file above, CREATE its file by dumping its DDL.
// (Previously this just *reported* "no file" + had an inlineKnown allow-list that
// excused fileless objects — that normalized the violation. Removed.)
//
// Routing by ownership (DATA-DRIVEN): an object whose name matches an installed app's prefix →
// apps/<slug>/schema/ (name + DDL de-prefixed to stay unprefixed source); everything else →
// sql/schema/ (engine-core). This is what keeps app schema (yad2_, fb_, …) OUT of the engine.
// Skip auto-created internal objects (sqlite_autoindex_*) which have no own CREATE.
const TYPE_SUFFIX = { table: 'TABLE', view: 'VIEW', index: 'INDEX' };
for (const [name, o] of live) {
  if (seen.has(name)) continue;
  if (name.startsWith('sqlite_')) continue;             // engine-internal, no CREATE
  const owner = ownerOf(name);                          // app that owns this prefixed object, or null
  const baseName = owner ? name.slice(owner.prefix.length) : name;   // unprefixed file/source name
  const dir = owner ? owner.dir : EXT_DIR;
  // Leak guard: an app-shaped name routed to the engine dir (owner===null) means APP_PREFIXES was
  // incomplete when the dump ran. Abort loudly rather than pollute sql/schema/ with fb_*/yad2_* .
  assertNotAppLeak(name, dir);
  const suffix = TYPE_SUFFIX[o.type];
  if (!suffix) { console.error(`! cannot dump ${o.type} ${name} (unknown type)`); continue; }
  const fname = `${baseName}.${suffix}.sql`;
  const path = join(dir, fname);
  // De-prefix only for app-owned objects; never mangle engine DDL/comments.
  const body = fileBody(fname, { type: o.type, sql: owner ? stripPrefix(o.sql, owner.prefix) : o.sql });
  checked++;
  if (stdoutMode) { console.log(`--- ${fname} (NEW, ${name}) ---\n${body}`); continue; }
  if (checkMode) { console.error(`MISSING FILE for live object: ${name} → ${fname}`); stale++; continue; }
  writeFileSync(path, body);
  written++;
  console.log(`created: ${fname} (${name})`);
}

// Coverage summary — always printed so you can confirm EVERY file was checked
// (not silently skipped). checked = up-to-date + stale + missing + unparsed.
if (!stdoutMode) {
  console.log(
    `\nschema files checked: ${checked}  ` +
    `(in-sync ${upToDate}, ${checkMode ? 'stale' : 'rewritten'} ${checkMode ? stale : written}` +
    `${missing ? `, not-in-DB ${missing}` : ''}` +
    `${unparsed ? `, UNPARSED ${unparsed}` : ''})`
  );
}

if (checkMode) {
  if (stale > 0 || unparsed > 0) {
    console.error(`${stale} file(s) out of sync${unparsed ? ` + ${unparsed} unparsed` : ''}.`);
    process.exit(1);
  }
  console.log('✓ sql/schema is in sync with the live DB.');
} else if (!stdoutMode) {
  console.log(`Done. (No tarball — SQLite builds from sql/ at first run.)`);
}
