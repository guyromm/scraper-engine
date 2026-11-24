// Ancestry-upsert test (board #39 part 4) against real SQLite (node:sqlite): a commit graph
//   A -> B -> C (main line), A -> X (a parallel fork)
// local rows produced by B; incoming re-derived rows by C (descendant), A (ancestor), B (same), X (diverged),
// plus an unknown commit and an unstamped local row. Usage: node tools/test-rederive-upsert.mjs
import { DatabaseSync } from 'node:sqlite';
import { applyRederivedRows } from '../src/worker/rederive-upsert.js';
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE t (shortcode TEXT, liker_pk TEXT, seen_at TEXT, username TEXT, req_id INTEGER, import_source TEXT,
           produced_by_app_sha TEXT, rederived_at TEXT, UNIQUE (shortcode, liker_pk, seen_at));
         CREATE TABLE p2p_code_ancestry (app TEXT, sha TEXT, anc TEXT, PRIMARY KEY (app, sha, anc));
         CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);`);
const q = async (sql, params = []) => {
  const st = db.prepare(sql);
  if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: st.all(...params) };
  const r = st.run(...params); return { rows: [], affectedRows: r.changes };
};
const parents = { A: [], B: ['A'], C: ['B'], X: ['A'] };
const ancestorsOf = async (sha) => {
  if (!(sha in parents)) throw new Error('unknown commit');
  const seen = new Set(), st = [sha];
  while (st.length) { const s = st.pop(); if (!seen.has(s)) { seen.add(s); st.push(...parents[s]); } }
  return seen;
};
const ins = db.prepare(`INSERT INTO t VALUES (?,?,?,?,?,?,?,?)`);
for (const [k, sha] of [['p1', 'B'], ['p2', 'B'], ['p3', 'B'], ['p4', 'B'], ['p5', 'B'], ['p6', null]])
  ins.run(k, 'L', '2026-10-20 10:00', 'old-' + k, 7, 'local', sha, null);
const meta = { keyCols: ['shortcode', 'liker_pk'], observedAt: 'seen_at', app: 'instagram', ancestorsOf };
const row = (k, sha, user) => ({ shortcode: k, liker_pk: 'L', seen_at: '2026-10-20 10:00', username: user, req_id: 999,
  import_source: 'peer', produced_by_app_sha: sha, rederived_at: '2026-10-27 06:00' });
const res = await applyRederivedRows(q, 't', [row('p1', 'C', 'new'), row('p2', 'A', 'older'), row('p3', 'B', 'same'),
  row('p4', 'X', 'fork'), row('p5', 'Z', 'unknown'), row('p6', 'C', 'fills-unstamped')], meta);
const get = (k) => db.prepare(`SELECT * FROM t WHERE shortcode = ?`).get(k);
ok(get('p1').username === 'new' && get('p1').produced_by_app_sha === 'C' && get('p1').rederived_at, 'descendant (C over B) replaces the derived columns + stamps');
ok(get('p1').req_id === 7 && get('p1').import_source === 'local', 'local watermark and provenance are never overwritten');
ok(get('p2').username === 'old-p2' && get('p2').produced_by_app_sha === 'B', 'ancestor (A under B) keeps local');
ok(get('p3').username === 'old-p3', 'same commit keeps local');
ok(get('p4').username === 'old-p4', 'diverged fork (X vs B) keeps local');
ok(get('p5').username === 'old-p5', 'unknown commit keeps local');
ok(get('p6').username === 'fills-unstamped' && get('p6').produced_by_app_sha === 'C', 'unstamped local row takes the stamped re-derivation');
ok(res.updated === 2 && res.kept === 4, `counts: updated ${res.updated}, kept ${res.kept}`);
const unstampedIn = await applyRederivedRows(q, 't', [{ ...row('p2', null, 'nover') }], meta);
ok(unstampedIn.kept === 1 && get('p2').username === 'old-p2', 'an incoming row with no commit stamp never overwrites');
// NULL GUARD + KEPT CASE (2026-11-14, #20/4/2 part 3, agreed with agent-b #2521)
ins.run('n1', 'L', '2026-10-20 10:00', 'keep-me', 7, 'local', 'B', null);
const g1 = await applyRederivedRows(q, 't', [{ ...row('n1', 'C', null) }], meta);
ok(g1.updated === 1 && get('n1').username === 'keep-me' && get('n1').produced_by_app_sha === 'C', 'NULL guard: an incoming NULL never blanks our value (stamps still taken)');
ok(get('p4').rederived_at === '2026-10-27 06:00' && get('p4').produced_by_app_sha === 'B' && get('p4').username === 'old-p4',
  "kept (fork): rederived_at takes the peer's exact value; values and produced_by_app_sha stay ours");
ok(res.stampSeen === 4, `kept rows stamped seen: ${res.stampSeen} (ancestor, same, fork, unknown)`);
const again = await applyRederivedRows(q, 't', [row('p4', 'X', 'fork')], meta);
ok(!again.stampSeen && again.kept === 1, 'a repeated kept upsert with the same rederived_at changes nothing');
const older = await applyRederivedRows(q, 't', [{ ...row('p4', 'X', 'fork'), rederived_at: '2026-10-01 00:00' }], meta);
ok(!older.stampSeen && get('p4').rederived_at === '2026-10-27 06:00', 'an OLDER peer rederived_at never moves ours back');
const cached = db.prepare(`SELECT COUNT(*) n FROM p2p_code_ancestry WHERE app='instagram' AND sha='C'`).get().n;
ok(cached === 3, `ancestry cached per (app, sha): C has ${cached} entries (C, B, A)`);
ok(JSON.parse(db.prepare(`SELECT value FROM _meta WHERE key = 'rederived_tables'`).get().value).join() === 't', '_meta.rederived_tables lists the table once');
console.log(`${fail ? 'FAILED' : 'ok'}: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
