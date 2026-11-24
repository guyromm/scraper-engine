// Extract the live SQLite DB directly from the SAH-pool backing files on disk
// (Chrome MUST be stopped). SAH-pool file layout (from @sqlite.org/sqlite-wasm):
//   bytes 0..511   : virtual path, NUL-padded ('/yad2.sqlite' for our DB; empty = unused/orphan slot)
//   bytes 512..515 : flags
//   bytes 516..523 : digest
//   byte  4096      : raw SQLite database content begins (HEADER_OFFSET_DATA = SECTOR_SIZE)
// So: find the backing file whose path-header == '/yad2.sqlite', copy from offset
// 4096 to EOF → a standalone .sqlite file. No messaging, no watchdog, no transfer
// through the extension layer.
import { readdirSync, statSync, openSync, readSync, closeSync, createReadStream, createWriteStream } from 'node:fs';
import { join } from 'node:path';

const POOL = process.argv[2] || new URL('../.cft-profile/Default/File System/001/t', import.meta.url).pathname;
const OUT = process.argv[3] || '/tmp/yad2-recovery.sqlite';
const DATA_OFFSET = 4096;
const TARGET_PATH = '/yad2.sqlite';

function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

const files = walk(POOL);
console.log(`scanning ${files.length} backing files for path-header '${TARGET_PATH}'...`);

const matches = [];
const buf = Buffer.alloc(512);
for (const f of files) {
  let sz;
  try { sz = statSync(f).size; } catch { continue; }
  if (sz < DATA_OFFSET) continue;  // too small to hold the header+data
  const fd = openSync(f, 'r');
  try {
    readSync(fd, buf, 0, 512, 0);
  } finally { closeSync(fd); }
  // path is NUL-terminated within the 512-byte field
  const nul = buf.indexOf(0);
  const path = buf.toString('utf8', 0, nul === -1 ? 512 : nul);
  if (path === TARGET_PATH) {
    matches.push({ f, sz, dataBytes: sz - DATA_OFFSET });
  }
}

if (matches.length === 0) {
  console.error('❌ no backing file with path-header /yad2.sqlite found. The DB slot may use a different name, or Chrome is still running (handles open).');
  process.exit(1);
}
if (matches.length > 1) {
  console.error('⚠ multiple matches (unexpected) — using the largest:');
  matches.forEach(m => console.error(`   ${m.f} (${(m.sz/1e6).toFixed(1)}MB)`));
}
matches.sort((a, b) => b.sz - a.sz);
const m = matches[0];
console.log(`found DB backing file: ${m.f}`);
console.log(`  backing size=${(m.sz/1e6).toFixed(1)}MB, data section=${(m.dataBytes/1e6).toFixed(1)}MB`);

// Stream bytes [4096 .. EOF) → OUT (the standalone .sqlite).
await new Promise((res, rej) => {
  const rs = createReadStream(m.f, { start: DATA_OFFSET });
  const ws = createWriteStream(OUT);
  rs.on('error', rej); ws.on('error', rej);
  ws.on('finish', res);
  rs.pipe(ws);
});
console.log(`✅ extracted → ${OUT}`);
