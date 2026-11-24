// ONE zstd FRAME WRITER FOR EVERY WRITER (seeds, snapshot dumps, r backups) — 2026-10-21.
//
// zstdify's level-3 compressor (phase B of #36, 3afb7a0) sometimes emits a frame its own decoder rejects: dev-a's
// r backup failed every run from 08:57Z ("ZstdError: FSE readNCount: invalid probability sum" on read-back) and no
// segment was written for 3 h. The r export verifies by reading back, so nothing corrupt was saved; seed builds do
// not read back, so a bad frame would have reached peers and failed their ingest. The failure is data-dependent (a
// clean 92 MB segment of the same morning round-trips 23/23 frames at 6.9x).
//
// So every frame is decoded right after it is compressed. A frame that throws or does not match is written at level 0
// (raw blocks, which every reader since f995da8 decodes) and counted, so the fallback is visible, never silent.
// The decode costs a fraction of the compress. The zstdify bug itself is still open: this guard stops it from ever
// writing an unreadable frame.

import { compress as rawFrame } from 'zstdify';   // ONLY for level 0 (raw blocks), which zstdify writes correctly
import { ZSTD_LEVEL } from './zstd-frames.js';
import { zstdIsReady, zCompress, zDecompress } from './zstd-codec.js';
// PHASE C-B (2026-10-21): compression is libzstd (zstd-codec.js, pinned WASM). zstdify's level-3 encoder wrote invalid
// frames and leaked in the browser; its level 0 (raw blocks) stays as the fallback writer. The read-back below now
// decodes with libzstd, a correct decoder, so it actually catches a bad frame. A context whose codec is not
// initialised (await zstdReady()) writes raw rather than throwing.

export const zstdWriteStats = { frames: 0, fallbacks: 0, lastError: null };

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function compressFrame(buf, { level = ZSTD_LEVEL, onFallback = null } = {}) {
  zstdWriteStats.frames++;
  if (level > 0 && zstdIsReady()) {
    let err = null;
    try {
      const out = zCompress(buf, level);
      if (sameBytes(zDecompress(out), buf)) return out;
      err = 'round-trip mismatch';
    } catch (e) { err = String(e?.message || e); }
    zstdWriteStats.fallbacks++;
    zstdWriteStats.lastError = err;
    try { onFallback?.(err, buf.length); } catch {}
  }
  return rawFrame(buf);   // level 0: raw blocks
}
