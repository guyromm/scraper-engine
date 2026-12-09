// Proves on-demand frame regeneration (board #36): stream a fake snapshot table through the real seed writer with
// onFrame, then rebuild every frame with regenerateFrame() from the same rows and compare SHA-1s and bytes. Also checks
// that a changed row is detected. Usage: node tools/test-seed-frames.mjs
import { _streamTableAsZstdJsonl, regenerateFrame, sha1Hex, createOnDemandStore } from '../src/shared/virtual-torrent.js';
import { zstdReady } from '../src/shared/zstd-codec.js';
await zstdReady();   // createVirtualTorrent does this before streaming; without it frames fall back to raw
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
// ~20 MB of varied rows → several 4 MB frames plus a partial tail; rowids with gaps like a real table after deletes
const rows = []; let rid = 0;
for (let i = 0; i < 60000; i++) { rid += 1 + (i % 7 === 0 ? 3 : 0);
  rows.push({ rowid: rid, seen_at: '2026-10-25 10:' + String(i % 60).padStart(2, '0'), shortcode: 'C' + i.toString(36), liker_pk: String(1e9 + i * 37),
    caption: 'שלום עולם ' .repeat(i % 23) + 'x'.repeat(i % 300), like_count: i % 997, extra: i % 5 ? null : { a: i, b: [1, 2, 'z'] } }); }
const queryFn = async (sql, params) => {
  const [a, b] = params.map(Number);
  const m = sql.match(/SELECT (.*) FROM "t" WHERE rowid (>=|>) \$1 AND rowid <= \$2 ORDER BY rowid(?: LIMIT (\d+))?/);
  if (!m) throw new Error('unexpected sql ' + sql);
  const lim = m[3] ? Number(m[3]) : Infinity;
  const sel = rows.filter((r) => (m[2] === '>' ? r.rowid > a : r.rowid >= a) && r.rowid <= b).slice(0, lim);
  return { rows: sel.map((r) => { const { rowid, ...rest } = r; return m[1].startsWith('rowid AS') ? { __rid: rowid, ...rest } : rest; }) };
};
const frames = []; const out = [];
for await (const chunk of _streamTableAsZstdJsonl(queryFn, 't', null, null, { maxRowid: rid, flavor: 'data',
  onFrame: (f) => frames.push(f) })) out.push(chunk);
ok(frames.length >= 4, `frames emitted: ${frames.length}`);
ok(frames.length === out.length && frames.every((f, i) => f.bytes === out[i]), 'one onFrame per yielded chunk, same bytes');
ok(frames[0].ridLo === rows[0].rowid && frames.at(-1).ridHi === rid, 'frames cover the whole rowid range');
ok(frames.every((f, i) => i === 0 || f.ridLo > frames[i - 1].ridHi), 'frames are contiguous and non-overlapping');
for (const [i, f] of frames.entries()) {
  const re = await regenerateFrame(queryFn, 't', { ridLo: f.ridLo, ridHi: f.ridHi, cols: f.cols, flavor: 'data' });
  ok(await sha1Hex(re) === await sha1Hex(f.bytes), `frame ${i} regenerates byte-identically (${f.bytes.byteLength} bytes)`);
}
// ON-DEMAND STORE: every piece served by regenerating frames equals the same slice of the original file
const file = new Uint8Array(out.reduce((n, c) => n + c.byteLength, 0)); { let o = 0; for (const c of out) { file.set(c, o); o += c.byteLength; } }
let off = 0; const idx = []; for (const [i, f] of frames.entries()) { idx.push({ frame_no: i, byte_offset: off, byte_len: f.bytes.byteLength, sha1: await sha1Hex(f.bytes), lo: f.ridLo, hi: f.ridHi }); off += f.bytes.byteLength; }
let regens = 0;
const store = createOnDemandStore(262144, { length: file.byteLength, frames: idx,
  regen: (f) => { regens++; return regenerateFrame(queryFn, 't', { ridLo: f.lo, ridHi: f.hi, cols: frames[0].cols, flavor: 'data' }); } });
