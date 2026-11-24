// UPDATE CANDIDATES FROM UNTRUSTED SOURCES (#185 plan section 13.2, 2026-11-13).
// An untrusted peer's update is stored download-only as refs/remotes/untrusted-<label>/<branch> (p2p-node
// maybeFetchUntrustedUpdate). This module computes what the consent card shows, from the TREE DIFF
// installed_sha -> candidate head. The diff decides, whatever the history; history is shown, never trusted.
// Objects are read from the DB one at a time (no whole-store load: the engine store is ~200 MB).
import { parseCommit, parseTree, parseCommitMeta, inflate, bytesToStr } from './scraper-git.js';
import { verifyCommitSignature, parseAllowedSigners } from '../shared/sshsig.js';
// The DEFAULT TRUSTED SIGNERS shipped with this build (the maintainer 11-13, 13.6 d): signers/allowed_signers at build time.
import allowedSignersText from '../../signers/allowed_signers?raw';
const ALLOWED = parseAllowedSigners(allowedSignersText);

const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const MAX_COMMITS = 200;          // commits listed per card
const MAX_TEXT_BYTES = 1 << 20;   // files larger than this are counted, not scanned

function objReader(db, scraperId) {
  const cache = new Map();
  return async (sha) => {
    if (cache.has(sha)) return cache.get(sha);
    const r = await db.query(`SELECT hex(content) AS hex FROM scraper_git_object WHERE scraper_id = $1 AND sha = $2`, [scraperId, sha]);
    const hex = r.rows?.[0]?.hex;
    if (!hex) { cache.set(sha, null); return null; }
    const z = new Uint8Array(hex.length / 2);
    for (let i = 0; i < z.length; i++) z[i] = parseInt(hex.substr(i * 2, 2), 16);
    const raw = await inflate(z);
    const nul = raw.indexOf(0);
    const header = bytesToStr(raw.subarray(0, nul));
    const o = { type: header.slice(0, header.indexOf(' ')), payload: raw.subarray(nul + 1) };
    if (o.type !== 'blob') cache.set(sha, o);   // trees/commits are small and re-read; blobs are not cached
    return o;
  };
}

async function pathMap(read, treeSha, prefix = '', out = new Map()) {
  const t = await read(treeSha);
  if (!t || t.type !== 'tree') return out;
  for (const e of parseTree(t.payload)) {
    const path = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.mode === '40000' || e.mode === '040000') await pathMap(read, e.sha, path, out);
    else if (e.mode !== '160000') out.set(path, { mode: e.mode, sha: e.sha });
  }
  return out;
}

// Plain git parents on purpose, NOT p2p_code_graft (scraper-git.js loadGrafts): this view judges UNTRUSTED updates, where
// ancestry is shown and never trusted, and the grafts exist only on our dev instances (public installs have none).
async function ancestors(read, start, limit = 20000) {
  const seen = new Set(), stack = start ? [start] : [];
  while (stack.length && seen.size < limit) {
    const sha = stack.pop();
    if (seen.has(sha)) continue;
    seen.add(sha);
    const c = await read(sha);
    if (c?.type === 'commit') stack.push(...parseCommit(c.payload).parents);
  }
  return seen;
}

