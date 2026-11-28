#!/usr/bin/env node
// backup-config.mjs — dump the CONFIG that snap:dump does NOT (and whose loss turned a DB reset into
// a config catastrophe on 2026-09-01: the IG target list + approval history were gone with no
// fallback). These tables are TINY, so we dump them WHOLE, every day, as plain JSON — no excuse to
// ever lose them again. Restore is a straightforward INSERT OR IGNORE per table.
//
// Covers, per the DISASTER-RECOVERY.md inventory:
//   - app target/config tables:  *_collection_target, *_collection_effort, *_group_add_target,
//     ig_discovered_profile (the APPROVAL history — what the user chose to collect/reject)
//   - the scraper REGISTRY (which apps installed/enabled + installed_sha)
//   - sync_remote (Export-to-API config)
//   - the config _meta keys (autocollect/worker/queue-priority/etc.) — allowlisted so we never
//     back up (or later restore) stale runtime watermarks or secrets.
//
// Usage: node tools/backup-config.mjs <outDir>   (writes <outDir>/config-backup.json)
import { writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const OUT = process.argv[2];
if (!OUT) { console.error('usage: backup-config.mjs <outDir>'); process.exit(1); }
const HERE = dirname(fileURLToPath(import.meta.url));
const DB = join(HERE, 'db.mjs');

// A FAILED QUERY IS A FAILED BACKUP, NEVER AN EMPTY TABLE (2026-10-08). This used to return [] on any
// error, so a run during a Chrome restart wrote scraper=0 / metaConfig={} and still reported "config ok"
// — a backup that would restore an EMPTY registry and config.
function q(sql) {
  const r = spawnSync('node', [DB, '--json', sql], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 60000, env: process.env });
  let j;
  try { j = JSON.parse((r.stdout || '').slice((r.stdout || '').indexOf('['))); } catch {}
  if (r.status !== 0 || !Array.isArray(j)) {
    console.error(`[backup-config] FATAL: query failed (rc=${r.status}): ${sql.slice(0, 80)} — ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
    process.exit(1);
  }
  return j;
}

// Discover the config/target tables that actually exist (names are app-prefixed, discovered at
// runtime — never hardcoded, same lesson as backup-snapshots.mjs).
// %_follow_action: the IG follow job's never-retry record (2026-10-28: lost in the wipe, re-seeded from the
// following list). %_search_topics / %_marketplace_queries: app-seeded, but user additions lived only in the DB.
const CONFIG_TABLE_PATTERNS = ['%_collection_target', '%_collection_effort', '%_group_add_target', '%_discovered_profile',
  '%_follow_action', '%_search_topics', '%_marketplace_queries'];
// import_remote (2026-10-29): the polled lists (client-a follow candidates, #47 topic-a posts) were not
// here, so the 10-28 wipe stopped the follow job (no candidates for ~23 h) and the topic-a liker priority.
// Its login password lands in this local backup the same way sync_remote's does (dev .backups, never a repo).
// p2p_code_graft (2026-11-27, #276/#185): the cutover's public root -> old private tip rows. They are also the publish guard
// (scraper-git.js publicExportSet: while any row exists, only a history starting at a listed root is served publicly), so a
// DB restored without them would serve a private history in the public code room. Instance-local, a few rows, not secret.
const ALWAYS = ['scraper', 'sync_remote', 'import_remote', 'p2p_auto_pull', 'p2p_peer_names', 'p2p_code_graft'];   // registry + export/import config + P2P trust/labels + code grafts
const configTables = new Set(ALWAYS);
for (const pat of CONFIG_TABLE_PATTERNS) {
  for (const row of q(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '${pat}'`)) {
    if (row?.name) configTables.add(row.name);
  }
}

