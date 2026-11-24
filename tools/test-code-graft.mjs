// Grafts for the B2 cutover (#185 plan 11.2) against real SQLite (node:sqlite) and real git objects. History:
//   O1 -> O2            the old private line (O2 = the tip the public root is exported from)
//         O2 -> O3      a not-yet-switched peer keeps committing on the private line
//   P  -> P2            the public line: P is a parentless squashed root (no dist/, no CLAUDE.md)
//         O2 -> Q       a private commit whose tree equals P2's (the equal-tree hazard)
// Across the graft (one head public, the other private) only a fast-forward is allowed; anything else is refused.
// The graft row (P, extra parent O2) makes O2 count as P's parent for ancestry only. Usage: node tools/test-code-graft.mjs
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
// scraper-git.js imports src/db/migrations.js, which uses Vite's import.meta.glob (build-time only): stubbed to {} here.
registerHooks({ load(url, ctx, next) {
  const r = next(url, ctx);
  if (url.includes('/src/') && r.source) {
    const src = String(r.source);
    if (src.includes('import.meta.glob(')) return { ...r, source: src.replaceAll('import.meta.glob(', '((..._a) => ({}))(') };
  }
  return r;
} });
const { mergeScraper, commitAncestors, compareCommits, loadGrafts, exportBundlePlan, exportBundle, exportGraph } = await import('../src/db/scraper-git.js');
const { applyRederivedRows } = await import('../src/worker/rederive-upsert.js');

let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const schema = (t) => readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8');
const mkdb = ({ graftTable = true } = {}) => {
  const d = new DatabaseSync(':memory:');
  d.exec(['scraper', 'scraper_git_object', 'scraper_git_ref', 'p2p_code_ancestry', ...(graftTable ? ['p2p_code_graft'] : [])].map(schema).join('\n'));
  d.exec(`CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT)`);
  return { d, query: async (sql, params = []) => {
    const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1'));   // the worker's $N params, as SQLite's numbered ?N
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: st.all(...params) };
    const r = st.run(...params); return { rows: [], affectedRows: r.changes };
  } };
};

// ---- the history, in a real repo ----
const dir = mkdtempSync(join(tmpdir(), 'code-graft-'));
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env }).trim();
g('init', '-q', '-b', 'master'); g('config', 'gc.auto', '0');
const put = (f, txt) => { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), txt); };
const commit = (msg) => { g('add', '-A'); g('commit', '-q', '-m', msg); return g('rev-parse', 'HEAD'); };
put('manifest.json', '{"slug":"app"}'); put('a.txt', '1\n'); put('dist/x.js', 'built\n'); put('CLAUDE.md', 'private\n');
const O1 = commit('O1');
put('a.txt', '2\n');
const O2 = commit('O2');
put('b.txt', 'peer\n');
const O3 = commit('O3');
// the public root: O2's tree minus dist/ and CLAUDE.md, plus a README; no parent
g('checkout', '-q', '--orphan', 'pub', O2); g('rm', '-rq', '--cached', 'dist', 'CLAUDE.md');
rmSync(join(dir, 'dist'), { recursive: true }); rmSync(join(dir, 'CLAUDE.md'));
put('README.md', 'public\n');
const P = commit('P');
put('c.txt', 'public change\n');
const P2 = commit('P2');
const Q = g('commit-tree', `${P2}^{tree}`, '-p', O2, '-m', 'Q');
const M = g('commit-tree', `${P2}^{tree}`, '-p', P2, '-p', O3, '-m', 'M: a public head that merged private history');
const blobOf = (path, c) => g('rev-parse', `${c}:${path}`);
const DISTBLOB = blobOf('dist/x.js', O2), CLAUDEBLOB = blobOf('CLAUDE.md', O2);
const objects = [];
for (const ab of readdirSync(join(dir, '.git/objects')).filter((x) => /^[0-9a-f]{2}$/.test(x)))
  for (const rest of readdirSync(join(dir, '.git/objects', ab)))
    objects.push({ sha: ab + rest, type: g('cat-file', '-t', ab + rest), hex: readFileSync(join(dir, '.git/objects', ab, rest)).toString('hex') });
rmSync(dir, { recursive: true, force: true });

