// In-extension git engine: read a scraper's package straight from the DB-stored repo
// (scraper_git_object / scraper_git_ref). Runs in the SQLite worker (it owns `db`), so
// object reads are direct queries. This is the runtime half of "the DB is each
// scraper's git remote": to RUN a scraper we check out its tree at installed_sha.
//
// We DON'T use isomorphic-git here: its loose-object reader uses DecompressionStream
// in a way that failed in the worker bundle (read fine in node, "could not find" in
// the worker). The git loose-object format is simple, so we read it ourselves —
// inflate with DecompressionStream('deflate') (proven to inflate our zlib objects),
// parse commit/tree/blob directly. Fully environment-independent, no iso-git dependency.
//
// Loose object on disk = zlib-deflate( "<type> <len>\0" + payload ).

import { applyScraperPackage } from './migrations.js';
import { appMigrationStatus, appMigrateDown, consentKey } from './app-migrations.js';

// Append a code-transfer audit row (p2p_code_history) — the code-side analogue of
// p2p_ingest_history. Best-effort: never let an audit-write failure break the operation
// it's recording. action ∈ clone|fork|pull-branch|merge|auto-pull|enable|cli-*.
export async function recordCodeEvent(db, e = {}) {
  try {
    await db.query(
      `INSERT INTO p2p_code_history
         (peer_id, peer_label, slug, scraper_id, action, from_head, to_head, relation, objects, conflicts, result, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [e.peerId || null, e.peerLabel || null, e.slug || null, e.scraperId || null,
       e.action || 'unknown', e.fromHead || null, e.toHead || null, e.relation || null,
       e.objects ?? null, e.conflicts ?? null, e.result || null, e.error || null]
    );
  } catch { /* audit is best-effort */ }
}

// ---- DB object store (one repo) ----
async function loadRepo(db, scraperId) {
  const objects = new Map();   // sha → zlib bytes (Uint8Array)
  const o = await db.query(`SELECT sha, hex(content) AS hex FROM scraper_git_object WHERE scraper_id = $1`, [scraperId]);
  for (const row of o.rows) {
    if (row.hex == null) throw new Error(`git object ${row.sha}: content unreadable`);
    objects.set(row.sha, hexToBytes(row.hex));
  }
  const refs = new Map();
  const r = await db.query(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id = $1`, [scraperId]);
  for (const row of r.rows) refs.set(row.ref, row.sha);
  return { objects, refs };
}

// Inflate a zlib-deflated loose object and split into { type, payload }.
async function readObject(objects, sha) {
  const z = objects.get(sha);
  if (!z) throw new Error(`object not found: ${sha}`);
  const raw = await inflate(z);                       // "<type> <len>\0<payload>"
  const nul = raw.indexOf(0);
  if (nul < 0) throw new Error(`malformed git object ${sha} (no header NUL)`);
  const header = bytesToStr(raw.subarray(0, nul));    // e.g. "commit 189"
  const sp = header.indexOf(' ');
  const type = header.slice(0, sp);
  return { type, payload: raw.subarray(nul + 1) };
}

// Resolve a ref/HEAD to a commit sha. HEAD may be symbolic ('ref: refs/heads/master').
function resolveHead(refs, installedSha) {
  if (installedSha) return installedSha;
  let v = refs.get('HEAD');
  for (let i = 0; i < 8 && v && v.startsWith('ref:'); i++) v = refs.get(v.slice(4).trim());
  return v || null;
}

// Parse a commit object → { tree, parents: [...] }.
function parseCommit(payload) {
  const text = bytesToStr(payload);
  const tree = (text.match(/^tree ([0-9a-f]{40,64})$/m) || [])[1];
  const parents = [...text.matchAll(/^parent ([0-9a-f]{40,64})$/gm)].map(m => m[1]);
  return { tree, parents };
}

// Parse a tree object → [{ mode, name, sha }]. Tree entry: "<mode> <name>\0<20-byte sha>".
function parseTree(payload) {
  const entries = [];
  let i = 0;
  while (i < payload.length) {
    let sp = i; while (payload[sp] !== 0x20) sp++;
    const mode = bytesToStr(payload.subarray(i, sp));
    let nul = sp + 1; while (payload[nul] !== 0) nul++;
    const name = bytesToStr(payload.subarray(sp + 1, nul));
    const shaBytes = payload.subarray(nul + 1, nul + 21);
    let sha = ''; for (const b of shaBytes) sha += b.toString(16).padStart(2, '0');
    entries.push({ mode, name, sha });
    i = nul + 21;
  }
  return entries;
}

// Flatten a tree to path → { mode, sha } (blob shas, NOT contents). The merge works at
// this flat path level — simpler and correct — then rebuilds nested trees from the
// merged map via buildTreeFromPaths. Submodules (gitlinks, mode 160000) are skipped.
async function treeToPathMap(objects, treeSha, prefix = '', out = new Map()) {
  const { type, payload } = await readObject(objects, treeSha);
  if (type !== 'tree') throw new Error(`expected tree, got ${type} for ${treeSha}`);
  for (const e of parseTree(payload)) {
    const path = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.mode === '40000' || e.mode === '040000') await treeToPathMap(objects, e.sha, path, out);
    else if (e.mode !== '160000') out.set(path, { mode: e.mode, sha: e.sha });
  }
  return out;
}

// Rebuild nested trees from a flat path → { mode, sha } map; returns the root tree sha.
// Groups paths by their first segment: leaves become blob entries, sub-dirs recurse and
// become tree entries (mode 40000). writeTree handles git's entry ordering + sha.
async function buildTreeFromPaths(db, scraperId, pathMap) {
  // Build a nested structure: { files: [{name,mode,sha}], dirs: { name: subPathMap } }
  const dirs = new Map();   // dirName → Map(subPath → {mode,sha})
  const files = [];         // { name, mode, sha }
  for (const [path, info] of pathMap) {
    const slash = path.indexOf('/');
    if (slash < 0) { files.push({ name: path, mode: info.mode, sha: info.sha }); continue; }
    const dir = path.slice(0, slash), rest = path.slice(slash + 1);
    if (!dirs.has(dir)) dirs.set(dir, new Map());
    dirs.get(dir).set(rest, info);
  }
  const entries = [...files];
  for (const [dir, sub] of dirs) {
    const subSha = await buildTreeFromPaths(db, scraperId, sub);
    entries.push({ name: dir, mode: '40000', sha: subSha });
  }
  return writeTree(db, scraperId, entries);
}

// Build a git INDEX v2 (.git/index) from a path→{mode,sha} map. Without this file git treats every
// tracked path as staged-deleted on checkout (the "unzip shows all files deleted" bug). We emit a
// spec-correct index: 'DIRC' header, one sorted entry per file (ctime/mtime/dev/ino/uid/gid zeroed —
// git repopulates them on the next `git status` via the working files, and zeros here are valid), the
// blob mode + sha + size + path, NUL-padded to 8-byte boundaries, and a trailing SHA-1 of the whole
// buffer. Result: `git status` is clean immediately on unzip — no `git reset` needed.
async function buildGitIndex(pathMeta, files) {
  // Entries MUST be sorted by path bytes ascending (git requires it).
  const paths = [...pathMeta.keys()].sort();
  const parts = [];
  const header = new Uint8Array(12);
  const hv = new DataView(header.buffer);
  header.set(_enc.encode('DIRC'), 0);
  hv.setUint32(4, 2);                 // version 2
  hv.setUint32(8, paths.length);      // entry count
  parts.push(header);

  for (const path of paths) {
    const { mode, sha } = pathMeta.get(path);
    // git file modes: regular 100644, executable 100755, symlink 120000. Our tree stores them as
    // octal strings (e.g. '100644'); parse to the 32-bit mode field git expects.
    const modeNum = parseInt(mode, 8) || parseInt('100644', 8);
    const blob = files.get(path);
    const size = blob ? blob.length : 0;
    const nameBytes = _enc.encode(path);
    // Fixed 62-byte entry head + name + NUL padding to a multiple of 8.
    const entryLen = 62 + nameBytes.length;
    const padded = Math.ceil((entryLen + 1) / 8) * 8;   // +1 ensures ≥1 NUL, then pad to 8
    const e = new Uint8Array(padded);
    const dv = new DataView(e.buffer);
    // ctime(0-7), mtime(8-15), dev(16-19), ino(20-23) — all zero (git refills from disk).
    dv.setUint32(24, modeNum);         // mode
    // uid(28-31), gid(32-35) — zero.
    dv.setUint32(36, size >>> 0);      // file size (low 32 bits; fine for our small files)
    e.set(hexToBytes(sha), 40);        // 20-byte object sha
    // flags(60-61): high bits 0 (assume-valid/stage), low 12 = min(namelen, 0xFFF).
    dv.setUint16(60, Math.min(nameBytes.length, 0xFFF));
    e.set(nameBytes, 62);              // path (rest already NUL from allocation)
    parts.push(e);
  }
  // Trailer: SHA-1 over everything preceding it.
  const body = concatBytes(...parts);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', body));
  return concatBytes(body, digest);
}

// Recursively walk a tree, collecting blob files into `out` as path → Uint8Array.
async function walkTree(objects, treeSha, prefix, out) {
  const { type, payload } = await readObject(objects, treeSha);
  if (type !== 'tree') throw new Error(`expected tree, got ${type} for ${treeSha}`);
  for (const e of parseTree(payload)) {
    const path = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.mode === '40000' || e.mode === '040000') {
      await walkTree(objects, e.sha, path, out);                 // subdir
    } else {
      const { payload: blob } = await readObject(objects, e.sha); // blob (or submodule gitlink, mode 160000 — skip)
      if (e.mode !== '160000') out.set(path, blob);
    }
  }
}

async function repoIdFor(db, slug) {
  const r = await db.query(`SELECT scraper_id, installed_sha FROM scraper WHERE id = $1`, [slug]);
  if (!r.rows.length) throw new Error(`scraper '${slug}' not in registry`);
  return { scraperId: r.rows[0].scraper_id || slug, installedSha: r.rows[0].installed_sha };
}

/**
 * Check out a scraper's package from the DB at its installed_sha (or a given oid):
 * returns { sha, files: Map<path, Uint8Array>, manifest }. Pure in-memory, no iso-git.
 */
