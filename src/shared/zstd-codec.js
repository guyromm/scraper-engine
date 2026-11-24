// THE zstd CODEC: libzstd (the reference implementation) compiled to WASM, pinned (2026-10-21, board #36).
//
// zstdify, the pure-JS codec used until now, is unusable beyond level 0 (raw blocks, no compression):
//   - its level-3 ENCODER writes data-dependent frames its own decoder rejects ("FSE readNCount: truncated input",
//     r backups failed every run 11:05-12:45Z on dev-b; 59ed2c3's read-back guard) and LEAKS in the browser (the
//     offscreen hit V8 OOM 13:48Z; ~138 MB retained per 30 s inside zstdify);
//   - its DECODER rejects valid libzstd output ("Literals overrun while executing sequence"), so it cannot read the
//     output of a fixed encoder either.
// libzstd via @bokuweb/zstd-wasm, measured in Node on our rows: ~950-1,400 MB/s at level 3 (zstdify: ~10 MB/s in
// Node, ~1 MB/s in the browser), 23-43x ratio, byte-identical output over 100 runs (on-demand seeds, #36, need
// deterministic frames), decodes at ~2,400 MB/s, its output verified by the zstd CLI, no memory growth.
// The version is pinned EXACTLY in package.json: a different libzstd may produce different bytes for the same input.
//
// Every context that compresses or decompresses must `await zstdReady()` once before the sync calls below.

import { init, compress, decompress } from '@bokuweb/zstd-wasm';

let _ready = null;
let _ok = false;
export function zstdReady() {
  if (!_ready) _ready = init().then(() => { _ok = true; });
  return _ready;
}
export const zstdIsReady = () => _ok;

function need() { if (!_ok) throw new Error('zstd codec not initialised: await zstdReady() first'); }

// Compress one frame. Output carries the content size in the frame header (readers rely on it).
export function zCompress(buf, level = 3) { need(); return compress(buf, level); }

// Decompress ONE complete zstd frame (raw, RLE or compressed blocks).
export function zDecompress(frame) { need(); return decompress(frame); }
