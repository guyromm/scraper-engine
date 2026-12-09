#!/usr/bin/env node
// ./app <slug> <op> [args] — the scraper dev CLI. The extension DB is a git remote
// per scraper: its loose objects + refs live in scraper_git_object / scraper_git_ref.
// This tool bridges that store ↔ a working git repo on the host, using NATIVE git.
//
//   ./app <slug> checkout [dir]   DB → reconstruct .git → git checkout into <dir>
//   ./app <slug> push [dir] [--install]   working repo's objects/refs → DB (DB is 'origin'); installs HEAD only when
//                                 it is master, the installed branch, or --install is given (#20/5)
//                                 (a first push registers the app from its manifest.json, disabled: #185)
//   ./app <slug> install <ref>    run <ref> (a branch in the DB store, e.g. dev, or a commit sha) on THIS instance
//   ./app <slug> status           registry row + object/ref counts
//
// Bridge: scraper_git_object.content is the EXACT on-disk loose object (the bytes of
// .git/objects/<ab>/<rest> — zlib-deflated "<type> <len>\0<payload>"). We move those
// bytes verbatim, so any git tool (native here, isomorphic-git in-extension) can read
// them. BLOBs cross the JSON db:query channel hex-encoded (x'..' to write, hex() to read).
//
// Default working dir for slug 'yad2' is apps/yad2 (the checkout location).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, '..');
const PSQL = join(SCRIPT_DIR, 'db.mjs');

// ---- DB access: shell to ./psql (db.mjs) — reuses its CDP discovery + retry ----
// Large queries (engine-repo object batches are big — whole source blobs hex-encoded)
// overflow the argv limit (E2BIG), so pass the SQL via STDIN above a threshold. db.mjs
// reads stdin when given no SQL arg; flags (-tA/--json) are parsed separately, so this
// is transparent. Small queries keep the argv path (unchanged behavior).
const ARGV_SQL_LIMIT = 100 * 1024; // ~100KB — well under typical 2MB ARG_MAX, with headroom
function sql(query, { json = false } = {}) {
  const flags = json ? ['--json'] : ['-tA'];
  let out;
  if (query.length > ARGV_SQL_LIMIT) {
    out = execFileSync('node', [PSQL, ...flags], { input: query, encoding: 'utf8', cwd: ROOT, maxBuffer: 512 * 1024 * 1024 });
  } else {
    out = execFileSync('node', [PSQL, ...flags, query], { encoding: 'utf8', cwd: ROOT, maxBuffer: 512 * 1024 * 1024 });
  }
  return json ? JSON.parse(out) : out;
}
function sqlRows(query) { return sql(query, { json: true }); }
const q = (s) => String(s).replace(/'/g, "''");          // SQL string literal escape

// ---- git helpers (native git in the working dir) ----
function git(dir, args, opts = {}) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: opts.encoding ?? 'utf8', maxBuffer: 512 * 1024 * 1024, ...opts });
}

// ---- slug → repo identity (scraper_id) ----
function scraperRow(slug) {
  const rows = sqlRows(`SELECT id, scraper_id, table_prefix, installed_sha, enabled FROM scraper WHERE id='${q(slug)}'`);
  return rows[0] || null;
}
// repo identity used to key git objects (falls back to slug if no row yet)
function repoId(slug) {
  const row = scraperRow(slug);
  return (row && row.scraper_id) || slug;
}

// Scraper apps live in apps/<slug>; the ENGINE ('engine') is the ext-pg repo ITSELF —
// you develop it right here, so its working dir is the project root, not apps/engine.
function defaultDir(slug) { return slug === 'engine' ? ROOT : join(ROOT, 'apps', slug); }