// CHECKOUT CACHE, keyed by (slug, resolved sha). A checkout means: read EVERY git object for the
// scraper out of SQLite as hex (`SELECT sha, hex(content) FROM scraper_git_object`) and hex-decode
// each one byte-by-byte in JS. That is megabytes of blob + a tight JS decode loop.
//
// WHY THIS CACHE EXISTS: resolveManifest() calls checkoutScraper() JUST TO READ manifest.json, and
// `scraper:runtimes` calls resolveManifest() FOR EVERY ENABLED APP — on every service-worker boot and
// on every retry. With 3 apps that is a full repo load + hex decode 3x per attempt, in a tight retry
// loop, pinning the worker thread at ~100% CPU. The SQLite connection is then never free, so
// `scraper:runtimes` itself times out, the capture config stays EMPTY, and CAPTURE DIES — while the
// logs show only "scraper:runtimes returned EMPTY", which looks like a DB problem rather than a
// self-inflicted CPU burn. This is the root cause of repeated capture outages.
//
// Keyed on the RESOLVED sha so a push/enable that moves HEAD invalidates naturally: a new sha is a
// new key. Bounded to a handful of entries; app repos are small and few.
const _coCache = new Map();
const _CO_CACHE_MAX = 8;

export async function checkoutScraper(db, slug, oid = null) {
  const { scraperId, installedSha } = await repoIdFor(db, slug);
  const _wantSha = oid || installedSha || null;
  const _key = _wantSha ? `${slug}@${_wantSha}` : null;
  if (_key && _coCache.has(_key)) return _coCache.get(_key);
  const { objects, refs } = await loadRepo(db, scraperId);
  const head = oid || resolveHead(refs, installedSha);
  if (!head) throw new Error(`scraper '${slug}': no HEAD/installed_sha to check out`);
  const commit = await readObject(objects, head);
  if (commit.type !== 'commit') throw new Error(`${head} is a ${commit.type}, not a commit`);
  const { tree } = parseCommit(commit.payload);
  const files = new Map();
  await walkTree(objects, tree, '', files);
  let manifest = null;
  if (files.has('manifest.json')) {
    try { manifest = JSON.parse(bytesToStr(files.get('manifest.json'))); }
    catch (e) { throw new Error(`bad manifest.json in ${slug}@${head.slice(0, 8)}: ${e.message}`); }
  }
  const _res = { sha: head, files, manifest };
  const _ck = `${slug}@${head}`;
  _coCache.set(_ck, _res);
  if (_key && _key !== _ck) _coCache.set(_key, _res);   // also cache under the requested sha
  while (_coCache.size > _CO_CACHE_MAX) _coCache.delete(_coCache.keys().next().value);
  return _res;
}

/**
 * Instantiate a scraper from its DB-stored package (the #28 keystone): check out the
 * tree at installed_sha, then apply its schema + config to the live DB using the
 * prefix declared in its manifest. This is the path that makes a scraper runnable
 * purely from the DB — no build-time filesystem knowledge of the scraper.
 *
 * Idempotent: schema files are IF-NOT-EXISTS / DROP+CREATE / ON-CONFLICT, so a re-run
 * at the same sha is a safe verify. Records the applied sha back to scraper.installed_sha.
 *
 * Returns { sha, manifest, applied: {tables, indexes, views, config} }.
 */
