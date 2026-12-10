// App schema migration RUNNER — applies an app's versioned migrations when the app is instantiated
// (boot, enable, and re-instantiate after a P2P merge — every path a peer receives a new app rev by).
// Called from applyScraperPackage (migrations.js). The format, validation and schema comparison live
// in src/shared/app-schema.js, shared with the push-time checker (tools/check-app-migrations.mjs),
// so what was verified before publishing is exactly what runs here. See docs/APP-SCHEMA-MIGRATIONS.md.
//
// Modes (per app, per instantiate):
//   unmanaged        — the package has no migrations/ dir: legacy behaviour (CREATE IF NOT EXISTS only).
//   invalid          — the package's migrations are malformed: apply NONE (log loudly), keep going.
//   fresh            — no app tables exist yet: schema/ files create the latest shape; every
//                      migration is recorded as already applied (how='fresh').
//   adopt            — app tables exist but this DB has never run migrations (installed before the
//                      migration system): find the history entry whose shape matches the live
//                      tables, record everything up to it, then run the rest.
//   adopt-unmatched  — no history entry matches the live shape (hand ALTERs, old drift): record all
//                      as applied and fall through to the additive drift heal (logged loudly).
//   upgrade          — normal case: run every migration newer than the newest recorded one.
//   rebaseline       — the package's history has a higher EPOCH than this DB's ledger (see below): the
//                      old ledger is archived, the new baseline recorded, then it continues as upgrade.
//   rebaseline-unmatched — same, but the live tables match no entry of the new history: NOTHING is
//                      recorded or applied, the package is reported blocked (never a silent pass).
//   older-epoch      — the DB was already re-baselined past this package's epoch (old code on a newer
//                      DB): left alone, warned, like an older package on a newer schema.
//
// HISTORY EPOCHS (2026-11-22, #185: the maintainer's "re-baseline"). A package may restart its migration history: a
// new schema-history.json with a higher top-level "epoch" (absent = 0) whose entry 0 is the current schema,
// and no old migration files. The ledger on an existing install still holds the OLD ids (e.g. engine 0..13),
// so without epochs the runner would call the DB "ahead" and silently skip the new history's migrations
// 1, 2, ... (their ids are <= the old ones). The DB's epoch per package is _meta 'app_migration_epoch:<slug>'
// (absent = 0; no ledger schema change, so no migration is needed to introduce it). On an epoch step the old
// rows are kept, renamed to app '<slug>@epoch<N>' (their DOWN scripts stay readable), and the new history is
// adopted by the same live-shape match as 'adopt' — but an unmatched shape BLOCKS instead of being stamped.
//
// Guarantees:
//   - each migration runs inside its own SAVEPOINT; a failure rolls it back, stops the remaining
//     ones, and is logged as an error — it never aborts the package (a failed app instantiate holds
//     capture dead by design; that once cost 9h).
//   - a DESTRUCTIVE migration is never auto-applied: it waits for explicit consent
//     (_meta 'app_migration_consent:<slug>:<id>' = '1', set via scraper:migrate-consent).
//   - neither is a HEAVY one (declared "-- @heavy: yes", or — as a backstop for anything that got past
//     the publish gate — any UP that rewrites/scans one of opts.bigTables): unattended at boot it would
//     hold the single connection for the whole table. Same consent key.
//   - the ENGINE uses this same runner for its own schema (slug 'engine', sql/migrations — see
//     runEngineMigrations in migrations.js); opts.bootstrapTables are tables that exist before the runner
//     on a fresh DB (_meta) and so must not make a fresh DB look like an existing install.
//   - the DOWN script is stored in the ledger at apply time, so a later downgrade works even after the
//     newer package is gone.

import {
  parseMigrationFiles, validateHistory, introspectSpec, compareSpecs, specColumnSignature, diffSpecs,
  columnDef, sha256Hex, splitStatements, indexSignature, bigTableRewrites, stripImportColumns, MIGRATIONS_DIR_DEFAULT,
} from '../shared/app-schema.js';

