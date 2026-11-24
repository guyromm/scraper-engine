// ZSTD FRAME BOUNDARIES BY PARSING, NOT BY MAGIC-BYTE SEARCH (2026-10-21, board #36).
//
// Seeds, snapshot backups and r backups are concatenations of independent zstd frames. Until now every writer
// called zstdify's compress() at its default level 0, which emits RAW blocks only — no compression at all (every
// file measured at ratio 1.0000: 97 GB of seed copies, 114 GB of .backups). Two readers made that the only
// format that worked:
//   - decompressFrames() split a file on the 4-byte frame magic. Raw blocks of JSON text never contain those
//     bytes, but compressed blocks can, by chance, and a split inside a frame corrupts the decode.
//   - the P2P streaming ingest decoded with fzstd, which rejects zstdify's compressed blocks ("invalid zstd
//     data") although the reference zstd tool and zstdify itself decode them.
// This module finds frame ends from the frame and block headers (RFC 8878 §3.1), so every frame can be handed
// whole to zstdify's decompress(), whatever its block types. Pure: no DOM, no Node imports.

// WRITER SETTINGS (2026-10-21, phase B of #36). zstdify's default level 0 writes RAW blocks (no compression); level 3
// shrinks our JSONL ~14-15x at ~10 MB/s in pure JS. Frames are capped at 4 MB raw so one compress call blocks its
// thread (the DB worker for dumps/r backups, the offscreen for seeds) for ~0.4 s, never seconds, and every frame
// stays far below StreamDecoder's 64 MB buffering cap. Readers need f995da8 or later (both hosts run it).
export const ZSTD_LEVEL = 3;
export const ZSTD_FRAME_RAW = 4 * 1024 * 1024;

const MAGIC = 0xFD2FB528;               // zstd frame, little-endian
const SKIP_MAGIC_MASK = 0xFFFFFFF0;     // skippable frames: 0x184D2A50..0x184D2A5F
const SKIP_MAGIC = 0x184D2A50;

const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

// End offset (exclusive) of the frame starting at `start`, or -1 if `buf` does not yet hold the whole frame.
// Throws on bytes that are not a zstd or skippable frame.
export function frameEnd(buf, start = 0) {
  if (buf.length - start < 4) return -1;
  const magic = u32(buf, start);
  if ((magic & SKIP_MAGIC_MASK) === SKIP_MAGIC) {
    if (buf.length - start < 8) return -1;
    const end = start + 8 + u32(buf, start + 4);
    return end <= buf.length ? end : -1;
  }
  if (magic !== MAGIC) throw new Error(`zstd: no frame magic at offset ${start}`);
  if (buf.length - start < 5) return -1;
  const fhd = buf[start + 4];
  const fcsFlag = fhd >> 6, single = (fhd >> 5) & 1, checksum = (fhd >> 2) & 1, didFlag = fhd & 3;
  if ((fhd >> 3) & 1) throw new Error(`zstd: reserved frame-header bit set at offset ${start}`);
  const didSize = [0, 1, 2, 4][didFlag];
  const fcsSize = fcsFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
  let p = start + 5 + (single ? 0 : 1) + didSize + fcsSize;
  for (;;) {
    if (buf.length - p < 3) return -1;
    const bh = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
    const last = bh & 1, type = (bh >> 1) & 3, size = bh >>> 3;
    if (type === 3) throw new Error(`zstd: reserved block type at offset ${p}`);
    p += 3 + (type === 1 ? 1 : size);   // RLE blocks carry one byte; raw and compressed carry `size`
    if (p > buf.length) return -1;
    if (last) break;
  }
  p += checksum ? 4 : 0;
  return p <= buf.length ? p : -1;
}

// Yield each complete frame of `buf` (zstd frames only; skippable frames are passed over).
export function* iterFrames(buf) {
  let p = 0;
  while (p < buf.length) {
    const end = frameEnd(buf, p);
    if (end < 0) throw new Error(`zstd: truncated frame at offset ${p} of ${buf.length}`);
    if (u32(buf, p) === MAGIC) yield buf.subarray(p, end);
    p = end;
  }
}