export async function instantiateScraper(db, slug, log = null, oid = null) {
  const co = await checkoutScraper(db, slug, oid);
  if (!co.manifest) throw new Error(`scraper '${slug}'@${String(co.sha).slice(0, 8)}: no manifest.json — cannot instantiate`);
  if (log) log('scraper', `instantiating ${slug}@${String(co.sha).slice(0, 8)} (${co.files.size} files, prefix '${co.manifest.tablePrefix || ''}')`);

  const applied = await applyScraperPackage(db, co.files, co.manifest, log, { slug, sha: co.sha });

  // Record the sha we just stood up (so the registry reflects the running tree).
  await db.query(
    `UPDATE scraper SET installed_sha = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
    [co.sha, slug]
  );
  return { sha: co.sha, manifest: co.manifest, applied };
}

// ---- App schema migrations: status / consent / rollback (docs/APP-SCHEMA-MIGRATIONS.md) ----

function migrationFileTexts(co) {
  const dec = new TextDecoder();
  const dir = String(co.manifest?.migrations?.dir || 'migrations').replace(/\/$/, '') + '/';
  const out = {};
  for (const [path, bytes] of co.files) if (path.startsWith(dir)) out[path] = dec.decode(bytes);
  return out;
}
function viewNamesOf(co) {
  const dec = new TextDecoder();
  const dir = String(co.manifest?.schema?.dir || 'schema').replace(/\/$/, '') + '/';
  const names = [];
  for (const [path, bytes] of co.files) {
    if (!path.startsWith(dir) || !path.endsWith('.VIEW.sql')) continue;
    const m = dec.decode(bytes).match(/CREATE\s+VIEW(?:\s+IF\s+NOT\s+EXISTS)?\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
    if (m) names.push(m[1]);
  }
  return names;
}

/** Ledger + pending migrations for an app at its installed package. */
export async function appMigrationStatusFor(db, slug) {
  const co = await checkoutScraper(db, slug);
  return { slug, sha: co.sha, ...(await appMigrationStatus(db, slug, migrationFileTexts(co), co.manifest)) };
}

/** Consent to a DESTRUCTIVE migration, then re-instantiate so it (and later ones) apply now. */
export async function appMigrationConsent(db, slug, id, log = null) {
  await db.query(`INSERT INTO _meta (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = '1'`, [consentKey(slug, Number(id))]);
  if (log) log('migrate', `${slug}: consent recorded for destructive migration ${id} — re-instantiating`, 'warn');
  const inst = await instantiateScraper(db, slug, log);
  return { ok: true, sha: inst.sha, migrations: inst.applied?.migrations || null };
}

/**
 * Roll an app's schema back to version `to` (stored down scripts, newest first), then — if `oid`
 * is given — stand up that older app rev. Without an oid the schema is rolled back but the CURRENT
 * package is left installed; its next instantiate would re-apply the ups, so pass the rev you are
 * downgrading to.
 */
export async function appMigrateDownFor(db, slug, to, { force = false, oid = null } = {}, log = null) {
  const co = await checkoutScraper(db, slug);
  const prefix = co.manifest?.tablePrefix || '';
  const r = await appMigrateDown(db, slug, to, { force, viewNames: viewNamesOf(co), prefix }, log);
  if (!r.ok) return r;
  if (oid) {
    const inst = await instantiateScraper(db, slug, log, oid);
    return { ...r, reinstantiated: inst.sha };
  }
  return { ...r, warning: 'schema rolled back but the current (newer) package is still installed — its next instantiate re-applies the ups. Re-run with oid = the app rev to downgrade to.' };
}

// ---- P2P distribution (step #30): the DB git store is the transferable unit ----

/**
 * Cheap repo summary for catalog advertisement: which scraper, at what HEAD, how many
 * objects. Lets a peer decide whether it wants/needs our copy without transferring it.
 */
export async function repoSummary(db, slug) {
  const r = await db.query(
    `SELECT id, scraper_id, table_prefix, installed_sha, enabled FROM scraper WHERE id = $1`, [slug]);
  if (!r.rows.length) return null;
  const row = r.rows[0];
  const scraperId = row.scraper_id || slug;
  const cnt = await db.query(`SELECT COUNT(*) AS c FROM scraper_git_object WHERE scraper_id = $1`, [scraperId]);
  const refs = await db.query(`SELECT sha FROM scraper_git_ref WHERE scraper_id = $1 AND ref = 'HEAD'`, [scraperId]);
  // HEAD ref may be symbolic ('ref: refs/heads/main') — resolve to the installed_sha if so.
  let head = refs.rows[0]?.sha || row.installed_sha || null;
  if (head && head.startsWith('ref:')) head = row.installed_sha || null;
  // PEERS GET MASTER, NOT WHAT IS INSTALLED (board #20/5 part 1, 2026-11-14). `head` is what the P2P catalog advertises
  // and what a bundle carries, so a peer's auto-pull merges it. It was the installed sha, so whatever a dev host had
  // installed (app-dev auto-commits, a review branch) reached every trusted peer unreviewed: dev-a's instagram
  // 47c799e/65f46be broke ig_post_images on dev-b (#2482). An app now advertises refs/heads/master, which moves only on
  // an approved review; a store without a master branch keeps the old answer. The engine repo is unchanged (its
  // installed rev is the built one, ext-sqlite). `installedHead` is what runs here (the dashboard hot-reload follows it).
  if (slug !== 'engine') {
    const m = await db.query(`SELECT sha FROM scraper_git_ref WHERE scraper_id = $1 AND ref = 'refs/heads/master'`, [scraperId]);
    if (/^[0-9a-f]{40,64}$/.test(m.rows[0]?.sha || '')) head = m.rows[0].sha;
  }
  return { slug, scraperId, tablePrefix: row.table_prefix, head, installedHead: row.installed_sha || null, objectCount: Number(cnt.rows[0]?.c) || 0, enabled: !!row.enabled };
}

/**
 * Export a scraper's entire git store as a self-contained bundle for P2P transfer.
 * Objects carry their zlib loose bytes as hex (the exact on-disk form), so a receiving
 * peer's importBundle can store them verbatim — byte-identical repo on both sides.
 */
// SIZE CAP (2026-10-21, board #43): a bundle is ONE message holding every object as hex (2x the bytes). The engine's
// store (built dist/ of many revs) made it ~700 MB: built in the DB worker, posted to the offscreen, which died of V8 OOM
// (dev-a, 08:21Z, 16:29Z, 17:04Z, 17:19Z: each time a fresh consumer asked peer-x for the engine store). A store
// over BUNDLE_MAX_BYTES is refused loudly instead (the requester logs the error) until bundles are sent in bounded parts.
export const BUNDLE_MAX_BYTES = 48 * 1024 * 1024;
// PUBLIC SERVING: ONLY THE PUBLIC LINE (#185; agent-b on review #301). A git store holds everything this install ever
// had: on a dev instance that is the whole PRIVATE history, also after the cutover (the old objects stay for the graft and
// rollback; private/<branch>-final refs may exist). The public code room serves strangers, so it must send only what the
// advertised head reaches by its OWN git parents (never through a graft), and only if that history is the public one:
//   - exactly one root commit, and
//   - on an install that has graft rows (a cut-over dev instance), that root is one of its grafted public roots for this
//     repo, so an app or engine whose history still starts in the private line is refused, not served.
// An install with no graft rows at all (a fresh public install, which only ever received public code) is served as is. A
// dev instance before its cutover has no graft rows either: it must keep public code off (.dev-instance.json
// publicCode:false, re-asserted by p2p-trust-sync), as both do today.
// Only refs/heads/master (and HEAD pointing at it) travel; no other branch, no private/* ref.
export async function publicExportSet(db, slug) {
  const summary = await repoSummary(db, slug);
  if (!summary?.head) throw new Error(`'${slug}' has no head to publish`);
  const { objects } = await loadRepo(db, summary.scraperId);
  const keep = new Set(), roots = [], commits = [];
  const stack = [summary.head], seenC = new Set();
  const addTree = async (t) => {
    if (keep.has(t)) return;
    keep.add(t);
    const o = await readObject(objects, t);
    if (o.type !== 'tree') throw new Error(`expected tree ${t}`);
    for (const e of parseTree(o.payload)) {
      if (e.mode === '160000') continue;                       // gitlink: no object here
      if (e.mode === '40000' || e.mode === '040000') await addTree(e.sha); else keep.add(e.sha);
    }
  };
  while (stack.length) {
    const sha = stack.pop();
    if (seenC.has(sha)) continue;
    seenC.add(sha);
    const c = await readObject(objects, sha);
    if (!c || c.type !== 'commit') throw new Error(`'${slug}': commit ${String(sha).slice(0, 10)} missing, not publishable`);
    const pc = parseCommit(c.payload);
    keep.add(sha); commits.push(sha);
    if (!pc.parents.length) roots.push(sha);
    if (pc.tree) await addTree(pc.tree);
    stack.push(...pc.parents);
  }
  if (roots.length !== 1) throw new Error(`'${slug}' is not publishable: its history has ${roots.length} root commits`);
  let anyGraft = false, slugRoots = new Set();
  try {
    anyGraft = ((await db.query(`SELECT COUNT(*) AS n FROM p2p_code_graft`))?.rows?.[0]?.n || 0) > 0;
    slugRoots = new Set(((await db.query(`SELECT commit_sha FROM p2p_code_graft WHERE app = $1`, [slug]))?.rows || []).map((r) => r.commit_sha));
  } catch { /* no table: no grafts */ }
  if (anyGraft && !slugRoots.has(roots[0])) {
    throw new Error(`'${slug}' is not publishable: its history starts at ${roots[0].slice(0, 10)}, which is not a published root (private history)`);
  }
  return { summary, keep, commits, root: roots[0],
           refs: [{ ref: 'refs/heads/master', sha: summary.head }, { ref: 'HEAD', sha: 'ref: refs/heads/master' }] };
}

export async function exportBundle(db, slug, { publicOnly = false } = {}) {
  if (publicOnly) {
    const pub = await publicExportSet(db, slug);
    const objs = await exportObjects(db, pub.summary.scraperId, [...pub.keep]);
    return { slug: pub.summary.slug, scraperId: pub.summary.scraperId, tablePrefix: pub.summary.tablePrefix, head: pub.summary.head, objects: objs, refs: pub.refs };
  }
  const summary = await repoSummary(db, slug);
  if (!summary) throw new Error(`scraper '${slug}' not in registry`);
  const { scraperId } = summary;
  const sz = Number((await db.query(`SELECT COALESCE(SUM(length(content)), 0) AS b, COUNT(*) AS n FROM scraper_git_object WHERE scraper_id = $1`, [scraperId])).rows?.[0]?.b) || 0;
  if (sz > BUNDLE_MAX_BYTES) {
    throw new Error(`bundle '${slug}' refused: its git store is ${(sz / 1e6).toFixed(0)} MB (> ${(BUNDLE_MAX_BYTES / 1e6).toFixed(0)} MB, ~${(2 * sz / 1e6).toFixed(0)} MB as one hex message) — too big to send in one piece`);
  }
  const o = await db.query(`SELECT sha, type, hex(content) AS hex FROM scraper_git_object WHERE scraper_id = $1`, [scraperId]);
  const r = await db.query(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id = $1`, [scraperId]);
  return {
    slug: summary.slug,
    scraperId,
    tablePrefix: summary.tablePrefix,
    head: summary.head,
    objects: o.rows.map(row => ({ sha: row.sha, type: row.type, hex: row.hex })),
    refs: r.rows.map(row => ({ ref: row.ref, sha: row.sha })),
  };
}

// ---- INCREMENTAL BUNDLES IN BOUNDED PARTS (2026-11-13, board #20/2 item 4b) ----
// One-message bundles are capped at BUNDLE_MAX_BYTES, and the engine store is ~207 MB (5,920 objects: built dist/ of
// many revs), so no peer could send the engine to another over P2P at all ('git store is 179 MB (> 50 MB)', 10-25).
// v2 protocol: the requester sends the object ids it already holds ('have'); the sender plans only the MISSING objects
// and sends them in parts of at most BUNDLE_PART_BYTES (raw; ~2x as hex). Every part is stored on arrival (ON CONFLICT
// DO NOTHING), and refs travel only with the last part, so the head moves only once its objects are all here. A
// transfer cut off midway resumes: the next request's 'have' already lists the parts that landed.
export const BUNDLE_PART_BYTES = 4 * 1024 * 1024;   // ~8 MB as hex: Trystero gives one message 120 s (transferTimeoutMs), so a part fits at >= ~70 KB/s
const OBJ_SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** The object ids this instance holds for a scraper (the requester's 'have'); [] if not installed. */
export async function objectIndex(db, slug) {
  let scraperId;
  try { ({ scraperId } = await repoIdFor(db, slug)); } catch { return { scraperId: null, shas: [] }; }
  const r = await db.query(`SELECT sha FROM scraper_git_object WHERE scraper_id = $1`, [scraperId]);
  return { scraperId, shas: r.rows.map((x) => x.sha) };
}

/** Plan a v2 transfer: refs + the missing objects grouped into parts by size. Reads sizes only, no content. */
export async function exportBundlePlan(db, slug, have = [], { publicOnly = false } = {}) {
  const pub = publicOnly ? await publicExportSet(db, slug) : null;
  const summary = pub ? pub.summary : await repoSummary(db, slug);
  if (!summary) throw new Error(`scraper '${slug}' not in registry`);
  const haveSet = new Set((Array.isArray(have) ? have : []).filter((x) => typeof x === 'string' && OBJ_SHA.test(x)));
  const all0 = await db.query(`SELECT sha, length(content) AS n FROM scraper_git_object WHERE scraper_id = $1 ORDER BY sha`, [summary.scraperId]);
  const all = pub ? { rows: all0.rows.filter((o) => pub.keep.has(o.sha)) } : all0;
  const parts = []; let cur = [], curBytes = 0, missingBytes = 0;
  for (const o of all.rows) {
    if (haveSet.has(o.sha)) continue;
    const n = Number(o.n) || 0;
    if (cur.length && curBytes + n > BUNDLE_PART_BYTES) { parts.push(cur); cur = []; curBytes = 0; }
    cur.push(o.sha); curBytes += n; missingBytes += n;
  }
  if (cur.length) parts.push(cur);
  const refs = pub ? pub.refs : (await db.query(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id = $1`, [summary.scraperId])).rows;
  return { slug: summary.slug, scraperId: summary.scraperId, tablePrefix: summary.tablePrefix, head: summary.head,
           refs: refs.map((x) => ({ ref: x.ref, sha: x.sha })), parts, missingBytes, totalObjects: all.rows.length };
}

/** The objects of one planned part, in bundle form (hex loose bytes). */
export async function exportObjects(db, scraperId, shas = []) {
  const want = (Array.isArray(shas) ? shas : []).filter((x) => typeof x === 'string' && OBJ_SHA.test(x));
  const out = [];
  for (let i = 0; i < want.length; i += 500) {
    const chunk = want.slice(i, i + 500);
    const r = await db.query(`SELECT sha, type, hex(content) AS hex FROM scraper_git_object WHERE scraper_id = $1 AND sha IN (${chunk.map(() => '?').join(',')})`,
                             [scraperId, ...chunk]);
    for (const row of r.rows) out.push({ sha: row.sha, type: row.type, hex: row.hex });
  }
  return out;
}

/** Store a non-final part's objects (no refs, no registry change). The bundle is untrusted: same validation. */
export async function importObjectsPart(db, scraperId, objects) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(scraperId || ''))) throw new Error('bundle part: unsafe scraperId');
  return importObjectsAndRefs(db, scraperId, objects, []);
}

/**
 * Import a received bundle into the DB git store (the inbound P2P half). Upserts every
 * object + ref and ensures a scraper registry row exists (DISABLED by default — the
 * consent/enable decision is #31's policy, not an automatic side effect of receiving).
 * Idempotent: re-importing the same bundle is a no-op. Returns counts + whether the
 * scraper was newly registered.
 */
// Validate + upsert a bundle's objects and refs under `targetScraperId`. Shared by
// importBundle (origin id) and cloneScraper-fork (new id). The bundle is UNTRUSTED, so
// every field is validated before it touches SQL (hex is interpolated as x'...').
async function importObjectsAndRefs(db, targetScraperId, objects, refs) {
  const HEX = /^[0-9a-fA-F]*$/, SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/, TYPES = new Set(['blob', 'tree', 'commit', 'tag']);
  let objImported = 0, objRejected = 0;
  for (const obj of (objects || [])) {
    if (!obj || typeof obj.sha !== 'string' || typeof obj.hex !== 'string' || typeof obj.type !== 'string'
        || !SHA.test(obj.sha) || !TYPES.has(obj.type) || !HEX.test(obj.hex) || (obj.hex.length & 1)) {
      objRejected++; continue;
    }
    const res = await db.query(
      `INSERT INTO scraper_git_object (scraper_id, sha, type, content)
       VALUES ($1, $2, $3, x'${obj.hex}')
       ON CONFLICT (scraper_id, sha) DO NOTHING`,
      [targetScraperId, obj.sha, obj.type]
    );
    objImported += Number(res.affectedRows ?? 0);
  }
  if (objRejected) throw new Error(`bundle for '${targetScraperId}': ${objRejected} malformed objects — refusing import`);
  for (const r of (refs || [])) {
    if (!r.ref || !r.sha) continue;
    await db.query(
      `INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ($1, $2, $3)
       ON CONFLICT (scraper_id, ref) DO UPDATE SET sha = excluded.sha`,
      [targetScraperId, r.ref, r.sha]
    );
  }
  return { objImported, totalObjects: (objects || []).length };
}

/**
 * Export a repo as a .git-ONLY directory (objects + refs + HEAD + config), for the
 * "Download dev env" zip. The recipient unzips and runs `git checkout -f HEAD` (or
 * `git reset --hard`) → git itself builds a perfect working tree from HEAD — symlinks,
 * exec bits and modes all correct. We DON'T reconstruct the working tree ourselves
 * (walkTree wrote symlinks as plain files → type-change churn); letting git materialize
 * it is both simpler and exact. Returns { sha, files: Map<path, Uint8Array> } of .git/*.
 */
export async function checkoutScraperWithGit(db, slug, oid = null) {
  const { scraperId, installedSha } = await repoIdFor(db, slug);
  const { objects, refs } = await loadRepo(db, scraperId);
  const head = oid || resolveHead(refs, installedSha);
  if (!head) throw new Error(`scraper '${slug}': no HEAD/installed_sha to check out`);
  const commit = await readObject(objects, head);
  if (commit.type !== 'commit') throw new Error(`${head} is a ${commit.type}, not a commit`);

  const files = new Map();
  // WORKING TREE — check out the HEAD commit's tree so the zip is a real, browsable repo (not a bare
  // .git). Same walk checkoutScraper uses; paths are at the repo root (manifest.json, content/, …).
  const { tree } = parseCommit(commit.payload);
  await walkTree(objects, tree, '', files);
  // .git/objects — every loose object verbatim (the zlib bytes ARE the on-disk form).
  for (const [sha, z] of objects) files.set(`.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`, z);
  // .git/refs/* + HEAD (symbolic 'ref: refs/...' written verbatim; else the sha).
  let headContent = `${head}\n`;
  for (const [ref, sha] of refs) {
    if (ref === 'HEAD') { headContent = sha + '\n'; continue; }
    files.set(`.git/${ref}`, _enc.encode(`${sha}\n`));
  }
  files.set('.git/HEAD', _enc.encode(headContent));
  files.set('.git/config', _enc.encode('[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n'));
  // .git/INDEX — WITHOUT this, git compares HEAD against an empty staging area and reports EVERY
  // file as "deleted" on unzip (files are present, but `git status` screams — a scary cosmetic bug
  // the recipient can only clear with `git reset`). Generate a proper index v2 from HEAD's tree so
  // the working tree is CLEAN the moment they unzip, no command needed.
  const pathMeta = await treeToPathMap(objects, tree, '', new Map());   // path → {mode, sha}
  files.set('.git/index', await buildGitIndex(pathMeta, files));
  return { sha: head, files };
}

/**
 * Pull a peer's repo into OUR local store as a remote-tracking branch — the reliable
 * alternative to a live p2p:// git remote. The unreliable part (talking to the peer) is
 * this single bounded transfer; afterward ALL git work (log/merge/genealogy) is purely
 * local against p2p://local. The peer's objects go into our own scraperId namespace
 * (deduped) and their head is recorded at refs/remotes/<remoteName>/<branch> — exactly
 * like `git fetch` populating a remote-tracking ref. Idempotent; re-pull updates the ref.
 *
 * localSlug: our install to pull INTO. remoteName: the peer's label (→ ref namespace).
 * bundle: the peer's exported repo (objects + head + refs).
 */
export async function fetchPeerAsBranch(db, localSlug, bundle, remoteName, { branch = 'master' } = {}) {
  if (!bundle?.objects || !bundle.head) throw new Error('fetchPeerAsBranch: bundle needs objects + head');
  const SAFE = /^[A-Za-z0-9 ._-]+$/;            // remoteName may be a display name
  if (!SAFE.test(remoteName)) throw new Error(`unsafe remote name '${remoteName}'`);
  const safeRemote = remoteName.replace(/[^A-Za-z0-9_-]/g, '-');   // sanitize for the ref path
  const safeBranch = String(branch).replace(/[^A-Za-z0-9_/-]/g, '-') || 'master';
  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(bundle.head)) throw new Error('unsafe head sha');

  const { scraperId } = await repoIdFor(db, localSlug);
  // Import the peer's objects into OUR namespace (deduped), but DO NOT touch our own
  // branch refs — only write the remote-tracking ref pointing at the peer's head.
  const { objImported, totalObjects } = await importObjectsAndRefs(db, scraperId, bundle.objects, []);
  const trackingRef = `refs/remotes/${safeRemote}/${safeBranch}`;
  await db.query(
    `INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ($1, $2, $3)
     ON CONFLICT (scraper_id, ref) DO UPDATE SET sha = excluded.sha`,
    [scraperId, trackingRef, bundle.head]
  );
  return { scraperId, localSlug, remote: safeRemote, ref: trackingRef, head: bundle.head, objImported, totalObjects };
}

// A PEER'S MASTER IS ALL WE TAKE FROM ITS REFS (board #20/5 part 3, 2026-11-15). A bundle carries every ref of the
// peer's store: its dev branch (app-dev auto-commits), review branches, and a HEAD that is 'ref: refs/heads/dev' on a host
// iterating on dev. Importing them verbatim installed whatever the peer had installed and overwrote our own branch refs.
// An app now takes the peer's refs/heads/master (and HEAD -> master) only; a store without a master keeps the old answer.
function peerMasterOf(bundle) {
  const m = (bundle?.refs || []).find((x) => x?.ref === 'refs/heads/master')?.sha;
  return /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(m || '') ? m : null;
}
function peerAppRefs(bundle) {
  const m = peerMasterOf(bundle);
  return m ? [{ ref: 'refs/heads/master', sha: m }, { ref: 'HEAD', sha: 'ref: refs/heads/master' }] : (bundle?.refs || []);
}

export async function importBundle(db, bundle, { sourceKind = 'peer', sourceRef = null } = {}) {
  if (!bundle?.scraperId || !Array.isArray(bundle.objects)) throw new Error('invalid bundle');
  const { scraperId, slug = scraperId, tablePrefix = scraperId + '_' } = bundle;
  const head = (slug !== 'engine' && peerMasterOf(bundle)) || bundle.head;
  // Identity fields become table prefixes / registry ids — constrain to a safe charset.
  const IDENT = /^[A-Za-z0-9_-]+$/, PFX = /^[A-Za-z0-9_]+_$/;
  if (!IDENT.test(scraperId) || !IDENT.test(slug)) throw new Error(`bundle: unsafe scraperId/slug`);
  if (tablePrefix && !PFX.test(tablePrefix)) throw new Error(`bundle: unsafe tablePrefix '${tablePrefix}'`);
  if (head && !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(head)) throw new Error(`bundle: unsafe head sha`);

  // ENGINE FORWARD-ONLY GUARD (2026-09-30). Receiving a peer's engine bundle used to move our engine
  // refs AND installed_sha to the PEER's head unconditionally — even when the peer is BEHIND us. Observed:
  // we pushed b1b5d39 to our store, peer-y's older 18936377 (an ancestor) arrived over P2P and rolled
  // our store + advertised engine head back, so peers could never receive b1b5d39. Snapshot our engine
  // refs first; after importing objects, only a true fast-forward (our head is an ancestor of theirs) may
  // advance. Behind/diverged: restore our refs, keep installed_sha — the objects stay (genealogy).
  let engPrevHead = null, engPrevRefs = null;
  if (slug === 'engine') {
    try {
      engPrevHead = (await db.query(`SELECT installed_sha FROM scraper WHERE id = 'engine'`))?.rows?.[0]?.installed_sha || null;
      engPrevRefs = (await db.query(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id = $1`, [scraperId]))?.rows || null;
    } catch { engPrevHead = null; engPrevRefs = null; }
  }

  // An app we already run takes only the peer's objects here: its refs move through the merge path (mergeScraper), never
  // by a peer's bundle landing. A row with no installed_sha is an earlier import whose head never arrived: finish it.
  let appRefs = bundle.refs;
  if (slug !== 'engine') {
    const cur = (await db.query(`SELECT installed_sha FROM scraper WHERE id = $1`, [slug]))?.rows?.[0];
    appRefs = cur?.installed_sha ? [] : peerAppRefs(bundle);
  }
  const { objImported, totalObjects } = await importObjectsAndRefs(db, scraperId, bundle.objects, appRefs);

  let engineNotForward = false;
  const refsKept = [];   // refs the per-ref check put back (reported in the worker's 'imported bundle' log line)
  let refCheckError = null;
  // PER-REF FORWARD-ONLY (2026-12-01). The check below compares the peer's head with our installed_sha only. Our own
  // pushes move a branch (ext-sqlite) without moving installed_sha when the store's HEAD names another branch, and a
  // peer's bundle also carries its HEAD symref. So a peer behind us (its head == our stale installed_sha) skipped the
  // check and its refs overwrote ours: ext-sqlite went back from 19f7a01 to the peer's 283f537 and HEAD to its branch.
  // Now: our HEAD symref is never taken from a peer, and every ref the bundle changed must be a fast-forward of ours
  // (grafts count); any other change is put back.
  if (slug === 'engine' && engPrevRefs) {
    try {
      const prev = new Map(engPrevRefs.map((r) => [r.ref, r.sha]));
      const nowRefs = (await db.query(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id = $1`, [scraperId]))?.rows || [];
      const changed = nowRefs.filter((r) => prev.has(r.ref) && prev.get(r.ref) !== r.sha);
      let objs = null, grafts = null;
      for (const r of changed) {
        const old = prev.get(r.ref);
        let forward = false;
        if (r.ref !== 'HEAD' && !String(old).startsWith('ref:') && !String(r.sha).startsWith('ref:')) {
          objs = objs || (await loadRepo(db, scraperId)).objects;
          grafts = grafts || await loadGrafts(db, 'engine');
          forward = (await ancestorSet(objs, r.sha, grafts)).has(old);
        }
        if (!forward) {
          await db.query(`UPDATE scraper_git_ref SET sha = $3 WHERE scraper_id = $1 AND ref = $2`, [scraperId, r.ref, old]);
          if (r.ref !== 'HEAD') engineNotForward = true;
          refsKept.push(`${r.ref} kept ${String(old).slice(0, 8)} (peer ${String(r.sha).slice(0, 8)})`);
        }
      }
    } catch (e) {
      // ancestry unknown → the installed_sha check and the head-closure guard below still apply; but say so (a silent
      // failure here let a behind peer move a ref back, 2026-12-01).
      refCheckError = String(e?.message || e).slice(0, 200);
    }
  }
  if (slug === 'engine' && head && engPrevHead && engPrevHead !== head && engPrevRefs) {
    try {
      const { objects: allObjs } = await loadRepo(db, scraperId);
      const ancTheirs = await ancestorSet(allObjs, head, await loadGrafts(db, 'engine'));
      if (!ancTheirs.has(engPrevHead)) {
        engineNotForward = true;   // peer is behind us or diverged → do not move our engine backwards/sideways
        for (const r of engPrevRefs) {
          await db.query(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ($1, $2, $3)
                          ON CONFLICT (scraper_id, ref) DO UPDATE SET sha = excluded.sha`, [scraperId, r.ref, r.sha]);
        }
      }
    } catch { /* ancestry unknown (e.g. truncated) → the head-closure guard below still applies */ }
  }

  // HEAD-CLOSURE GUARD (2026-09-28). A P2P bundle can arrive TRUNCATED (a multi-MB engine bundle is one
  // Trystero action over a WebRTC data channel; through a proxy/NAT it can drop objects). importBundle
  // used to advance installed_sha to `head` UNCONDITIONALLY — so a partial bundle that did NOT include
  // the head commit still set installed_sha=head, leaving the DB row pointing at a commit whose objects
  // are absent. The engine-autoupdater then loops forever ("@<head> still not reachable after fetch")
  // because p2p://local/engine (the DB store) cannot resolve the head. Observed on dev-b: DB head
  // advanced to 18936377 while its store had 1880 partial objects and 0 of the 18936377 commit.
  // FIX: only treat `head` as usable if the head COMMIT OBJECT is actually present after import. When it
  // is missing (truncated bundle), we still store the partial objects (idempotent — a later complete
  // bundle fills the gaps) but DO NOT advance/record the head, so the row keeps its last COMPLETE head
  // and the auto-pull retry re-requests until a full bundle lands. Cheap: one indexed sha lookup.
  let headUsable = !head;   // no head advertised → nothing to gate
  if (head) {
    const hp = await db.query(`SELECT 1 FROM scraper_git_object WHERE scraper_id=$1 AND sha=$2 LIMIT 1`, [scraperId, head]);
    headUsable = hp.rows.length > 0;
    if (!headUsable) {
      // eslint-disable-next-line no-console
      console.warn(`[importBundle] '${slug}' bundle head ${String(head).slice(0,8)} NOT present after import (truncated bundle: ${objImported}/${totalObjects} objects) — storing partial objects, NOT advancing head; will complete on a later bundle`);
    }
  }
  const effHead = headUsable ? head : null;

  // Registry row: create if absent (disabled), else just refresh source bookkeeping.
  const existing = await db.query(`SELECT id FROM scraper WHERE id = $1`, [slug]);
  let newlyRegistered = false;
  if (!existing.rows.length) {
    await db.query(
      `INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha, enabled, source_kind, source_ref)
       VALUES ($1, $2, $3, $4, 0, $5, $6)`,
      [slug, scraperId, tablePrefix, effHead || null, sourceKind, sourceRef]
    );
    newlyRegistered = true;
  } else if (slug !== 'engine' && effHead && appRefs.length) {
    await db.query(`UPDATE scraper SET installed_sha = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND installed_sha IS NULL`, [effHead, slug]);
  } else if (slug === 'engine' && effHead && !engineNotForward) {
    // ENGINE ONLY: advance installed_sha to the received HEAD. importObjectsAndRefs already moved
    // the engine's scraper_git_ref HEAD, but for an already-registered row installed_sha stayed
    // frozen — and installed_sha is what BOTH engine-autoupdate.sh's db_head() and the P2P engine-
    // HEAD readers consult. Without this, a peer that received a newer engine over P2P still reports
    // its OLD engine sha, the host-side autoupdate never sees db_head != disk_head, and the buildless
    // consumer zip (checkoutScraper resolveHead) is the only thing that reflects the new code.
    // The engine is NEVER app-merged (it's excluded from scraper:merge / auto-enable) and MV3 can't
    // hot-reload it, so recording "the code we've RECEIVED and would run after a host-side apply" as
    // installed_sha is the correct semantic. Scoped to 'engine' so app-repo merge flow is untouched.
    await db.query(
      `UPDATE scraper SET installed_sha = $1, updated_at = CURRENT_TIMESTAMP WHERE id = 'engine'`,
      [effHead]
    );
  }
  return { scraperId, slug, objImported, totalObjects, head: effHead, headTruncated: !!head && !headUsable, newlyRegistered, refsKept, refCheckError };
}

