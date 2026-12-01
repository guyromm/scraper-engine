#!/usr/bin/env node
// git remote helper for p2p:// URLs — makes the extension's DB repos and peer repos
// usable as standard git remotes (git fetch/push/clone), no ./app needed.
//
// git invokes:  git-remote-p2p <remote-name> <url>
//   url forms:  p2p://local/<slug>        → this extension's own DB repo
//               p2p://<peerName>/<slug>   → a connected peer's repo (consent-gated push)
//
// Protocol (line-based over stdin/stdout): we advertise the `fetch`/`push` capabilities
// and move git objects ourselves — the SAME loose-object transfer ./app does, bridged
// to the extension over the CDP db:query channel (tools/db.mjs).
//
// Install: ln -s "$PWD/tools/git-remote-p2p.mjs" ~/.local/bin/git-remote-p2p
//
// Objects are the EXACT on-disk loose form (zlib "<type> <len>\0<payload>"), moved
// verbatim hex-encoded — so native git here and the in-extension engine read the same
// bytes. We read/write the LOCAL repo's .git/objects directly (git sets GIT_DIR).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PSQL = join(SCRIPT_DIR, 'db.mjs');
const [, , REMOTE_NAME, URL_ARG] = process.argv;

// ---- url parse: p2p://<target>/<slug> ----
const m = String(URL_ARG || '').match(/^p2p:\/\/([^/]+)\/(.+)$/);
if (!m) { fail(`bad p2p url: ${URL_ARG} (expected p2p://<target>/<slug>)`); }
const TARGET = m[1];        // 'local' | peer name
const SLUG = m[2].replace(/\.git$/, '');

function fail(msg) { process.stderr.write(`git-remote-p2p: ${msg}\n`); process.exit(1); }