// Incremental splitter for streamed input: push() byte chunks, receive each complete zstd frame (one contiguous
// copy) through onFrame as soon as its last byte arrives. Chunks are QUEUED, not re-concatenated on every push:
// headers are read in place across chunk boundaries and each frame's bytes are copied exactly once (P2P ingest
// pushes ~16 KB pieces into frames of up to 32 MB). end() throws if bytes of an unfinished frame are left over.
export class FrameSplitter {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.q = []; this.qOff = 0; this.total = 0;   // queued chunks, bytes consumed of q[0], bytes queued
    this._reset();
  }
  _reset() { this.phase = 0; this.cur = 0; this.frameLen = 0; this.isZstd = true; this.checksum = 0; }
  _byte(rel) {   // byte at offset `rel` from the queue start
    let r = rel + this.qOff;
    for (const c of this.q) { if (r < c.length) return c[r]; r -= c.length; }
    throw new Error('zstd: internal read past queue');
  }
  _u32(rel) { return (this._byte(rel) | (this._byte(rel + 1) << 8) | (this._byte(rel + 2) << 16) | (this._byte(rel + 3) << 24)) >>> 0; }
  _take(n) {     // remove the first n queued bytes, returned as ONE contiguous copy
    const out = new Uint8Array(n); let o = 0;
    while (o < n) {
      const c = this.q[0], avail = c.length - this.qOff, k = Math.min(avail, n - o);
      out.set(c.subarray(this.qOff, this.qOff + k), o); o += k;
      if (k === avail) { this.q.shift(); this.qOff = 0; } else this.qOff += k;
    }
    this.total -= n;
    return out;
  }
  push(chunk) {
    if (chunk && chunk.length) { this.q.push(chunk); this.total += chunk.length; }
    for (;;) {
      if (this.phase === 0) {                       // frame header
        if (this.total < 5) return;
        const magic = this._u32(0);
        if ((magic & SKIP_MAGIC_MASK) === SKIP_MAGIC) {
          if (this.total < 8) return;
          this.isZstd = false; this.frameLen = 8 + this._u32(4); this.phase = 2; continue;
        }
        if (magic !== MAGIC) throw new Error('zstd: stream is not at a frame boundary');
        const fhd = this._byte(4);
        if ((fhd >> 3) & 1) throw new Error('zstd: reserved frame-header bit set');
        const fcsFlag = fhd >> 6, single = (fhd >> 5) & 1;
        this.checksum = (fhd >> 2) & 1;
        const fcsSize = fcsFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
        this.cur = 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3] + fcsSize;
        this.isZstd = true; this.phase = 1;
      }
      if (this.phase === 1) {                       // blocks
        while (this.phase === 1) {
          if (this.total < this.cur + 3) return;
          const bh = this._byte(this.cur) | (this._byte(this.cur + 1) << 8) | (this._byte(this.cur + 2) << 16);
          const last = bh & 1, type = (bh >> 1) & 3, size = bh >>> 3;
          if (type === 3) throw new Error('zstd: reserved block type');
          this.cur += 3 + (type === 1 ? 1 : size);
          if (last) { this.frameLen = this.cur + (this.checksum ? 4 : 0); this.phase = 2; }
        }
      }
      if (this.phase === 2) {                       // whole frame queued?
        if (this.total < this.frameLen) return;
        const frame = this._take(this.frameLen);
        const z = this.isZstd;
        this._reset();
        if (z) this.onFrame(frame);
      }
    }
  }
  end() {
    if (this.total) throw new Error(`zstd: stream ended inside a frame (${this.total} bytes left)`);
  }
}