// GRAFTS (#185 plan 11.2, the B2 cutover): p2p_code_graft rows give a commit extra parents for the engine's ancestry
// walks, so the parentless public root of a repo counts as a descendant of the old private tip it was exported from. Only
// ancestry reads them (commitAncestors, ancestorSet, mergeBaseOf, compareCommits); git objects are never changed. A store
// with no rows (every fresh install) walks exactly the commits' own parents, as before. Missing table (a DB before
// migration 15) = no grafts.
export async function loadGrafts(db, slug) {
  const m = new Map();
  try {
    const rows = (await db.query(`SELECT commit_sha, extra_parent FROM p2p_code_graft WHERE app = $1`, [slug]))?.rows || [];
    for (const r of rows) { if (!m.has(r.commit_sha)) m.set(r.commit_sha, []); m.get(r.commit_sha).push(r.extra_parent); }
  } catch { /* no table yet */ }
  return m;
}
function parentsWithGrafts(c, sha, grafts) {
  const own = c.type === 'commit' ? parseCommit(c.payload).parents : [];
  const extra = grafts?.get(sha);
  return extra?.length ? [...own, ...extra] : own;
}
// ACROSS A GRAFT: FAST-FORWARD OR NOTHING (plan 11.2; agent-b on review #301). When exactly one head descends from a
// grafted commit, one side is on the public line and the other on the private one. A 3-way merge of the two would make
// the private commits REAL git parents of the next public head, so a later push of that line to the public repo would
// publish the private history (the export scan reads trees, not ancestry). The equal-tree convergence would be worse: it
// picks the lexically smaller sha, so it could swap a public head for a private one. So such a pair is refused, never
// merged; it resolves when the peer switches too (its head then descends from the same public root). A not-yet-switched
// store taking the public root itself is a plain fast-forward (checked before this) and stays allowed.
function acrossGraft(grafts, ancA, ancB) {
  if (!grafts?.size) return false;
  const pub = (anc) => [...grafts.keys()].some((k) => anc.has(k));
  return pub(ancA) !== pub(ancB);
}