// _meta CONFIG keys only — an ALLOWLIST of prefixes/exacts. Deny-by-default: never dump runtime
// watermarks (mat_lastrun:, mat_wm:, rollup_wm:, *_watermark, *_until_ms, *_last_*), secrets
// (log_master_secret, *jwt*, *secret*, *password*), or bot-wall/build state.
const META_ALLOW_PREFIX = ['fb_collect', 'ig_collect', 'wa_collect', 'fb_queue_priority', 'ig_queue', 'fb_worker_tabs', 'fb_manual_drive', 'priority_list_url:'];
// fb_marketplace_enabled: MISSING until 2026-10-06 — so the post-wipe restore brought back all 50
// marketplace queries but not the switch, and marketplace collection silently stayed OFF.
// fb_reaction_cursor_replay: MISSING until 2026-10-09 — the ONLY proven breach of the ~33-reactor wall;
// it defaults OFF when absent, so every restore silently disabled it (found absent with 0 new reactors/hour).
const META_ALLOW_EXACT = ['fb_autocollect', 'ig_autocollect', 'wa_autocollect', 'fb_marketplace_enabled',
  'fb_reaction_cursor_replay', 'fb_timeline_pages_per_hour', 'fb_mp_pagination_doc_id', 'p2p_trust_secrets', 'fb_queue_starve_min:marketplace', 'ig_topics_enabled'];
// EVERY KEY AN APP DECLARES AS CONFIG (manifest *.metaKeys) — 2026-10-28. The hand-kept lists above missed
// ig_follow_enabled / ig_follow_account_pk / ig_follow_daily_max / ig_worker_tabs, so the 10-28 OPFS wipe
// silently switched the IG follow job OFF. Read them from the app manifests on disk (deny list still applies).
const MANIFEST_META = new Set();
const findMetaKeys = (o) => { if (!o || typeof o !== 'object') return; for (const [k, v] of Object.entries(o)) {
  if (k === 'metaKeys' && Array.isArray(v)) v.forEach((x) => typeof x === 'string' && MANIFEST_META.add(x)); else findMetaKeys(v); } };
try {
  const appsDir = join(HERE, '..', 'apps');
  for (const a of readdirSync(appsDir)) { try { findMetaKeys(JSON.parse(readFileSync(join(appsDir, a, 'manifest.json'), 'utf8'))); } catch {} }
} catch {}
const META_DENY_SUBSTR = ['watermark', 'secret', 'jwt', 'password', 'until_ms', 'last_nav', 'lastrun', 'rollup_wm', 'mat_wm', 'bot_wall', 'running_build', 'throttled'];
// Pick the keys first, then fetch only their values: runtime blobs (p2p_analyze_results reached 3.5 MB) are never
// config, and a SELECT of every value broke the CDP reply and failed the 2026-10-30 config backup.
const wanted = [];
for (const { key } of q(`SELECT key FROM _meta`)) {
  if (!key) continue;
  const low = key.toLowerCase();
  // p2p_trust_secrets IS a secret, deliberately backed up: a restored (wiped) instance must rejoin its trust
  // groups, or it stops trusting / being trusted by its own fleet (user, 2026-10-09). The backup lives in the
  // dev env's .backups, never in a repo.
  if (key !== 'p2p_trust_secrets' && META_DENY_SUBSTR.some(s => low.includes(s))) continue;
  const allowed = META_ALLOW_EXACT.includes(key) || MANIFEST_META.has(key) || META_ALLOW_PREFIX.some(p => key.startsWith(p));
  if (allowed) wanted.push(key);
}
const metaConfig = {};
const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;
if (wanted.length) for (const { key, value } of q(`SELECT key, value FROM _meta WHERE key IN (${wanted.map(sqlStr).join(',')})`)) metaConfig[key] = value;

const out = { backedUpAt: new Date().toISOString(), tables: {}, metaConfig };
for (const t of [...configTables].sort()) {
  const rows = q(`SELECT * FROM "${t}"`);
  out.tables[t] = rows;
}

// The registry is never legitimately empty on a live install — an empty one means we read a DB that was
// mid-boot or freshly reset. Writing it would overwrite nothing useful and certify nothing.
if (!out.tables.scraper?.length) { console.error('[backup-config] FATAL: scraper registry is EMPTY — refusing to certify this config backup'); process.exit(1); }

writeFileSync(join(OUT, 'config-backup.json'), JSON.stringify(out, null, 1));
const counts = Object.entries(out.tables).map(([t, r]) => `${t}=${r.length}`).join(' ');
console.log(`[backup-config] wrote config-backup.json — ${counts} | metaConfig keys=${Object.keys(metaConfig).length}`);