const isText = (b) => { const n = Math.min(b.length, 8000); for (let i = 0; i < n; i++) if (b[i] === 0) return false; return true; };
const lines = (s) => (s.length ? s.split('\n') : []);
function lineDelta(oldS, newS) {   // multiset diff: cheap +/- counts, no alignment
  const m = new Map();
  for (const l of lines(oldS)) m.set(l, (m.get(l) || 0) + 1);
  let plus = 0;
  for (const l of lines(newS)) { const c = m.get(l) || 0; if (c > 0) m.set(l, c - 1); else plus++; }
  let minus = 0; for (const c of m.values()) minus += c;
  return { plus, minus };
}
function addedLines(oldS, newS) {
  const m = new Map(); for (const l of lines(oldS || '')) m.set(l, (m.get(l) || 0) + 1);
  const out = []; for (const l of lines(newS)) { const c = m.get(l) || 0; if (c > 0) m.set(l, c - 1); else out.push(l); }
  return out;
}
const hostsIn = (ls) => { const h = new Set(); for (const l of ls) for (const m of l.matchAll(/https?:\/\/([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) h.add(m[1].toLowerCase()); return h; };

function manifestFlags(oldJ, newJ) {
  const flags = [];
  let o = {}, n = {};
  try { o = oldJ ? JSON.parse(oldJ) : {}; } catch {}
  try { n = newJ ? JSON.parse(newJ) : {}; } catch { flags.push('manifest.json does not parse'); return flags; }
  const strs = (v) => new Set(JSON.stringify(v ?? null).match(/"[^"]*"/g) || []);
  const added = (k, label) => { const a = strs(o[k]); const b = [...strs(n[k])].filter((x) => !a.has(x)); if (b.length) flags.push(`${label}: ${b.slice(0, 8).join(', ')}`); };
  added('match', 'new sites it reads (match)'); added('matches', 'new sites it reads (matches)');
  added('capture', 'new capture rules'); added('permissions', 'new permissions'); added('host_permissions', 'new host permissions');
  if (JSON.stringify(n).includes('"MAIN"') && !JSON.stringify(o).includes('"MAIN"')) flags.push('runs a script in the page MAIN world');
  return flags;
}

/** The consent card for one candidate ref of a repo. */
export async function updateCandidate(db, slug, ref) {
  const reg = (await db.query(`SELECT scraper_id, installed_sha FROM scraper WHERE id = $1`, [slug])).rows?.[0];
  if (!reg) throw new Error(`scraper '${slug}' not in registry`);
  const scraperId = reg.scraper_id || slug, base = reg.installed_sha;
  const head = (await db.query(`SELECT sha FROM scraper_git_ref WHERE scraper_id = $1 AND ref = $2`, [scraperId, ref])).rows?.[0]?.sha;
  if (!head || !SHA.test(head)) throw new Error(`no candidate at ${ref}`);
  const read = objReader(db, scraperId);
  const baseAnc = await ancestors(read, base);
  // Commits the candidate brings (reachable from head, not from base), newest first, bounded.
  const commits = []; const seen = new Set(); const stack = [head]; let truncated = false;
  while (stack.length) {
    const sha = stack.shift();
    if (seen.has(sha) || baseAnc.has(sha)) continue;
    seen.add(sha);
    if (commits.length >= MAX_COMMITS) { truncated = true; break; }
    const c = await read(sha);
    if (!c || c.type !== 'commit') { commits.push({ sha, missing: true }); continue; }
    const text = bytesToStr(c.payload);
    const meta = parseCommitMeta(c.payload);
    const author = (text.match(/^author (.*?) <[^>]*>/m) || [])[1] || '';
    const v = await verifyCommitSignature(text, ALLOWED);
    const signed = v.status === 'trusted' ? `signed by ${v.signer} (trusted)` : v.status === 'unknown-key' ? `signed, unknown key ${v.fingerprint}`
      : v.status === 'bad' ? `BAD signature (${v.note || 'invalid'})` : 'unsigned';
    commits.push({ sha, author, time: meta.time, subject: meta.subject, signed, sigStatus: v.status, signer: v.signer || null });
    stack.push(...meta.parents);
  }
  // How the candidate relates to what is installed (shown, never trusted): a continuation of it, an OLDER state
  // (a rollback), a diverged line with a common ancestor, or an unrelated history.
  const headAnc = await ancestors(read, head);
  let relation = 'unrelated';
  if (headAnc.has(base)) relation = 'continuation';
  else if (baseAnc.has(head)) relation = 'older';
  else { for (const x of headAnc) if (baseAnc.has(x)) { relation = 'diverged'; break; } }
  const related = relation === 'continuation';
  // Tree diff base -> head.
  const treeOf = async (c) => { const o = c ? await read(c) : null; return o?.type === 'commit' ? parseCommit(o.payload).tree : null; };
  const [bt, ht] = [await treeOf(base), await treeOf(head)];
  const bm = bt ? await pathMap(read, bt) : new Map(), hm = ht ? await pathMap(read, ht) : new Map();
  const files = []; let plus = 0, minus = 0; const newHosts = new Set(); const flags = [];
  const textOf = async (sha) => { const b = await read(sha); return b && b.payload.length <= MAX_TEXT_BYTES && isText(b.payload) ? bytesToStr(b.payload) : null; };
  for (const p of new Set([...bm.keys(), ...hm.keys()])) {
    const a = bm.get(p), b = hm.get(p);
    if (a && b && a.sha === b.sha && a.mode === b.mode) continue;
    const status = !a ? 'added' : !b ? 'removed' : 'modified';
    const oldS = a ? await textOf(a.sha) : '', newS = b ? await textOf(b.sha) : '';
    let fp = null, fm = null;
    if (oldS !== null && newS !== null) {
      const d = lineDelta(oldS, newS); fp = d.plus; fm = d.minus; plus += fp; minus += fm;
      // A host the file already named before is not new (a rebuilt bundle re-adds every line it touches).
      if (b) { const had = hostsIn(lines(oldS || '')); for (const h of hostsIn(addedLines(oldS, newS))) if (!had.has(h)) newHosts.add(h); }
    }
    files.push({ path: p, status, plus: fp, minus: fm, binary: oldS === null || newS === null });
    if (p === 'manifest.json' && newS !== null) flags.push(...manifestFlags(oldS, newS));
    if (/(^|\/)migrations\/.*\.up\.sql$/.test(p) && b && newS) {
      const d = /@destructive:\s*yes/i.test(newS), h = /@heavy:\s*yes/i.test(newS);
      flags.push(`schema migration ${p.split('/').pop()}${d ? ' (DESTRUCTIVE)' : ''}${h ? ' (HEAVY)' : ''}`);
    }
    if (/^src\/background\//.test(p)) flags.push(`engine background (service worker) code: ${p}`);
    if (/^src\/offscreen\/(p2p-node|sync-push)\.js$/.test(p)) flags.push(`engine P2P / outbound push code: ${p}`);
    if (/^(src\/offscreen\/)?(content|userscript)/i.test(p) || /(^|\/)content\/index\.js$/.test(p)) flags.push(`in-page collector code: ${p}`);
  }
  return {
    slug, scraperId, ref, base, head, relation, related, unrelatedHistory: relation === 'unrelated',
    commits, commitsTruncated: truncated,
    // e2 (the maintainer 11-13): every commit the update brings is signed by a default trusted signer, and it continues what is
    // installed. Only then may it apply by itself; anything else waits for the user.
    allTrustedSigned: commits.length > 0 && !truncated && commits.every((c) => c.sigStatus === 'trusted'),
    filesChanged: files.length, plus, minus, files: files.slice(0, 500),
    newHosts: [...newHosts].sort(), flags: [...new Set(flags)],
  };
}

/** Every pending candidate: refs/remotes/untrusted-* whose head is not what is installed and not purged. */
export async function listUpdateCandidates(db) {
  const r = await db.query(
    `SELECT s.id AS slug, g.ref, g.sha,
            EXISTS (SELECT 1 FROM _meta m WHERE m.key = 'update_kept:' || s.id || ':' || g.sha) AS kept
       FROM scraper_git_ref g JOIN scraper s ON s.scraper_id = g.scraper_id
      WHERE g.ref LIKE 'refs/remotes/untrusted-%' AND g.sha IS NOT s.installed_sha
        AND NOT EXISTS (SELECT 1 FROM _meta m WHERE m.key = 'update_ignore:' || s.id || ':' || g.sha)`);
  return r.rows || [];
}

// The user's choices on a card (13.4). Apply goes through the existing scraper:merge (the caller does that: it needs
// the merge + re-instantiate path), Keep and Purge are recorded here. Purge drops the tracking ref and records the
// head sha (and its tree) as ignored, so the same update is never fetched or shown again. Objects it brought stay in
// the store for now (unreferenced; a later store GC can drop them).
export async function keepCandidate(db, slug, sha) {
  if (!SHA.test(String(sha))) throw new Error('bad sha');
  await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
                 [`update_kept:${slug}:${sha}`, new Date().toISOString()]);
  return { ok: true };
}
export async function purgeCandidate(db, slug, ref) {
  const reg = (await db.query(`SELECT scraper_id FROM scraper WHERE id = $1`, [slug])).rows?.[0];
  if (!reg) throw new Error(`scraper '${slug}' not in registry`);
  if (!String(ref).startsWith('refs/remotes/untrusted-')) throw new Error('only untrusted candidates can be purged here');
  const sha = (await db.query(`SELECT sha FROM scraper_git_ref WHERE scraper_id = $1 AND ref = $2`, [reg.scraper_id, ref])).rows?.[0]?.sha;
  if (!sha) return { ok: true, purged: false };
  const read = objReader(db, reg.scraper_id);
  const c = await read(sha);
  const tree = c?.type === 'commit' ? parseCommit(c.payload).tree : null;
  await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
                 [`update_ignore:${slug}:${sha}`, JSON.stringify({ at: new Date().toISOString(), tree })]);
  await db.query(`DELETE FROM scraper_git_ref WHERE scraper_id = $1 AND ref = $2`, [reg.scraper_id, ref]);
  return { ok: true, purged: true, sha, tree };
}
/** Is this head (or its tree) one the user purged? Checked before an untrusted update is fetched again. */
export async function isIgnoredUpdate(db, slug, sha) {
  const r = await db.query(`SELECT 1 FROM _meta WHERE key = $1`, [`update_ignore:${slug}:${sha}`]);
  return !!r.rows?.length;
}