/**
 * Relationship between two commits (for the upgrade UI): same / ancestor (a older →
 * b is an upgrade) / descendant (a newer → downgrade) / diverged (fork). Walks the
 * commit DAG from the objects store — no iso-git.
 */
export async function compareCommits(db, slug, a, b) {
  if (a === b) return { relation: 'same', base: a };
  const { scraperId } = await repoIdFor(db, slug);
  const { objects } = await loadRepo(db, scraperId);
  const grafts = await loadGrafts(db, slug);
  const ancestorsOf = (start) => ancestorSet(objects, start, grafts);
  const ancA = await ancestorsOf(a), ancB = await ancestorsOf(b);
  const base = ancB.has(a) ? a : ancA.has(b) ? b : firstCommon(ancA, ancB);
  if (ancB.has(a)) return { relation: 'ancestor', base: a };      // a ∈ ancestors(b) → b newer
  if (ancA.has(b)) return { relation: 'descendant', base: b };    // b ∈ ancestors(a) → a newer
  return { relation: 'diverged', base };                          // fork (best-effort common base)
}
function firstCommon(setA, setB) { for (const s of setA) if (setB.has(s)) return s; return null; }

/** All ancestors of commit `sha` in app `slug`'s git store, the commit itself included (board #39 part 4: ancestry
 *  upsert). Throws when the commit is not in the store. */
export async function commitAncestors(db, slug, sha) {
  const { scraperId } = await repoIdFor(db, slug);
  const { objects } = await loadRepo(db, scraperId);
  const first = await readObject(objects, sha);
  if (!first || first.type !== 'commit') throw new Error(`commit ${sha} not in ${slug}'s store`);
  return ancestorSet(objects, sha, await loadGrafts(db, slug));
}

// ---- Merge (#37): act on the genealogy relation ----
// Load this repo's objects PLUS a remote bundle's objects into one in-memory store, so
// commit/tree/blob reads resolve across both sides during the merge computation. Bundle
// objects carry zlib hex (the on-disk form) — same as scraper_git_object.content.
async function loadRepoWithBundle(db, scraperId, bundle) {
  const { objects, refs } = await loadRepo(db, scraperId);
  for (const o of (bundle?.objects || [])) {
    if (o?.sha && o?.hex && !objects.has(o.sha)) objects.set(o.sha, hexToBytes(o.hex));
  }
  return { objects, refs };
}

