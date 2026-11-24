#!/usr/bin/env node
// backup-r-offline.mjs — dump the raw `r` capture table straight from the OPFS DB file on disk,
// bypassing the broken in-extension rExportRun (which wedges the single SQLite connection).
//
// WHY offline: the in-extension export path holds/starves the one SQLite connection capture needs,
// and — as of 2026-09 — wedges outright. Reading the OPFS file directly (with Chrome stopped so the
// SAH-pool handles are released) is safe, never touches the live connection, and cannot stall
// collection. This is the DEV/operator backup; the in-extension UI export still needs its own fix
// for end users, but this guarantees the r data is recoverable NOW.
//
// SAFETY: this is READ-ONLY against the DB. It copies the OPFS file, strips the 4096-byte SAH-pool
// header to a temp plain-SQLite file, opens it READ-ONLY, and streams `r` rows out as NDJSON.zst.
// It never writes to the live DB and never deletes anything.
//
// Usage:
//   node tools/backup-r-offline.mjs --out <file.ndjson.zst> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
//                                    [--id-from N] [--id-to N] [--profile <dir>]
//   Default range = ALL of r. For the "prior day" daily backup: --from/--to that date (UTC).
//
// REQUIRES Chrome (CfT) to be STOPPED first, or the OPFS file may be mid-write. The daily wrapper
// (tools/daily-backup.sh) should stop chrome, run this, then start chrome — the same pattern as
// build.sh. If chrome is up this still works on a copy but the copy may be a torn read; prefer stopped.
import { spawnSync } from 'node:child_process';
import { existsSync, statSync, openSync, readSync, writeSync, closeSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const OUT = opt('--out');
const FROM = opt('--from'); const TO = opt('--to');
const IDFROM = opt('--id-from'); const IDTO = opt('--id-to');
const HERE = dirname(fileURLToPath(import.meta.url));
const PROFILE = opt('--profile') || join(HERE, '..', '.cft-profile');
if (!OUT) { console.error('usage: backup-r-offline.mjs --out <file.ndjson.zst> [--from D --to D] [--id-from N --id-to N]'); process.exit(1); }

// Locate the live OPFS DB file (the SAH-pool payload). It is the ONE big file under File System/.
function findDbFile() {
  const fsdir = join(PROFILE, 'Default', 'File System');
  if (!existsSync(fsdir)) throw new Error('no File System dir under ' + PROFILE);
  // biggest regular file under File System is the DB
  const r = spawnSync('bash', ['-c', `find ${JSON.stringify(fsdir)} -type f -size +1M -printf '%s\\t%p\\n' 2>/dev/null | sort -rn | head -1`], { encoding: 'utf8' });
  const line = (r.stdout || '').trim().split('\n')[0];
  if (!line) throw new Error('no DB file (>1MB) found under ' + fsdir);
  return line.split('\t')[1];
}

// Verify chrome is not holding the file open (warn if it is).
function chromeHolding(dbFile) {
  const r = spawnSync('bash', ['-c', `fuser ${JSON.stringify(dbFile)} 2>/dev/null | grep -q . && echo HELD || echo free`], { encoding: 'utf8' });
  return (r.stdout || '').includes('HELD');
}

// --dbfile lets the caller pass a pre-made COPY of the OPFS file (r-backup-daily.sh copies it during
// a seconds-long pause, then dumps from the copy with chrome running). If given, we read that file
// and skip the live-file discovery + chrome-holding warning entirely.
const DBFILE_ARG = opt('--dbfile');
const dbFile = DBFILE_ARG || findDbFile();
console.log('[backup-r-offline] OPFS DB:', dbFile, `(${(statSync(dbFile).size / 1e9).toFixed(2)}GB)`, DBFILE_ARG ? '(from copy)' : '');
if (!DBFILE_ARG && chromeHolding(dbFile)) console.warn('[backup-r-offline] WARNING: chrome is holding the DB open — stop chrome for a clean read.');

// Strip the 4096-byte SAH-pool header into a temp plain-SQLite file (streamed, never whole-file in memory).
const tmp = mkdtempSync(join(tmpdir(), 'rbak-'));
const plain = join(tmp, 'r.sqlite');
{
  const src = openSync(dbFile, 'r');
  const dst = openSync(plain, 'w');
  const buf = Buffer.alloc(8 * 1024 * 1024);
  let pos = 4096; // skip SAH header
  for (;;) {
    const n = readSync(src, buf, 0, buf.length, pos);
    if (n <= 0) break;
    writeSync(dst, buf, 0, n);
    pos += n;
  }
  closeSync(src); closeSync(dst);
}

// Build the range filter (id bounds preferred; else ts).
const where = [];
if (IDFROM) where.push(`id >= ${Number(IDFROM)}`);
if (IDTO) where.push(`id <= ${Number(IDTO)}`);
if (FROM) where.push(`ts >= '${FROM.replace(/'/g, '')}'`);
if (TO) where.push(`ts <= '${TO.replace(/'/g, '')} 23:59:59'`);
const filter = where.length ? 'WHERE ' + where.join(' AND ') : '';

// Count first (sanity).
const cnt = spawnSync('sqlite3', ['-readonly', plain, `SELECT COUNT(*) FROM r ${filter}`], { encoding: 'utf8' });
const nRows = Number((cnt.stdout || '0').trim()) || 0;
console.log(`[backup-r-offline] rows to dump: ${nRows} ${filter || '(ALL)'}`);

// Stream rows as NDJSON via sqlite3 JSON, piped straight into zstd → the output file. Nothing buffers
// the whole result: sqlite3 emits row-by-row, zstd compresses streaming.
// `.mode json` emits a JSON array; we want NDJSON, so use json_object per row + newline via a query.
// SINGLE-LINE SQL — newlines in the string break the bash -c pipe (produced 0 rows silently).
const sql = `SELECT json_object('id',id,'ts',ts,'req_h',req_h,'resp_h',resp_h,'s',s,'v',v,'url',url,'method',method,'page_url',page_url,'tab_id',tab_id,'browser_ip',browser_ip,'user_agent',user_agent,'req_body',req_body,'op',op,'app',app,'origin',origin,'src_id',src_id,'nbytes',nbytes) FROM r ${filter} ORDER BY id;`;
const pipe = spawnSync('bash', ['-c',
  `sqlite3 -readonly -noheader ${JSON.stringify(plain)} ${JSON.stringify(sql)} | zstd -q -19 --long=27 -T0 -o ${JSON.stringify(OUT)} -f`],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (pipe.status !== 0) { console.error('[backup-r-offline] dump failed:', (pipe.stderr || pipe.stdout || '').slice(0, 400)); rmSync(tmp, { recursive: true, force: true }); process.exit(1); }

rmSync(tmp, { recursive: true, force: true });
const sz = existsSync(OUT) ? statSync(OUT).size : 0;
console.log(`[backup-r-offline] DONE: ${nRows} rows → ${OUT} (${(sz / 1e6).toFixed(1)}MB compressed). Restore with rbackup:import or a matching offline restore.`);
