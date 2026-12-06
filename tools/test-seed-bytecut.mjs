// Proves byte-bounded seed data batches (board #7466): a real SQLite table whose row sizes jump from ~5 KB to ~600 KB
// (the fb_rgq case) is streamed through the seed writer; no data batch may carry more than SEED_BATCH_BYTES of column
// bytes plus one row, and every row must come out exactly once. Usage: node tools/test-seed-bytecut.mjs
import { DatabaseSync } from 'node:sqlite';
import { _streamTableAsZstdJsonl } from '../src/shared/virtual-torrent.js';
import { zstdReady } from '../src/shared/zstd-codec.js';
await zstdReady();
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE t (seen_at TEXT, token TEXT, v TEXT)');
const ins = db.prepare('INSERT INTO t VALUES (?, ?, ?)');
// 2000 small rows, then 300 big ones, then small again: the previous-batch average is wrong at each jump
const sizes = [...Array(2000).fill(5000), ...Array(300).fill(600000), ...Array(1000).fill(5000)];
sizes.forEach((n, i) => ins.run('2026-12-06 07:00:00', 'k' + i, 'x'.repeat(n)));
const LIMIT = 2 * 1024 * 1024; let maxBatch = 0, dataSelects = 0;
const queryFn = async (sql, params = []) => {
  const st = db.prepare(sql.replace(/\$\d+/g, '?'));
  const rows = st.all(...params);
  if (/^SELECT rowid AS "__rid"/.test(sql)) {
    dataSelects++;
    const b = rows.reduce((n, r) => n + Object.entries(r).reduce((m, [k, v]) => m + (k === '__rid' ? 0 : Buffer.byteLength(String(v ?? ''))), 0), 0);
    const last = rows.length ? Buffer.byteLength(rows.at(-1).v) : 0;
    ok(b - last < LIMIT, `batch of ${rows.length} rows starts under the cap (${b} bytes)`);
    maxBatch = Math.max(maxBatch, b);
  }
  return { rows };
};
const seen = new Set(); let lines = 0;
const dec = new TextDecoder();
const { zDecompress: zstdDecompress } = await import('../src/shared/zstd-codec.js');
for await (const chunk of _streamTableAsZstdJsonl(queryFn, 't', null, null, { maxRowid: sizes.length, flavor: 'data' })) {
  for (const l of dec.decode(zstdDecompress(chunk)).split('\n')) if (l) { lines++; seen.add(JSON.parse(l).token); }
}
ok(lines === sizes.length && seen.size === sizes.length, `every row exactly once (${lines} lines, ${seen.size} distinct)`);
ok(maxBatch < LIMIT + 600100, `largest batch ${maxBatch} bytes`);
console.log(`ok: ${pass} passed, ${fail} failed; ${dataSelects} data batches, largest ${(maxBatch / 1048576).toFixed(2)} MB`);
process.exit(fail ? 1 : 0);
