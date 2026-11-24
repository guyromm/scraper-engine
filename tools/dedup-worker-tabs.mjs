#!/usr/bin/env node
// dedup-worker-tabs.mjs — close DUPLICATE worker tabs, keeping exactly ONE per worker marker.
// A fresh-boot race spawned 32 copies each of the 3 yad2 worker tabs (96 tabs) — a memory hazard
// that could crash Chrome. Closing tabs only DRIVES the browser (no data touched). Keeps the FIRST
// tab seen for each distinct (origin + worker-hash) key; closes the rest via CDP Target.closeTarget.
const PORT = process.env.CDP_PORT || '9223';
const DRY = process.argv.includes('--dry');
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const pages = list.filter(x => x.type === 'page');

// worker key = origin + the worker marker hash (so _w=1 vs _w=2 are distinct, but 32 copies of _w=1 collapse)
const keyOf = (url) => {
  const u = url || '';
  const m = (u.match(/[#&](_w|_fbw|_igw|_wi)=[^#&]*/g) || []).join('');
  if (!m) return null;               // not a worker tab — never touch
  return u.split('#')[0] + '::' + m;
};

const seen = new Map();
const toClose = [];
for (const p of pages) {
  const k = keyOf(p.url);
  if (!k) continue;                  // skip non-worker tabs (host page, newtab, etc.)
  if (seen.has(k)) toClose.push(p);  // duplicate → close
  else seen.set(k, p);               // first of its kind → keep
}

console.log(`worker keys kept: ${seen.size}, duplicates to close: ${toClose.length}${DRY ? ' (dry-run)' : ''}`);
for (const [k] of seen) console.log('  KEEP', k.slice(0, 80));
if (DRY) { console.log('dry-run: nothing closed'); process.exit(0); }

let closed = 0;
for (const p of toClose) {
  try { await fetch(`http://127.0.0.1:${PORT}/json/close/${p.id}`); closed++; }
  catch (e) { console.error('  close failed', p.id, e.message); }
  await new Promise(r => setTimeout(r, 30));
}
console.log(`closed ${closed} duplicate worker tabs`);