// ---- registry row for a first push (#185) ----
// A developer who clones an app into apps/<slug> and pushes it had to INSERT the scraper row by hand before the
// extension knew the app (the push stored objects and refs, then said "seed the registry row separately"). The row is
// now created here from the committed manifest.json, DISABLED: enabling runs the app's code and starts collection,
// which stays the user's decision (Apps page). Created BEFORE the objects are written, so they are keyed by the
// manifest's scraperId. The engine's row (no manifest prefix, never enabled as an app) is created the same way, so
// the P2P catalog advertises it; before, that INSERT only ran when the row already existed.
function registerIfMissing(slug, dir) {
  if (scraperRow(slug)) return;
  if (slug === 'engine') {
    sql(`INSERT INTO scraper (id, scraper_id, table_prefix, enabled, source_kind) VALUES ('engine','engine','',0,'local') ON CONFLICT (id) DO NOTHING`);
    console.log(`[push] registered 'engine' (store only, not an app)`);
    return;
  }
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(slug)) die(`'${slug}' is not a valid app slug (lowercase letters, digits, '-', '_')`);
  let m;
  try { m = JSON.parse(git(dir, ['show', 'HEAD:manifest.json'])); }
  catch (e) { die(`no scraper row for '${slug}' and no readable manifest.json committed at HEAD in ${dir}: ${e.message.split('\n')[0]}`); }
  const prefix = m.tablePrefix;
  if (typeof prefix !== 'string' || !/^[a-z][a-z0-9_]*_$/.test(prefix)) die(`manifest.json in ${dir} has no valid tablePrefix (e.g. "${slug}_")`);
  const clash = sqlRows(`SELECT id FROM scraper WHERE table_prefix='${q(prefix)}' AND id<>'${q(slug)}'`)[0];
  if (clash) die(`tablePrefix '${prefix}' is already used by installed app '${clash.id}'`);
  const sid = typeof m.scraperId === 'string' && m.scraperId ? m.scraperId : slug;
  const opt = (v) => (typeof v === 'string' && v ? `'${q(v)}'` : 'NULL');
  sql(`INSERT INTO scraper (id, name, description, homepage, scraper_id, table_prefix, enabled, source_kind, source_ref)
       VALUES ('${q(slug)}', ${opt(m.name)}, ${opt(m.description)}, ${opt(m.homepage)}, '${q(sid)}', '${q(prefix)}', 0, 'local', NULL)
       ON CONFLICT (id) DO NOTHING`);
  console.log(`[push] registered '${slug}' (repo '${sid}', tables '${prefix}*'), DISABLED: enable it on the Apps page to run it`);
}

// THE CUTOVER GRAFT (#185 plan 11.2, tools/code-cutover.mjs): a branch moved onto its public root is not a git descendant
// of the old tip, but the DB records the public root as grafted onto it (p2p_code_graft). A push is a fast-forward when
// the pushed head descends, by its own parents, from a commit grafted onto the store's head. This reads the DB row only,
// never a git replace ref: replacements would also change what `git cat-file` returns for a packed commit, so the bytes
// written to the store would no longer match their sha (agent-b on review #302).
function graftedOnto(slug, storeSha, local, dir) {
  let rows = [];
  try { rows = sqlRows(`SELECT commit_sha FROM p2p_code_graft WHERE app='${q(slug)}' AND extra_parent='${q(storeSha)}'`) || []; } catch { return false; }
  return rows.some((r) => { try { git(dir, ['merge-base', '--is-ancestor', r.commit_sha, local], { stdio: ['ignore', 'pipe', 'ignore'] }); return true; } catch { return false; } });
}

