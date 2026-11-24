// P2P source-id mapping (#12): the analysis looks a peer's ids up as the ingest stores them, and a row of ours that
// comes home lands on its original instead of beside it as an echo. Against real SQLite (node:sqlite) with the real
// snapshotAnalyze and snapshotIngest (OPFS path). One table from a stubbed app manifest, keyed like fb_request_log:
//   req_snapshot  conflict (req_id)   -> one row per source id
// Host A (display name 'peer-a') captured req 1..3. Host B ('peer-b') holds them as -1..-3 (origin peer-a), has
// its own req 10, and relays a third peer's row -7 (origin 'far-owl') whose id collides with A's own local req 7.
// Usage: node tools/test-peer-id-echo.mjs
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
const { snapshotAnalyze, snapshotIngest, refreshSnapshotTables } = await import('../src/worker/snapshot-transfer.js');
const { mapPeerId, peerIdKeyCols } = await import('../src/shared/peer-id-map.js');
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
const T = (n) => `2026-11-2${n} 09:00:00`;
const rows = (side) => side.d.prepare(`SELECT req_id, seen_at, COALESCE(import_source, 'local') AS src, import_peer_name AS origin FROM req_snapshot ORDER BY req_id`).all();

// ---- the rule ----
ok(mapPeerId(5, null, 'me') === -5 && mapPeerId('5', 'x', 'me') === -5, 'a positive source id maps to -id');
ok(mapPeerId(-5, 'me', 'me') === 5, 'a negative id whose origin is us maps back to +id');
ok(mapPeerId(-5, 'other', 'me') === -5 && mapPeerId(-5, null, 'me') === -5 && mapPeerId(-5, 'me', null) === -5, 'any other negative id stays');
ok(mapPeerId(null, 'x', 'me') === null && mapPeerId(0, 'x', 'me') === 0, 'null / 0 unchanged');
ok(JSON.stringify(peerIdKeyCols(['listing_id', 'req_id'])) === '["req_id"]' && peerIdKeyCols(['token']).length === 0, 'peerIdKeyCols');

// ---- the two hosts ----
const A = mkDb('peer-a'), B = mkDb('peer-b');
for (const n of [1, 2, 3]) A.d.prepare(`INSERT INTO req_snapshot (req_id, seen_at, v) VALUES (?, ?, 'a')`).run(n, T(n));
A.d.prepare(`INSERT INTO req_snapshot (req_id, seen_at, v) VALUES (7, ?, 'a')`).run(T(7));
for (const n of [1, 2, 3]) B.d.prepare(`INSERT INTO req_snapshot (req_id, seen_at, v, import_source, import_peer_id, import_peer_name) VALUES (?, ?, 'a', 'peer', 'pa', 'peer-a')`).run(-n, T(n));
B.d.prepare(`INSERT INTO req_snapshot (req_id, seen_at, v) VALUES (10, ?, 'b')`).run(T(0));
B.d.prepare(`INSERT INTO req_snapshot (req_id, seen_at, v, import_source, import_peer_id, import_peer_name) VALUES (-7, ?, 'far', 'peer', 'pf', 'far-owl')`).run(T(8));
await refreshSnapshotTables(A.db);

// The seeds: each side's ids + data, as a seed dump writes them (ids = key + observedAt only).
const dump = (side) => side.d.prepare(`SELECT * FROM req_snapshot`).all();
const enc = (rs) => compressFrame(new TextEncoder().encode(rs.map((r) => JSON.stringify(r)).join('\n') + '\n'));
const files = new Map([
  ['a.ids.jsonl.zst', enc(dump(A).map((r) => ({ _table: 'req_snapshot', _type: 'id', req_id: r.req_id, seen_at: r.seen_at })))],
  ['a.data.jsonl.zst', enc(dump(A).map((r) => ({ _table: 'req_snapshot', _type: 'record', ...r })))],
  ['b.ids.jsonl.zst', enc(dump(B).map((r) => ({ _table: 'req_snapshot', _type: 'id', req_id: r.req_id, seen_at: r.seen_at })))],
  ['b.data.jsonl.zst', enc(dump(B).map((r) => ({ _table: 'req_snapshot', _type: 'record', ...r })))],
]);
const dir = {
  getDirectoryHandle: async () => dir,
  getFileHandle: async (name) => { if (!files.has(name)) throw new Error('NotFound ' + name); const b = files.get(name);
    return { getFile: async () => ({ size: b.byteLength, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }) }; },
  removeEntry: async () => {},
};
Object.defineProperty(globalThis.navigator, 'storage', { value: { getDirectory: async () => dir }, configurable: true });
const analyse = async (side, f, fromPeer = true) => (await snapshotAnalyze(side.db, [f], () => {}, () => {}, { keepFiles: true, fromPeer })).tables.req_snapshot;

// 1. B analyses A's ids. A's 1..3 are B's -1..-3: same, not new (the phantom-new that re-pulled the whole seed).
let t = await analyse(B, 'a.ids.jsonl.zst', false);
ok(t.newTokenCount === 4, `without the mapping (manual compare): A's ids all look new (new ${t.newTokenCount}, want 4)`);
t = await analyse(B, 'a.ids.jsonl.zst');
ok(t.newTokenCount === 0 && t.sameCount === 3, `B <- A ids: A's 1..3 are same, none new (new ${t.newTokenCount} same ${t.sameCount}, want 0 / 3; A's 7 meets far-owl's -7, see 5)`);

// 2. A analyses B's ids. -1..-3 are A's own rows coming home: same. 10 is new. -7 (far-owl) is new too, although A
//    holds a local 7: different sighting, different row.
t = await analyse(A, 'b.ids.jsonl.zst');
ok(t.newTokenCount === 2, `A <- B ids: B's 10 and far-owl's -7 are new, A's own 1..3 are not (new ${t.newTokenCount}, want 2)`);

// 3. A ingests B's data: its own rows land on the originals (no echo), 10 lands as -10, far-owl's -7 as -7.
await snapshotIngest(A.db, ['b.data.jsonl.zst'], {}, () => {}, () => {}, { peerId: 'pb', peerName: 'peer-b' });
const a = rows(A);
ok(a.length === 6, `A after ingest: 1,2,3,7 + -10 + -7 (rows ${a.length}, want 6): ${JSON.stringify(a.map((r) => r.req_id))}`);
ok(!a.some((r) => [-1, -2, -3].includes(r.req_id)), 'no echo of A\'s own rows');
ok(a.filter((r) => [1, 2, 3, 7].includes(r.req_id)).every((r) => r.src === 'local'), 'A\'s own rows are still local');
ok(a.find((r) => r.req_id === -10)?.origin === 'peer-b' && a.find((r) => r.req_id === -7)?.origin === 'far-owl', 'B\'s row and the relayed row keep their origins');

// 4. A analyses B's ids again: nothing new now.
t = await analyse(A, 'b.ids.jsonl.zst');
ok(t.newTokenCount === 0, `A <- B ids after the ingest: nothing new (new ${t.newTokenCount}, want 0)`);

// 5. B ingests A's data: 1..3 are already held as -1..-3. A's 7 maps to -7, which B already holds as far-owl's row:
//    a source-id collision between two origins, kept-first by the (req_id) conflict exactly as before this change.
await snapshotIngest(B.db, ['a.data.jsonl.zst'], {}, () => {}, () => {}, { peerId: 'pa', peerName: 'peer-a' });
const b = rows(B);
ok(b.filter((r) => [-1, -2, -3].includes(r.req_id)).length === 3 && !b.some((r) => [1, 2, 3].includes(r.req_id)), 'B keeps A\'s rows once, as -1..-3');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