// Keep in sync with sql/schema/app_migration.TABLE.sql (created here defensively too).
const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS app_migration (
  app           TEXT    NOT NULL,
  id            INTEGER NOT NULL,
  name          TEXT,
  destructive   INTEGER NOT NULL DEFAULT 0,
  up_checksum   TEXT,
  down_sql      TEXT,
  applied_sha   TEXT,
  how           TEXT,
  applied_at    TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (app, id)
)`;

const tag = (m) => `${String(m.id).padStart(4, '0')}_${m.name}`;
const rowsOf = async (db, sql, params = []) => ((await db.query(sql, params))?.rows || []);
// Migration statements run through exec(), NOT query(): query() arms the 45 s runaway-query watchdog
// (sqlite-db.js QUERY_CEILING_MS), and a legitimate migration on a big table runs longer. 2026-10-23: instagram
// 0005 (CREATE INDEX on the 18M-row post_likers_snapshot) was interrupted at 45 s, rolled back and retried every
// ~1.6 min, holding the one connection 45 s each time and never applying. exec() is deliberately unarmed for
// DDL/migrations. Heaviness is gated separately (@heavy / @destructive consent), not by a timeout.
const execUnarmed = (db, s) => (typeof db.exec === 'function' ? db.exec(s) : db.query(s));
// A HEAVY migration whose UP only creates indexes that ALREADY exist has nothing heavy left to do (2026-12-02): e.g.
// facebook 0006, whose index an older engine built from schema/*.INDEX.sql at pull time while the migration waited
// for consent. Consent would then fail on "index already exists" and block every later migration. Such a migration
// is recorded with its CREATE INDEX made IF NOT EXISTS. Any other statement (or a missing index) keeps the gate.
const CREATE_INDEX_RE = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z_][A-Za-z0-9_]*)"?/i;
function indexIfNotExists(sql) { return sql.replace(/CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS)/gi, (m0) => m0 + 'IF NOT EXISTS '); }
async function indexesAlreadyBuilt(db, sql) {
  const stmts = splitStatements(sql).map((x) => x.replace(/^(\s*--[^\n]*\n)+/, '').trim()).filter(Boolean);
  if (!stmts.length) return false;
  for (const st of stmts) {
    const mm = st.match(CREATE_INDEX_RE);
    if (!mm) return false;
    try {
      const r = await db.query(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`, [mm[1]]);
      if (!r?.rows?.length) return false;
    } catch { return false; }
  }
  return true;
}
async function execScript(db, sql) { for (const s of splitStatements(sql)) await execUnarmed(db, s); }
const sortedSig = (spec) => { const s = specColumnSignature(stripImportColumns(spec)); return JSON.stringify(Object.keys(s).sort().map((k) => [k, s[k]])); };
// The live shape for matching against schema-history entries, minus STRAY columns: live columns that NO entry of
// the history ever declared on that table (e.g. an all-NULL "ts" on gma6's fb_comments/fb_reactions_snapshot from an
// old ingest, thread #6333). They block every match although no migration of this app can be about them; they are
// left in place and reported, the same way ENGINE_OWNED_COLUMNS / import columns are not part of the shape.
async function liveSigForMatch(q, prefix, tables, entries) {
  const spec = await introspectSpec(q, { prefix, tables });
  const ever = {};
  for (const e of entries) for (const [t, v] of Object.entries(e.spec.tables || {})) {
    const set = (ever[t] ??= new Set()); for (const c of Object.keys(v.columns || {})) set.add(c);
  }
  const stray = [];
  for (const [t, v] of Object.entries(spec.tables || {})) {
    if (!ever[t]) continue;
    for (const c of Object.keys(v.columns || {})) if (!ever[t].has(c)) { stray.push(`${t}.${c}`); delete v.columns[c]; }
  }
  return { sig: sortedSig(spec), stray };
}

