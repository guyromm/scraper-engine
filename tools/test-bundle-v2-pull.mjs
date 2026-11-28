// Auto-pull asks a v2 bundle (only the objects we lack) and merges it (2026-11-17), against real SQLite (node:sqlite)
// and real git objects. The P2P leg is simulated with the same helpers the offscreen calls through the worker:
// objectIndex (our have-list) -> exportBundlePlan + exportObjects (peer) -> importObjectsPart (non-final parts) ->
// mergeScraper (final part: head + refs + its objects). Usage: node tools/test-bundle-v2-pull.mjs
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
const { objectIndex, exportBundlePlan, exportObjects, importObjectsPart, mergeScraper, headContains } = await import('../src/db/scraper-git.js');

let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const SCHEMA = ['scraper', 'scraper_git_object', 'scraper_git_ref'].map((t) => readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8')).join('\n');
const mkdb = () => {
  const d = new DatabaseSync(':memory:'); d.exec(SCHEMA);
  return { d, query: async (sql, params = []) => {
    const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1'));
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: st.all(...params) };
    const r = st.run(...params); return { rows: [], affectedRows: r.changes };
  } };
};

// ---- a real repo: M1 (many files) -> M2 (one changed file) on master ----
const dir = mkdtempSync(join(tmpdir(), 'bundle-v2-'));
const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
g('init', '-q', '-b', 'master');
writeFileSync(join(dir, 'manifest.json'), '{"slug":"app"}');
for (let i = 0; i < 40; i++) writeFileSync(join(dir, `f${i}.txt`), `file ${i}\n`.repeat(50));
g('add', '-A'); g('commit', '-q', '-m', 'M1'); const M1 = g('rev-parse', 'HEAD');
const objsAt = () => {
  const out = [];
  for (const ab of readdirSync(join(dir, '.git/objects')).filter((x) => /^[0-9a-f]{2}$/.test(x)))
    for (const rest of readdirSync(join(dir, '.git/objects', ab)))
      out.push({ sha: ab + rest, type: g('cat-file', '-t', ab + rest), hex: readFileSync(join(dir, '.git/objects', ab, rest)).toString('hex') });
  return out;
};
const objects1 = objsAt();
writeFileSync(join(dir, 'f7.txt'), 'changed\n');
g('add', '-A'); g('commit', '-q', '-m', 'M2'); const M2 = g('rev-parse', 'HEAD');
const objects2 = objsAt();
rmSync(dir, { recursive: true, force: true });

const seed = async (db, objects, master) => {
  for (const o of objects) await db.query(`INSERT INTO scraper_git_object (scraper_id, sha, type, content) VALUES (?, ?, ?, x'${o.hex}')`, ['app', o.sha, o.type]);
  await db.query(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ('app', 'refs/heads/master', ?)`, [master]);
  await db.query(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ('app', 'HEAD', 'ref: refs/heads/master')`);
  await db.query(`INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha, enabled) VALUES ('app', 'app', 'app_', ?, 1)`, [master]);
};
const peer = mkdb(); await seed(peer, objects2, M2);
const ours = mkdb(); await seed(ours, objects1, M1);

// 1. The have-list makes the plan carry only what we lack: the new commit, its tree and the changed blob.
const have = (await objectIndex(ours, 'app')).shas;
ok(have.length === objects1.length, `have-list = our ${objects1.length} objects (got ${have.length})`);
const plan = await exportBundlePlan(peer, 'app', have);
const planned = plan.parts.flat();
ok(plan.totalObjects === objects2.length && planned.length === objects2.length - objects1.length,
   `plan sends only the ${objects2.length - objects1.length} missing of ${objects2.length} objects (got ${planned.length})`);
ok(planned.includes(M2) && !planned.includes(M1), 'the new commit is sent, the old one is not');

// 2. Transfer: non-final parts are stored as they arrive; the final part carries head + refs (as the offscreen does).
let final = null;
for (let i = 0; i < plan.parts.length; i++) {
  const objs = await exportObjects(peer, plan.scraperId, plan.parts[i]);
  if (i < plan.parts.length - 1) await importObjectsPart(ours, plan.scraperId, objs);
  else final = { slug: plan.slug, scraperId: plan.scraperId, v: 2, parts: plan.parts.length, part: i, head: plan.head, refs: plan.refs, objects: objs };
}
ok(final && final.objects.length < objects2.length, 'the final part is a delta, not the whole store');

// 3. Auto-pull merges the peer's master from that partial bundle: the rest of the closure comes from our store.
const theirMaster = final.refs.find((x) => x.ref === 'refs/heads/master')?.sha;
ok(theirMaster === M2, 'final part names the peer master');
const r = await mergeScraper(ours, 'app', { ...final, head: theirMaster });
ok(r.status === 'fast-forward', `fast-forward from a delta bundle (got ${r.status})`);
const installed = ours.d.prepare(`SELECT installed_sha FROM scraper WHERE id = 'app'`).get().installed_sha;
const master = ours.d.prepare(`SELECT sha FROM scraper_git_ref WHERE scraper_id = 'app' AND ref = 'refs/heads/master'`).get().sha;
ok(installed === M2 && master === M2, 'our master and install advanced to M2');
ok(ours.d.prepare(`SELECT COUNT(*) AS n FROM scraper_git_object WHERE scraper_id = 'app'`).get().n === objects2.length, 'our store now holds every object');

// 4. Nothing missing: an empty plan (the peer sends one final part with refs and no objects), and the merge is a no-op.
const plan2 = await exportBundlePlan(peer, 'app', (await objectIndex(ours, 'app')).shas);
ok(plan2.parts.length === 0 && plan2.missingBytes === 0, 'second ask: nothing to send');
const r2 = await mergeScraper(ours, 'app', { slug: 'app', scraperId: 'app', head: M2, refs: plan2.refs, objects: [] });
ok(r2.status === 'noop' || r2.status === 'up-to-date', `second merge is a no-op (got ${r2.status})`);

// 5. We are ahead: the auto-pull skips the fetch when the peer's head is already in our history.
ok((await headContains(ours, 'app', M1)).contains === true, 'an older peer head (M1) is contained: no fetch');
ok((await headContains(ours, 'app', M2)).contains === true, 'our own head is contained');
ok((await headContains(peer, 'app', 'f'.repeat(40))).contains === false, 'an unknown head is not contained: fetch');
const behind = mkdb(); await seed(behind, objects1, M1);
ok((await headContains(behind, 'app', M2)).contains === false, 'a newer peer head (M2) is not contained: fetch');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