const pieces = Math.ceil(file.byteLength / 262144); let same = 0;
for (let p = 0; p < pieces; p++) {
  const b = await new Promise((res, rej) => store.get(p, (e, x) => e ? rej(e) : res(x)));
  const want = file.subarray(p * 262144, Math.min((p + 1) * 262144, file.byteLength));
  if (b.byteLength === want.byteLength && b.every((v, i) => v === want[i])) same++;
}
ok(same === pieces, `on-demand store: ${same}/${pieces} pieces identical to the file`);
ok(regens <= frames.length + 2, `sequential reads regenerate each frame ~once thanks to the LRU (${regens} regens for ${frames.length} frames)`);
// CONCURRENT BLOCK REQUESTS (#37/2 (b), 2026-11-14). A wire asks for 16 KB blocks of a piece and keeps many in flight,
// so get() calls for the same uncached frame overlap. Each must not regenerate that frame again: on dev-a, seed
// #1722 (184 frames of ~320 KB) was served on demand at ~0.05 MB/s because every block re-read its frame.
{ let cregens = 0; const cstore = createOnDemandStore(262144, { length: file.byteLength, frames: idx,
    regen: (f) => { cregens++; return regenerateFrame(queryFn, 't', { ridLo: f.lo, ridHi: f.hi, cols: frames[0].cols, flavor: 'data' }); } });
  const BLK = 16384, nP = Math.min(4, pieces), reqs = [];
  for (let p = 0; p < nP; p++) for (let o = 0; o < 262144 && p * 262144 + o < file.byteLength; o += BLK)
    reqs.push(new Promise((res, rej) => cstore.get(p, { offset: o, length: Math.min(BLK, file.byteLength - p * 262144 - o) }, (e, b) => e ? rej(e) : res([p * 262144 + o, b]))));
  const got = await Promise.all(reqs);
  const blocksOk = got.every(([off, b]) => b.every((v, i) => v === file[off + i]));
  const need = new Set(); for (const [off, b] of got) for (const x of [off, off + b.byteLength - 1]) need.add(idx.findIndex((f) => x >= f.byte_offset && x < f.byte_offset + f.byte_len));
  ok(blocksOk, `concurrent 16 KB block reads return the file's bytes (${got.length} blocks)`);
  ok(cregens === need.size, `concurrent block reads regenerate each frame once (${cregens} regens for ${need.size} frames, ${got.length} blocks)`); }
// a row changed inside frame 1 must change that frame's hash (the backstop that retires the seed)
const f1 = frames[1]; const victim = rows.find((r) => r.rowid >= f1.ridLo); victim.like_count = -1;
const re1 = await regenerateFrame(queryFn, 't', { ...f1, flavor: 'data' });
ok(await sha1Hex(re1) !== await sha1Hex(f1.bytes), 'a changed row is detected by the frame hash');
let mism = 0; const store2 = createOnDemandStore(262144, { length: file.byteLength, frames: idx, onMismatch: () => mism++,
  regen: (f) => regenerateFrame(queryFn, 't', { ridLo: f.lo, ridHi: f.hi, cols: frames[0].cols, flavor: 'data' }) });
const p1 = Math.floor(idx[1].byte_offset / 262144) + 1;
const err = await new Promise((res) => store2.get(p1, (e) => res(e)));
ok(err && mism === 1, 'on-demand store refuses a piece whose frame no longer matches, and reports it');
// #393/3: a LOST REPLY mid-stream (the watchdog resolves { error } with no rows) must fail the build, never end it early
// as if the range were exhausted (gma6 served short data files that way, 10-19..12-03).
{ let calls = 0, threw = null; const got = [];
  const lossy = async (sql, params) => { if (/WHERE rowid > \$1/.test(sql) && ++calls === 3) return { error: 'watchdog: worker response lost' }; return queryFn(sql, params); };
  try { for await (const c of _streamTableAsZstdJsonl(lossy, 't', null, null, { maxRowid: rid, flavor: 'data' })) got.push(c); }
  catch (e) { threw = e; }
  ok(threw && /worker response lost/.test(threw.message), `a lost reply mid-stream throws (${threw ? threw.message : 'no throw, ' + got.length + ' chunks'})`);
  let threw2 = null;
  try { await regenerateFrame(async () => ({ error: 'watchdog: worker response lost' }), 't', { ridLo: 1, ridHi: 9, cols: frames[0].cols, flavor: 'data' }); }
  catch (e) { threw2 = e; }
  ok(!!threw2, 'a lost reply in frame regeneration throws instead of building an empty frame'); }
console.log(`${fail ? 'FAILED' : 'ok'}: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