export function consentKey(slug, id) { return `app_migration_consent:${slug}:${id}`; }
export function epochKey(slug) { return `app_migration_epoch:${slug}`; }
async function dbEpoch(db, slug) {
  const r = await rowsOf(db, `SELECT value FROM _meta WHERE key = ?`, [epochKey(slug)]);
  const n = Number(r[0]?.value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}
async function setDbEpoch(db, slug, n) {
  await db.query(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [epochKey(slug), String(n)]);
}

// Why a migration counts as HEAVY ('' if it does not): its declaration, or — backstop — what its UP does.
function heavyReason(m, bigTables) {
  if (m.heavy) return m.heavyReason || 'declared heavy';
  const hits = bigTableRewrites(m.up || '', bigTables);
  return hits.length ? `UNDECLARED big-table rewrite: ${hits.join('; ')}` : '';
}

// HEAVY IS MEASURED, NOT ONLY DECLARED (2026-12-10, #722/1, guy: "who marked it heavy? … guidelines … need to be
// sharpened"). A heavy migration (declared @heavy, or an undetected big-table rewrite) used to wait for consent on
// every instance whatever the table's size: websites 0002 rebuilt one unique index over 936 rows (well under a second)
// and still needed guy's OK on gma6 and stalled caladan. Now the rows of every table its UP rewrites/indexes are
// measured HERE (MAX(rowid), one b-tree seek each): when all are under _meta app_migration_heavy_rows (default
// 200,000), it applies without consent and the log names the sizes. Over the line it waits for consent as before.
// DESTRUCTIVE migrations always wait (they lose data whatever the size).
const HEAVY_ROWS_DEFAULT = 200000;
function rewrittenTables(sql) {
  const out = new Set();
  // CREATE TABLE … AS SELECT … FROM t copies t, like INSERT … SELECT (ext-caladan, #722/1 rev 2).
  const re = /\b(?:CREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]*?\sON|ALTER\s+TABLE|UPDATE|DELETE\s+FROM|INSERT\b[^;]*?\bSELECT\b[^;]*?\bFROM|CREATE\s+TABLE\b[^;]*?\bAS\s+SELECT\b[^;]*?\bFROM|REINDEX)\s+"?([A-Za-z0-9_]+)"?/gi;
  let m; while ((m = re.exec(String(sql || ''))) !== null) out.add(m[1]);
  return [...out];
}
async function smallHere(db, upSql) {
  let limit = HEAVY_ROWS_DEFAULT;
  try { const v = parseInt((await rowsOf(db, `SELECT value FROM _meta WHERE key = 'app_migration_heavy_rows'`))[0]?.value, 10); if (Number.isFinite(v) && v >= 0) limit = v; } catch {}
  const tables = rewrittenTables(upSql);
  if (!tables.length) return null;
  const sizes = [];
  for (const t of tables) {
    const tq = `"${t.replace(/"/g, '')}"`;
    // FAIL CLOSED (ext-caladan, #722/1 rev 2): only a table that does not exist counts as empty. A WITHOUT ROWID table
    // (no rowid to MAX) is measured by a bounded count that stops at the limit; anything that can't be measured waits.
    const exists = (await rowsOf(db, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, [t]).catch(() => [])).length > 0;
    if (!exists) { sizes.push(`${t}=0 (not there yet)`); continue; }
    let n = null;
    try { n = Number((await rowsOf(db, `SELECT MAX(rowid) AS n FROM ${tq}`))[0]?.n) || 0; } catch { n = null; }
    if (n == null) {
      try { n = Number((await rowsOf(db, `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${tq} LIMIT ${limit})`))[0]?.n); } catch { n = null; }
      if (!Number.isFinite(n)) return null;   // not measurable: wait for consent
    }
    if (n >= limit) return null;
    sizes.push(`${t}=${n}`);
  }
  return `${sizes.join(', ')} rows (< ${limit}, _meta app_migration_heavy_rows)`;
}

// A MIGRATION THAT DELETES OR CHANGES ROWS RETIRES THE TABLE'S SEEDS (2026-12-10, #355/15, ext-caladan board #9217). A seed
// lists the rows its table held when it was cut, and only GROWTH re-seeds a table (MAX(rowid) - max_rowid), so a seed cut
// before a DELETE kept offering the deleted rows: websites 0006 dropped 563 duplicate rows on both peers and each peer's
// older seed brought them straight back to the other (12-10 11:12Z / 11:23Z). After a migration whose UP runs DELETE or
// UPDATE on a table, every live seed of that table is retired in the same savepoint; the seed pass then finds the table
// unseeded and cuts a fresh seed from the current rows within one cycle.
function changedRowTables(sql) {
  const out = new Set();
  const re = /\b(?:UPDATE|DELETE\s+FROM)\s+"?([A-Za-z0-9_]+)"?/gi;
  let m; while ((m = re.exec(String(sql || ''))) !== null) out.add(m[1]);
  return [...out];
}
async function retireSeedsOf(db, tables) {
  const done = [];
  for (const t of tables) {
    try {
      const live = Number((await rowsOf(db, `SELECT COUNT(*) AS n FROM p2p_seeds WHERE table_name = ? AND retired_at IS NULL`, [t]))[0]?.n) || 0;
      if (!live) continue;
      await db.query(`UPDATE p2p_seeds SET retired_at = datetime('now') WHERE table_name = ? AND retired_at IS NULL`, [t]);
      done.push(`${t}: ${live}`);
    } catch {}   // no p2p_seeds table (a bare test DB): nothing to retire
  }
  return done;
}