// ================= PUSH: working repo → DB =================
function push(slug, dir, { install = false } = {}) {
  dir = dir || defaultDir(slug);
  if (!existsSync(join(dir, '.git'))) die(`${dir} is not a git repo (run: git -C ${dir} init && git -C ${dir} add -A && git -C ${dir} commit)`);
  registerIfMissing(slug, dir);
  const sid = repoId(slug);

  // 00. STALE BUNDLE GATE (2026-11-01). The extension runs the BUILT bundles (content/collector.bundle.js,
  //     dashboard/bundle.js), not the sources. IG 0173221 changed content/index.js only, so the fix never ran
  //     for a day; app-dev (which rebuilds on save) had silently exited without inotifywait. Refuse a HEAD
  //     whose newest source commit is not contained in the newest bundle commit: rebuild + commit the bundle.
  for (const [cfg, bundle, srcDir] of [['vite.collector.config.js', 'content/collector.bundle.js', 'content'],
                                       ['vite.dashboard.config.js', 'dashboard/bundle.js', 'dashboard']]) {
    if (!existsSync(join(dir, cfg))) continue;
    const last = (...paths) => git(dir, ['log', '-1', '--format=%H', 'HEAD', '--', ...paths]).trim();
    const src = last(srcDir, `:!${bundle}`), built = last(bundle);
    if (!src) continue;
    let fresh = !!built;
    if (built && src !== built) { try { git(dir, ['merge-base', '--is-ancestor', src, built]); } catch { fresh = false; } }
    // A merge whose source change doesn't alter the build (comments only) leaves the bundle byte-identical to one
    // parent, so git log credits it to that parent and the check above refuses (yad2 merge 25342c4, 2026-11-09).
    // Settle it by building HEAD's sources into a temp dir and comparing with HEAD's committed bundle.
    if (!fresh && built) {
      const tmp = join(tmpdir(), `app-bundle-check-${process.pid}`);
      try {
        execFileSync('npx', ['vite', 'build', '--config', join(dir, cfg), '--outDir', tmp, '--logLevel', 'error'],
                     { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
        const out = join(tmp, bundle.split('/').pop());
        fresh = git(dir, ['status', '--porcelain', '--', srcDir]) === '' &&
                existsSync(out) && readFileSync(out).equals(readFileSync(join(dir, bundle)));
      } catch { fresh = false; }
      finally { rmSync(tmp, { recursive: true, force: true }); }
    }
    if (!fresh) die(`${slug}: ${bundle} is older than ${srcDir}/ (last source commit ${src.slice(0, 8)}${built ? ', bundle ' + built.slice(0, 8) : ''}). ` +
      `Rebuild: npx vite build --config ${join(dir, cfg)} && commit the bundle, then push.`);
  }

  // 0. APP SCHEMA MIGRATION GATE (docs/APP-SCHEMA-MIGRATIONS.md). Publishing into the DB store is how an
  //    app rev reaches peers over P2P; a schema change without an up/down migration would reach them as a
  //    package whose new columns never get created on existing installs. Verify HEAD before writing;
  //    --base = the rev this DB currently runs (the published state), when we have it locally, so edits
  //    to already-published migrations are refused too. The ENGINE is gated the same way (its package is
  //    sql/schema + sql/migrations; peers apply its migrations at boot after engine-autoupdate).
  {
    const row = scraperRow(slug);
    const pub = row?.installed_sha;
    const haveBase = pub && (() => { try { git(dir, ['cat-file', '-e', `${pub}^{commit}`]); return true; } catch { return false; } })();
    const args = [join(ROOT, 'tools', 'check-app-migrations.mjs'), dir, '--rev', 'HEAD', ...(haveBase ? ['--base', pub] : [])];
    try { console.log(execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()); }
    catch (e) {
      process.stderr.write(String(e.stdout || '') + String(e.stderr || ''));
      die(`push of '${slug}' REFUSED: its schema changes are not covered by verified migrations (see above). Fix, commit, push again.`);
    }
  }

  // 0. NON-FAST-FORWARD GUARD (2026-10-19). Step 3 replaces the store's refs with this repo's, so a push from a repo
  //    that does not contain the store's current branch head DISCARDED it — e.g. a trusted peer's commit the
  //    extension's auto-pull had just merged — and the next auto-pull merged it back: the facebook merge ping-pong
  //    (board #359). Refuse like `git push` does; the fix is to merge p2p://local/<slug> into the repo first.
  for (const { ref, sha: storeSha } of sqlRows(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id='${q(sid)}' AND ref LIKE 'refs/heads/%' AND ref NOT LIKE 'refs/heads/peers/%'`) || []) {
    let local = '';
    try { local = git(dir, ['rev-parse', '--verify', '-q', ref], { stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
    if (!local || local === storeSha) continue;
    let contained = false;
    try { git(dir, ['merge-base', '--is-ancestor', storeSha, local], { stdio: ['ignore', 'pipe', 'ignore'] }); contained = true; } catch {}
    if (!contained && graftedOnto(slug, storeSha, local, dir)) contained = true;
    if (!contained) die(`${ref}: the store head ${storeSha.slice(0, 7)} is not in this repo's ${local.slice(0, 7)} — ` +
      `merge it first (git -C ${dir} fetch p2p://local/${slug} && git -C ${dir} merge FETCH_HEAD), then push again`);
  }

  // 1. Enumerate every object reachable from all refs.
  const objList = git(dir, ['rev-list', '--objects', '--all']).split('\n').map(l => l.trim().split(' ')[0]).filter(Boolean);
  if (!objList.length) die('no objects — nothing committed yet?');
  console.log(`[push] ${slug} (repo ${sid}): ${objList.length} objects`);

  // 2. For each object: read its loose bytes + type, upsert into scraper_git_object.
  //    Read the loose file directly when present (verbatim zlib); else re-encode via
  //    `git cat-file` (objects inside a packfile have no loose file).
  const gitDir = git(dir, ['rev-parse', '--git-dir']).trim();
  const absGitDir = resolve(dir, gitDir);
  let wrote = 0, skipped = 0;
  // batch upserts to keep the channel calls reasonable
  const BATCH = 50;
  let batch = [];
  const flush = () => {
    if (!batch.length) return;
    const values = batch.map(o => `('${q(sid)}','${o.sha}','${o.type}',x'${o.hex}')`).join(',');
    sql(`INSERT INTO scraper_git_object (scraper_id, sha, type, content) VALUES ${values}
         ON CONFLICT (scraper_id, sha) DO NOTHING`);
    batch = [];
  };
  // which objects does the DB already have? (skip re-sending — dedup by sha)
  const have = new Set(sqlRows(`SELECT sha FROM scraper_git_object WHERE scraper_id='${q(sid)}'`).map(r => r.sha));
  for (const sha of objList) {
    if (have.has(sha)) { skipped++; continue; }
    const type = git(dir, ['cat-file', '-t', sha]).trim();
    const loosePath = join(absGitDir, 'objects', sha.slice(0, 2), sha.slice(2));
    let raw;
    if (existsSync(loosePath)) {
      raw = readFileSync(loosePath);                       // verbatim zlib loose object
    } else {
      // packed: reconstruct the canonical loose form ("<type> <len>\0" + payload), zlib-deflate
      const payload = git(dir, ['cat-file', type, sha], { encoding: 'buffer' });
      const header = Buffer.from(`${type} ${payload.length}\0`, 'utf8');
      raw = zlibDeflate(Buffer.concat([header, payload]));
    }
    batch.push({ sha, type, hex: raw.toString('hex') });
    wrote++;
    if (batch.length >= BATCH) flush();
  }
  flush();

  // 3. Write refs (branches/tags) + HEAD.
  const refLines = git(dir, ['show-ref']).split('\n').map(l => l.trim()).filter(Boolean);
  const refRows = [];
  for (const line of refLines) { const [rsha, ref] = line.split(' '); refRows.push([ref, rsha]); }
  const headRaw = readFileSync(join(absGitDir, 'HEAD'), 'utf8').trim();  // 'ref: refs/heads/main' or a sha
  // A PUSHED BRANCH IS NOT AN INSTALL (board #20/5 part 2, 2026-11-15; same rule as git-remote-p2p, review #34). HEAD is
  // installed when it is master, the branch the store's HEAD already points at (the installed branch), nothing is
  // installed yet, or --install is given (app-dev installs its dev branch that way). Otherwise the branch is stored only
  // and the store's HEAD stays where it was. The engine keeps installing HEAD (engine-autoupdate builds what it runs).
  const headBranch = headRaw.startsWith('ref:') ? headRaw.slice(4).trim() : null;
  const pre = scraperRow(slug);
  const storeHead = sqlRows(`SELECT sha FROM scraper_git_ref WHERE scraper_id='${q(sid)}' AND ref='HEAD'`)[0]?.sha || '';
  const installs = slug === 'engine' || install || !pre?.installed_sha || headBranch === 'refs/heads/master'
    || (!!headBranch && storeHead === `ref: ${headBranch}`);
  if (installs) refRows.push(['HEAD', headRaw]);
  else if (storeHead) refRows.push(['HEAD', storeHead]);
  // Upsert the current set FIRST, then drop refs that are no longer in it. The old DELETE-all-then-INSERT left a
  // window in which the extension's P2P auto-pull wrote a ref, so the INSERT failed with UNIQUE(scraper_id, ref)
  // (2026-10-19, facebook push racing an auto-merge) and the repo was briefly left with no refs at all.
  if (refRows.length) {
    const rvals = refRows.map(([ref, s]) => `('${q(sid)}','${q(ref)}','${q(s)}')`).join(',');
    sql(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ${rvals} ON CONFLICT (scraper_id, ref) DO UPDATE SET sha=excluded.sha`);
    const keep = refRows.map(([ref]) => `'${q(ref)}'`).join(',');
    sql(`DELETE FROM scraper_git_ref WHERE scraper_id='${q(sid)}' AND ref NOT IN (${keep})`);
  } else sql(`DELETE FROM scraper_git_ref WHERE scraper_id='${q(sid)}'`);

  // 4. Point the install at current HEAD commit (when this push installs, see step 3).
  const headSha = git(dir, ['rev-parse', 'HEAD']).trim();
  const row = scraperRow(slug);
  if (row && !installs) {
    console.log(`[push] stored ${headBranch || 'detached HEAD'} @ ${headSha.slice(0, 12)}; NOT installed (installed stays ${String(row.installed_sha).slice(0, 12)}). ` +
      `To run it here: ./app ${slug} install ${headBranch ? headBranch.replace(/^refs\/heads\//, '') : headSha}`);
  } else if (row) {
    installSha(slug, row, headSha, 'push');
  } else {
    console.log(`[push] note: no scraper row for '${slug}' — created objects/refs only.`);
  }
  console.log(`[push] done: ${wrote} objects written, ${skipped} already present; HEAD=${headSha.slice(0,12)}; ${refRows.length} refs`);
  pushGitolite(slug, dir);
}

// EVERY APP HAS A GITOLITE REPO (task #705, 2026-12-09): "we might have catastrophes there". Every publish also pushes
// the app's branches to <appGitolite.url>/<slug> (the first push creates the repo), fast-forward only, with this
// instance's OWN key from .dev-instance.json "appGitolite": {"url": "git@<host>:scraper-engine", "key": "<ssh key path>"}.
// `-F /dev/null` + IdentitiesOnly: a Host block in ~/.ssh/config for the git host can carry another user's key, and ssh
// offered that one first (12-09: the server logged the connection as that user). A failure is loud but does not undo
// the publish above.
function pushGitolite(slug, dir) {
  let cfg = null;
  try { cfg = JSON.parse(readFileSync(join(ROOT, '.dev-instance.json'), 'utf8')).appGitolite; } catch {}
  if (!cfg?.url || !cfg?.key) { console.log('[gitolite] WARNING: not pushed (no appGitolite {url, key} in .dev-instance.json)'); return; }
  const key = cfg.key.replace(/^~(?=\/)/, homedir());
  if (!existsSync(key)) { console.log(`[gitolite] WARNING: not pushed (key ${cfg.key} missing)`); return; }
  const url = `${cfg.url.replace(/\/$/, '')}/${slug.toLowerCase()}`;
  const ssh = `ssh -F /dev/null -i ${JSON.stringify(key)} -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o UserKnownHostsFile=${JSON.stringify(join(homedir(), '.ssh', 'known_hosts'))}`;
  try {
    execFileSync('git', ['-C', dir, 'push', '-q', url, 'refs/heads/*:refs/heads/*'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_SSH_COMMAND: ssh }, timeout: 300000 });
    console.log(`[gitolite] pushed ${slug} branches to ${url}`);
  } catch (e) {
    const err = String(e.stderr || e.message).split('\n').filter((l) => l && !/^\[migrations\]|^remote:\s*$/.test(l)).slice(-3).join(' | ');
    console.log(`[gitolite] WARNING: push to ${url} FAILED: ${err}`);
  }
}


// Set installed_sha and apply it (2026-10-30): an enabled app is re-instantiated through the worker, otherwise its new
// tables/views/migrations wait for the next boot while installed_sha already claims them (see git-remote-p2p).
function installSha(slug, row, sha, tag) {
  sql(`UPDATE scraper SET installed_sha='${q(sha)}', updated_at=CURRENT_TIMESTAMP WHERE id='${q(slug)}'`);
  if (slug !== 'engine' && String(row.enabled) === '1') {
    try {
      const out = execFileSync('node', [join(SCRIPT_DIR, 'p2p-msg.mjs'), JSON.stringify({ type: 'scraper:enable', slug })],
        { encoding: 'utf8', cwd: ROOT, timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
      console.log(/"ok":\s*true/.test(out) ? `[${tag}] re-instantiated ${slug} at ${sha.slice(0, 12)}` : `[${tag}] WARNING: re-instantiate did not report ok: ${out.slice(0, 300)}`);
    } catch (e) { console.log(`[${tag}] WARNING: re-instantiate FAILED (schema not applied until boot): ${e.message.slice(0, 300)}`); }
  }
}

// ================= INSTALL: run a stored ref on this instance (board #20/5 part 2) =================
// The explicit way to run something other than master locally, e.g. app-dev's dev branch. A branch also becomes the
// store's HEAD, so later pushes of that branch keep installing it (and pushes of other branches do not). Peers are not
// affected: they are offered refs/heads/master whatever is installed here (#20/5 part 1).
function install(slug, ref) {
  if (!ref) die(`usage: ./app ${slug} install <branch|sha>`);
  if (slug === 'engine') die('the engine is installed by building it (engine-autoupdate / ./build.sh), not with install');
  const row = scraperRow(slug);
  if (!row) die(`no scraper row for '${slug}'`);
  const sid = repoId(slug);
  let sha = null, branch = null;
  if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(ref)) {
    if (!sqlRows(`SELECT 1 AS x FROM scraper_git_object WHERE scraper_id='${q(sid)}' AND sha='${q(ref)}' AND type='commit'`).length)
      die(`commit ${ref.slice(0, 12)} is not in the DB store of '${slug}' (push it first)`);
    sha = ref;
  } else {
    branch = ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
    sha = sqlRows(`SELECT sha FROM scraper_git_ref WHERE scraper_id='${q(sid)}' AND ref='${q(branch)}'`)[0]?.sha || null;
    if (!sha) die(`no ${branch} in the DB store of '${slug}' (push it first: ./app ${slug} push)`);
  }
  if (branch) sql(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ('${q(sid)}','HEAD','ref: ${q(branch)}') ON CONFLICT (scraper_id, ref) DO UPDATE SET sha=excluded.sha`);
  installSha(slug, row, sha, 'install');
  console.log(`[install] ${slug}: installed ${branch || 'commit'} @ ${sha.slice(0, 12)} (was ${String(row.installed_sha).slice(0, 12)})`);
}
// ================= CHECKOUT: DB → working repo =================
function checkout(slug, dir) {
  // GUARD: `checkout` does `git checkout -f HEAD` (destructive — discards the working
  // tree). For the engine, defaultDir is the LIVE ext-pg dev checkout ($ROOT); a bare
  // `./app engine checkout` would blow away your uncommitted engine work. Refuse unless
  // an explicit, different target dir is given.
  if (slug === 'engine' && (!dir || resolve(dir) === ROOT)) {
    die(`refusing to checkout engine into the live dev tree (${ROOT}) — it would 'git checkout -f' and discard uncommitted work.\n` +
        `Pass an explicit target dir, e.g.:  ./app engine checkout /tmp/engine-clone`);
  }
  dir = dir || defaultDir(slug);
  const sid = repoId(slug);
  const objs = sqlRows(`SELECT sha, hex(content) AS hex FROM scraper_git_object WHERE scraper_id='${q(sid)}'`);
  if (!objs.length) die(`no objects in DB for repo '${sid}' (push first)`);
  const refs = sqlRows(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id='${q(sid)}'`);
  console.log(`[checkout] ${slug} (repo ${sid}): ${objs.length} objects, ${refs.length} refs → ${dir}`);

  // 1. Reconstruct a bare-ish .git: write loose objects + refs, then check out.
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, '.git'))) git(dir, ['init', '-q']);
  const gitDir = resolve(dir, git(dir, ['rev-parse', '--git-dir']).trim());
  for (const { sha, hex } of objs) {
    const d = join(gitDir, 'objects', sha.slice(0, 2));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, sha.slice(2)), Buffer.from(hex, 'hex'));
  }
  // 2. Write refs + HEAD.
  let headTarget = null;
  for (const { ref, sha } of refs) {
    if (ref === 'HEAD') { headTarget = sha; continue; }
    const rp = join(gitDir, ref);
    mkdirSync(dirname(rp), { recursive: true });
    writeFileSync(rp, sha + '\n');
  }
  if (headTarget) writeFileSync(join(gitDir, 'HEAD'), (headTarget.startsWith('ref:') ? headTarget : headTarget) + '\n');

  // 3. Check out the working tree at HEAD.
  git(dir, ['checkout', '-f', 'HEAD']);
  console.log(`[checkout] done → ${dir} (HEAD=${git(dir, ['rev-parse', 'HEAD']).trim().slice(0,12)})`);
}