// STREAMING DECODER (replaces fzstd in the P2P streaming ingest). push() byte chunks; onPlain(Uint8Array) receives
// the decoded bytes in order. Each frame is buffered and decoded whole by `decompress` (zstdify), EXCEPT a frame
// that grows past maxBuffered while containing only raw/RLE blocks: older writers produced multi-GB raw-only
// frames (zstdify level 0 = raw blocks), so such a frame switches to streaming its block contents out directly,
// with no frame-sized buffer. A frame with a compressed block that exceeds maxBuffered is an error: current
// writers cap frames far below it.
export class StreamDecoder {
  constructor(onPlain, { decompress, maxBuffered = 64 * 1024 * 1024 } = {}) {
    if (typeof decompress !== 'function') throw new Error('StreamDecoder needs a decompress function');
    this.onPlain = onPlain; this.decompress = decompress; this.maxBuffered = maxBuffered;
    this.q = []; this.qOff = 0; this.total = 0;
    this._reset();
  }
  _reset() { this.phase = 0; this.cur = 0; this.hdrLen = 0; this.checksum = 0; this.isZstd = true; this.frameLen = 0; this.stream = false; this.compressed = false; }
  _byte(rel) { let r = rel + this.qOff; for (const c of this.q) { if (r < c.length) return c[r]; r -= c.length; } throw new Error('zstd: internal read past queue'); }
  _u32(rel) { return (this._byte(rel) | (this._byte(rel + 1) << 8) | (this._byte(rel + 2) << 16) | (this._byte(rel + 3) << 24)) >>> 0; }
  _take(n) {
    const out = new Uint8Array(n); let o = 0;
    while (o < n) {
      const c = this.q[0], avail = c.length - this.qOff, k = Math.min(avail, n - o);
      out.set(c.subarray(this.qOff, this.qOff + k), o); o += k;
      if (k === avail) { this.q.shift(); this.qOff = 0; } else this.qOff += k;
    }
    this.total -= n; return out;
  }
  _emitBlockAt0() {   // stream mode: the queue starts at a block header; emit and drop that block (returns false if incomplete)
    if (this.total < 3) return false;
    const bh = this._byte(0) | (this._byte(1) << 8) | (this._byte(2) << 16);
    const last = bh & 1, type = (bh >> 1) & 3, size = bh >>> 3;
    if (type === 2) throw new Error(`zstd: compressed frame larger than ${this.maxBuffered} bytes (writers must cap frames)`);
    if (type === 3) throw new Error('zstd: reserved block type');
    const body = type === 1 ? 1 : size;
    if (this.total < 3 + body) return false;
    this._take(3);
    const b = this._take(body);
    if (type === 1) { const out = new Uint8Array(size); out.fill(b[0]); if (size) this.onPlain(out); }
    else if (size) this.onPlain(b);
    if (last) { this.phase = 2; this.frameLen = this.checksum ? 4 : 0; }
    return true;
  }
  push(chunk) {
    if (chunk && chunk.length) { this.q.push(chunk); this.total += chunk.length; }
    for (;;) {
      if (this.phase === 0) {
        if (this.total < 5) return;
        const magic = this._u32(0);
        if ((magic & SKIP_MAGIC_MASK) === SKIP_MAGIC) {
          if (this.total < 8) return;
          this.isZstd = false; this.frameLen = 8 + this._u32(4); this.phase = 2; continue;
        }
        if (magic !== MAGIC) throw new Error('zstd: stream is not at a frame boundary');
        const fhd = this._byte(4);
        if ((fhd >> 3) & 1) throw new Error('zstd: reserved frame-header bit set');
        const fcsFlag = fhd >> 6, single = (fhd >> 5) & 1;
        this.checksum = (fhd >> 2) & 1;
        this.hdrLen = 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3] + (fcsFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcsFlag]);
        this.cur = this.hdrLen; this.phase = 1;
      }
      if (this.phase === 1 && this.stream) {
        while (this.phase === 1) if (!this._emitBlockAt0()) return;
      }
      if (this.phase === 1) {
        while (this.phase === 1 && !this.stream) {
          if (this.total < this.cur + 3) return;
          const bh = this._byte(this.cur) | (this._byte(this.cur + 1) << 8) | (this._byte(this.cur + 2) << 16);
          const last = bh & 1, type = (bh >> 1) & 3, size = bh >>> 3;
          if (type === 3) throw new Error('zstd: reserved block type');
          const body = type === 1 ? 1 : size;
          // advance only over a COMPLETE block, so a switch to streaming never meets a half-received one
          if (this.total < this.cur + 3 + body && this.cur + 3 + body <= this.maxBuffered) return;
          if (type === 2) this.compressed = true;
          if (this.cur + 3 + body > this.maxBuffered && !this.compressed) {
            // raw-only and too big to buffer: drop the header, emit the complete blocks parsed so far, stream the rest
            this._take(this.hdrLen); this.stream = true;
            const parsed = this.cur - this.hdrLen; let done = 0;
            while (done < parsed) { const before = this.total; if (!this._emitBlockAt0()) throw new Error('zstd: internal stream switch'); done += before - this.total; }
            break;
          }
          if (this.total < this.cur + 3 + body) {
            if (this.compressed) throw new Error(`zstd: compressed frame larger than ${this.maxBuffered} bytes (writers must cap frames)`);
            return;
          }
          this.cur += 3 + body;
          if (last) { this.frameLen = this.cur + (this.checksum ? 4 : 0); this.phase = 2; break; }
          if (this.compressed && this.cur > this.maxBuffered) throw new Error(`zstd: compressed frame larger than ${this.maxBuffered} bytes (writers must cap frames)`);
        }
        if (this.phase === 1) continue;
      }
      if (this.phase === 2) {
        if (this.stream) {
          if (this.total < this.frameLen) return;
          if (this.frameLen) this._take(this.frameLen);
          this._reset(); continue;
        }
        if (this.total < this.frameLen) return;
        const frame = this._take(this.frameLen);
        const z = this.isZstd; this._reset();
        if (z) { const plain = this.decompress(frame); if (plain.length) this.onPlain(plain); }
      }
    }
  }
  end() { if (this.total || this.phase !== 0) throw new Error(`zstd: stream ended inside a frame (${this.total} bytes left)`); }
}