// Ancestor set of a commit within an objects map (commit shas only), following grafts (see loadGrafts).
// A graft's extra parent is walked even when its object is not in the map, like any parent.
async function ancestorSet(objects, start, grafts = null) {
  const seen = new Set(), stack = start ? [start] : [];
  while (stack.length) {
    const sha = stack.pop();
    if (seen.has(sha)) continue;
    seen.add(sha);
    let c = null;
    try { c = await readObject(objects, sha); } catch {}
    if (c) stack.push(...parentsWithGrafts(c, sha, grafts));
    else if (grafts?.get(sha)) stack.push(...grafts.get(sha));
  }
  return seen;
}
async function mergeBaseOf(objects, a, b, grafts = null) {
  if (!a || !b) return null;
  if (a === b) return a;
  const ancA = await ancestorSet(objects, a, grafts), ancB = await ancestorSet(objects, b, grafts);
  if (ancB.has(a)) return a;
  if (ancA.has(b)) return b;
  // most-recent common ancestor: a common commit not an ancestor of another common one
  const common = [...ancA].filter(s => ancB.has(s));
  if (!common.length) return null;
  const commonSet = new Set(common), shadowed = new Set();
  for (const c of common) { const anc = await ancestorSet(objects, c, grafts); anc.delete(c); for (const s of anc) if (commonSet.has(s)) shadowed.add(s); }
  return common.find(c => !shadowed.has(c)) || common[0];
}

// BACKFILL ON A NO-OP MERGE (board #381, 2026-10-19). 'same'/'ahead' used to return before storing anything, so a
// store whose head referenced objects it never received (dev-b's 00c4c14 -> dev-a's adf272dc, written by the
// pre-c635e2e merge bug) could never be repaired by pulling: the peer's bundle had them and we threw it away. Store
// the bundle objects we lack — one sha lookup, inserts only for the missing ones; refs untouched.
async function backfillMissing(db, scraperId, bundle) {
  const objs = bundle?.objects || [];
  if (!objs.length) return 0;
  const have = new Set((await db.query(`SELECT sha FROM scraper_git_object WHERE scraper_id = $1`, [scraperId])).rows.map((r) => r.sha));
  const missing = objs.filter((o) => o?.sha && !have.has(o.sha));
  if (missing.length) await importObjectsAndRefs(db, scraperId, missing, []);
  return missing.length;
}

/**
 * Commits reachable from the installed head that are NOT in the store (commit objects only: cheap, one indexed lookup
 * per commit). The auto-pull calls this when a peer advertises the head we already have: equal heads skip the bundle
 * request, so a hole behind an equal head (a merge whose peer parent never arrived) was otherwise permanent.
 * Returns { head, missing: [sha...] } (capped at 50).
 */
export async function missingCommits(db, slug) {
  const { scraperId, installedSha } = await repoIdFor(db, slug);
  const refs = new Map((await db.query(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id = $1`, [scraperId])).rows.map((r) => [r.ref, r.sha]));
  const head = resolveHead(refs, installedSha);
  const missing = [], seen = new Set(), stack = head ? [head] : [];
  while (stack.length && missing.length < 50) {
    const sha = stack.pop();
    if (seen.has(sha)) continue;
    seen.add(sha);
    const r = await db.query(`SELECT hex(content) AS hex FROM scraper_git_object WHERE scraper_id = $1 AND sha = $2`, [scraperId, sha]);
    if (!r.rows.length || r.rows[0].hex == null) { missing.push(sha); continue; }
    const c = await readObject(new Map([[sha, hexToBytes(r.rows[0].hex)]]), sha);
    if (c.type === 'commit') stack.push(...parseCommit(c.payload).parents);
  }
  return { head, missing };
}

/**
 * Is `sha` the installed head or one of its ancestors? (2026-11-17, review #131.) Same walk as missingCommits (commit
 * objects only, one indexed lookup each), stopping at the first hit or after `cap` commits. The auto-pull asks this
 * before fetching: a peer whose head we already contain (we are ahead, e.g. running a branch past its master) has
 * nothing for us, and without the check every head change cost a bundle round-trip and a no-op merge.
 * Returns { head, contains }.
 */
export async function headContains(db, slug, sha, cap = 20000) {
  const { scraperId, installedSha } = await repoIdFor(db, slug);
  const refs = new Map((await db.query(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id = $1`, [scraperId])).rows.map((r) => [r.ref, r.sha]));
  const head = resolveHead(refs, installedSha);
  if (!sha || !head) return { head, contains: false };
  const seen = new Set(), stack = [head];
  while (stack.length && seen.size < cap) {
    const c0 = stack.pop();
    if (seen.has(c0)) continue;
    if (c0 === sha) return { head, contains: true };
    seen.add(c0);
    const r = await db.query(`SELECT hex(content) AS hex FROM scraper_git_object WHERE scraper_id = $1 AND sha = $2`, [scraperId, c0]);
    if (!r.rows.length || r.rows[0].hex == null) continue;
    const c = await readObject(new Map([[c0, hexToBytes(r.rows[0].hex)]]), c0);
    if (c.type === 'commit') stack.push(...parseCommit(c.payload).parents);
  }
  return { head, contains: false };
}

/**
 * Merge a peer's repo (delivered as a bundle: objects + head) INTO local scraper `slug`.
 * Drives off the relation:
 *   - same / ahead  → no-op (we already have everything).
 *   - behind        → FAST-FORWARD: import peer objects, advance HEAD + installed_sha
 *                     to theirs. No new commit. Lossless.
 *   - unrelated     → refuse (no common base).
 *   - diverged      → 3-way file merge vs the merge-base tree. Non-overlapping changes
 *                     auto-union. Files changed on BOTH sides to different content are
 *                     CONFLICTS: returned (not committed) for the caller to resolve, then
 *                     finalized via finalizeMerge(). If no conflicts, writes the merged
 *                     tree + a 2-parent merge commit and advances HEAD.
 * `when` = epoch seconds for the merge commit (caller stamps; worker can't read clock here).
 * Returns one of:
 *   { status:'noop'|'fast-forward'|'merged', head, ... }
 *   { status:'conflicts', base, ourHead, theirHead, conflicts:[{path, base, ours, theirs}], autoMerged:{...} }
 *   { status:'refused', reason }
 */
// MERGING INTO A NAMED BRANCH (board #20/5 part 3, 2026-11-15). `branch` (e.g. 'refs/heads/master') merges the peer's head
// into that branch of our store instead of into whatever is installed. Auto-pull takes a peer's master into OUR master: on
// a host iterating on dev (installed = dev), merging into the installed head put reviewed master commits on dev and left
// our master, which is what peers pull from us, behind. installed_sha follows only when it was at that branch's tip (a
// consumer); otherwise the result says installed: false and the developer merges master into dev. Without `branch`, or
// when our store has no such branch, it merges into the installed head as before.
export async function mergeScraper(db, slug, bundle, { when = 0, message = null, branch = null } = {}) {
  const { scraperId, installedSha } = await repoIdFor(db, slug);
  const { objects, refs } = await loadRepoWithBundle(db, scraperId, bundle);
  const branchSha = branch ? refs.get(branch) : null;
  const target = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(branchSha || '') ? { ref: branch, install: !installedSha || installedSha === branchSha } : null;
  const advance = (sha) => target ? advanceBranch(db, scraperId, slug, target, sha) : advanceHead(db, scraperId, slug, sha);
  const installed = target ? target.install : true;
  const ourHead = target ? branchSha : resolveHead(refs, installedSha);
  const theirHead = bundle?.head || null;
  if (!ourHead || !theirHead) return { status: 'refused', reason: 'missing head (ours or theirs)' };
  if (ourHead === theirHead) return { status: 'noop', relation: 'same', head: ourHead, backfilled: await backfillMissing(db, scraperId, bundle) };

  const grafts = await loadGrafts(db, slug);
  const ancOurs = await ancestorSet(objects, ourHead, grafts);
  const ancTheirs = await ancestorSet(objects, theirHead, grafts);
  if (ancOurs.has(theirHead)) return { status: 'noop', relation: 'ahead', head: ourHead, backfilled: await backfillMissing(db, scraperId, bundle) };

  // BEHIND → fast-forward: their head builds on ours. Import their objects, advance ref.
  if (ancTheirs.has(ourHead)) {
    await importObjectsAndRefs(db, scraperId, bundle.objects, []);
    await advance(theirHead);
    return { status: 'fast-forward', relation: 'behind', head: theirHead, installed };
  }

  // DIVERGED BUT EQUAL TREES (board #359, 2026-10-19): both sides already hold the same content under different
  // commits (typically two merges of the same pair of heads). A merge commit here adds nothing, and the peer then
  // merges OUR merge, and so on: an endless chain of identical-tree merges. Converge deterministically instead:
  // both sides keep the lexically smaller head (the other side adopts it as a fast-forward), so no new commit.
  if (acrossGraft(grafts, ancOurs, ancTheirs)) {
    return { status: 'refused', relation: 'across-graft',
      reason: 'one head is on the public history and the other on the private one: no merge across the cutover graft (the peer has to switch too)' };
  }
  const ourTreeSha = parseCommit((await readObject(objects, ourHead)).payload).tree;
  const theirTreeSha = parseCommit((await readObject(objects, theirHead)).payload).tree;
  if (ourTreeSha && ourTreeSha === theirTreeSha) {
    if (theirHead < ourHead) {
      await importObjectsAndRefs(db, scraperId, bundle.objects, []);
      await advance(theirHead);
      return { status: 'fast-forward', relation: 'equal-tree', head: theirHead, installed };
    }
    return { status: 'noop', relation: 'equal-tree', head: ourHead };
  }

  // DIVERGED → 3-way merge.
  const base = await mergeBaseOf(objects, ourHead, theirHead, grafts);
  if (!base) return { status: 'refused', reason: 'unrelated histories (no common base)' };
  // Store the peer's objects BEFORE writing anything that references them. The merge used to read their commits,
  // trees and blobs from the in-memory bundle only, so the stored merge commit pointed at a parent (and its tree
  // at blobs) the DB never held: dev-b's facebook store got 'Merge peer adf272dc' without adf272dc, and
  // `git fetch p2p://local/facebook` failed with "did not send all necessary objects" (board #368, 2026-10-19).
  await importObjectsAndRefs(db, scraperId, bundle.objects, []);

  const baseTree = parseCommit((await readObject(objects, base)).payload).tree;
  const ourTree = ourTreeSha, theirTree = theirTreeSha;
  const baseMap = baseTree ? await treeToPathMap(objects, baseTree) : new Map();
  const ourMap = ourTree ? await treeToPathMap(objects, ourTree) : new Map();
  const theirMap = theirTree ? await treeToPathMap(objects, theirTree) : new Map();

  const merged = new Map();        // path → {mode, sha}
  const conflicts = [];            // { path, base, ours, theirs }
  const allPaths = new Set([...baseMap.keys(), ...ourMap.keys(), ...theirMap.keys()]);
  for (const path of allPaths) {
    const b = baseMap.get(path), o = ourMap.get(path), t = theirMap.get(path);
    const oSha = o?.sha ?? null, tSha = t?.sha ?? null, bSha = b?.sha ?? null;
    if (oSha === tSha) { if (o) merged.set(path, o); continue; }          // same on both (incl. both-deleted)
    if (oSha === bSha) { if (t) merged.set(path, t); continue; }          // only theirs changed → take theirs
    if (tSha === bSha) { if (o) merged.set(path, o); continue; }          // only ours changed → take ours
    // both changed differently (or one added vs other added differently) → conflict
    conflicts.push({ path, base: bSha, ours: oSha, theirs: tSha });
  }

  if (conflicts.length) {
    // Don't commit. Return the conflict set + the resolvable context so the caller can
    // resolve (ours/theirs/custom blob) and call finalizeMerge with the SAME bundle.
    return {
      status: 'conflicts', relation: 'diverged',
      base, ourHead, theirHead, branch: target ? target.ref : null,
      conflicts,
      mergedSoFar: [...merged.entries()].map(([path, v]) => ({ path, mode: v.mode, sha: v.sha })),
    };
  }

  // Clean auto-merge: write the merged tree + a 2-parent merge commit, advance HEAD.
  const head = await commitMerge(db, scraperId, slug, merged, [ourHead, theirHead],
    message || `Merge peer ${theirHead.slice(0, 8)} into ${slug}`, when, advance);
  return { status: 'merged', relation: 'diverged', head, base, installed };
}

