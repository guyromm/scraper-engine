// Validate isomorphic-git against the SQLite git-object backend (plan §8.7 risk).
// Proves iso-git can reconstruct + read a repo whose loose objects live in
// scraper_git_object rows — the SAME encoding the in-extension engine will use.
//
// We give iso-git a READ-ONLY virtual fs whose .git/* reads resolve from the DB
// (objects via scraper_git_object, refs via scraper_git_ref), then run real ops:
// resolveRef(HEAD) → readCommit → readTree → readBlob(a file) → log → findMergeBase.
//
// Usage: node tools/validate-isogit-sqlite.mjs [slug]   (default slug: yad2)
import git from 'isomorphic-git';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SCRIPT_DIR, '..');
const PSQL = join(SCRIPT_DIR, 'db.mjs');
const SLUG = process.argv[2] || 'yad2';

function sqlRows(query) {
  const out = execFileSync('node', [PSQL, '--json', query], { encoding: 'utf8', cwd: ROOT, maxBuffer: 512 * 1024 * 1024 });
  return JSON.parse(out);
}
const q = (s) => String(s).replace(/'/g, "''");

// repo identity
const sid = (sqlRows(`SELECT scraper_id FROM scraper WHERE id='${q(SLUG)}'`)[0]?.scraper_id) || SLUG;

// Preload the repo's objects + refs into memory (small repo). objects: sha → Buffer.
const objects = new Map();
for (const r of sqlRows(`SELECT sha, hex(content) AS hex FROM scraper_git_object WHERE scraper_id='${q(sid)}'`)) {
  objects.set(r.sha, Buffer.from(r.hex, 'hex'));
}
const refs = new Map();
for (const r of sqlRows(`SELECT ref, sha FROM scraper_git_ref WHERE scraper_id='${q(sid)}'`)) refs.set(r.ref, r.sha);
console.log(`[validate] repo '${sid}': ${objects.size} objects, ${refs.size} refs loaded from SQLite`);

// ---- A minimal read-only fs backed by the DB, in the shape iso-git expects ----
// iso-git only needs: readFile, writeFile, unlink, readdir, mkdir, rmdir, stat, lstat.
// We serve .git/objects/<ab>/<rest> from `objects`, refs + HEAD + a stub config; writes
// go to an in-memory overlay (iso-git may write packed-refs/index — we tolerate it).
const overlay = new Map();   // path → Buffer (in-memory writes)
const ENOENT = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });

// Normalize any path to repo-relative-under-.git: strip everything up to & incl '.git/'.
function gitPath(p) {
  const i = p.indexOf('.git/');
  if (i >= 0) return p.slice(i + 5);
  return p.replace(/^\/+/, '');
}

