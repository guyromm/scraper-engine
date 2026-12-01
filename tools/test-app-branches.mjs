// Peers take an app's master only, never its dev (board #20/5 parts 2+3), against real SQLite (node:sqlite) and real git
// objects. History (built with native git in a temp dir):
//   M1 -> D1 -> D2      dev (app-dev auto-commits)
//   M1 -> M2            master (an approved review)
// The producer runs dev (installed D2, store HEAD -> dev). Usage: node tools/test-app-branches.mjs
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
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
const { importBundle, exportBundle, mergeScraper, cloneScraper, repoSummary } = await import('../src/db/scraper-git.js');

let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const SCHEMA = ['scraper', 'scraper_git_object', 'scraper_git_ref'].map((t) => readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8')).join('\n');
const mkdb = () => {
  const d = new DatabaseSync(':memory:'); d.exec(SCHEMA);
  return { d, query: async (sql, params = []) => {
    const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1'));   // the worker's $N params, as SQLite's numbered ?N
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: st.all(...params) };
    const r = st.run(...params); return { rows: [], affectedRows: r.changes };
  } };
};

// ---- a real repo ----
const dir = mkdtempSync(join(tmpdir(), 'app-branches-'));
const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
g('init', '-q', '-b', 'master');
const commit = (f, txt) => { writeFileSync(join(dir, f), txt); g('add', '-A'); g('commit', '-q', '-m', f + txt); return g('rev-parse', 'HEAD'); };
writeFileSync(join(dir, 'manifest.json'), '{"slug":"app"}');
const M1 = commit('a.txt', '1');
g('switch', '-q', '-c', 'dev');
const D1 = commit('b.txt', 'dev1'); const D2 = commit('b.txt', 'dev2');
g('switch', '-q', 'master');
const M2 = commit('c.txt', 'reviewed');
const objects = [];
for (const ab of readdirSync(join(dir, '.git/objects')).filter((x) => /^[0-9a-f]{2}$/.test(x)))
  for (const rest of readdirSync(join(dir, '.git/objects', ab))) {
    const hex = readFileSync(join(dir, '.git/objects', ab, rest)).toString('hex');
    const type = g('cat-file', '-t', ab + rest);
    objects.push({ sha: ab + rest, type, hex });
  }
rmSync(dir, { recursive: true, force: true });

// Producer: dev host, master at M1, running dev D2.
const prod = mkdb();
const seedStore = async (db, id, refs, installed) => {
  for (const o of objects) await db.query(`INSERT INTO scraper_git_object (scraper_id, sha, type, content) VALUES (?, ?, ?, x'${o.hex}')`, [id, o.sha, o.type]);
  for (const [ref, sha] of refs) await db.query(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES (?, ?, ?)`, [id, ref, sha]);
  await db.query(`INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha, enabled) VALUES (?, ?, 'app_', ?, 1)`, [id, id, installed]);
};
await seedStore(prod, 'app', [['refs/heads/master', M1], ['refs/heads/dev', D2], ['HEAD', 'ref: refs/heads/dev']], D2);
const refsOf = (db, id = 'app') => Object.fromEntries(db.d.prepare(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id = ?`).all(id).map((r) => [r.ref, r.sha]));
const installedOf = (db, id = 'app') => db.d.prepare(`SELECT installed_sha FROM scraper WHERE id = ?`).get(id)?.installed_sha;

// 1. The catalog and a bundle offer master (part 1, unchanged).
ok((await repoSummary(prod, 'app')).head === M1, 'a dev host advertises its master, not the installed dev');

// 2. A fresh consumer installs the peer's master, takes no dev ref, and its HEAD points at master.
const cons = mkdb();
const b1 = await exportBundle(prod, 'app');
b1.head = D2;   // an older engine's bundle head is what it has installed
await importBundle(cons, b1);
ok(installedOf(cons) === M1, `fresh install runs the peer's master (got ${String(installedOf(cons)).slice(0, 7)})`);
ok(!('refs/heads/dev' in refsOf(cons)), 'the peer\'s dev branch is not imported');
ok(refsOf(cons).HEAD === 'ref: refs/heads/master', 'HEAD points at master');

// 3. A bundle landing for an app we already run moves none of our refs.
const cons2 = mkdb();
await seedStore(cons2, 'app', [['refs/heads/master', M1], ['HEAD', 'ref: refs/heads/master']], M1);
await prod.query(`UPDATE scraper_git_ref SET sha = ? WHERE scraper_id = 'app' AND ref = 'refs/heads/master'`, [M2]);
await importBundle(cons2, await exportBundle(prod, 'app'));
ok(refsOf(cons2)['refs/heads/master'] === M1 && installedOf(cons2) === M1, 'an installed app\'s master/installed stay put on a bundle import');
ok(!('refs/heads/dev' in refsOf(cons2)), 'no dev ref from an import into an installed app');

