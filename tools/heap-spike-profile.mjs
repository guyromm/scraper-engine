// heap-spike-profile.mjs (#320): started by tools/heap-watch.sh when the offscreen main heap crosses HEAP_SPIKE_MB.
// Takes a CDP sampling heap profile of the offscreen document for DURATION_S seconds, COUNTING objects that GC already
// collected, so a short-lived huge allocation (the suspected OOM cause: one big postMessage payload) still shows up.
// No heap snapshot: a full snapshot of a 600 MB heap freezes the offscreen (the DB host) for many seconds.
// Writes .heap-watch/spike-<ts>.heapprofile (raw, opens in DevTools Memory tab) and spike-<ts>.txt (top allocators
// by self size, with their call path). Read-only: no Runtime.evaluate, no injection. A dev observation tool.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = process.env.CDP_PORT || 9223;
const DURATION_S = Number(process.env.DURATION_S || 60);
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', '.heap-watch');
mkdirSync(OUT, { recursive: true });
const t = await (await fetch('http://127.0.0.1:' + PORT + '/json')).json();
const off = t.find(x => x.url.includes('offscreen'));
if (!off) { console.log('heap-spike-profile: no offscreen target'); process.exit(1); }
const ws = new WebSocket(off.webSocketDebuggerUrl);
let id = 0; const pend = new Map();
ws.onmessage = e => { const d = JSON.parse(e.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d.result || { error: d.error }); pend.delete(d.id); } };
const send = (m, p = {}, ms = 30000) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: m, params: p })); setTimeout(() => { if (pend.has(i)) { pend.delete(i); r({ timeout: true }); } }, ms); });
ws.onopen = async () => {
  const ts = new Date().toISOString().slice(0, 19).replace(/:/g, '');
  const h0 = await send('Runtime.getHeapUsage');
  await send('HeapProfiler.enable');
  await send('HeapProfiler.startSampling', { samplingInterval: 32768, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  let peak = h0.usedSize || 0;
  for (let s = 0; s < DURATION_S; s += 5) {
    await new Promise(r => setTimeout(r, 5000));
    const h = await send('Runtime.getHeapUsage'); if (h.usedSize > peak) peak = h.usedSize;
  }
  const res = await send('HeapProfiler.stopSampling', {}, 60000);
  await send('HeapProfiler.disable');
  if (!res.profile) { console.log('heap-spike-profile: stopSampling failed', JSON.stringify(res).slice(0, 200)); process.exit(1); }
  writeFileSync(join(OUT, `spike-${ts}.heapprofile`), JSON.stringify(res.profile));
  // Aggregate self size per call frame, keep the heaviest path to it.
  const agg = new Map();
  const walk = (n, path) => {
    const f = n.callFrame; const name = `${f.functionName || '(anonymous)'} ${(f.url || '').split('/').pop()}:${f.lineNumber + 1}`;
    const p = path.concat(name);
    if (n.selfSize > 0) { const a = agg.get(name) || { self: 0, bestPath: null, best: 0 }; a.self += n.selfSize; if (n.selfSize > a.best) { a.best = n.selfSize; a.bestPath = p; } agg.set(name, a); }
    for (const c of n.children || []) walk(c, p);
  };
  walk(res.profile.head, []);
  const total = [...agg.values()].reduce((s, a) => s + a.self, 0);
  const top = [...agg.entries()].sort((a, b) => b[1].self - a[1].self).slice(0, 25);
  const lines = [`spike profile ${ts}Z, ${DURATION_S} s, offscreen used ${(h0.usedSize / 1e6).toFixed(0)} MB at start, peak ${(peak / 1e6).toFixed(0)} MB; sampled allocations ${(total / 1e6).toFixed(0)} MB (including GC-collected)`];
  for (const [name, a] of top) lines.push(`${(a.self / 1e6).toFixed(1).padStart(8)} MB  ${name}\n            via ${a.bestPath.slice(-6).reverse().join(' < ')}`);
  writeFileSync(join(OUT, `spike-${ts}.txt`), lines.join('\n') + '\n');
  console.log(lines.slice(0, 6).join('\n'));
  ws.close(); process.exit(0);
};