// ---- DB access via db.mjs (same CDP discovery/retry as ./app) ----
// Large queries (object-push INSERTs carry hex blobs inline) must NOT go on the command
// line — argv has an OS length cap (ARG_MAX) and a multi-MB statement throws spawnSync
// E2BIG. db.mjs reads SQL from stdin when given only flags, so we pipe big queries in.
const ARGV_SAFE = 100 * 1024;   // keep argv well under typical 2MB ARG_MAX; pipe above this
function sql(query, json = false) {
  const flag = json ? '--json' : '-tA';
  if (query.length > ARGV_SAFE) {
    return execFileSync('node', [PSQL, flag], { encoding: 'utf8', input: query, maxBuffer: 512 * 1024 * 1024 });
  }
  return execFileSync('node', [PSQL, flag, query], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
}
const sqlRows = (q) => JSON.parse(sql(q, true));
const qq = (s) => String(s).replace(/'/g, "''");

// repo identity (scraper_id) for the slug — git objects are keyed by it.
function repoId(slug) {
  const rows = sqlRows(`SELECT scraper_id FROM scraper WHERE id='${qq(slug)}'`);
  return rows[0]?.scraper_id || slug;
}

// ---- local working repo .git dir (git sets GIT_DIR when invoking a helper) ----
function localGitDir() {
  if (process.env.GIT_DIR) return resolve(process.env.GIT_DIR);
  // fallback: ask git
  return resolve(execFileSync('git', ['rev-parse', '--git-dir'], { encoding: 'utf8' }).trim());
}

// ================= target = local (extension's own DB) =================
const local = {
  // refs as [{ ref, sha }] excluding symbolic HEAD value
  listRefs() {
    const sid = repoId(SLUG);
    const refs = sqlRows(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id='${qq(sid)}'`);
    return refs;
  },
  // pull ALL objects for this repo into the local .git/objects (verbatim loose bytes).
  // The db.mjs CDP bridge returns results via Runtime.evaluate(returnByValue), which
  // SILENTLY truncates to "" past a ~3-4MB response — a single SELECT of a big repo
  // (e.g. the engine: 1695 objects / tens of MB hex) came back empty → JSON.parse('')
  // threw. Row-paging didn't fix it either: one object's hex can itself be megabytes
  // (bundled source/WASM blobs), so any fixed row-batch can overflow. So we two-phase:
  //   (1) fetch just the sha list + content byte-length (tiny rows, never truncates),
  //   (2) pull content in BYTE-bounded batches — and any single object larger than the
  //       budget is fetched alone (a lone <cap object still fits; only a *batch* of them
  //       overflowed). This can't silently truncate regardless of repo size.
  fetchAllObjects() {
    const sid = repoId(SLUG);
    const gitDir = localGitDir();
    const BYTE_BUDGET = 2 * 1024 * 1024;   // per-fetch hex budget, well under the ~3-4MB cap
    // Pull ONLY objects this repo lacks (2026-10-08). Re-reading the whole store on every fetch (~2,100
    // engine objects, tens of MB hex through the single DB connection) loaded the DB enough that the
    // dashboard's scraper:list-summaries lost its response ("watchdog: worker response lost"). The sha
    // list is cheap; the local object set comes from git itself (loose + packed).
    let localHave = new Set();
    try {
      localHave = new Set(execFileSync('git', ['cat-file', '--batch-check=%(objectname)', '--batch-all-objects'],
        { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\n').filter(Boolean));
    } catch { /* empty/new repo — pull everything */ }
    const metas = sqlRows(`SELECT sha, length(hex(content)) AS hexlen FROM scraper_git_object WHERE scraper_id='${qq(sid)}' ORDER BY sha`)
      .filter((m) => !localHave.has(m.sha));
    let total = metas.length, wrote = 0;
    const writeObj = (sha, hex) => {
      const d = join(gitDir, 'objects', sha.slice(0, 2));
      const f = join(d, sha.slice(2));
      if (existsSync(f)) return false;
      mkdirSync(d, { recursive: true });
      writeFileSync(f, Buffer.from(hex, 'hex'));
      return true;
    };
    const pullBatch = (shas) => {
      if (!shas.length) return;
      const inList = shas.map(s => `'${s}'`).join(',');
      const rows = sqlRows(`SELECT sha, hex(content) AS hex FROM scraper_git_object WHERE scraper_id='${qq(sid)}' AND sha IN (${inList})`);
      for (const { sha, hex } of rows) if (writeObj(sha, hex)) wrote++;
    };
    // A single object larger than the CDP cap CANNOT be moved through db.mjs's
    // returnByValue bridge — there is no batch size that helps. In practice such a giant
    // is unreachable cruft (an old build artifact committed then removed); nothing in a
    // real ref's tree is that big. So skip oversized objects and LOG it loudly (never
    // silently drop): if a skipped object turns out to be reachable, git's own
    // connectivity check will fail the fetch with the missing sha — surfaced, not hidden.
    const CAP = 3 * 1024 * 1024;   // hard CDP returnByValue ceiling (~3-4MB); stay under
    const skipped = [];
    let batch = [], batchBytes = 0;
    for (const { sha, hexlen } of metas) {
      const len = Number(hexlen) || 0;
      if (len >= CAP) { skipped.push({ sha, len }); total--; continue; }
      if (len >= BYTE_BUDGET) { pullBatch(batch); batch = []; batchBytes = 0; pullBatch([sha]); continue; }
      if (batchBytes + len > BYTE_BUDGET) { pullBatch(batch); batch = []; batchBytes = 0; }
      batch.push(sha); batchBytes += len;
    }
    pullBatch(batch);
    if (skipped.length) {
      process.stderr.write(`git-remote-p2p: SKIPPED ${skipped.length} object(s) over the ${CAP}-byte CDP transport cap (presumed unreachable cruft): ` +
        skipped.map(s => `${s.sha.slice(0,8)}(${s.len}B)`).join(', ') + `\n`);
    }
    recordCode('cli-fetch', SLUG, sid, null, wrote);
    return { total, wrote, skipped: skipped.length };
  },
  // push: write local objects reachable from `sha` into the DB, set `dstRef` → sha
  push(srcRef, dstRef, force) {
    const sid = repoId(SLUG);
    const gitDir = localGitDir();
    const sha = execFileSync('git', ['rev-parse', srcRef], { encoding: 'utf8' }).trim();
    // SCHEMA MIGRATION GATE (docs/APP-SCHEMA-MIGRATIONS.md): an app OR ENGINE rev published into the DB
    // store reaches peers over P2P (engine: via engine-autoupdate), so a schema change without verified
    // up/down migrations is refused here. The checker detects the engine repo itself (sql/schema +
    // sql/migrations). --base = the rev currently published under dstRef, when we have it locally
    // (immutability check). Output goes to STDERR — stdout is the git remote-helper protocol channel.
    {
      const cur = sqlRows(`SELECT sha FROM scraper_git_ref WHERE scraper_id='${qq(sid)}' AND ref='${qq(dstRef)}'`)[0]?.sha;
      let haveBase = false;
      if (cur) { try { execFileSync('git', ['cat-file', '-e', `${cur}^{commit}`], { stdio: 'ignore' }); haveBase = true; } catch {} }
      const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
      const checker = join(dirname(fileURLToPath(import.meta.url)), 'check-app-migrations.mjs');
      try {
        const out = execFileSync(process.execPath, [checker, top, '--rev', sha, ...(haveBase ? ['--base', cur] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        process.stderr.write(out);
      } catch (e) {
        process.stderr.write(String(e.stdout || '') + String(e.stderr || ''));
        throw new Error(`push of '${SLUG}' refused: schema changes not covered by verified migrations (see above)`);
      }
    }
    // FAST-FORWARD ONLY unless forced (`+ref`) (2026-10-08). The store's ref can move WITHOUT this
    // checkout knowing — a trusted peer's commits arrive over P2P (auto-pull) straight into it. Git only
    // refuses a non-fast-forward when it holds the advertised remote object; when it does not (the
    // peer's new commit), it let the push through and this helper overwrote the ref: dev-a's push
    // replaced dev-b's 2172166 that had landed minutes earlier. Refuse unless the current store head is an
    // ancestor of what we push — fetch + merge first.
    {
      const cur = sqlRows(`SELECT sha FROM scraper_git_ref WHERE scraper_id='${qq(sid)}' AND ref='${qq(dstRef)}'`)[0]?.sha;
      if (cur && cur !== sha && !force) {
        let known = true;
        try { execFileSync('git', ['cat-file', '-e', `${cur}^{commit}`], { stdio: 'ignore' }); } catch { known = false; }
        if (!known) throw new Error(`non-fast-forward: the store's ${dstRef} is at ${cur.slice(0, 10)}, which this repo does not have (a peer's commit pulled over P2P?) — fetch it (git fetch p2p://local/${SLUG} ${dstRef.replace(/^refs\/heads\//, '')}) and merge, then push again`);
        let ff = false;
        try { execFileSync('git', ['merge-base', '--is-ancestor', cur, sha], { stdio: 'ignore' }); ff = true; } catch {}
        // The cutover graft (#185, p2p_code_graft; same rule as tools/app.mjs graftedOnto): the public root is grafted onto
        // the old tip in the DB, so moving the branch onto the public line is a fast-forward. DB row only, no git replace.
        if (!ff) {
          let rows = [];
          try { rows = sqlRows(`SELECT commit_sha FROM p2p_code_graft WHERE app='${qq(SLUG)}' AND extra_parent='${qq(cur)}'`) || []; } catch {}
          ff = rows.some((r) => { try { execFileSync('git', ['merge-base', '--is-ancestor', r.commit_sha, sha], { stdio: 'ignore' }); return true; } catch { return false; } });
        }
        if (!ff) throw new Error(`non-fast-forward: ${sha.slice(0, 10)} does not contain the store's ${dstRef} @ ${cur.slice(0, 10)} — merge it first`);
      }
    }
    // objects reachable from sha (full history — simplest correct; DB dedups on conflict)
    const objList = execFileSync('git', ['rev-list', '--objects', sha], { encoding: 'utf8' })
      .split('\n').map(l => l.trim().split(' ')[0]).filter(Boolean);
    const have = new Set(sqlRows(`SELECT sha FROM scraper_git_object WHERE scraper_id='${qq(sid)}'`).map(r => r.sha));
    const batch = [];
    const flush = () => {
      if (!batch.length) return;
      const vals = batch.map(o => `('${qq(sid)}','${o.sha}','${o.type}',x'${o.hex}')`).join(',');
      sql(`INSERT INTO scraper_git_object (scraper_id, sha, type, content) VALUES ${vals} ON CONFLICT (scraper_id, sha) DO NOTHING`);
      batch.length = 0;
    };
    let wrote = 0;
    for (const osha of objList) {
      if (have.has(osha)) continue;
      const type = execFileSync('git', ['cat-file', '-t', osha], { encoding: 'utf8' }).trim();
      const loose = join(gitDir, 'objects', osha.slice(0, 2), osha.slice(2));
      let raw;
      if (existsSync(loose)) raw = readFileSync(loose);
      else {
        // packed → reconstruct canonical loose form and zlib-deflate
        const payload = execFileSync('git', ['cat-file', type, osha], { maxBuffer: 512 * 1024 * 1024 });
        const header = Buffer.from(`${type} ${payload.length}\0`, 'utf8');
        raw = deflateSync(Buffer.concat([header, payload]));
      }
      batch.push({ sha: osha, type, hex: raw.toString('hex') });
      wrote++;
      if (batch.length >= 50) flush();
    }
    flush();
    // A PUSHED BRANCH IS NOT AN INSTALL (2026-11-13). This set installed_sha for a push of ANY ref, so pushing the
    // review branch feat/collector-tab-recovery to p2p://local/engine made the unreviewed 089aa24 the engine head:
    // engine-autoupdate offered to fast-forward + build it (only a dirty tree stopped it) and peers read it as dev-b's
    // engine. Only the installed branch moves installed_sha: the ref HEAD points at, else the ref that was at the
    // installed sha (or any ref when nothing is installed yet). Other branches are stored and advertised, not installed.
    const prevRef = sqlRows(`SELECT sha FROM scraper_git_ref WHERE scraper_id='${qq(sid)}' AND ref='${qq(dstRef)}'`)[0]?.sha || null;
    const headRef = sqlRows(`SELECT sha FROM scraper_git_ref WHERE scraper_id='${qq(sid)}' AND ref='HEAD'`)[0]?.sha || '';
    const installed = sqlRows(`SELECT installed_sha FROM scraper WHERE id='${qq(SLUG)}'`)[0]?.installed_sha || null;
    const installs = headRef.startsWith('ref:') ? headRef.slice(4).trim() === dstRef : (!installed || installed === prevRef);
    sql(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ('${qq(sid)}','${qq(dstRef)}','${qq(sha)}') ON CONFLICT (scraper_id, ref) DO UPDATE SET sha=excluded.sha`);
    if (!installs) {
      process.stderr.write(`[p2p] ${SLUG}: stored ${dstRef} @ ${sha.slice(0, 10)} (not the installed branch: installed_sha unchanged)\n`);
      recordCode('cli-push', SLUG, sid, sha, wrote);
      return { wrote, sha };
    }
    sql(`UPDATE scraper SET installed_sha='${qq(sha)}', updated_at=CURRENT_TIMESTAMP WHERE id='${qq(SLUG)}'`);
    reinstantiateIfEnabled(SLUG);
    // The engine has no install path that creates its registry row, and without one the P2P catalog never
    // advertises it (so no peer ever receives this push). Create it if missing — never enabled.
    if (SLUG === 'engine') sql(`INSERT INTO scraper (id, scraper_id, table_prefix, enabled, installed_sha, source_kind) VALUES ('engine','engine','',0,'${qq(sha)}','local') ON CONFLICT (id) DO NOTHING`);
    recordCode('cli-push', SLUG, sid, sha, wrote);
    return { wrote, sha };
  },
};

// A PUSH MUST APPLY WHAT IT INSTALLS (2026-10-30). This helper used to set installed_sha in SQL and stop, so a
// pushed rev's tables/views/migrations were never applied until the next boot or scraper:enable, while the registry
// claimed the new sha was installed: the hulyo view fixes 99d44e9/b91adf9 "deployed" but the DB kept running the
// first view. For an ENABLED app, re-instantiate through the worker (the scraper:enable path: checkout at
// installed_sha, apply schema + config + pending migrations). A disabled app is left as is (its package applies
// when it is enabled); the engine has no app package.
function reinstantiateIfEnabled(slug) {
  if (slug === 'engine') return;
  let en = '';
  try { en = String(sql(`SELECT enabled FROM scraper WHERE id='${qq(slug)}'`)).trim(); } catch {}
  if (en !== '1') return;
  try {
    const out = execFileSync('node', [join(SCRIPT_DIR, 'p2p-msg.mjs'), JSON.stringify({ type: 'scraper:enable', slug })],
      { encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
    if (!/"ok":\s*true/.test(out)) process.stderr.write(`[p2p] ${slug}: pushed, but re-instantiate did not report ok: ${out.slice(0, 300)}\n`);
  } catch (e) { process.stderr.write(`[p2p] ${slug}: pushed, but re-instantiate FAILED (schema not applied until boot): ${e.message.slice(0, 300)}\n`); }
}

// Append a p2p_code_history row (best-effort) so stock-git p2p:// transfers join the
// same ledger as the in-browser engine's clone/pull/merge events.
function recordCode(action, slug, scraperId, toHead, objects) {
  try {
    sql(`INSERT INTO p2p_code_history (slug, scraper_id, action, to_head, objects, result)
         VALUES ('${qq(slug)}','${qq(scraperId)}','${qq(action)}',${toHead ? `'${qq(toHead)}'` : 'NULL'},${Number(objects) || 0},'ok')`);
  } catch { /* audit best-effort */ }
}

if (TARGET !== 'local') {
  // Peer targets ride the in-extension reqbundle/sendbundle transport. Not wired into
  // the CLI helper yet — clear message rather than silent misbehavior.
  fail(`peer target '${TARGET}' not yet supported by the CLI helper — use p2p://local/<slug>, or clone/merge from the dashboard Apps screen. (peer push/pull over the helper is the next step.)`);
}

// ================= protocol loop =================
const out = (s) => process.stdout.write(s);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    handle(line.trim());
  }
});
process.stdin.on('end', () => process.exit(0));

