#!/usr/bin/env node
// code-cutover.mjs — move ONE repo of this dev instance (the engine or an app) onto its public history (#185 plan 11.2-11.4,
// the B2 cutover). Run on both instances in one announced window, after the graft (review #301) is live on both.
//
//   node tools/code-cutover.mjs plan  <slug> --public DIR --source SHA                 read-only: every check, what apply does
//   node tools/code-cutover.mjs apply <slug> --public DIR --source SHA --confirm ROOT  do it
//   node tools/code-cutover.mjs publish <name> --public DIR --remote URL --confirm ROOT
//
// <slug> is 'engine' (repo = this checkout, branch ext-sqlite) or an app (repo = apps/<slug>, branch master).
// DIR is the public repo: tools/public-export.mjs build output, committed as ONE parentless root on master.
// SHA (--source) is the private commit that export was built from; ROOT (--confirm) is the public root, as the maintainer approved it.
//
// WINDOW ORDER, both instances (agent-b on review #302):
//   1. Both instances fast-forward the repo to the SAME private tip, and the export is built from exactly that tip
//      (--source). apply refuses any other tip: a tip with commits the export lacks would silently drop them.
//   2. Stop the workers that act on the tree: vite (its watch build would stamp-reload the extension with the DB's OPFS
//      handles held), app-dev (it auto-commits apps/<slug>), engine-autoupdate and rev-watch (they merge peer revs).
//      apply refuses while any of them runs in this checkout. Monitors keep running. Chrome keeps running: apply writes
//      the graft row and the DB store through it. The engine's dist/ (what Chrome runs) is put back right after the
//      checkout, byte for byte, so the build stamp does not change and nothing reloads.
//   3. apply each repo, then ./build.sh (engine), then start the stopped workers again.
//   4. origin (the private remote) does not see the graft: `git push origin ext-sqlite` is a non-fast-forward after the
//      move. It needs the maintainer's own named OK ("force-push origin ext-sqlite to <public root>, keeping the old tip as
//      private/ext-sqlite-final on origin"); until then backup-monitor reports HEAD not on origin. Not done by this script.
//   5. No trusted-peer merge across the line until both have switched: there is no git replace ref, so native git refuses
//      a private peer rev as "unrelated histories" (the safe outcome), and the extension refuses it as 'across-graft'.
//
// apply, in order (it stops at the first failure; see ROLLBACK):
//   1. checks (plan prints them all): tip = --source = store head = installed_sha; nothing staged; the workers above are
//      stopped; the public root is parentless, differs from the old tip's tree, and is --confirm; with the export terms
//      here, a fresh export of the tip equals the public tree file for file (the exporting instance); the uncommitted
//      files carry over through the export's scrub without renaming code;
//   2. backup dir ~/.cache/hq/cutover/<slug>-<ts>/: a git bundle of every ref, copies of the uncommitted and dropped files;
//   3. git fetch DIR master (objects only); the old tip kept as private/<branch>-final;
//   4. the DB row p2p_code_graft(slug, public root, old tip). No git replace ref (it would also change what git cat-file
//      returns for a packed commit, so pushed bytes would not match their sha; and it would let a native merge pull private
//      history into the public line);
//   5. git checkout -f -B <branch> <public root>; the dropped files come back as LOCAL files (.git/info/exclude; the
//      engine's dist/ is ignored by the public .gitignore), except the retired migration files; the uncommitted edits come
//      back through the export's scrub;
//   6. the DB store: engine `git push local <branch>`, app `./app <slug> push` (fast-forwards through the DB graft row;
//      GIT_NO_REPLACE_OBJECTS=1 anyway). The engine then needs ./build.sh, which this script does not run.
// ROLLBACK: git checkout -f -B <branch> private/<branch>-final; push the store back (git push local +<branch>, or for an
// app delete the graft row first and ./app <slug> push); restore the uncommitted files from the backup dir; ./build.sh.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, appendFileSync, lstatSync, readlinkSync, symlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scrubFile, loadConfig, scanRepo } from './public-export.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, '..');
const DB = process.env.CUTOVER_DB_MJS || join(SCRIPT_DIR, 'db.mjs');
const NO_REPLACE = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
const die = (m) => { console.error('Error:', m); process.exit(1); };
const say = (m) => console.log(m);

