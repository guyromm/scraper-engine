// Classify SAH-pool backing files by their 512-byte path header:
//   named   = path header non-empty (live virtual files: the DB, journal, etc.)
//   orphan  = path header empty (unused/abandoned slots — the explosion's 16GB litter)
// Chrome MUST be stopped. Read-only: only reports, deletes nothing.
import { readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';

const POOL = process.argv[2] || new URL('../.cft-profile/Default/File System/001/t', import.meta.url).pathname;
function walk(dir){const o=[];for(const e of readdirSync(dir,{withFileTypes:true})){const p=join(dir,e.name);if(e.isDirectory())o.push(...walk(p));else if(e.isFile())o.push(p);}return o;}

const files = walk(POOL);
const buf = Buffer.alloc(512);
const named = [], orphan = [], tooSmall = [];
let orphanBytes = 0, namedBytes = 0;
for (const f of files) {
  let sz; try { sz = statSync(f).size; } catch { continue; }
  if (sz < 4096) { tooSmall.push(f); continue; }
  const fd = openSync(f, 'r');
  try { readSync(fd, buf, 0, 512, 0); } finally { closeSync(fd); }
  const nul = buf.indexOf(0);
  const path = buf.toString('utf8', 0, nul === -1 ? 512 : nul).replace(/[^\x20-\x7e]/g, '');
  if (path.length > 0) { named.push({ f, sz, path }); namedBytes += sz; }
  else { orphan.push({ f, sz }); orphanBytes += sz; }
}

console.log(`total files: ${files.length}  (named=${named.length}, orphan=${orphan.length}, <4096B=${tooSmall.length})`);
console.log(`NAMED (live virtual files) — KEEP these: ${(namedBytes/1e6).toFixed(0)}MB`);
for (const n of named.sort((a,b)=>b.sz-a.sz)) console.log(`   KEEP ${(n.sz/1e6).toFixed(1)}MB  path='${n.path}'  ${n.f}`);
console.log(`ORPHAN (empty-path slots) — reclaimable: ${(orphanBytes/1e9).toFixed(2)}GB across ${orphan.length} files`);
console.log(`   biggest orphans:`);
for (const o of orphan.sort((a,b)=>b.sz-a.sz).slice(0,8)) console.log(`   DROP ${(o.sz/1e6).toFixed(1)}MB  ${o.f}`);
