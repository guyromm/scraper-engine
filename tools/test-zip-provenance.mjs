// ROWS FROM A CONSUMER ZIP CHILD (#37 pyramid, the maintainer #5391): every stored row keeps an origin inside the zip's subtree
// (zip_member) or is attributed to the sending child, and a row claiming to originate on the parent is refused.
// Real SQLite (node:sqlite) with the real snapshotIngest (OPFS path) and ingestBatch (batched path), like
// tools/test-peer-id-echo.mjs. Usage: node tools/test-zip-provenance.mjs
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  if (url.endsWith('/src/worker/scraper-runtime.js')) {
    return { format: 'module', shortCircuit: true, source: `export async function enabledScraperRuntimes() { return [{ slug: 't', installedSha: null,
      manifest: { tablePrefix: '', snapshotMap: [{ table: 'req_snapshot', conflict: '(req_id)' }] } }]; }` };
  }
  const r = next(url, ctx);
  if (url.includes('/src/') && r.source) {
    const src = String(r.source);
    if (src.includes('import.meta.glob(')) return { ...r, source: src.replaceAll('import.meta.glob(', '((..._a) => ({}))(') };
  }
  return r;
} });
const { snapshotIngest, refreshSnapshotTables, ingestBatchBegin, ingestBatch, ingestBatchEnd } = await import('../src/worker/snapshot-transfer.js');
const { compressFrame } = await import('../src/shared/zstd-write.js');
const { zstdReady } = await import('../src/shared/zstd-codec.js');
await zstdReady();
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

const mkDb = (name) => {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE req_snapshot (req_id INTEGER, seen_at TEXT, v TEXT, imported_at TEXT, import_peer_id TEXT, import_peer_name TEXT, import_source TEXT, UNIQUE (req_id));
          CREATE TABLE scraper (id TEXT, installed_sha TEXT); CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);`);
  d.prepare(`INSERT INTO _meta (key, value) VALUES ('p2p_display_name', ?)`).run(name);
  const q = async (sql, params = []) => {
    const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1'));
    if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql)) return { rows: st.all(...params) };
    const r = st.run(...params); return { rows: [], affectedRows: r.changes };
  };
  return { d, db: { query: q, exec: q } };
};
const T = '2026-11-29 09:00:00';
// What the child sends up (its whole table, as a seed dump writes it).
const childRows = [
  { req_id: -1, seen_at: T, v: 'echo', import_source: 'peer', import_peer_id: 'p-old', import_peer_name: 'parent-p' },    // our row 1 coming back
  { req_id: -99, seen_at: T, v: 'forged', import_source: 'peer', import_peer_id: 'p-old', import_peer_name: 'parent-p' }, // claims us, we never had it
  { req_id: 5, seen_at: T, v: 'own', import_source: null, import_peer_id: null, import_peer_name: null },                  // the child collected it
  { req_id: -6, seen_at: T, v: 'gk', import_source: 'peer', import_peer_id: 'gk1', import_peer_name: 'grandkid' },        // from the child's own zip
  { req_id: -8, seen_at: T, v: 'out', import_source: 'peer', import_peer_id: 'zz', import_peer_name: 'far-owl' },          // origin outside the subtree
];
const enc = (rs) => compressFrame(new TextEncoder().encode(rs.map((r) => JSON.stringify(r)).join('\n') + '\n'));
const files = new Map();
const dir = {
  getDirectoryHandle: async () => dir,
  getFileHandle: async (name) => { if (!files.has(name)) throw new Error('NotFound ' + name); const b = files.get(name);
    return { getFile: async () => ({ size: b.byteLength, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }) }; },
  removeEntry: async () => {},
};
Object.defineProperty(globalThis.navigator, 'storage', { value: { getDirectory: async () => dir }, configurable: true });
const zipProv = { peerId: 'c1', peerName: 'child-c', zipId: 'z1', zipPeerIds: ['c1', 'gk1'] };
const get = (side) => Object.fromEntries(side.d.prepare(`SELECT req_id, v, COALESCE(import_source, 'local') AS src, import_peer_id AS pid FROM req_snapshot`).all().map((r) => [r.v, r]));
const parent = () => { const P = mkDb('parent-p'); P.d.prepare(`INSERT INTO req_snapshot (req_id, seen_at, v) VALUES (1, ?, 'mine')`).run(T); return P; };

const check = (label, rows) => {
  ok(!rows.echo, `${label}: our own row coming back is not stored again`);
  ok(!rows.forged, `${label}: a row claiming to originate here is refused (not turned into local data)`);
  ok(rows.own?.src === 'peer' && rows.own?.pid === 'c1' && rows.own?.req_id === -5, `${label}: the child's own row is attributed to the child (-id)`);
  ok(rows.gk?.pid === 'gk1', `${label}: an origin inside the zip subtree is kept`);
  ok(rows.out?.pid === 'c1', `${label}: an origin outside the subtree is attributed to the child`);
  ok(rows.mine?.src === 'local' && rows.mine?.req_id === 1, `${label}: our original row is untouched`);
};

// 1. OPFS path (snapshotIngest).
{
  const P = parent(); await refreshSnapshotTables(P.db);
  files.set('c.data.jsonl.zst', enc(childRows.map((r) => ({ _table: 'req_snapshot', _type: 'record', ...r }))));
  await snapshotIngest(P.db, ['c.data.jsonl.zst'], {}, () => {}, () => {}, zipProv);
  check('snapshotIngest', get(P));
}
// 2. Batched path (ingestBatch).
{
  const P = parent(); await refreshSnapshotTables(P.db);
  ingestBatchBegin('s1', {}, zipProv);
  await ingestBatch(P.db, 's1', childRows.map((r) => ({ _table: 'req_snapshot', ...r })), () => {}, () => {});
  await ingestBatchEnd(P.db, 's1');
  check('ingestBatch', get(P));
}
// 3. The same file from a REAL trust group peer (no zipId): today's rules, unchanged. The forged row is what the zip rule
//    exists for: without it, it becomes a LOCAL row (+99) with no attribution.
{
  const P = parent(); await refreshSnapshotTables(P.db);
  files.set('c2.data.jsonl.zst', enc(childRows.map((r) => ({ _table: 'req_snapshot', _type: 'record', ...r }))));
  await snapshotIngest(P.db, ['c2.data.jsonl.zst'], {}, () => {}, () => {}, { peerId: 'c1', peerName: 'child-c' });
  const rows = get(P);
  ok(rows.forged?.src === 'local' && rows.forged?.req_id === 99, 'trust-group path unchanged: an origin-us row maps home to a local id (the #12 rule)');
  ok(rows.out?.pid === 'zz', 'trust-group path unchanged: a relayed origin is kept as sent');
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