const [op, slug, ...rest] = process.argv.slice(2);
const opt = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : null; };
if (!['plan', 'apply', 'publish'].includes(op) || !slug) die('usage: code-cutover.mjs plan|apply <slug> --public DIR --source SHA [--confirm ROOT] | publish <name> --public DIR --remote URL --confirm ROOT');
const git = (dir, args, o = {}) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE, ...o }).trim();
const tryGit = (dir, args) => { try { return git(dir, args); } catch { return null; } };

// PUBLISH (agent-b on review #301): a public push must carry ONLY the export. A merge across the cutover graft could
// ship private history the export scan never saw (it reads trees).
if (op === 'publish') {
  const dir = opt('--public') && resolve(opt('--public')), remote = opt('--remote'), want = opt('--confirm');
  if (!dir || !existsSync(join(dir, '.git')) || !remote || !want) die('publish needs --public DIR --remote URL --confirm ROOT');
  const roots = git(dir, ['rev-list', '--max-parents=0', 'master']).split('\n').filter(Boolean);
  const replaces = git(dir, ['for-each-ref', '--format=%(refname)', 'refs/replace/']).split('\n').filter(Boolean);
  const refs = git(dir, ['for-each-ref', '--format=%(refname)']).split('\n').filter(Boolean);
  const fails = [];
  if (roots.length !== 1 || roots[0] !== want) fails.push(`master's history has root(s) ${roots.map((r) => r.slice(0, 10)).join(', ') || 'none'}, not exactly the approved ${want.slice(0, 10)}`);
  if (replaces.length) fails.push(`replace refs present (${replaces.length})`);
  if (refs.some((r) => r !== 'refs/heads/master')) fails.push(`refs other than master: ${refs.filter((r) => r !== 'refs/heads/master').join(', ')}`);
  for (const f of fails) say(`  FAIL ${f}`);
  if (fails.length) die('publish refused; nothing pushed');
  say(`publish ${slug}: master ${git(dir, ['rev-parse', 'master']).slice(0, 10)}, ${git(dir, ['rev-list', '--count', 'master'])} commit(s), single root ${want.slice(0, 10)} -> ${remote}`);
  execFileSync('git', ['-C', dir, 'push', remote, 'master:master'], { stdio: 'inherit', env: NO_REPLACE });
  process.exit(0);
}