const fs = {
  promises: {
    async readFile(path, opts) {
      const enc = typeof opts === 'string' ? opts : opts?.encoding;
      if (overlay.has(path)) { const b = overlay.get(path); return enc ? b.toString(enc) : b; }
      const rel = gitPath(path);
      // objects/<ab>/<rest>
      let m = rel.match(/^objects\/([0-9a-f]{2})\/([0-9a-f]{38,62})$/);
      if (m) { const sha = m[1] + m[2]; const b = objects.get(sha); if (!b) throw ENOENT(path); return b; }
      if (rel === 'HEAD') { const h = refs.get('HEAD') || 'ref: refs/heads/main'; const s = (h.startsWith('ref:') ? h : 'ref: ' + h) + '\n'; return enc ? s : Buffer.from(s); }
      if (rel.startsWith('refs/')) { const s = refs.get(rel); if (!s) throw ENOENT(path); const out = s + '\n'; return enc ? out : Buffer.from(out); }
      if (rel === 'config') { const s = '[core]\n\trepositoryformatversion = 0\n'; return enc ? s : Buffer.from(s); }
      if (rel === 'packed-refs') throw ENOENT(path);   // we use loose refs only
      throw ENOENT(path);
    },
    async writeFile(path, data) { overlay.set(path, Buffer.isBuffer(data) ? data : Buffer.from(data)); },
    async unlink(path) { overlay.delete(path); },
    async readdir(path) {
      const rel = gitPath(path).replace(/\/$/, '');
      if (rel === 'refs') return ['heads', 'tags'];
      if (rel === 'refs/heads') return [...refs.keys()].filter(r => r.startsWith('refs/heads/')).map(r => r.slice('refs/heads/'.length));
      if (rel === 'refs/tags') return [...refs.keys()].filter(r => r.startsWith('refs/tags/')).map(r => r.slice('refs/tags/'.length));
      if (rel === 'objects') return [...new Set([...objects.keys()].map(s => s.slice(0, 2)))];
      const m = rel.match(/^objects\/([0-9a-f]{2})$/);
      if (m) return [...objects.keys()].filter(s => s.startsWith(m[1])).map(s => s.slice(2));
      return [];
    },
    async mkdir() {}, async rmdir() {},
    async readlink(path) { throw ENOENT(path); },     // no symlinks in our trees
    async symlink() {},
    async stat(path) { return this.lstat(path); },
    async lstat(path) {
      const rel = gitPath(path);
      const isObj = /^objects\/[0-9a-f]{2}\/[0-9a-f]{38,62}$/.test(rel);
      const exists = isObj ? objects.has(rel.slice(8, 10) + rel.slice(11)) : (rel === 'HEAD' || rel === 'config' || refs.has(rel) || overlay.has(path) || rel === 'objects' || rel.startsWith('refs'));
      if (!exists && !overlay.has(path)) throw ENOENT(path);
      const isDir = rel === 'objects' || rel === 'refs' || rel === 'refs/heads' || rel === 'refs/tags' || /^objects\/[0-9a-f]{2}$/.test(rel);
      return { isFile: () => !isDir, isDirectory: () => isDir, isSymbolicLink: () => false, size: 0, mtimeMs: 0, ctimeMs: 0, mode: isDir ? 0o40000 : 0o100644, uid: 0, gid: 0, dev: 0, ino: 0 };
    },
  },
};

const dir = '/repo';        // virtual; gitdir = /repo/.git but our fs ignores the prefix
const gitdir = '/repo/.git';

async function main() {
  // 1. resolve HEAD → commit sha
  const head = await git.resolveRef({ fs, dir, gitdir, ref: 'HEAD' });
  console.log(`✓ resolveRef(HEAD) = ${head.slice(0, 12)}`);

  // 2. read the commit + its tree
  const { commit } = await git.readCommit({ fs, dir, gitdir, oid: head });
  console.log(`✓ readCommit: "${commit.message.trim()}" tree=${commit.tree.slice(0, 12)}`);

  // 3. list files at HEAD (proves tree+blob walking over DB objects)
  const files = await git.listFiles({ fs, dir, gitdir, ref: 'HEAD' });
  console.log(`✓ listFiles(HEAD): ${files.length} files; e.g. ${files.slice(0, 4).join(', ')}`);

  // 4. read an actual package file's content via iso-git (tree → blob)
  const target = files.find(f => f.endsWith('content/index.js')) || files[0];
  const { blob } = await git.readBlob({ fs, dir, gitdir, oid: head, filepath: target });
  console.log(`✓ readBlob(${target}): ${blob.length} bytes (head: ${Buffer.from(blob.slice(0, 40)).toString('utf8').replace(/\n/g, ' ')}…)`);

  // 5. log (walk the commit DAG)
  const commits = await git.log({ fs, dir, gitdir, ref: 'HEAD' });
  console.log(`✓ log: ${commits.length} commit(s)`);

  // 6. findMergeBase (the upgrade-relationship primitive) — base of HEAD vs itself = HEAD
  const base = await git.findMergeBase({ fs, dir, gitdir, oids: [head, head] });
  console.log(`✓ findMergeBase(HEAD,HEAD) = ${(base[0]||'').slice(0,12)} (== HEAD: ${base[0] === head})`);

  console.log('\n✅ isomorphic-git reads the SQLite loose-object store + does tree/blob/log/merge-base.');
}
main().catch(e => { console.error('✗ FAILED:', e.message, '\n', e.stack); process.exit(1); });