const seed = async (db, installed) => {
  for (const o of objects) await db.query(`INSERT INTO scraper_git_object (scraper_id, sha, type, content) VALUES (?, ?, ?, x'${o.hex}')`, ['app', o.sha, o.type]);
  await db.query(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ('app', 'refs/heads/master', ?), ('app', 'HEAD', 'ref: refs/heads/master')`, [installed]);
  await db.query(`INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha, enabled) VALUES ('app', 'app', 'app_', ?, 0)`, [installed]);
};
const graft = (db) => db.query(`INSERT INTO p2p_code_graft (app, commit_sha, extra_parent) VALUES ('app', ?, ?)`, [P, O2]);
const bundle = (head) => ({ slug: 'app', head, objects, refs: [] });
const installedOf = (db) => db.d.prepare(`SELECT installed_sha FROM scraper WHERE id = 'app'`).get()?.installed_sha;

// 1. No graft: the parentless public root is unrelated to the private tip (what the cutover would break).
const a = mkdb(); await seed(a, O2);
const r1 = await mergeScraper(a, 'app', bundle(P));
ok(r1.status === 'refused' && /unrelated/.test(r1.reason) && installedOf(a) === O2, `no graft: refused as unrelated (got ${r1.status})`);
// 1b. A DB from before migration 15 (no graft table) behaves the same and does not throw.
const a0 = mkdb({ graftTable: false }); await seed(a0, O2);
ok((await loadGrafts(a0, 'app')).size === 0, 'no p2p_code_graft table: no grafts, no error');
ok((await mergeScraper(a0, 'app', bundle(P))).status === 'refused', 'no table: same result as no rows');

// 2. With the graft, a not-yet-switched store (at O2) takes the public root as a fast-forward.
const b = mkdb(); await seed(b, O2); await graft(b);
const r2 = await mergeScraper(b, 'app', bundle(P));
ok(r2.status === 'fast-forward' && r2.relation === 'behind' && installedOf(b) === P, `graft: O2 -> P is a fast-forward (got ${r2.status}/${r2.relation})`);
const back = await mergeScraper(b, 'app', bundle(O2));
ok(back.status === 'noop' && back.relation === 'ahead' && installedOf(b) === P, 'a peer still offering O2 is behind us: no move back');

// 3. Ancestry upsert: a row stamped O2 is replaced by a re-derivation stamped P (or P2); without the graft it was kept.
const anc = await commitAncestors(b, 'app', P2);
ok(anc.has(P) && anc.has(O2) && anc.has(O1) && !anc.has(O3), 'commitAncestors(P2) = P2, P, O2, O1 (follows the graft, not the private O3)');
const cmp = await compareCommits(b, 'app', O2, P);
ok(cmp.relation === 'ancestor', `compareCommits(O2, P) = ancestor (got ${cmp.relation})`);
for (const [db, want, label] of [[b, 'new', 'with graft'], [a, 'old', 'without graft']]) {
  db.d.exec(`CREATE TABLE t (k TEXT, seen_at TEXT, v TEXT, req_id INTEGER, import_source TEXT, produced_by_app_sha TEXT, rederived_at TEXT, UNIQUE (k, seen_at))`);
  db.d.prepare(`INSERT INTO t VALUES ('k1', '2026-11-01', 'old', 7, 'local', ?, NULL)`).run(O2);
  const q = (sql, params = []) => db.query(sql, params);
  const res = await applyRederivedRows(q, 't', [{ k: 'k1', seen_at: '2026-11-01', v: 'new', req_id: 9, import_source: 'peer', produced_by_app_sha: P2, rederived_at: '2026-11-24 12:00' }],
    { keyCols: ['k'], observedAt: 'seen_at', app: 'app', ancestorsOf: (sha) => commitAncestors(db, 'app', sha) });
  ok(db.d.prepare(`SELECT v FROM t`).get().v === want, `ancestry upsert ${label}: row stamped O2 vs incoming P2 -> ${want} (updated ${res.updated}, kept ${res.kept})`);
}

// 4. Across the graft: fast-forward or nothing (agent-b, review #301). A switched store (at P2) against a peer still on
//    the private line (O3) is REFUSED, never merged: a merge commit would make O3 (and all private history) a real git
//    parent of the public line, and a later push of that line would publish it. Nothing moves, in either direction.
const c = mkdb(); await seed(c, P2); await graft(c);
const objsBefore = c.d.prepare(`SELECT COUNT(*) n FROM scraper_git_object`).get().n;
const r4 = await mergeScraper(c, 'app', bundle(O3), { when: 1795000000 });
ok(r4.status === 'refused' && r4.relation === 'across-graft' && installedOf(c) === P2, `public P2 vs private O3: refused across the graft (got ${r4.status}/${r4.relation || ''})`);
ok(c.d.prepare(`SELECT COUNT(*) n FROM scraper_git_object`).get().n === objsBefore, 'nothing written on a refusal');
const c2 = mkdb(); await seed(c2, O3); await graft(c2);
const r4b = await mergeScraper(c2, 'app', bundle(P2), { when: 1795000000 });
ok(r4b.status === 'refused' && r4b.relation === 'across-graft' && installedOf(c2) === O3, `private O3 vs public P2: refused too, the peer has to switch (got ${r4b.status})`);

// 5. Equal-tree hazard: Q (private line) has exactly P2's tree. Without the guard the lexically smaller sha wins and
//    could swap our public head for a private one. Across the graft it is refused like any other pair.
const e = mkdb(); await seed(e, P2); await graft(e);
const r5 = await mergeScraper(e, 'app', bundle(Q), { when: 1795000000 });
ok(installedOf(e) === P2 && r5.status === 'refused' && r5.relation === 'across-graft', `equal trees across the graft: refused, Q never adopted (got ${r5.status}/${r5.relation || ''})`);

// 6. Same side of the graft: unchanged. Two private heads (O3 vs Q, different trees) still take an ordinary merge, and
//    two public heads (P vs P2) a fast-forward.
const f = mkdb(); await seed(f, O3); await graft(f);
const r6 = await mergeScraper(f, 'app', bundle(Q), { when: 1795000000 });
ok(r6.status === 'merged', `two private heads: ordinary merge as before (got ${r6.status})`);
const h = mkdb(); await seed(h, P); await graft(h);
const r7 = await mergeScraper(h, 'app', bundle(P2));
ok(r7.status === 'fast-forward' && installedOf(h) === P2, `two public heads: fast-forward (got ${r7.status})`);

// 7. Public serving (agent-b on review #301): the public code room gets only the public line.
const setHead = (db, sha) => { db.d.prepare(`UPDATE scraper_git_ref SET sha = ? WHERE ref = 'refs/heads/master'`).run(sha); db.d.prepare(`UPDATE scraper SET installed_sha = ?`).run(sha); };
const pubDb = mkdb(); await seed(pubDb, P2); await graft(pubDb);
pubDb.d.prepare(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ('app', 'refs/heads/private/master-final', ?)`).run(O2);
const plan = await exportBundlePlan(pubDb, 'app', [], { publicOnly: true });
const sent = new Set(plan.parts.flat());
ok(sent.has(P2) && sent.has(P) && ![O1, O2, O3, Q].some((x) => sent.has(x)), 'public plan: the public commits only, no private commit');
ok(!sent.has(DISTBLOB) && !sent.has(CLAUDEBLOB), 'public plan: no blob that only the private history has (dist/, CLAUDE.md)');
ok(plan.refs.length === 2 && plan.refs.every((r) => r.ref === 'HEAD' || r.ref === 'refs/heads/master'), `public plan: master + HEAD only, no private/* ref (got ${plan.refs.map((r) => r.ref).join(',')})`);
const fullPlan = await exportBundlePlan(pubDb, 'app', []);
ok(fullPlan.parts.flat().includes(O2) && fullPlan.refs.some((r) => r.ref === 'refs/heads/private/master-final'), 'trust-room plan unchanged: everything');
const v1 = await exportBundle(pubDb, 'app', { publicOnly: true });
ok(v1.objects.every((o) => sent.has(o.sha)) && v1.objects.length === sent.size, 'public v1 bundle = the same public set');
const gr = await exportGraph(pubDb, 'app', { publicOnly: true });
ok(gr.commits.map((c) => c.sha).sort().join() === [P, P2].sort().join(), 'public graph: P2 and P only');
// refusals
const priv = mkdb(); await seed(priv, O3); await graft(priv);
const refused = async (db, label, re) => { try { await exportBundlePlan(db, 'app', [], { publicOnly: true }); ok(false, label); } catch (e) { ok(re.test(e.message), `${label} (${e.message.slice(0, 70)})`); } };
await refused(priv, 'a store still on the private line (graft rows exist) is refused', /not a published root/);
const other = mkdb(); await seed(other, O2);
other.d.prepare(`INSERT INTO p2p_code_graft (app, commit_sha, extra_parent) VALUES ('engine', 'x', 'y')`).run();
await refused(other, 'an app not cut over on a cut-over instance (only the engine grafted) is refused', /not a published root/);
const merged = mkdb(); await seed(merged, P2); await graft(merged);
setHead(merged, M);
await refused(merged, 'a public head that merged private history (two roots) is refused', /2 root commits/);
try { await exportGraph(priv, 'app', { publicOnly: true }); ok(false, 'graph refusal'); } catch { ok(true, 'public graph of a private-line store is refused too'); }
const fresh = mkdb(); await seed(fresh, P2);
ok((await exportBundlePlan(fresh, 'app', [], { publicOnly: true })).parts.flat().includes(P2), 'an install with no graft rows (fresh public install) is served');

console.log(`${fail ? 'FAILED' : 'ok'}: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
