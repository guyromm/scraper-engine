// Re-derived rows travel in the ids flavor (board #20/4/2 part 3, option (A) agreed with agent-b in #2518/#2521).
// End to end against real SQLite (node:sqlite), both sides: a PEER table where some rows were re-derived (rederived_at
// set, newer app commit), streamed through the real ids seed writer; the LOCAL side analyses it with the real
// snapshotAnalyze, applies the rows with the real ancestry upsert, then analyses again. Checks:
//   - an ids line carries rederived_at only when it is set (a never-re-derived row's line is byte-identical to before)
//   - regenerateFrame rebuilds ids frames byte-identically (on-demand serving still verifies)
//   - analysis 1: the re-derived rows count as revised (and stay 'same' for identity), the others don't
//   - after the upsert: values replaced, stamps taken, and analysis 2 reports revised = 0 (no re-pull loop)
//   - KEPT case (local row on a forked commit): values and produced_by_app_sha stay ours, rederived_at takes the peer's
//     exact value, and analysis 2 reports revised = 0 there too
//   - a local table without rederived_at, or a peer file without the field, counts nothing as revised
// The engine's app_log stands in as the snapshot table: refreshSnapshotTables always registers it (key id, seen_at).
// Usage: node tools/test-rederived-ids.mjs
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
// snapshot-transfer.js imports reach src/db/migrations.js, which uses Vite's import.meta.glob (build-time only).
// Under node it is stubbed to an empty map: this test needs no schema files.
registerHooks({ load(url, ctx, next) {
  const r = next(url, ctx);
  if (url.includes('/src/') && r.source) {
    const src = String(r.source);
    if (src.includes('import.meta.glob(')) return { ...r, source: src.replaceAll('import.meta.glob(', '((..._a) => ({}))(') };
  }
  return r;
} });
const { _streamTableAsZstdJsonl, regenerateFrame, sha1Hex, setSnapshotTables } = await import('../src/shared/virtual-torrent.js');
setSnapshotTables([{ name: 'app_log', keyCols: ['id'], observedAt: 'seen_at' }]);   // the seed writer's own registry
const { zstdReady, zDecompress } = await import('../src/shared/zstd-codec.js');
const { snapshotAnalyze, refreshSnapshotTables } = await import('../src/worker/snapshot-transfer.js');
const { applyRederivedRows } = await import('../src/worker/rederive-upsert.js');
await zstdReady();
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

