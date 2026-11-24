#!/usr/bin/env node
// tools/code-cutover.mjs end to end (#185 plan 11.4), on an app repo in a temp tree, against a node:sqlite stand-in for
// tools/db.mjs. History: O1 -> O2 (private, the app's master, installed). The public repo is the REAL export of O2
// (tools/public-export.mjs build: scrubbed, minus an excluded config seed), committed as one parentless root P.
// The app repo also carries an uncommitted edit. Usage: node tools/test-code-cutover.mjs
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, symlinkSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const T = mkdtempSync(join(tmpdir(), 'code-cutover-'));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ok  ', m); } else { fail++; console.log('  FAIL', m); } };
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const gitIn = (d) => (...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryG = (g, ...a) => { try { return g(...a); } catch { return null; } };
let worker = null;

try {
  // temp tree: real copies of the tools that locate ROOT from their own path, the rest linked
  mkdirSync(join(T, 'tools'));
  const COPY = ['code-cutover.mjs', 'app.mjs', 'public-export.mjs', 'check-app-migrations.mjs'];
  for (const f of readdirSync(join(REPO, 'tools'))) {
    if (f === 'db.mjs' || f === 'public-export.config.json') continue;
    if (COPY.includes(f)) copyFileSync(join(REPO, 'tools', f), join(T, 'tools', f)); else symlinkSync(join(REPO, 'tools', f), join(T, 'tools', f));
  }
  const cfg = JSON.parse(readFileSync(join(REPO, 'tools/public-export.config.json'), 'utf8'));
  cfg.apps = { ...(cfg.apps || {}), demo: { exclude: ['config/targets.json'] } };
  writeFileSync(join(T, 'tools/public-export.config.json'), JSON.stringify(cfg));
  for (const d of ['src', 'sql', 'node_modules', 'package.json']) if (existsSync(join(REPO, d))) symlinkSync(join(REPO, d), join(T, d));
  const DB = join(T, 'db.sqlite');
  const db0 = new DatabaseSync(DB);
  for (const t of ['scraper', 'scraper_git_object', 'scraper_git_ref', 'p2p_code_graft']) db0.exec(readFileSync(join(REPO, 'sql/schema', `${t}.TABLE.sql`), 'utf8'));
  db0.close();
  writeFileSync(join(T, 'tools/db.mjs'), `
import { DatabaseSync } from 'node:sqlite'; import { readFileSync } from 'node:fs';
const a = process.argv.slice(2); const json = a.includes('--json'); const sql = a.filter(x => !x.startsWith('-'))[0] ?? readFileSync(0, 'utf8');
const db = new DatabaseSync(${JSON.stringify(DB)});
const st = db.prepare(sql);
if (/^\\s*(SELECT|WITH)/i.test(sql)) { const rows = st.all(); process.stdout.write(json ? JSON.stringify(rows) : rows.map(r => Object.values(r).join('|')).join('\\n')); }
else { st.run(); if (json) process.stdout.write('[]'); }
`);
  const TERMS = join(T, 'terms.json');
  writeFileSync(TERMS, JSON.stringify({ identity: ['acmecorp'], replace: [['acmecorp', 'the org']] }));
  const q = (s) => { const d = new DatabaseSync(DB); try { return d.prepare(s).all(); } finally { d.close(); } };
  const run = (args, extraEnv = {}) => { try { return { out: execFileSync('node', args, { encoding: 'utf8', cwd: T, env: { ...env, PUBLIC_EXPORT_TERMS: TERMS, CUTOVER_BACKUP_DIR: join(T, 'bk'), ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] }), code: 0 }; }
                                                 catch (e) { return { out: String(e.stdout) + String(e.stderr), code: e.status }; } };

  // ---- the app repo (private history) ----
  const app = join(T, 'apps', 'demo'); mkdirSync(join(app, 'config'), { recursive: true });
  const g = gitIn(app);
  g('init', '-q', '-b', 'master');
  writeFileSync(join(app, 'manifest.json'), JSON.stringify({ scraperId: 'demo', tablePrefix: 'demo_' }));
  writeFileSync(join(app, 'collector.js'), '// built for acmecorp\nexport const a = 1;\n');
  writeFileSync(join(app, 'config', 'targets.json'), '["one user\'s targets"]\n');
  g('add', '-A'); g('commit', '-q', '-m', 'O1');
  const O1 = g('rev-parse', 'HEAD');
  writeFileSync(join(app, 'collector.js'), '// built for acmecorp\nexport const a = 2;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'O2');
  const O2 = g('rev-parse', 'HEAD');
  // ---- the public repo: the real export of O2, one parentless root ----
  const pub = join(T, 'pub', 'demo');
  const ex = run([join(T, 'tools/public-export.mjs'), 'build', app, '--ref', O2, '--out', pub]);
  ok(ex.code === 0, `setup: export of O2 built${ex.code ? ': ' + ex.out.slice(-400) : ''}`);
  rmSync(join(pub, '.public-export.json'), { force: true });
  const gp = gitIn(pub);
  gp('init', '-q', '-b', 'master'); gp('add', '-A'); gp('commit', '-q', '-m', 'Initial public release');
  const P = gp('rev-parse', 'HEAD');
  // ---- the DB: store + installed at O2 ----
  const r0 = run([join(T, 'tools/app.mjs'), 'demo', 'push']);
  ok(r0.code === 0 && q(`SELECT installed_sha s FROM scraper WHERE id='demo'`)[0]?.s === O2, `setup: demo pushed and installed at O2${r0.code ? ': ' + r0.out.slice(-300) : ''}`);
  writeFileSync(join(app, 'collector.js'), '// built for acmecorp\nexport const a = 2;\nexport const fix = true;\n');   // uncommitted edit

  const cut = (...a) => run([join(T, 'tools/code-cutover.mjs'), ...a]);
  console.log('plan');
  const p1 = cut('plan', 'demo', '--public', pub, '--source', O2);
  ok(p1.code === 0 && /plan: all checks pass/.test(p1.out), `plan passes${p1.code ? ':\n' + p1.out : ''}`);
  ok(/ok   a fresh export of .* equals the public tree/.test(p1.out), 'plan re-exports the tip and finds it equal to the public tree');
  ok(/dropped 1 \(kept as local files: 1; retired migrations: 0\)/.test(p1.out), 'plan: the excluded config seed is dropped and kept locally');
  ok(g('rev-parse', 'HEAD') === O2 && !q(`SELECT 1 FROM p2p_code_graft`).length, 'plan changes nothing');

  console.log('refusals');
  const r1 = cut('plan', 'demo', '--public', pub, '--source', O1);
  ok(r1.code !== 0 && /FAIL repo master is the export's source/.test(r1.out), 'a tip that is not the export source is refused (review #302 point 1)');
  const pubX = join(T, 'pub', 'demoX'); execFileSync('git', ['clone', '-q', pub, pubX], { env });
  writeFileSync(join(pubX, 'extra.txt'), 'not from the export\n');
  const gx = gitIn(pubX); gx('add', '-A'); gx('commit', '-q', '--amend', '-m', 'Initial public release');
  const r2 = cut('plan', 'demo', '--public', pubX, '--source', O2);
  ok(r2.code !== 0 && /FAIL a fresh export of .* equals the public tree \(-extra\.txt/.test(r2.out), 'a public tree that is not the export of the tip is refused');
  worker = spawn('node', ['-e', 'setTimeout(() => {}, 60000)', join(T, 'tools', 'rev-watch.sh')], { stdio: 'ignore' });
  for (let i = 0; i < 50 && !execFileSync('ps', ['-eww', '-o', 'args'], { encoding: 'utf8' }).includes(join(T, 'tools', 'rev-watch.sh')); i++) execFileSync('sleep', ['0.1']);
  const r3 = cut('plan', 'demo', '--public', pub, '--source', O2);
  ok(r3.code !== 0 && /FAIL workers that act on the tree are stopped \(running: rev-watch\)/.test(r3.out), 'a running rev-watch in this checkout is refused (review #302 point 2)');
  worker.kill(); worker = null;
  const bad = cut('apply', 'demo', '--public', pub, '--source', O2, '--confirm', 'deadbeef');
  ok(bad.code !== 0 && /--confirm must be the public root/.test(bad.out) && g('rev-parse', 'HEAD') === O2, 'a wrong --confirm sha: refused, nothing changed');

  console.log('apply');
  const a1 = cut('apply', 'demo', '--public', pub, '--source', O2, '--confirm', P);
  ok(a1.code === 0, `apply exits 0${a1.code ? ':\n' + a1.out.slice(-800) : ''}`);
  ok(tryG(g, 'rev-parse', 'refs/heads/master') === P && tryG(g, 'symbolic-ref', 'HEAD') === 'refs/heads/master', 'master is the public root');
  ok(tryG(g, 'rev-parse', '--verify', '-q', 'refs/heads/private/master-final') === O2, 'old tip kept as private/master-final');
  ok(!g('for-each-ref', 'refs/replace/'), 'no git replace ref (review #302 point 4)');
  ok(tryG(g, 'merge-base', '--is-ancestor', O2, P) === null, 'native git does NOT see O2 under P: a manual merge of a private rev is refused as unrelated');
  ok(q(`SELECT commit_sha c, extra_parent e FROM p2p_code_graft WHERE app='demo'`).some((r) => r.c === P && r.e === O2), 'p2p_code_graft row (demo, P, O2)');
  ok(q(`SELECT installed_sha s FROM scraper WHERE id='demo'`)[0]?.s === P && q(`SELECT sha FROM scraper_git_ref WHERE scraper_id='demo' AND ref='refs/heads/master'`)[0]?.sha === P,
     'DB store master and installed_sha = P (app push accepted the move through the DB graft row)');
  ok(readFileSync(join(app, 'collector.js'), 'utf8') === '// built for the org\nexport const a = 2;\nexport const fix = true;\n', 'the uncommitted edit carried over onto the public (scrubbed) text');
  ok(existsSync(join(app, 'config/targets.json')), 'the dropped config seed is restored as a local file');
  ok(/\/config\/targets\.json/.test(readFileSync(join(app, '.git/info/exclude'), 'utf8')), 'and listed in .git/info/exclude');
  ok(g('status', '--porcelain') === 'M collector.js', `only the carried edit shows as modified (got '${g('status', '--porcelain')}')`);
  const bks = existsSync(join(T, 'bk')) ? readdirSync(join(T, 'bk')) : [];
  ok(bks.length === 1 && existsSync(join(T, 'bk', bks[0], 'all-refs.bundle')) && existsSync(join(T, 'bk', bks[0], 'uncommitted/collector.js')), 'backup: all-refs bundle + the uncommitted file');
  const a2 = cut('apply', 'demo', '--public', pub, '--source', O2, '--confirm', P);
  ok(a2.code !== 0 && tryG(g, 'rev-parse', 'refs/heads/master') === P, 'a second apply is refused (checks fail), nothing moves');
  // a later commit on the public line pushes as a plain fast-forward
  g('commit', '-qam', 'P2');
  const P2 = g('rev-parse', 'HEAD');
  const r5 = run([join(T, 'tools/app.mjs'), 'demo', 'push']);
  ok(r5.code === 0 && q(`SELECT installed_sha s FROM scraper WHERE id='demo'`)[0]?.s === P2, `a later public-line commit pushes normally${r5.code ? ': ' + r5.out.slice(-300) : ''}`);

  console.log('publish');
  const bare = join(T, 'remote.git'); execFileSync('git', ['init', '-q', '--bare', bare], { env });
  const pb = cut('publish', 'demo', '--public', pub, '--remote', bare, '--confirm', P);
  ok(pb.code === 0 && gitIn(bare)('rev-parse', 'master') === P, `publish pushes the single-root master${pb.code ? ': ' + pb.out.slice(-300) : ''}`);
  const pub2 = join(T, 'pub2'); execFileSync('git', ['clone', '-q', pub, pub2], { env });
  const g2 = gitIn(pub2); g2('fetch', '-q', app, 'refs/heads/private/master-final:refs/heads/x');
  g2('merge', '-q', '-s', 'ours', '--allow-unrelated-histories', '-m', 'm', 'x');
  const pb2 = cut('publish', 'demo', '--public', pub2, '--remote', bare, '--confirm', P);
  ok(pb2.code !== 0 && /not exactly the approved/.test(pb2.out) && gitIn(bare)('rev-parse', 'master') === P, 'publish refuses a master that reaches private history (second root), nothing pushed');
} finally {
  if (worker) worker.kill();
  rmSync(T, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