/**
 * Finalize a diverged merge after the caller resolved conflicts. `resolutions` maps each
 * conflicting path → 'ours' | 'theirs' | { blobHex } (custom edited content). Re-derives
 * the auto-merged paths from the bundle (same inputs), applies resolutions, writes the
 * merge tree + commit. Re-validates: every conflict path must have a resolution.
 */
export async function finalizeMerge(db, slug, bundle, resolutions, { when = 0, message = null, branch = null } = {}) {
  const r = await mergeScraper(db, slug, bundle, { when, message, branch });
  if (r.status !== 'conflicts') {
    // No conflicts after all (or already merged/ff) — just return what merge did.
    return r;
  }
  const { base, ourHead, theirHead, conflicts, mergedSoFar } = r;
  const { scraperId, installedSha } = await repoIdFor(db, slug);
  const target = r.branch ? { ref: r.branch, install: !installedSha || installedSha === ourHead } : null;
  const merged = new Map(mergedSoFar.map(e => [e.path, { mode: e.mode, sha: e.sha }]));
  // Need the per-side modes for resolved paths — recompute the side maps.
  const { objects } = await loadRepoWithBundle(db, scraperId, bundle);
  const ourTree = parseCommit((await readObject(objects, ourHead)).payload).tree;
  const theirTree = parseCommit((await readObject(objects, theirHead)).payload).tree;
  const ourMap = ourTree ? await treeToPathMap(objects, ourTree) : new Map();
  const theirMap = theirTree ? await treeToPathMap(objects, theirTree) : new Map();

  for (const c of conflicts) {
    const res = resolutions?.[c.path];
    if (res == null) throw new Error(`unresolved conflict: ${c.path}`);
    if (res === 'ours') { const o = ourMap.get(c.path); if (o) merged.set(c.path, o); else merged.delete(c.path); }
    else if (res === 'theirs') { const t = theirMap.get(c.path); if (t) merged.set(c.path, t); else merged.delete(c.path); }
    else if (res && typeof res === 'object' && typeof res.blobHex === 'string') {
      // custom content → write a new blob, default mode 100644 (or keep ours' mode)
      const sha = await writeObject(db, scraperId, 'blob', hexToBytes(res.blobHex));
      merged.set(c.path, { mode: (ourMap.get(c.path)?.mode || '100644'), sha });
    } else throw new Error(`bad resolution for ${c.path}`);
  }
  const head = await commitMerge(db, scraperId, slug, merged, [ourHead, theirHead],
    message || `Merge peer ${theirHead.slice(0, 8)} into ${slug} (resolved ${conflicts.length})`, when,
    target ? (sha) => advanceBranch(db, scraperId, slug, target, sha) : undefined);
  return { status: 'merged', relation: 'diverged', head, base, resolved: conflicts.length, installed: target ? target.install : true };
}

// Write the merged tree + 2-parent commit, advance HEAD/installed_sha. Shared by clean
// auto-merge and conflict-resolved finalize.
async function commitMerge(db, scraperId, slug, mergedPathMap, parents, message, when, advance = (sha) => advanceHead(db, scraperId, slug, sha)) {
  const tree = await buildTreeFromPaths(db, scraperId, mergedPathMap);
  const head = await writeCommit(db, scraperId, { tree, parents, message, when });
  await advance(head);
  return head;
}