const mkDb = (withRd = true) => {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE app_log (id INTEGER, seen_at TEXT, msg TEXT, req_id INTEGER, produced_by_app_sha TEXT${withRd ? ', rederived_at TEXT' : ''},
            UNIQUE (id, seen_at));
          CREATE TABLE p2p_code_ancestry (app TEXT, sha TEXT, anc TEXT, PRIMARY KEY (app, sha, anc));
          CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);`);
  const q = async (sql, params = []) => {
    const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1'));   // engine SQL uses $N; node:sqlite binds those as named, ?N positionally
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: st.all(...params) };
    const r = st.run(...params); return { rows: [], affectedRows: r.changes };
  };
  return { d, q, db: { query: q } };
};
const N = 300, RD = 250, T = '2026-10-20 10:00:00', RDAT = '2026-11-14 00:30:00';
const fill = (side, sha, { rederived = false, withRd = true } = {}) => {
  const ins = side.d.prepare(withRd ? `INSERT INTO app_log VALUES (?,?,?,?,?,?)` : `INSERT INTO app_log VALUES (?,?,?,?,?)`);
  for (let i = 1; i <= N; i++) {
    const re = rederived && i <= RD;
    const vals = [i, T, re ? 'new-' + i : 'old-' + i, 7, re ? 'C' : sha];
    if (withRd) vals.push(re ? RDAT : null);
    ins.run(...vals);
  }
};
// commit graph: A -> B -> C (main line), A -> X (fork)
const parents = { A: [], B: ['A'], C: ['B'], X: ['A'] };
const ancestorsOf = async (sha) => {
  if (!(sha in parents)) throw new Error('unknown commit');
  const seen = new Set(), st = [sha];
  while (st.length) { const s = st.pop(); if (!seen.has(s)) { seen.add(s); st.push(...parents[s]); } }
  return seen;
};
const meta = { keyCols: ['id'], observedAt: 'seen_at', app: 'test', ancestorsOf };

// ---- the peer's ids seed ----
const peer = mkDb(); fill(peer, 'B', { rederived: true });
const frames = [], out = [];
for await (const c of _streamTableAsZstdJsonl(peer.q, 'app_log', null, null, { maxRowid: N, flavor: 'ids', onFrame: (f) => frames.push(f) })) out.push(c);
const text = new TextDecoder().decode(zDecompress(out[0]));
const lines = text.trim().split('\n').map((l) => JSON.parse(l));
ok(lines.length === N, `ids lines: ${lines.length}`);
ok(lines.filter((l) => 'rederived_at' in l).length === RD, 'rederived_at present exactly on the re-derived rows');
ok(text.includes('{"_table":"app_log","_type":"id","id":300,"seen_at":"2026-10-20 10:00:00"}'), 'a never-re-derived row keeps the old ids line, byte for byte');
ok(frames[0].cols.includes('rederived_at'), 'rederived_at is a pinned column of the new ids seed');
for (const [i, f] of frames.entries()) {
  const re = await regenerateFrame(peer.q, 'app_log', { ridLo: f.ridLo, ridHi: f.ridHi, cols: f.cols, flavor: 'ids' });
  ok(await sha1Hex(re) === await sha1Hex(f.bytes), `ids frame ${i} regenerates byte-identically`);
}
const file = out.length === 1 ? out[0] : new Uint8Array(Buffer.concat(out.map((c) => Buffer.from(c))));
// a peer that predates the field: the same ids without rederived_at
const oldLines = lines.map(({ rederived_at, ...rest }) => JSON.stringify(rest)).join('\n') + '\n';
const { compressFrame } = await import('../src/shared/zstd-write.js');
const oldFile = compressFrame(new TextEncoder().encode(oldLines));

// ---- OPFS stand-in for snapshotAnalyze's snap-transfer dir ----
const files = new Map([['peer.ids.jsonl.zst', file], ['old.ids.jsonl.zst', oldFile]]);
const dir = {
  getDirectoryHandle: async () => dir,
  getFileHandle: async (name) => { if (!files.has(name)) throw new Error('NotFound ' + name); const b = files.get(name);
    return { getFile: async () => ({ size: b.byteLength, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }) }; },
  removeEntry: async () => {},
};
Object.defineProperty(globalThis.navigator, 'storage', { value: { getDirectory: async () => dir }, configurable: true });
const analyse = async (side, name = 'peer.ids.jsonl.zst') => {
  await refreshSnapshotTables(side.db);
  const res = await snapshotAnalyze(side.db, [name], () => {}, () => {}, { keepFiles: true });
  return res.tables.app_log;
};

// ---- local side on the main line (B): upsert replaces ----
const local = mkDb(); fill(local, 'B');
let a = await analyse(local);
ok(a.sameCount === N && a.revisedCount === RD, `analysis 1: same ${a.sameCount}, revised ${a.revisedCount} (want ${N}/${RD})`);
const peerRows = peer.d.prepare(`SELECT * FROM app_log WHERE id <= ?`).all(RD);
// one incoming NULL: the NULL guard must keep our value
peerRows[0] = { ...peerRows[0], msg: null };
let u = await applyRederivedRows(local.q, 'app_log', peerRows, meta);
ok(u.updated === RD && !u.stampSeen, `upsert: updated ${u.updated}, stampSeen ${u.stampSeen || 0}`);
const g = (side, id) => side.d.prepare(`SELECT * FROM app_log WHERE id = ?`).get(id);
ok(g(local, 2).msg === 'new-2' && g(local, 2).produced_by_app_sha === 'C' && g(local, 2).rederived_at === RDAT, 'descendant values + stamps replace ours');
ok(g(local, 1).msg === 'old-1' && g(local, 1).produced_by_app_sha === 'C', 'NULL guard: an incoming NULL never blanks our non-NULL value');
ok(g(local, 2).req_id === 7, 'req_id (local watermark) untouched');
ok(g(local, 260).msg === 'old-260' && g(local, 260).rederived_at === null, 'rows not sent stay as they were');
ok(JSON.parse(local.d.prepare(`SELECT value FROM _meta WHERE key = 'rederived_tables'`).get().value).includes('app_log'), 'table recorded in _meta.rederived_tables');
a = await analyse(local);
ok(a.revisedCount === 0 && a.sameCount === N, `analysis 2 after the pull: revised ${a.revisedCount} (want 0), same ${a.sameCount}`);

// ---- KEPT case: local rows on a fork (X), the ancestry check keeps ours ----
const fork = mkDb(); fill(fork, 'X');
a = await analyse(fork);
ok(a.revisedCount === RD, `fork analysis 1: revised ${a.revisedCount}`);
u = await applyRederivedRows(fork.q, 'app_log', peer.d.prepare(`SELECT * FROM app_log WHERE id <= ?`).all(RD), meta);
ok(u.updated === 0 && u.kept === RD && u.stampSeen === RD, `fork upsert: updated ${u.updated}, kept ${u.kept}, stampSeen ${u.stampSeen}`);
ok(g(fork, 2).msg === 'old-2' && g(fork, 2).produced_by_app_sha === 'X' && g(fork, 2).rederived_at === RDAT,
  "kept: our values and produced_by_app_sha stay, rederived_at = the peer's exact value");
a = await analyse(fork);
ok(a.revisedCount === 0, `fork analysis 2: revised ${a.revisedCount} (want 0, no re-pull loop)`);
u = await applyRederivedRows(fork.q, 'app_log', peer.d.prepare(`SELECT * FROM app_log WHERE id <= ?`).all(RD), meta);
ok(!u.stampSeen, 'a repeated kept upsert changes nothing');

// ---- either side without the field ----
const noCol = mkDb(false); fill(noCol, 'B', { withRd: false });
a = await analyse(noCol);
ok(a.revisedCount === 0 && a.sameCount === N, `local table without rederived_at: revised ${a.revisedCount}, same ${a.sameCount}`);
const fresh = mkDb(); fill(fresh, 'B');
a = await analyse(fresh, 'old.ids.jsonl.zst');
ok(a.revisedCount === 0 && a.sameCount === N, `peer file without the field: revised ${a.revisedCount}, same ${a.sameCount}`);

console.log(`${fail ? 'FAILED' : 'ok'}: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