if (!/^[a-z0-9][a-z0-9_-]*$/.test(slug)) die(`bad slug '${slug}'`);
const pubDir = opt('--public') && resolve(opt('--public'));
if (!pubDir || !existsSync(join(pubDir, '.git'))) die('--public DIR must be the public repo (a git repo)');
const source = opt('--source');
if (!source || !/^[0-9a-f]{40}$/.test(source)) die('--source SHA (the full private commit the export was built from) is required');
const repo = resolve(opt('--repo') || (slug === 'engine' ? ROOT : join(ROOT, 'apps', slug)));
const branch = opt('--branch') || (slug === 'engine' ? 'ext-sqlite' : 'master');
// SECOND SWITCH (#185/2, 2026-11-30): the first cutover (11-24) grafted the public ROOT; since then github-sync has added
// one squashed public commit per merged review on top of it, while this repo kept its own commits on the same root. To move
// onto the public line again, --onto-public-tip accepts a public master that HAS parents, provided it descends from a
// public commit this app already has a graft row for (so the public line is the one already adopted), and keeps the old tip
// under a fresh name (--final-name, default private/<branch>-final-<n>) because private/<branch>-final exists from the first.
const ontoTip = rest.includes('--onto-public-tip');
const termsFile = process.env.PUBLIC_EXPORT_TERMS || join(ROOT, '.public-export-terms.json');
const terms = (() => { try { return JSON.parse(readFileSync(termsFile, 'utf8')); } catch { return null; } })();
const q = (s) => String(s).replace(/'/g, "''");
const sqlRows = (s) => JSON.parse(execFileSync('node', [DB, '--json', s], { encoding: 'utf8', cwd: ROOT, maxBuffer: 64 << 20 }) || '[]');
const sqlRun = (s) => execFileSync('node', [DB, '-tA', s], { encoding: 'utf8', cwd: ROOT });

// ---- facts ----
const P = tryGit(pubDir, ['rev-parse', 'master']);
if (!P) die(`${pubDir} has no master`);
const pParents = git(pubDir, ['rev-list', '--parents', '-n', '1', P]).split(' ').slice(1);
const oldTip = tryGit(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]);
const finalName = (() => {
  const want = opt('--final-name');
  if (want) return want;
  const base = `private/${branch}-final`;
  if (!ontoTip) return base;
  for (let n = 2; n < 100; n++) if (!tryGit(repo, ['rev-parse', '--verify', '-q', `refs/heads/${base}-${n}`])) return `${base}-${n}`;
  return `${base}-x`;
})();
if (!oldTip) die(`${repo} has no branch ${branch}`);
const head = tryGit(repo, ['symbolic-ref', '-q', 'HEAD']);
const row = sqlRows(`SELECT id, scraper_id, installed_sha FROM scraper WHERE id='${q(slug)}'`)[0];
if (!row) die(`no scraper row '${slug}'`);
const sid = row.scraper_id || slug;
const storeHead = sqlRows(`SELECT sha FROM scraper_git_ref WHERE scraper_id='${q(sid)}' AND ref='refs/heads/${q(branch)}'`)[0]?.sha;
const graftTable = sqlRows(`SELECT name FROM sqlite_master WHERE type='table' AND name='p2p_code_graft'`).length === 1;
const staged = git(repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
const modified = git(repo, ['diff', '--name-only']).split('\n').filter(Boolean);
const treeOf = (dir, c) => git(dir, ['rev-parse', `${c}^{tree}`]);
const oldFiles = git(repo, ['ls-tree', '-r', '--name-only', oldTip]).split('\n').filter(Boolean);
const pubLs = new Map(git(pubDir, ['ls-tree', '-r', P]).split('\n').filter(Boolean).map((l) => { const [meta, f] = l.split('\t'); const [mode, , sha] = meta.split(' '); return [f, { mode, sha }]; }));
const pubFiles = new Set(pubLs.keys());
const dropped = oldFiles.filter((f) => !pubFiles.has(f));
const migDir = slug === 'engine' ? 'sql/migrations/' : 'migrations/';
const retired = (f) => f.startsWith(migDir) && /^\d{4}_.*\.(up|down)\.sql$/.test(f.slice(migDir.length));
const keepLocal = dropped.filter((f) => !retired(f));
const modifiedKept = modified.filter((f) => pubFiles.has(f));
// The engine's dist/ is the live build (./build.sh rewrites it, and it is never committed for peer heads), so it differs
// from the tracked copy on a running dev instance. It is kept as local files anyway (keepLocal), byte for byte, so it is
// not an uncommitted edit that the switch could lose.
const modifiedDropped = modified.filter((f) => !pubFiles.has(f) && !(slug === 'engine' && f.startsWith('dist/')));
// workers that act on this checkout (their command lines name this ROOT)
const procs = (() => { try { return execFileSync('ps', ['-eww', '-o', 'args'], { encoding: 'utf8' }).split('\n'); } catch { return []; } })();
const running = (needle) => procs.some((a) => (a.includes(repo) || a.includes(ROOT)) && a.includes(needle) && !a.includes('code-cutover.mjs'));
const busy = [['vite build --watch', 'vite'], ['app-dev', 'app-dev'], ['engine-autoupdate', 'engine-autoupdate'], ['rev-watch', 'rev-watch']]
  .filter(([needle]) => running(needle)).map(([, name]) => name);

const checks = [];
const check = (c, m) => checks.push([!!c, m]);
check(oldTip === source, `repo ${branch} is the export's source ${source.slice(0, 10)} (tip ${oldTip.slice(0, 10)}): both instances switch from the same tip`);
if (!ontoTip) check(pParents.length === 0, `public root ${P.slice(0, 10)} is parentless`);
else {
  const grafted = graftTable ? sqlRows(`SELECT commit_sha FROM p2p_code_graft WHERE app='${q(slug)}'`).map((r) => r.commit_sha) : [];
  const onLine = grafted.filter((g) => tryGit(pubDir, ['merge-base', '--is-ancestor', g, P]) !== null);
  check(onLine.length > 0, `public master ${P.slice(0, 10)} continues an already-grafted public commit (${onLine.map((g) => g.slice(0, 10)).join(', ') || 'none of ' + grafted.length})`);
}
check(treeOf(pubDir, P) !== treeOf(repo, oldTip), 'public root tree differs from the old tip tree (equal-tree hazard)');
check(head === `refs/heads/${branch}`, `${repo} is on ${branch} (HEAD ${head || 'detached'})`);
check(storeHead === oldTip, `DB store ${branch} = repo ${branch} (store ${String(storeHead).slice(0, 10)})`);
check(row.installed_sha === oldTip, `installed_sha = old tip (${String(row.installed_sha).slice(0, 10)})`);
check(staged.length === 0, `nothing staged (${staged.length})`);
check(graftTable, 'p2p_code_graft exists (review #301 live, migration 15 ran)');
check(!busy.length, `workers that act on the tree are stopped (running: ${busy.join(', ') || 'none'})`);
check(!tryGit(repo, ['rev-parse', '--verify', '-q', `refs/heads/${finalName}`]), `${finalName} does not exist yet`);
check(!git(repo, ['for-each-ref', '--format=%(refname)', 'refs/replace/']), 'no git replace refs in the repo');
check(!modified.filter((f) => !(slug === 'engine' && f.startsWith('dist/'))).length || terms, 'uncommitted files can be scrubbed (export terms file present)');
// The exporting instance can prove the public tree IS its tip's export: re-run the export in memory, compare blob by blob.
if (terms) {
  const prevEnv = process.env.PUBLIC_EXPORT_TERMS; process.env.PUBLIC_EXPORT_TERMS = termsFile;
  let same = false, why = '';
  try {
    const res = scanRepo(repo, oldTip, { scrub: true });
    const blob = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
    const diffs = [];
    for (const [f, buf] of res.out) {
      const p = pubLs.get(f), mode = res.modes.get(f) || '100644';
      if (!p) diffs.push(`+${f}`); else if (p.sha !== blob(buf) || p.mode !== mode) diffs.push(`~${f}`);
    }
    // .public-export.json is the publish's own metadata (github-sync / publish write it), not part of the export
    for (const f of pubLs.keys()) if (!res.out.has(f) && f !== '.public-export.json') diffs.push(`-${f}`);
    same = !diffs.length; why = diffs.slice(0, 5).join(' ');
  } catch (e) { why = e.message.slice(0, 120); }
  if (prevEnv === undefined) delete process.env.PUBLIC_EXPORT_TERMS; else process.env.PUBLIC_EXPORT_TERMS = prevEnv;
  check(same, `a fresh export of ${oldTip.slice(0, 10)} equals the public tree${same ? '' : ` (${why})`}`);
} else say('  note: no export terms file here, so the public tree is not re-exported; --source ties it to the tip instead');
const noScrub = new Set((loadConfig().noScrub || []).map((n) => n.file));
const scrubbed = new Map();
for (const f of modifiedKept) {
  const r = scrubFile(f, readFileSync(join(repo, f), 'utf8'), terms, noScrub);
  scrubbed.set(f, r.text);
  check(!r.codeLines.length, `uncommitted ${f}: the scrub renames no code (${r.codeLines.length} line(s))`);
  if (terms) check(scrubFile(f, git(repo, ['show', `${oldTip}:${f}`]), terms, noScrub).text === git(pubDir, ['show', `${P}:${f}`]),
    `uncommitted ${f}: the scrub of the committed file is the public file (the edit carries over)`);
}
check(!modifiedDropped.length, `no uncommitted changes in files the public tree drops (${modifiedDropped.join(', ') || 'none'})`);

say(`cutover ${slug}: repo ${repo} branch ${branch}`);
say(`  old tip ${oldTip}  ->  public root ${P}`);
say(`  files: ${oldFiles.length} -> ${pubFiles.size}; dropped ${dropped.length} (kept as local files: ${keepLocal.length}; retired migrations: ${dropped.length - keepLocal.length})`);
if (keepLocal.length) say(`  local files: ${keepLocal.length > 12 ? keepLocal.filter((f) => !f.startsWith('dist/')).slice(0, 12).join(', ') + ', ...' : keepLocal.join(', ')}`);
say(`  uncommitted modified files carried over (scrubbed): ${modifiedKept.length}`);
for (const [ok, m] of checks) say(`  ${ok ? 'ok  ' : 'FAIL'} ${m}`);
const failed = checks.filter(([ok]) => !ok);
if (op === 'plan') { say(failed.length ? `plan: ${failed.length} check(s) fail; apply would refuse` : 'plan: all checks pass'); process.exit(failed.length ? 1 : 0); }
if (failed.length) die(`${failed.length} check(s) fail; nothing changed`);
if (opt('--confirm') !== P) die(`--confirm must be the public root sha ${P} (as approved)`);

// ---- apply ----
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const bk = join(process.env.CUTOVER_BACKUP_DIR || join(homedir(), '.cache/hq/cutover'), `${slug}-${ts}`);
mkdirSync(bk, { recursive: true, mode: 0o700 });
const lexists = (p) => { try { lstatSync(p); return true; } catch { return false; } };
const copyOut = (sub, f) => {
  const src = join(repo, f), dst = join(bk, sub, f);
  if (!lexists(src)) return;
  mkdirSync(dirname(dst), { recursive: true });
  if (lstatSync(src).isSymbolicLink()) symlinkSync(readlinkSync(src), dst); else copyFileSync(src, dst);
};
git(repo, ['bundle', 'create', join(bk, 'all-refs.bundle'), '--all']);
for (const f of modified) copyOut('uncommitted', f);
for (const f of keepLocal) copyOut('dropped', f);
writeFileSync(join(bk, 'cutover.json'), JSON.stringify({ slug, repo, branch, oldTip, publicRoot: P, modified, keepLocal, at: ts }, null, 2));
say(`[1/5] backup: ${bk} (all refs bundled, ${modified.length} uncommitted + ${keepLocal.length} dropped files copied)`);

git(repo, ['fetch', '-q', pubDir, 'master']);
if (git(repo, ['rev-parse', 'FETCH_HEAD']) !== P) die('fetched head is not the public root');
git(repo, ['branch', finalName, oldTip]);
sqlRun(`INSERT INTO p2p_code_graft (app, commit_sha, extra_parent) VALUES ('${q(slug)}', '${P}', '${oldTip}') ON CONFLICT DO NOTHING`);
say(`[2/5] public objects fetched; old tip kept as ${finalName}; graft row ${P.slice(0, 10)} -> ${oldTip.slice(0, 10)}`);

const restoreFrom = (sub, f) => {
  const src = join(bk, sub, f), dst = join(repo, f);
  mkdirSync(dirname(dst), { recursive: true });
  if (lstatSync(src).isSymbolicLink()) { if (!lexists(dst)) symlinkSync(readlinkSync(src), dst); }
  else copyFileSync(src, dst);
};
const kept = keepLocal.filter((f) => lexists(join(bk, 'dropped', f)));
git(repo, ['checkout', '-q', '-f', '-B', branch, P]);
for (const f of kept.filter((f) => f.startsWith('dist/'))) restoreFrom('dropped', f);   // first: what Chrome runs
for (const f of kept.filter((f) => !f.startsWith('dist/'))) restoreFrom('dropped', f);
const toExclude = kept.filter((f) => !(slug === 'engine' && f.startsWith('dist/')));
const exclude = join(repo, '.git/info/exclude');
mkdirSync(dirname(exclude), { recursive: true });
if (toExclude.length) appendFileSync(exclude, `\n# local files the public tree does not carry (code-cutover ${ts})\n${toExclude.map((f) => '/' + f).join('\n')}\n`);
for (const [f, text] of scrubbed) writeFileSync(join(repo, f), text);
say(`[3/5] ${branch} -> ${P.slice(0, 10)}; ${kept.length} local files restored; ${scrubbed.size} uncommitted files re-applied (scrubbed)`);

if (slug === 'engine') execFileSync('git', ['-C', repo, 'push', 'local', branch], { stdio: 'inherit', cwd: ROOT, env: NO_REPLACE });
else execFileSync('node', [join(SCRIPT_DIR, 'app.mjs'), slug, 'push', repo], { stdio: 'inherit', cwd: ROOT, env: NO_REPLACE });
const after = sqlRows(`SELECT installed_sha FROM scraper WHERE id='${q(slug)}'`)[0]?.installed_sha;
say(`[4/5] DB store pushed; installed_sha = ${String(after).slice(0, 10)}${after === P ? '' : '  (NOT the public root: check)'}`);
say(`[5/5] done.${slug === 'engine' ? ' NOW run ./build.sh, then start the stopped workers.' : ' Start the stopped workers when every repo is done.'} origin: see step 4 of the window order. Backup: ${bk}`);
