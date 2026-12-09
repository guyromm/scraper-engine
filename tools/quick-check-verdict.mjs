// quick-check-verdict.mjs: classify one tools/db-quick-check.sh log (#188/2; rev 2 of review #126, 2026-11-22).
//
// Usage: node tools/quick-check-verdict.mjs <log> <roots.json> [ignoreRegex] [weekly|extra]
//   PER-TABLE CAP (#188/2, 11-29): a table DEFERRED (its last check was too long) or CAPPED (stopped at the cap) in the
//   weekly slot is not a failure: it is listed and checked in the extra slot. In the extra slot a capped table was NOT
//   checked at all, so it makes the run NOT ok.
//   roots.json: [{rootpage, t}] where t is the TABLE a b-tree belongs to (an index maps to its table), from
//   SELECT rootpage, CASE WHEN type='index' THEN tbl_name ELSE name END AS t FROM sqlite_master WHERE rootpage > 0
// The log holds one "result: ..." line per checked target: the whole DB ('*') or one table (per-table mode).
// Prints one line and exits 0 only when the run is proven ok apart from ignored tables:
//   - every target finished (a FAILED or NONE result is never ok);
//   - every "Tree <root> ..." error belongs to a table matching ignoreRegex (default /__corrupt$/: tables kept frozen
//     after a rebuild, never dropped). Per-table mode skips those tables, so there any error counts;
//   - no error without a tree (free-list / page-count errors are never ignored);
//   - a whole-DB run did not hit SQLite's 100-error cap. quick_check stops REPORTING at 100 errors, so a capped run
//     proves nothing past the cap (11-17: the __corrupt table alone used all 100).
import { readFileSync } from 'node:fs';

const CAP = 100;   // SQLite's default; the cap cannot be raised through pragma_quick_check on 3.53 (review #126 #19)
const [logPath, rootsPath, ignoreSrc = '__corrupt$', slot = 'weekly'] = process.argv.slice(2);
const say = (ok, msg) => { console.log(msg); process.exit(ok ? 0 : 1); };

const results = [...readFileSync(logPath, 'utf8').matchAll(/^result: (.*)$/gm)].map((m) => m[1]);
if (!results.length) say(false, 'NOT ok: no result line');

let roots = [];
try { roots = JSON.parse(readFileSync(rootsPath, 'utf8')); } catch {}
const tableOf = new Map(roots.map((r) => [String(r.rootpage), r.t]));
const ignore = new RegExp(ignoreSrc);
const unfinished = [];
const perTable = {};
let real = 0, total = 0, checked = 0, capped = false;
const deferred = [], cappedNow = [];
for (const raw of results) {
  let run;
  try { run = JSON.parse(raw); } catch { unfinished.push(raw.slice(0, 80)); continue; }
  if (run.state === 'deferred') { deferred.push(`${run.target} (last ${run.last_s}s)`); continue; }
  if (run.state === 'not_run') { unfinished.push(`${run.target} (not run: ${run.why || 'DB offline'})`); continue; }
  if (run.state === 'capped') { cappedNow.push(`${run.target} (stopped at ${run.after_s}s)`); continue; }
  if (run.state !== 'done' || !Array.isArray(run.result)) { unfinished.push(String(run.target)); continue; }
  checked++;
  const lines = run.result.join('\n').split(/\\n|\n/).map((x) => x.trim()).filter(Boolean)
    .filter((x) => x !== '*** in database main ***');
  if (lines.length === 1 && lines[0] === 'ok') continue;
  total += lines.length;
  if (run.target === '*' && lines.length >= CAP) capped = true;
  for (const x of lines) {
    const root = (x.match(/^Tree (\d+) /) || [])[1];
    const name = root ? (tableOf.get(root) || `tree ${root} (no table)`) : (run.target === '*' ? '(no tree)' : `${run.target} (no tree)`);
    perTable[name] = (perTable[name] || 0) + 1;
    if (!(root && tableOf.has(root) && ignore.test(name))) real++;
  }
}
const detail = total ? `${total} error(s): ${Object.entries(perTable).map(([k, n]) => `${k}=${n}`).join(', ')}` : 'no errors';
const later = [...deferred, ...cappedNow];
const scope = `${checked} target(s) checked` + (later.length ? `; ${later.length} for the extra slot: ${later.join(', ')}` : '');
if (slot === 'extra' && cappedNow.length) say(false, `NOT ok: ${cappedNow.length} table(s) still not checked, capped in the extra slot too (${cappedNow.join(', ')}); ${checked} checked, ${detail}`);
if (unfinished.length) say(false, `NOT ok: ${unfinished.length} target(s) did not finish (${unfinished.slice(0, 5).join('; ')}); ${scope}, ${detail}`);
if (real) say(false, `NOT ok: ${real} error(s) outside ignored tables (${detail}); ${scope}`);
if (capped) say(false, `NOT proven: hit the ${CAP}-error cap, all in ignored tables so far (${detail})`);
say(true, total ? `ok apart from ignored tables (${detail}); ${scope}` : `ok; ${scope}`);
