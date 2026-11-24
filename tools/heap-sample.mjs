// Read-only heap sampler (tools/heap-watch.sh): offscreen main + every auto-attached target (SW, sqlite worker, sandbox). One line per target: ts target usedMB totalMB.
const PORT = process.env.CDP_PORT || 9223;
const t = await (await fetch('http://127.0.0.1:' + PORT + '/json')).json();
const off = t.find(x => x.url.includes('offscreen'));
if (!off) { console.log(new Date().toISOString(), 'no offscreen'); process.exit(0); }
const ws = new WebSocket(off.webSocketDebuggerUrl);
let id = 0; const pend = new Map(); const sessions = [];
ws.onmessage = e => { const d = JSON.parse(e.data); if (d.method === 'Target.attachedToTarget') sessions.push(d.params); if (d.id && pend.has(d.id)) { pend.get(d.id)(d.result || d.error); pend.delete(d.id); } };
const send = (m, p = {}, sessionId) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: m, params: p, ...(sessionId ? { sessionId } : {}) })); setTimeout(() => { if (pend.has(i)) { pend.delete(i); r({ timeout: true }); } }, 15000); });
ws.onopen = async () => {
  const ts = new Date().toISOString().slice(0, 19);
  const h = await send('Runtime.getHeapUsage'); console.log(ts, 'offscreen-main', (h.usedSize / 1e6).toFixed(0), (h.totalSize / 1e6).toFixed(0));
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await new Promise(r => setTimeout(r, 1500));
  for (const s of sessions) { const u = await send('Runtime.getHeapUsage', {}, s.sessionId); console.log(ts, s.targetInfo.type + ':' + s.targetInfo.url.split('/').pop().slice(0, 30), u.usedSize ? (u.usedSize / 1e6).toFixed(0) : '?', u.totalSize ? (u.totalSize / 1e6).toFixed(0) : '?'); }
  await send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
  ws.close(); process.exit(0);
};