async function hasConsent(db, slug, id) {
  const r = await rowsOf(db, `SELECT value FROM _meta WHERE key = ?`, [consentKey(slug, id)]);
  return String(r[0]?.value ?? '') === '1';
}

async function record(db, slug, sha, how, entry, mig, xf) {
  const up = mig?.up ?? null;
  await db.query(
    `INSERT OR REPLACE INTO app_migration (app, id, name, destructive, up_checksum, down_sql, applied_sha, how)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [slug, entry.id, entry.name, entry.destructive ? 1 : 0, up != null ? await sha256Hex(up) : null,
     mig?.down != null ? xf(mig.down) : null, sha || null, how]);
}

/**
 * Run an app's migrations around its table creation.
 * opts: { slug, sha, prefix, fileTexts:{path:text}, manifest, xf, log, viewNames:[], createTables:async()=>void }
 * Returns { mode, applied:[ids], stamped:[ids], blocked:{id,reason}|null, errors:[], warnings:[], healed:[] }.
 */
export async function runAppMigrations(db, opts) {
  const { slug, sha, prefix = '', fileTexts, manifest, xf, log, createTables, viewNames = [], bootstrapTables = [], bigTables = [] } = opts;
  const L = (msg, lvl = 'info') => { if (log) log('migrate', `${slug}: ${msg}`, lvl); };
  const res = { mode: 'unmanaged', applied: [], stamped: [], blocked: null, errors: [], warnings: [], healed: [] };
  const dir = String(manifest?.migrations?.dir || MIGRATIONS_DIR_DEFAULT).replace(/\/$/, '');
  const pkg = parseMigrationFiles(fileTexts, dir);

  if (!pkg.history && !pkg.migrations.length) { await createTables(); return res; }

  const errs = [...pkg.errors, ...validateHistory(pkg.history, pkg.migrations)];
  if (errs.length) {
    res.mode = 'invalid'; res.errors = errs;
    L(`INVALID migration package @${String(sha || '').slice(0, 8)} — NO migration applied: ${errs.join(' | ')}`, 'error');
    await createTables();
    return res;
  }

  const entries = pkg.history.entries;
  const latest = entries[entries.length - 1];
  const migById = new Map(pkg.migrations.map((m) => [m.id, m]));
  const q = (sql) => rowsOf(db, sql);

  await db.query(LEDGER_DDL);
  const ledger = await rowsOf(db, `SELECT id, name, up_checksum FROM app_migration WHERE app = ? ORDER BY id`, [slug]);

  // Every table any version of this app ever declared (a newer version may have dropped some).
  const histTables = new Set();
  for (const e of entries) for (const t of Object.keys(e.spec.tables)) histTables.add(t);
  const live = new Set((await q(`SELECT name FROM sqlite_master WHERE type='table'`)).map((r) => r.name));
  // The ledger itself (created just above) is never evidence of an existing install — for the ENGINE it
  // is one of its own declared tables, and counting it made every fresh DB look like an old one.
  const boot = new Set([...bootstrapTables, 'app_migration']);
  const existing = [...histTables].filter((t) => live.has(prefix + t) && !boot.has(t));

  const pkgEpoch = Number(pkg.history.epoch || 0);
  const curEpoch = ledger.length ? await dbEpoch(db, slug) : pkgEpoch;
  let startAfter = null;
  if (ledger.length && pkgEpoch < curEpoch) {
    res.mode = 'older-epoch';
    const w = `DB migration history is at epoch ${curEpoch}, this package is at epoch ${pkgEpoch} (older code on a re-baselined DB). No migration applied; left as-is.`;
    res.warnings.push(w); L(w, 'warn');
    await createTables();
    return res;
  }
  if (ledger.length && pkgEpoch > curEpoch) {
    // Find the newest entry of the NEW history whose shape matches the live tables (normally entry 0, the
    // baseline, when this DB is at the last migration of the old history).
    const { sig: liveSig, stray } = await liveSigForMatch(q, prefix, [...histTables], entries);
    if (stray.length) { const w = `stray live column(s) no schema-history entry ever declared, ignored for matching and left in place: ${stray.join(', ')}`; res.warnings.push(w); L(w, 'warn'); }
    let match = -1;
    for (let i = entries.length - 1; i >= 0; i--) if (sortedSig(entries[i].spec) === liveSig) { match = i; break; }
    if (match < 0) {
      res.mode = 'rebaseline-unmatched';
      res.blocked = { id: 0, reason: `re-baseline to epoch ${pkgEpoch} blocked: the live tables match no entry of the new history (this DB is not at the old history's last migration, or has drift)` };
      res.errors.push(res.blocked.reason);
      L(`${res.blocked.reason}. NOTHING recorded or applied; the old ledger (epoch ${curEpoch}, up to id ${ledger[ledger.length - 1].id}) is untouched. Bring this install to the old history's head, or reconcile the drift, then restart.`, 'error');
      await createTables();
      return res;
    }
    const sp = `appmig_rebase_${String(slug).replace(/[^A-Za-z0-9_]/g, '_')}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      const archive = `${slug}@epoch${curEpoch}`;
      await db.query(`DELETE FROM app_migration WHERE app = ?`, [archive]);   // a half-done earlier attempt
      await db.query(`UPDATE app_migration SET app = ? WHERE app = ?`, [archive, slug]);
      for (let i = 0; i <= match; i++) { await record(db, slug, sha, 'rebaselined', entries[i], migById.get(entries[i].id), xf); res.stamped.push(i); }
      await setDbEpoch(db, slug, pkgEpoch);
      await db.query(`RELEASE ${sp}`);
    } catch (e) {
      try { await db.query(`ROLLBACK TO ${sp}`); await db.query(`RELEASE ${sp}`); } catch {}
      res.mode = 'rebaseline-unmatched';
      res.blocked = { id: 0, reason: `re-baseline to epoch ${pkgEpoch} failed: ${e?.message || e}` };
      res.errors.push(res.blocked.reason); L(`${res.blocked.reason} (rolled back; old ledger untouched)`, 'error');
      await createTables();
      return res;
    }
    res.mode = 'rebaseline'; startAfter = match;
    L(`re-baselined: migration history epoch ${curEpoch} -> ${pkgEpoch}. The old ledger is kept as app '${slug}@epoch${curEpoch}'; live tables match new history entry ${match} ('${entries[match].name}'); ${entries.length - 1 - match} migration(s) to run`, 'warn');
  } else if (!ledger.length) {
    if (!existing.length) {
      res.mode = 'fresh';
    } else {
      const { sig: liveSig, stray } = await liveSigForMatch(q, prefix, [...histTables], entries);
      if (stray.length) { const w = `stray live column(s) no schema-history entry ever declared, ignored for matching and left in place: ${stray.join(', ')}`; res.warnings.push(w); L(w, 'warn'); }
      let match = -1;
      for (let i = entries.length - 1; i >= 0; i--) if (sortedSig(entries[i].spec) === liveSig) { match = i; break; }
      if (match >= 0) {
        res.mode = 'adopt'; startAfter = match;
        for (let i = 0; i <= match; i++) { await record(db, slug, sha, 'adopted', entries[i], migById.get(entries[i].id), xf); res.stamped.push(i); }
        L(`adopted: live tables match schema-history entry ${match} ('${entries[match].name}'); ${entries.length - 1 - match} migration(s) to run`);
      } else {
        res.mode = 'adopt-unmatched'; startAfter = latest.id;
        for (const e of entries) { await record(db, slug, sha, 'adopted-unmatched', e, migById.get(e.id), xf); res.stamped.push(e.id); }
        L(`adopted WITHOUT a matching history entry (live tables match no recorded schema version — old hand ALTERs or drift). Recorded all ${entries.length - 1} migration(s) as applied; additive drift heal follows.`, 'warn');
      }
    }
  } else if (res.mode !== 'rebaseline') {
    res.mode = 'upgrade';
    startAfter = ledger[ledger.length - 1].id;
    for (const row of ledger) {
      const m = migById.get(row.id);
      if (m && row.up_checksum && m.up != null && row.up_checksum !== await sha256Hex(m.up)) {
        const w = `migration ${tag(m)} was EDITED after this DB applied it (checksum differs). Published migrations must never change — ship a new migration instead. The edit is NOT re-applied.`;
        res.warnings.push(w); L(w, 'warn');
      }
    }
    if (startAfter > latest.id) {
      const w = `DB schema is AHEAD of this package (applied up to ${startAfter}, package has up to ${latest.id}) — an older app rev is running on a newer schema. Left as-is; roll back explicitly with scraper:migrate-down if needed.`;
      res.warnings.push(w); L(w, 'warn');
    }
  }

  // Run pending migrations (adopt / upgrade).
  if (startAfter !== null) {
    const pending = pkg.migrations.filter((m) => m.id > startAfter);
    if (pending.length) {
      // A DROP/RENAME COLUMN fails while a view references the column. App views are re-created later
      // in this same instantiate (VIEW phase), so dropping them first is free.
      for (const v of viewNames) { try { await db.query(`DROP VIEW IF EXISTS "${prefix + v}"`); } catch {} }
      for (const m of pending) {
        const heavyWhy = heavyReason(m, bigTables);
        const prebuilt = !m.destructive && heavyWhy && await indexesAlreadyBuilt(db, xf(m.up));
        const small = !m.destructive && heavyWhy && !prebuilt ? await smallHere(db, xf(m.up)) : null;
        if (small) L(`migration ${tag(m)} is heavy by rule (${heavyWhy}) but small on this instance: ${small}; applying without consent`);
        if ((m.destructive || heavyWhy) && !prebuilt && !small && !(await hasConsent(db, slug, m.id))) {
          const kind = [m.destructive && 'DESTRUCTIVE', heavyWhy && 'HEAVY'].filter(Boolean).join(' + ');
          res.blocked = { id: m.id, reason: `${kind.toLowerCase()} migration awaiting consent` };
          L(`migration ${tag(m)} is ${kind} (${[m.destructive && m.reason, heavyWhy].filter(Boolean).join('; ')}) — NOT auto-applied. It and every later migration wait for consent: scraper:migrate-consent {slug:'${slug}', migrationId:${m.id}}. ${slug === 'engine' ? 'The engine' : 'The app'} may misbehave on the old schema until then.`, 'error');
          break;
        }
        const sp = `appmig_${String(slug).replace(/[^A-Za-z0-9_]/g, '_')}_${m.id}`;
        await db.query(`SAVEPOINT ${sp}`);
        try {
          // CREATE INDEX runs as IF NOT EXISTS for every UP: while an earlier migration waited for consent, the
          // TABLE / INDEX phases may already have built a later migration's objects (tables are generated IF NOT
          // EXISTS, indexes were not), and the plain CREATE INDEX then failed 'already exists' and blocked the ledger
          // for good (facebook 0002 on a dev host, 12-02). A same-named index with a different definition is still
          // reported by the drift check below.
          await execScript(db, indexIfNotExists(xf(m.up)));
          await record(db, slug, sha, 'up', entries[m.id], m, xf);
          const retired = await retireSeedsOf(db, changedRowTables(xf(m.up)));
          if (retired.length) L(`migration ${tag(m)} changed rows: retired the live seeds of ${retired.join(', ')} (re-cut from the current rows next seed pass)`);
          if (prebuilt) L(`migration ${tag(m)} is heavy only for its index build, and every index it creates already exists: recorded without consent (nothing to build)`);
          await db.query(`RELEASE ${sp}`);
          res.applied.push(m.id);
          L(`applied migration ${tag(m)}${m.destructive ? ' (destructive, consented)' : ''}`);
        } catch (e) {
          try { await db.query(`ROLLBACK TO ${sp}`); await db.query(`RELEASE ${sp}`); } catch {}
          res.blocked = { id: m.id, reason: String(e?.message || e) };
          res.errors.push(`migration ${tag(m)} failed: ${res.blocked.reason}`);
          L(`migration ${tag(m)} FAILED and was rolled back: ${res.blocked.reason}. Later migrations NOT applied.`, 'error');
          break;
        }
      }
    }
  }

  await createTables();

  if (!ledger.length && pkgEpoch > 0) { try { await setDbEpoch(db, slug, pkgEpoch); } catch {} }   // fresh / adopt at epoch N
  if (res.mode === 'fresh') {
    for (const e of entries) { await record(db, slug, sha, 'fresh', e, migById.get(e.id), xf); res.stamped.push(e.id); }
    L(`fresh install at schema version ${latest.id} ('${latest.name}')`);
  }

  // Drift check against the declared schema. Skipped while a migration is blocked: healing would add
  // columns the pending migration is about to create with different semantics (e.g. a rename target).
  if (!res.blocked && startAfter !== null && startAfter > latest.id) return res;   // older package on newer DB
  if (!res.blocked) {
    const tables = Object.keys(latest.spec.tables);
    // Import-provenance columns are engine-added (see IMPORT_COLUMNS) — compare without them.
    const declared = stripImportColumns(latest.spec);
    let liveSpec = stripImportColumns(await introspectSpec(q, { prefix, tables }));
    const d = diffSpecs(liveSpec, declared);
    for (const [t, c] of d.addColumns) {
      const col = latest.spec.tables[t].columns[c];
      if (col.pk) { res.errors.push(`drift: ${t}.${c} is a PRIMARY KEY column missing on this install — cannot ALTER it in`); continue; }
      try {
        await db.query(`ALTER TABLE "${prefix + t}" ADD COLUMN ${columnDef(c, col, { forAlter: true })}`);
        res.healed.push(`${t}.${c}`);
      } catch (e) { res.errors.push(`drift: could not add ${t}.${c}: ${e.message}`); }
    }
    // A FRESH install's tables were just created from this very schema, and createTables runs the TABLE phase only:
    // its declared indexes are not drift, they are simply not built yet (the caller's INDEX phase comes next). Build
    // them here as before, but don't report them as drift: every fresh install logged a false 'SCHEMA DRIFT
    // reconciled' warning listing all of its indexes (seen on the #185 fresh-install test, engine and yad2).
    for (const i of d.addIndexes) {
      const ix = latest.spec.indexes[i];
      try { await execUnarmed(db, xf(ix.ddl).replace(/CREATE\s+(UNIQUE\s+)?INDEX\s+/i, (m0) => m0 + 'IF NOT EXISTS ')); if (res.mode !== 'fresh') res.healed.push(`index ${i}`); }
      catch (e) { res.errors.push(`drift: could not create index ${i}: ${e.message}`); }
    }
    // DUPLICATE-INDEX cleanup: an index on this app's tables that the schema does not declare but whose
    // definition (table, columns, WHERE, UNIQUE) is IDENTICAL to a declared one is a stale copy — e.g.
    // the fb_fb_/ig_ig_/yad2_yad2_ indexes a double-prefix bug installed from old app revs. Each one
    // doubles index maintenance on every insert into that table. Indexes hold no data (fully derived),
    // so dropping an exact duplicate loses nothing. Undeclared indexes that are NOT duplicates are only
    // reported below — they may be someone's deliberate performance index.
    {
      const declaredLive = new Set(Object.keys(latest.spec.indexes).map((n) => (n.startsWith(prefix) ? n : prefix + n)));
      const appTables = new Set(tables.map((t) => prefix + t));
      const allIdx = await q(`SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL`);
      // A declared index only counts as PRESENT when an index of that name exists ON AN APP TABLE (2026-10-19).
      // After fb_reactions_snapshot was rebuilt and the corrupt original renamed aside, the declared index names
      // stayed attached to the renamed table: this pass then dropped the rebuilt table's equivalent indexes as
      // "duplicates", and `CREATE INDEX IF NOT EXISTS <declared name>` was a silent no-op — the live table ended up
      // with NO indexes (45 s probe scans; the snapshot's ON CONFLICT target matched nothing, so ingest failed).
      // So: only signatures of declared indexes that really live on an app table make an undeclared copy redundant.
      const presentDeclared = new Set(allIdx.filter((ix) => appTables.has(ix.tbl_name) && declaredLive.has(ix.name)).map((ix) => ix.name));
      const declaredSigs = new Set(Object.entries(latest.spec.indexes)
        .filter(([n]) => presentDeclared.has(n.startsWith(prefix) ? n : prefix + n))
        .map(([, ix]) => indexSignature(xf(ix.ddl))).filter(Boolean));
      for (const ix of allIdx) {
        if (!appTables.has(ix.tbl_name) || declaredLive.has(ix.name)) continue;
        const sig = indexSignature(ix.sql);
        if (!sig || !declaredSigs.has(sig)) continue;
        try { await db.query(`DROP INDEX IF EXISTS "${ix.name}"`); res.healed.push(`dropped duplicate index ${ix.name}`); }
        catch (e) { res.errors.push(`drift: could not drop duplicate index ${ix.name}: ${e.message}`); }
      }
    }
    if (res.healed.length) {
      L(`SCHEMA DRIFT reconciled (${res.healed.join(', ')}). Missing declared columns/indexes are added; exact-duplicate undeclared indexes are dropped. Drift means a schema change shipped without a migration, or a pre-migration install — every schema change must ship an up/down migration (tools/new-app-migration.mjs).`, 'warn');
      liveSpec = stripImportColumns(await introspectSpec(q, { prefix, tables }));
    }
    const cmp = compareSpecs(declared, liveSpec, { label: 'drift' });
    for (const e of cmp.errors) { res.warnings.push(e); }
    if (cmp.errors.length) L(`schema still differs from the declared schema (not auto-fixable): ${cmp.errors.join(' | ')}`, 'warn');
    for (const e of res.errors) L(e, 'error');
  }
  return res;
}

/** Ledger + package status for one app (for the dashboard / CLI). */
export async function appMigrationStatus(db, slug, fileTexts, manifest, { bigTables = [] } = {}) {
  await db.query(LEDGER_DDL);
  const dir = String(manifest?.migrations?.dir || MIGRATIONS_DIR_DEFAULT).replace(/\/$/, '');
  const pkg = parseMigrationFiles(fileTexts, dir);
  const ledger = await rowsOf(db, `SELECT id, name, destructive, how, applied_sha, applied_at FROM app_migration WHERE app = ? ORDER BY id`, [slug]);
  const appliedMax = ledger.length ? ledger[ledger.length - 1].id : null;
  const pending = pkg.migrations.filter((m) => appliedMax === null || m.id > appliedMax)
    .map(async (m) => {
      const heavy = heavyReason(m, bigTables) || null;
      return { id: m.id, name: m.name, destructive: !!m.destructive, heavy, consented: (m.destructive || heavy) ? await hasConsent(db, slug, m.id) : null };
    });
  return {
    managed: !!pkg.history || pkg.migrations.length > 0,
    errors: [...pkg.errors, ...(pkg.history || pkg.migrations.length ? validateHistory(pkg.history, pkg.migrations) : [])],
    packageLatest: pkg.history ? pkg.history.entries.length - 1 : null,
    packageEpoch: pkg.history ? Number(pkg.history.epoch || 0) : null, dbEpoch: await dbEpoch(db, slug),
    appliedMax, ledger, pending: await Promise.all(pending),
  };
}

/**
 * Roll an app's schema back to version `to` by running the STORED down scripts, newest first.
 * Refuses if any of them is destructive unless force=true (their down cannot restore the data).
 * The caller must then instantiate an app rev at that schema version (otherwise the next instantiate
 * re-applies the ups).
 */
export async function appMigrateDown(db, slug, to, { force = false, viewNames = [], prefix = '' } = {}, log = null) {
  const L = (msg, lvl = 'info') => { if (log) log('migrate', `${slug}: ${msg}`, lvl); };
  await db.query(LEDGER_DDL);
  const rows = await rowsOf(db, `SELECT id, name, destructive, down_sql FROM app_migration WHERE app = ? AND id > ? ORDER BY id DESC`, [slug, Number(to)]);
  if (!rows.length) return { ok: true, reverted: [], note: `already at or below ${to}` };
  const destructive = rows.filter((r) => r.destructive);
  if (destructive.length && !force) {
    return { ok: false, error: `refusing: ${destructive.map((r) => tag(r)).join(', ')} ${destructive.length > 1 ? 'are' : 'is'} DESTRUCTIVE — their down cannot restore the data the up discarded. Pass force:true to proceed anyway.` };
  }
  const missing = rows.filter((r) => r.id > 0 && r.down_sql == null);
  if (missing.length) return { ok: false, error: `no stored down script for ${missing.map((r) => tag(r)).join(', ')}` };
  for (const v of viewNames) { try { await db.query(`DROP VIEW IF EXISTS "${prefix + v}"`); } catch {} }
  const reverted = [];
  for (const r of rows) {
    if (r.id === 0) continue;   // the baseline has no down
    const sp = `appmigdown_${String(slug).replace(/[^A-Za-z0-9_]/g, '_')}_${r.id}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      await execScript(db, r.down_sql);
      await db.query(`DELETE FROM app_migration WHERE app = ? AND id = ?`, [slug, r.id]);
      await db.query(`RELEASE ${sp}`);
      reverted.push(r.id);
      L(`reverted migration ${tag(r)}${r.destructive ? ' (DESTRUCTIVE — forced)' : ''}`, r.destructive ? 'warn' : 'info');
    } catch (e) {
      try { await db.query(`ROLLBACK TO ${sp}`); await db.query(`RELEASE ${sp}`); } catch {}
      L(`down of ${tag(r)} FAILED and was rolled back: ${e.message}`, 'error');
      return { ok: false, reverted, error: `down of ${tag(r)} failed: ${e.message}` };
    }
  }
  return { ok: true, reverted };
}
