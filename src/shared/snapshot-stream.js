// Streaming snapshot reader — decode a zstd-multi-frame JSONL file INCREMENTALLY from a
// byte stream, without ever holding the whole (multi-GB) file in memory OR staging a copy
// in OPFS. Runs in the DASHBOARD context (which owns the File); only small parsed row
// batches are shipped to the worker for INSERT.
//
// Dump writes independent zstd frames (each ≤ FRAME_RAW_LIMIT raw, magic 28 B5 2F FD).
// Frame ends are found by parsing the frame/block headers (StreamDecoder, src/shared/zstd-frames.js); each
// complete frame is decompressed, its JSONL parsed, its bytes dropped.
// Peak memory ≈ one compressed frame + one decompressed frame + one row batch.
import { zstdReady, zDecompress } from './zstd-codec.js';
import { StreamDecoder } from './zstd-frames.js';

const ZSTD_MAGIC = [0x28, 0xB5, 0x2F, 0xFD];
const dec = new TextDecoder();

function magicAt(buf, i) {
  return buf[i] === ZSTD_MAGIC[0] && buf[i + 1] === ZSTD_MAGIC[1]
    && buf[i + 2] === ZSTD_MAGIC[2] && buf[i + 3] === ZSTD_MAGIC[3];
}

// Concatenate a leftover Uint8Array with a new chunk (avoids per-chunk full realloc churn
// by only joining what we actually keep).
function concat(a, b) {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

/**
 * Stream JSONL records out of a zstd (multi-frame) or raw stream.
 *
 * @param {ReadableStream<Uint8Array>} stream  e.g. file.stream()
 * @param {(rows: object[]) => Promise<void>} onBatch  called with each batch of parsed
 *        RECORD rows (id-only rows are skipped). Awaited (back-pressure).
 * @param {object} [o]
 * @param {number} [o.batchSize=2000]  rows per onBatch call
 * @param {(n:{parsed:number,records:number,bytes:number}) => void} [o.onProgress]
 * @returns {Promise<{parsed:number, records:number, skippedIdOnly:number, bytes:number}>}
 */
export async function streamJsonlRecords(stream, onBatch, o = {}) {
  const batchSize = o.batchSize || 2000;
  const onProgress = o.onProgress || (() => {});
  const reader = stream.getReader();

  let buf = new Uint8Array(0);   // undecoded compressed bytes (leftover across chunks)
  let sawMagic = false;          // is this a zstd stream at all?
  let firstChecked = false;
  let lineLeftover = '';         // partial JSONL line across frame boundaries
  let batch = [];
  let parsed = 0, records = 0, skippedIdOnly = 0, bytes = 0;

  const emitLine = async (line) => {
    if (line.length === 0) return;
    parsed++;
    const row = JSON.parse(line);
    if (row._type === 'id') { skippedIdOnly++; return; }
    // Keep _table (the worker needs the target table); strip only _type. The worker
    // strips _table after routing.
    delete row._type;
    batch.push(row);
    records++;
    if (batch.length >= batchSize) { const b = batch; batch = []; await onBatch(b); }
  };

  // Parse decoded bytes as JSONL, honouring the cross-chunk line leftover. The decoder runs in STREAM mode: block
  // and chunk boundaries fall at arbitrary bytes and can split a multi-byte (Hebrew) character.
  const sdec = new TextDecoder();
  const parseDecoded = async (decodedU8, last = false) => {
    const text = lineLeftover + sdec.decode(decodedU8, { stream: !last });
    const lines = text.split('\n');
    lineLeftover = lines.pop();           // last is partial (or '' if ended on \n)
    for (const line of lines) await emitLine(line);
  };

  // FRAMES FOUND BY PARSING (2026-10-21, src/shared/zstd-frames.js), not by searching for the magic: a compressed
  // block can contain the magic bytes by chance. StreamDecoder decodes each frame whole with zstdify and streams a
  // multi-GB raw-only frame (older writers) without a frame-sized buffer.
  const decoded = [];
  await zstdReady();   // libzstd WASM decodes every frame (zstd-codec.js)
  const zd = new StreamDecoder((u8) => decoded.push(u8), { decompress: zDecompress });

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value && value.length) {
        bytes += value.length;
        buf = concat(buf, value);
      }

      if (!firstChecked && (buf.length >= 4 || done)) {
        firstChecked = true;
        sawMagic = buf.length >= 4 && magicAt(buf, 0);
      }
      if (!firstChecked) { if (done) break; continue; }

      if (!sawMagic) {
        // Raw (uncompressed) JSONL stream — decode incoming bytes directly.
        if (buf.length) { await parseDecoded(buf); buf = new Uint8Array(0); }
        if (done) { await parseDecoded(new Uint8Array(0), true); break; }
        onProgress({ parsed, records, bytes });
        continue;
      }

      if (buf.length) { zd.push(buf); buf = new Uint8Array(0); }
      for (const u8 of decoded.splice(0)) await parseDecoded(u8);
      onProgress({ parsed, records, bytes });
      if (done) { zd.end(); await parseDecoded(new Uint8Array(0), true); break; }
    }

    // Flush trailing partial line + final batch.
    if (lineLeftover.length > 0) await emitLine(lineLeftover);
    if (batch.length) { const b = batch; batch = []; await onBatch(b); }
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  return { parsed, records, skippedIdOnly, bytes };
}