// 4. Auto-pull on a consumer: the peer's master M2 fast-forwards our master and the install.
const b2 = await exportBundle(prod, 'app');
const r4 = await mergeScraper(cons2, 'app', b2, { branch: 'refs/heads/master' });
ok(r4.status === 'fast-forward' && r4.installed === true, `consumer ff (got ${r4.status}, installed ${r4.installed})`);
ok(refsOf(cons2)['refs/heads/master'] === M2 && installedOf(cons2) === M2, 'consumer master and installed = M2');

// 5. Auto-pull on a dev host: the peer's master moves OUR master; dev stays installed and untouched.
const dev = mkdb();
await seedStore(dev, 'app', [['refs/heads/master', M1], ['refs/heads/dev', D2], ['HEAD', 'ref: refs/heads/dev']], D2);
const r5 = await mergeScraper(dev, 'app', b2, { branch: 'refs/heads/master' });
ok(r5.status === 'fast-forward' && r5.installed === false, `dev host: master ff, not installed (got ${r5.status}, ${r5.installed})`);
ok(refsOf(dev)['refs/heads/master'] === M2, 'dev host master = M2');
ok(refsOf(dev)['refs/heads/dev'] === D2 && installedOf(dev) === D2 && refsOf(dev).HEAD === 'ref: refs/heads/dev', 'dev branch, HEAD and installed D2 unchanged');
ok((await repoSummary(dev, 'app')).head === M2, 'the dev host now offers the reviewed master to its peers');

// 6. Without `branch` (manual merge in the Apps UI) the old behaviour holds: merge into the installed head.
const old = mkdb();
await seedStore(old, 'app', [['refs/heads/master', M1], ['refs/heads/dev', D2], ['HEAD', 'ref: refs/heads/dev']], D2);
const r6 = await mergeScraper(old, 'app', b2, {});
ok(r6.status === 'merged' && refsOf(old)['refs/heads/dev'] === r6.head && installedOf(old) === r6.head, 'no branch: merges into the installed dev, as before');

// 7. A store without a master: auto-pull falls back to the installed head.
const nom = mkdb();
await seedStore(nom, 'app', [['refs/heads/main', M1], ['HEAD', 'ref: refs/heads/main']], M1);
const r7 = await mergeScraper(nom, 'app', { ...b2, head: M2 }, { branch: 'refs/heads/master' });
ok(r7.status === 'fast-forward' && installedOf(nom) === M2 && refsOf(nom)['refs/heads/main'] === M2, 'no master branch: falls back to the installed head');

// 8. Clone installs the peer's master.
const cl = mkdb();
const b8 = await exportBundle(dev, 'app'); b8.head = D2;
await cloneScraper(cl, b8, 'app2', { fork: true });
ok(installedOf(cl, 'app2') === M2 && !('refs/heads/dev' in refsOf(cl, 'app2')), 'clone runs the peer\'s master, without its dev');

// 9. ENGINE: a peer BEHIND us never moves our branch back nor our HEAD (2026-12-01). Our own push moved ext-sqlite to M2
// while installed_sha stayed M1; the peer runs M1 with HEAD -> master. Before the fix its bundle put ext-sqlite back to M1.
const eOurs = mkdb(), ePeer = mkdb();
await seedStore(eOurs, 'engine', [['refs/heads/ext-sqlite', M2], ['HEAD', 'ref: refs/heads/ext-sqlite']], M1);
await seedStore(ePeer, 'engine', [['refs/heads/ext-sqlite', M1], ['refs/heads/master', M1], ['HEAD', 'ref: refs/heads/master']], M1);
const r9 = await importBundle(eOurs, await exportBundle(ePeer, 'engine'));
ok((r9.refsKept || []).some((x) => x.startsWith('refs/heads/ext-sqlite')) && !r9.refCheckError, `engine: the refused ref is reported (got ${JSON.stringify(r9.refsKept)} ${r9.refCheckError || ''})`);
ok(refsOf(eOurs, 'engine')['refs/heads/ext-sqlite'] === M2, `engine: a behind peer leaves our ext-sqlite at M2 (got ${String(refsOf(eOurs, 'engine')['refs/heads/ext-sqlite']).slice(0, 7)})`);
ok(refsOf(eOurs, 'engine').HEAD === 'ref: refs/heads/ext-sqlite', `engine: our HEAD symref is not taken from the peer (got ${refsOf(eOurs, 'engine').HEAD})`);
// ...and a peer AHEAD still fast-forwards us.
const eBehind = mkdb(), eAhead = mkdb();
await seedStore(eBehind, 'engine', [['refs/heads/ext-sqlite', M1], ['HEAD', 'ref: refs/heads/ext-sqlite']], M1);
await seedStore(eAhead, 'engine', [['refs/heads/ext-sqlite', M2], ['HEAD', 'ref: refs/heads/ext-sqlite']], M2);
await importBundle(eBehind, await exportBundle(eAhead, 'engine'));
ok(refsOf(eBehind, 'engine')['refs/heads/ext-sqlite'] === M2 && installedOf(eBehind, 'engine') === M2, `engine: a peer ahead fast-forwards ext-sqlite and installed (got ${String(refsOf(eBehind, 'engine')['refs/heads/ext-sqlite']).slice(0, 7)} / ${String(installedOf(eBehind, 'engine')).slice(0, 7)})`);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