// Commands arrive in blank-line-terminated batches. fetch/push responses are emitted
// when the batch's terminating blank line arrives (git's stateless-rpc framing).
let mode = null;            // 'fetch' | 'push' | null
const pushResults = [];     // lines to emit after a push batch
function handle(line) {
  if (line === 'capabilities') {
    out('fetch\npush\n\n');
    return;
  }
  if (line === 'list' || line === 'list for-push') {
    for (const { ref, sha } of local.listRefs()) {
      if (ref === 'HEAD') { if (String(sha).startsWith('ref:')) out(`@${String(sha).slice(4).trim()} HEAD\n`); continue; }
      // Peer repos pulled via "pull as branch" are stored as refs/remotes/<peer>/<branch>
      // in the DB. The default fetch refspec only matches refs/heads/*, so re-advertise
      // them under refs/heads/peers/<peer>/<branch> — they then land in a working clone
      // as origin/peers/<peer>/<branch>, usable for merge/genealogy with stock git.
      const adv = ref.startsWith('refs/remotes/') ? `refs/heads/peers/${ref.slice('refs/remotes/'.length)}` : ref;
      // CUTOVER GRAFT (#185/2): when a p2p_code_graft row grafts a public commit onto this ref's current sha, moving the
      // ref onto the public line is a fast-forward only through that DB row, which native git cannot see: git refused it
      // client-side as non-fast-forward. For a push, advertise the value as unknown ('?') so git leaves the decision to
      // local.push, which allows only a fast-forward or a graft fast-forward (no force needed).
      let grafted = false;
      if (line === 'list for-push' && /^[0-9a-f]{40}$/.test(String(sha))) {
        try { grafted = (sqlRows(`SELECT 1 AS g FROM p2p_code_graft WHERE app='${qq(SLUG)}' AND extra_parent='${qq(sha)}'`) || []).length > 0; } catch {}
      }
      out(`${grafted ? '?' : sha} ${adv}\n`);
    }
    out('\n');
    return;
  }
  if (line.startsWith('fetch ')) {
    // Batched "fetch <sha> <ref>" lines. Pull the whole repo's objects once (dedup makes
    // this cheap) regardless of which sha; response is the blank line at batch end.
    if (mode !== 'fetch') { local.fetchAllObjects(); mode = 'fetch'; }
    return;
  }
  if (line.startsWith('push ')) {
    mode = 'push';
    const spec = line.slice(5);
    const force = spec.startsWith('+');
    const [src, dst] = spec.replace(/^\+/, '').split(':');
    try { local.push(src, dst, force); pushResults.push(`ok ${dst}`); }
    catch (e) { pushResults.push(`error ${dst} ${String(e.message).replace(/\n/g, ' ')}`); }
    return;
  }
  if (line === '') {
    // terminate the current batch's response block
    if (mode === 'fetch') { out('\n'); }
    else if (mode === 'push') { out(pushResults.join('\n') + '\n\n'); pushResults.length = 0; }
    mode = null;
    return;
  }
}
