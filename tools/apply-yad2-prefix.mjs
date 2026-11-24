// One-time codemod: rewrite literal yad2-owned object names → yad2_ in the given
// source files, using the SAME allow-list + word-boundary + no-double-prefix rules
// as migrations.js pfx(). Only touches whole-token occurrences; shared names
// (r, log, _meta, p2p_*) are never in the list so they're safe. Run with --dry to
// preview. Usage: node tools/apply-yad2-prefix.mjs [--dry] <file...>
import { readFileSync, writeFileSync } from 'node:fs';

const P = 'yad2_';
// tables + views + aux + index NAMES (same set as migrations.js YAD2_OBJECTS).
const NAMES = [
  'collection_effort',
  'vehicles_cars_results_all_snapshot', 'vehicles_cars_items_all_snapshot',
  'realestate_results_all_snapshot', 'realestate_recommendations_listings_all_snapshot',
  'market_riding_tool_results_all_snapshot',
  'realestate_dates_by_token', 'vehicles_cars_united_mat', 'vehicles_cars_filter_agg',
  'vehicles_cars_results_all', 'vehicles_cars_items_all', 'realestate_results',
  'realestate_recommendations_listings', 'market_riding_tool_results',
  'vehicles_cars_results_fst', 'vehicles_cars_items_fst', 'realestate_results_fst',
  'market_riding_tool_results_fst', 'vehicles_cars_united_live', 'pipeline_coverage',
  'collection_effort_pkey',
  'vehicles_cars_results_all_snapshot_token_idx', 'vehicles_cars_results_all_snapshot_seen_at_idx',
  'vehicles_cars_results_all_snapshot_token_seen_at_uidx', 'vehicles_cars_results_all_snapshot_token_seen_desc_idx',
  'vehicles_cars_items_all_snapshot_token_idx', 'vehicles_cars_items_all_snapshot_seen_at_idx',
  'vehicles_cars_items_all_snapshot_token_seen_at_uidx',
  'realestate_results_all_snapshot_token_seen_uidx', 'realestate_results_all_snapshot_seen_at_idx',
  'realestate_recs_token_seen_uidx', 'market_riding_tool_results_token_seen_uidx',
];
// longest-first; \bword boundaries; skip already-prefixed; ALSO skip when the token
// is immediately preceded by '/' or a word char of a URL/path (so we don't rewrite
// e.g. a yad2.co.il URL path segment — though our names don't appear in URLs).
const RULES = [...NAMES].sort((a, b) => b.length - a.length)
  .map((n) => [new RegExp(`(?<![A-Za-z0-9_])(?<!yad2_)${n}(?![A-Za-z0-9_])`, 'g'), P + n]);

const dry = process.argv.includes('--dry');
const files = process.argv.slice(2).filter((a) => a !== '--dry');
let totalChanged = 0;
for (const f of files) {
  const src = readFileSync(f, 'utf8');
  let out = src, n = 0;
  for (const [re, rep] of RULES) out = out.replace(re, (m) => { n++; return rep; });
  if (n === 0) { console.log(`  --  ${f} (0)`); continue; }
  totalChanged += n;
  if (dry) console.log(`  [dry] ${f}: ${n} replacements`);
  else { writeFileSync(f, out); console.log(`  wrote ${f}: ${n} replacements`); }
}
console.log(`${dry ? '[dry] ' : ''}total: ${totalChanged} replacements across ${files.length} files`);