// ================= STATUS =================
function status(slug) {
  const row = scraperRow(slug);
  const sid = repoId(slug);
  const oc = sqlRows(`SELECT COUNT(*) AS n FROM scraper_git_object WHERE scraper_id='${q(sid)}'`)[0]?.n ?? 0;
  const rc = sqlRows(`SELECT COUNT(*) AS n FROM scraper_git_ref WHERE scraper_id='${q(sid)}'`)[0]?.n ?? 0;
  console.log(`scraper '${slug}':`);
  console.log(row ? JSON.stringify(row, null, 2) : '  (no registry row)');
  console.log(`  git objects: ${oc}, refs: ${rc} (repo id '${sid}')`);
}

// ---- zlib (only needed for packed-object fallback in push) ----
import { deflateSync } from 'node:zlib';
function zlibDeflate(buf) { return deflateSync(buf); }

function die(msg) { console.error('Error:', msg); process.exit(1); }

// ---- main ----
const [slug, op, ...rest] = process.argv.slice(2);
if (!slug || !op) {
  console.log('Usage: ./app <slug> <checkout|push|install|status> [dir|ref] [--install]');
  process.exit(slug || op ? 1 : 0);
}
try {
  if (op === 'push') push(slug, rest.find((a) => !a.startsWith('--')), { install: rest.includes('--install') });
  else if (op === 'install') install(slug, rest[0]);
  else if (op === 'checkout') checkout(slug, rest[0]);
  else if (op === 'status') status(slug);
  else die(`unknown op '${op}' (checkout|push|install|status)`);
} catch (e) {
  die(e.message);
}