// Move one named branch of the store to `sha`; installed_sha follows only when target.install (it was at the branch tip).
async function advanceBranch(db, scraperId, slug, target, sha) {
  await db.query(
    `INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ($1, $2, $3)
     ON CONFLICT (scraper_id, ref) DO UPDATE SET sha = excluded.sha`,
    [scraperId, target.ref, sha]
  );
  if (target.install) await db.query(`UPDATE scraper SET installed_sha = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [sha, slug]);
}

// Point the repo's HEAD branch + the registry installed_sha at `sha`. Resolves the
// symbolic HEAD to its branch ref (default refs/heads/master) and updates that.
async function advanceHead(db, scraperId, slug, sha) {
  const refRows = await db.query(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id = $1`, [scraperId]);
  const refs = new Map(refRows.rows.map(r => [r.ref, r.sha]));
  let branch = 'refs/heads/master';
  const head = refs.get('HEAD');
  if (head && head.startsWith('ref:')) branch = head.slice(4).trim();
  else if (head && !/^[0-9a-f]{40,64}$/.test(head)) branch = 'refs/heads/master';
  await db.query(
    `INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ($1, $2, $3)
     ON CONFLICT (scraper_id, ref) DO UPDATE SET sha = excluded.sha`,
    [scraperId, branch, sha]
  );
  // Ensure a symbolic HEAD points at the branch (so resolveHead works post-merge).
  if (!head || !head.startsWith('ref:')) {
    await db.query(
      `INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ($1, 'HEAD', $2)
       ON CONFLICT (scraper_id, ref) DO UPDATE SET sha = excluded.sha`,
      [scraperId, `ref: ${branch}`]
    );
  }
  await db.query(`UPDATE scraper SET installed_sha = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [sha, slug]);
}

// ---- Genealogy: the git-seed equivalent of the data-seed "ids → analyze" phase ----
// A graph is the cheap DAG SKELETON of a repo's commits (sha + parents + subject +
// time), NOT the objects. Two peers exchange graphs to ANALYZE their relationship
// (ahead/behind/diverged, common base) before committing to a full bundle transfer —
// exactly as data seeds exchange id manifests before downloading rows.

// Parse just the metadata we need for the genealogy view from a commit payload.
function parseCommitMeta(payload) {
  const text = bytesToStr(payload);
  const parents = [...text.matchAll(/^parent ([0-9a-f]{40,64})$/gm)].map(m => m[1]);
  // author line: "author Name <email> <unixts> <tz>"
  const am = text.match(/^author .*?<[^>]*> (\d+) [-+]\d{4}$/m);
  const time = am ? Number(am[1]) : null;
  // subject = first line of the message (after the blank line separating headers/body)
  const blank = text.indexOf('\n\n');
  const subject = blank >= 0 ? (text.slice(blank + 2).split('\n')[0] || '').slice(0, 100) : '';
  return { parents, time, subject };
}

/**
 * Export a repo's commit-DAG skeleton (all reachable commits from every ref) for
 * genealogy analysis. Tiny vs a full bundle — just commit metadata, no trees/blobs.
 * Returns { scraperId, head, refs:[{ref,sha}], commits:[{sha,parents,subject,time}] }.
 */
export async function exportGraph(db, slug, { publicOnly = false } = {}) {
  if (publicOnly) {
    // The public line only (see publicExportSet): the head's own history, no other refs.
    const pub = await publicExportSet(db, slug);
    const { objects } = await loadRepo(db, pub.summary.scraperId);
    const commits = [];
    for (const sha of pub.commits) {
      const m = parseCommitMeta((await readObject(objects, sha)).payload);
      commits.push({ sha, parents: m.parents, subject: m.subject, time: m.time });
    }
    return { scraperId: pub.summary.scraperId, head: pub.summary.head, refs: pub.refs, commits };
  }
  const { scraperId, installedSha } = await repoIdFor(db, slug);
  const { objects, refs } = await loadRepo(db, scraperId);
  const head = resolveHead(refs, installedSha);
  // Walk every ref's history so the graph covers branches, not just HEAD.
  const tips = new Set([...refs.values()].filter(s => /^[0-9a-f]{40,64}$/.test(s)));
  if (head) tips.add(head);
  const commits = [];
  const seen = new Set();
  const stack = [...tips];
  while (stack.length) {
    const sha = stack.pop();
    if (seen.has(sha)) continue;
    seen.add(sha);
    try {
      const c = await readObject(objects, sha);
      if (c.type !== 'commit') continue;
      const m = parseCommitMeta(c.payload);
      commits.push({ sha, parents: m.parents, subject: m.subject, time: m.time });
      stack.push(...m.parents);
    } catch { /* missing object — skip (graph may be partial) */ }
  }
  return {
    scraperId,
    head,
    refs: [...refs.entries()].map(([ref, sha]) => ({ ref, sha })),
    commits,
  };
}

/**
 * Analyze the relationship between a local repo and a remote graph (from a peer).
 * Pure DAG analysis over the union of both commit sets — works even if we lack the
 * remote's objects (that's the point: analyze before transfer). Returns:
 *   { relation: 'same'|'ahead'|'behind'|'diverged'|'unrelated',
 *     base, ours:[sha…], theirs:[sha…], ahead, behind,
 *     commits:{ sha: {subject,time,side} }, ourHead, theirHead }
 * where ours = commits we have that they don't (reachable from ourHead, not theirHead),
 * theirs = vice-versa. 'ahead' = we have everything they do plus more; 'behind' = they
 * have everything we do plus more (a fast-forwardable clone/merge).
 */
export async function analyzeGenealogy(db, slug, remoteGraph) {
  const localGraph = await exportGraph(db, slug);
  // Build a combined parent map from both sides (a commit's parents are the same
  // wherever it appears; union lets us walk ancestry across the seam).
  const parentMap = new Map();   // sha → [parentSha…]
  const meta = new Map();        // sha → { subject, time, local, remote }
  const ingest = (g, sideKey) => {
    for (const c of (g.commits || [])) {
      if (!parentMap.has(c.sha)) parentMap.set(c.sha, c.parents || []);
      const m = meta.get(c.sha) || { subject: c.subject || '', time: c.time ?? null, local: false, remote: false };
      m[sideKey] = true;
      if (!m.subject && c.subject) m.subject = c.subject;
      if (m.time == null && c.time != null) m.time = c.time;
      meta.set(c.sha, m);
    }
  };
  ingest(localGraph, 'local');
  ingest(remoteGraph, 'remote');

  const ourHead = localGraph.head;
  const theirHead = remoteGraph.head;
  const ancestorsOf = (start) => {
    const seen = new Set(), stack = start ? [start] : [];
    while (stack.length) {
      const sha = stack.pop();
      if (seen.has(sha)) continue;
      seen.add(sha);
      for (const p of (parentMap.get(sha) || [])) stack.push(p);
    }
    return seen;
  };
  const ancOurs = ancestorsOf(ourHead);     // includes ourHead
  const ancTheirs = ancestorsOf(theirHead); // includes theirHead

  // ours = reachable from ourHead but NOT from theirHead (and vice-versa).
  const ours = [...ancOurs].filter(s => !ancTheirs.has(s));
  const theirs = [...ancTheirs].filter(s => !ancOurs.has(s));

  let relation, base = null;
  if (!ourHead || !theirHead) relation = 'unrelated';
  else if (ourHead === theirHead) { relation = 'same'; base = ourHead; }
  else if (ancTheirs.has(ourHead)) { relation = 'behind'; base = ourHead; }   // our head ∈ their history → they're ahead
  else if (ancOurs.has(theirHead)) { relation = 'ahead'; base = theirHead; }  // their head ∈ our history → we're ahead
  else {
    // diverged: merge-base = a common ancestor not shadowed by another common ancestor.
    const common = [...ancOurs].filter(s => ancTheirs.has(s));
    base = pickMergeBase(common, parentMap) || (common.length ? common[0] : null);
    relation = common.length ? 'diverged' : 'unrelated';
  }

  // Order ours/theirs newest-first by commit time for display.
  const byTime = (a, b) => (meta.get(b)?.time || 0) - (meta.get(a)?.time || 0);
  ours.sort(byTime); theirs.sort(byTime);

  const commits = {};
  for (const [sha, m] of meta) commits[sha] = { subject: m.subject, time: m.time, local: m.local, remote: m.remote };

  return {
    relation, base,
    ours, theirs, ahead: ours.length, behind: theirs.length,
    ourHead, theirHead,
    scraperId: localGraph.scraperId,
    parents: Object.fromEntries(parentMap),
    commits,
  };
}

// Best merge-base among common ancestors: the one that is NOT an ancestor of any other
// common ancestor (i.e. the most recent shared commit).
function pickMergeBase(common, parentMap) {
  const set = new Set(common);
  const ancestorsWithin = (start) => {
    const seen = new Set(), stack = [...(parentMap.get(start) || [])];
    while (stack.length) { const s = stack.pop(); if (seen.has(s)) continue; seen.add(s); for (const p of (parentMap.get(s) || [])) stack.push(p); }
    return seen;
  };
  const shadowed = new Set();
  for (const c of common) for (const a of ancestorsWithin(c)) if (set.has(a)) shadowed.add(a);
  const tips = common.filter(c => !shadowed.has(c));
  return tips[0] || null;
}

/**
 * Clone a received bundle into a NEW local install under `asSlug`.
 *  - default (fork=false): KEEP ORIGIN IDENTITY — scraper_id stays the origin's
 *    canonical id, objects shared in that namespace (same repo, new local name/prefix).
 *  - fork=true: NEW IDENTITY — mint scraper_id = asSlug, copy the objects under the new
 *    namespace so the fork is an independent repo that can diverge freely.
 * Refuses if asSlug already exists. Imported DISABLED (consent to enable is separate).
 */
export async function cloneScraper(db, bundle, asSlug, { fork = false, tablePrefix = null, sourceKind = 'peer', sourceRef = null } = {}) {
  const IDENT = /^[A-Za-z0-9_-]+$/;
  if (!IDENT.test(asSlug)) throw new Error(`clone: unsafe slug '${asSlug}'`);
  const exists = await db.query(`SELECT id FROM scraper WHERE id = $1`, [asSlug]);
  if (exists.rows.length) throw new Error(`clone: slug '${asSlug}' already exists`);

  const prefix = tablePrefix || `${asSlug}_`;
  if (!/^[A-Za-z0-9_]+_$/.test(prefix)) throw new Error(`clone: unsafe tablePrefix '${prefix}'`);

  // Target object namespace: fork → new id (independent repo); default → origin id
  // (same repo, shared objects, just a new local name/prefix).
  const targetScraperId = fork ? asSlug : bundle.scraperId;
  const head = peerMasterOf(bundle) || bundle.head || null;   // the peer's master, not its dev (#20/5 part 3)
  const { objImported, totalObjects } = await importObjectsAndRefs(db, targetScraperId, bundle.objects, peerAppRefs(bundle));
  await db.query(
    `INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha, enabled, source_kind, source_ref)
     VALUES ($1, $2, $3, $4, 0, $5, $6)`,
    [asSlug, targetScraperId, prefix, head, sourceKind, sourceRef]
  );
  return { scraperId: targetScraperId, slug: asSlug, head, objImported, totalObjects, mode: fork ? 'fork' : 'install', newlyRegistered: true };
}

// ---- inflate: DecompressionStream('deflate') handles zlib-wrapped git loose objects.
async function inflate(zbytes) {
  const ds = new Blob([zbytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(ds).arrayBuffer());
}

// ---- byte helpers ----
const _enc = new TextEncoder(), _dec = new TextDecoder();
function bytesToStr(b) { return _dec.decode(b); }
function hexToBytes(hex) {
  const n = hex.length >> 1, out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function bytesToHex(b) { let s = ''; for (const x of b) s += x.toString(16).padStart(2, '0'); return s; }
function concatBytes(...arrs) {
  let n = 0; for (const a of arrs) n += a.length;
  const out = new Uint8Array(n); let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

// ---- git object WRITE side (for merge: we must create trees + commits) ----
// Loose object = zlib-deflate( "<type> <len>\0" + payload ); sha = SHA-1 of the
// uncompressed "<type> <len>\0"+payload (git's object id).

async function deflate(bytes) {
  const cs = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(cs).arrayBuffer());
}

// git object id = SHA-1 over the framed payload. (SHA-1 is git's object hash; not used
// for security here — just content addressing, matching every other git tool.)
async function hashObject(type, payload) {
  const framed = concatBytes(_enc.encode(`${type} ${payload.length}\0`), payload);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', framed));
  return { sha: bytesToHex(digest), framed };
}

// Compute sha, deflate, upsert into scraper_git_object under scraperId. Idempotent
// (ON CONFLICT DO NOTHING — same content → same sha). Returns the sha.
async function writeObject(db, scraperId, type, payload) {
  const { sha, framed } = await hashObject(type, payload);
  const z = await deflate(framed);
  await db.query(
    `INSERT INTO scraper_git_object (scraper_id, sha, type, content)
     VALUES ($1, $2, $3, x'${bytesToHex(z)}')
     ON CONFLICT (scraper_id, sha) DO NOTHING`,
    [scraperId, sha, type]
  );
  return sha;
}

// Build a tree object from entries [{ mode, name, sha(hex) }]. Git sorts entries by
// name, but treats a tree (dir) entry's name as if it had a trailing '/' — replicate
// that exact ordering so the tree sha matches what native git would produce.
async function writeTree(db, scraperId, entries) {
  const sortKey = (e) => e.name + ((e.mode === '40000' || e.mode === '040000') ? '/' : '');
  const sorted = [...entries].sort((a, b) => sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0);
  const parts = [];
  for (const e of sorted) {
    // git stores mode WITHOUT a leading zero (e.g. "40000", not "040000").
    const mode = e.mode.replace(/^0+/, '') || '0';
    parts.push(_enc.encode(`${mode} ${e.name}\0`), hexToBytes(e.sha));
  }
  return writeObject(db, scraperId, 'tree', concatBytes(...parts));
}

// Build a commit object. author/committer default to a synthetic merge identity with
// a caller-supplied timestamp (we can't read the clock in the worker mid-merge — pass
// `when` epoch seconds in; the merge caller stamps it).
async function writeCommit(db, scraperId, { tree, parents = [], message, author = 'yad2-engine <merge@local>', when = 0, tz = '+0000' }) {
  const lines = [`tree ${tree}`];
  for (const p of parents) lines.push(`parent ${p}`);
  const ident = `${author} ${when} ${tz}`;
  lines.push(`author ${ident}`, `committer ${ident}`, '', message.endsWith('\n') ? message : message + '\n');
  return writeObject(db, scraperId, 'commit', _enc.encode(lines.join('\n')));
}

// Read a blob's bytes by sha from a loaded objects map.
async function readBlob(objects, sha) {
  const { type, payload } = await readObject(objects, sha);
  if (type !== 'blob') throw new Error(`${sha} is ${type}, expected blob`);
  return payload;
}

// Internals shared with update-candidates.js (consent model, #185 plan 13.2).
export { parseCommit, parseTree, parseCommitMeta, inflate, bytesToStr };
