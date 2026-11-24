// Tests for src/shared/zstd-frames.js: frame boundaries found by header parsing, for zstdify output at levels
// 0 (raw blocks) and 3 (compressed blocks), multi-frame concatenations, byte-at-a-time streaming, the reference
// zstd tool's output when available, and truncation errors. Usage: node tools/test-zstd-frames.mjs
import { compress, decompress } from 'zstdify';
import { frameEnd, iterFrames, FrameSplitter, StreamDecoder } from '../src/shared/zstd-frames.js';
import { execFileSync } from 'node:child_process';
import { zstdReady, zCompress, zDecompress } from '../src/shared/zstd-codec.js';
await zstdReady();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const enc = new TextEncoder();
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// JSONL-like inputs of several sizes, including ones spanning many 128 KB blocks
const sample = (n, seed) => enc.encode(Array.from({ length: n }, (_, i) =>
  JSON.stringify({ _table: 't', _type: 'record', id: `${seed}-${i}`, txt: 'אבג עזה '.repeat(i % 7), v: i * 31 % 997 }) + '\n').join(''));
const inputs = [new Uint8Array(0), enc.encode('x'), sample(10, 'a'), sample(5000, 'b'), sample(40000, 'c')];

for (const level of [0, 3]) {
  const frames = inputs.map((raw) => compress(raw, { level }));
  for (let i = 0; i < frames.length; i++) ok(frameEnd(frames[i], 0) === frames[i].length, `L${level} frameEnd single #${i}`);
  // concatenation
  const total = frames.reduce((n, f) => n + f.length, 0);
  const cat = new Uint8Array(total); let o = 0; for (const f of frames) { cat.set(f, o); o += f.length; }
  const got = [...iterFrames(cat)];
  ok(got.length === frames.length, `L${level} iterFrames count ${got.length}`);
  got.forEach((f, i) => ok(eq(decompress(f), inputs[i]), `L${level} iterFrames roundtrip #${i}`));
  // streaming, odd chunk sizes and 1-byte chunks
  // byte-at-a-time only over the small frames (a 1-byte chunk queue is quadratic by design; real input is ~16 KB pieces)
  const smallCat = cat.subarray(0, frames.slice(0, 3).reduce((n, f) => n + f.length, 0));
  { const out = []; const sp = new FrameSplitter((f) => out.push(decompress(f)));
    for (let p = 0; p < smallCat.length; p++) sp.push(smallCat.subarray(p, p + 1));
    sp.end(); ok(out.length === 3 && out.every((d, i) => eq(d, inputs[i])), `L${level} splitter step 1 (small)`); }
  for (const step of [7, 16384, 1 << 20]) {
    const out = []; const sp = new FrameSplitter((f) => out.push(decompress(f)));
    const t0 = performance.now();
    for (let p = 0; p < cat.length; p += step) sp.push(cat.subarray(p, p + step));
    sp.end();
    if (step === 16384) console.log(`  L${level} splitter, ${(cat.length / 1e6).toFixed(1)} MB in 16 KB chunks: ${(performance.now() - t0).toFixed(0)} ms incl. decompress`);
    ok(out.length === inputs.length && out.every((d, i) => eq(d, inputs[i])), `L${level} splitter step ${step}`);
  }
  // truncation
  const big = frames[4];
  ok(frameEnd(big.subarray(0, big.length - 1), 0) === -1, `L${level} truncated frame -> -1`);
  let threw = false; try { [...iterFrames(big.subarray(0, big.length - 3))]; } catch { threw = true; }
  ok(threw, `L${level} iterFrames throws on truncation`);
  const sp2 = new FrameSplitter(() => {}); sp2.push(big.subarray(0, 100)); threw = false; try { sp2.end(); } catch { threw = true; }
  ok(threw, `L${level} splitter end() throws mid-frame`);
}

// StreamDecoder: small frames decoded whole, big raw-only frames streamed, big compressed frames refused
{
  const cat2 = (arr) => { const n = arr.reduce((a, f) => a + f.length, 0); const c = new Uint8Array(n); let o = 0; for (const f of arr) { c.set(f, o); o += f.length; } return c; };
  const run = (bytes, step, maxBuffered) => {
    const parts = []; const d = new StreamDecoder((x) => parts.push(x.slice()), { decompress, maxBuffered });
    for (let p = 0; p < bytes.length; p += step) d.push(bytes.subarray(p, p + step));
    d.end(); return cat2(parts);
  };
  const plain = [sample(3000, 'p'), sample(30000, 'q'), sample(200, 'r')];
  const expect = cat2(plain);
  for (const level of [0, 3]) for (const step of [16384, 1 << 20]) {
    const z = cat2(plain.map((x) => compress(x, { level })));
    ok(eq(run(z, step, 64 << 20), expect), `StreamDecoder L${level} step ${step} buffered`);
  }
  // raw-only frame bigger than maxBuffered -> streamed, same output
  const zr = cat2(plain.map((x) => compress(x, { level: 0 })));
  for (const step of [7, 16384]) ok(eq(run(zr, step, 200000), expect), `StreamDecoder raw frame > cap streamed, step ${step}`);
  // compressed frame bigger than maxBuffered -> error
  const zc = compress(sample(30000, 'q'), { level: 3 });
  let threw = false; try { run(zc, 16384, 50000); } catch (e) { threw = /larger than/.test(e.message); }
  ok(threw, 'StreamDecoder refuses a compressed frame over the cap');
  // truncated stream -> end() throws
  threw = false; try { run(zr.subarray(0, zr.length - 5), 16384, 64 << 20); } catch { threw = true; }
  ok(threw, 'StreamDecoder end() throws on truncation');
}

// libzstd (zstd-codec.js): decodes zstdify level-0 frames and its own level-3 frames, through iterFrames and StreamDecoder
{
  const plain = [sample(3000, 'w'), sample(30000, 'x'), sample(200, 'y')];
  const catb = (arr) => { const n = arr.reduce((a, f) => a + f.length, 0); const c = new Uint8Array(n); let o = 0; for (const f of arr) { c.set(f, o); o += f.length; } return c; };
  for (const [name, mk] of [['zstdify L0', (x) => compress(x, { level: 0 })], ['libzstd L3', (x) => zCompress(x, 3)]]) {
    const z = catb(plain.map(mk));
    const viaIter = [...iterFrames(z)].map((f) => zDecompress(f));
    ok(viaIter.length === 3 && viaIter.every((d, i) => eq(d, plain[i])), `${name}: iterFrames + libzstd`);
    for (const step of [4093, 16384]) {
      const parts = []; const d = new StreamDecoder((x) => parts.push(x.slice()), { decompress: zDecompress });
      for (let p = 0; p < z.length; p += step) d.push(z.subarray(p, p + step));
      d.end(); ok(eq(catb(parts), catb(plain)), `${name}: StreamDecoder + libzstd, step ${step}`);
    }
  }
  const a = zCompress(plain[1], 3), b = zCompress(plain[1], 3);
  ok(eq(a, b), 'libzstd L3 deterministic');
}

// the reference zstd tool's output (checksums, window descriptor), if the CLI is installed
try {
  const raw = sample(20000, 'cli');
  const z = new Uint8Array(execFileSync('zstd', ['-3', '-c', '-q'], { input: raw }));
  ok(frameEnd(z, 0) === z.length, 'zstd CLI frameEnd');
  ok(eq(decompress([...iterFrames(z)][0]), raw), 'zstd CLI roundtrip');
} catch (e) { console.log('(zstd CLI not available, skipped:', e.message, ')'); }

console.log(`${fail ? 'FAILED' : 'ok'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
