#!/usr/bin/env node
// db-holder.mjs — "who is holding the single SQLite connection RIGHT NOW?"
//
// The SQLite worker is synchronous: while a statement runs, the worker thread is BLOCKED and cannot
// answer any message (slow_op_log only records AFTER completion). The one channel that escapes the
// block is the CONSOLE: sqlite-worker.js logs `[q#N] START <sql-head>` synchronously BEFORE each
// statement blocks the thread, and `[q#N] END <ms> <sql-head>` after. A START with no matching END is
// the query holding the connection now.
//
// The SQLite worker is a NESTED worker inside the offscreen document, so it is NOT a top-level CDP
// target — we attach to the offscreen page and use Target.setAutoAttach to reach its workers, then
// subscribe to their consoles (this is the same offscreen→auto-attach path used for CPU profiling).
// It NEVER touches the DB, so it works during a wedge.
//
// Usage:
//   CfT_PORT=9223 node tools/db-holder.mjs [--watch-ms=6000]

import WebSocket from 'ws';

const PORT = process.env.CfT_PORT || process.env.CDP_PORT || '9222';
const WATCH_MS = Number((process.argv.find(a => a.startsWith('--watch-ms='))?.split('=')[1]) || 6000);

async function httpJson(path) {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`);
  return res.json();
}

async function main() {
  const targets = await httpJson('/json').catch(e => { console.error(`CDP ${PORT} unreachable: ${e.message}`); process.exit(1); });
  const offscreen = targets.find(t => (t.url || '').includes('offscreen') && t.webSocketDebuggerUrl);
  if (!offscreen) { console.error('No offscreen target found (extension not loaded?)'); process.exit(1); }

  const ws = new WebSocket(offscreen.webSocketDebuggerUrl);
  let id = 0;
  const send = (method, params, sessionId) => {
    const m = { id: ++id, method, params: params || {} };
    if (sessionId) m.sessionId = sessionId;
    ws.send(JSON.stringify(m));
    return m.id;
  };

  const started = new Map();  // seq -> {head, at}
  const ended = new Set();
  const slow = [];
  const startCount = { n: 0 };
  const START_RE = /\[q#(\d+)\] START (.*)/;
  const END_RE = /\[q#(\d+)\] END (\d+)ms (.*)/;
  const workerSessions = new Set();
  // Sample the true holder repeatedly: every 500ms, whatever query has been started-but-not-ended the
  // LONGEST is the current holder of the single connection. We record how long it stays the holder.
  const holderSamples = new Map();  // seq -> maxHeldMs

  ws.on('open', () => {
    // Auto-attach to nested workers (flatten = one ws, sessionId-tagged messages).
    send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  });

  ws.on('message', (buf) => {
    let msg; try { msg = JSON.parse(buf.toString()); } catch { return; }
    // A worker attached → enable Runtime on its session to receive console events.
    if (msg.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = msg.params;
      if (targetInfo.type === 'worker' || targetInfo.type === 'service_worker' || targetInfo.type === 'shared_worker') {
        workerSessions.add(sessionId);
        send('Runtime.enable', {}, sessionId);
      }
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
      const s = START_RE.exec(text);
      if (s) { started.set(s[1], { head: s[2], at: Date.now() }); startCount.n++; return; }
      const e = END_RE.exec(text);
      if (e) { ended.add(e[1]); slow.push({ seq: e[1], ms: Number(e[2]), head: e[3] }); }
    }
  });
  ws.on('error', (e) => { console.error('ws error:', e.message); });

  console.log(`Watching offscreen nested workers for ${WATCH_MS}ms on port ${PORT}...`);
  // Sample the front-of-queue holder every 500ms.
  const sampler = setInterval(() => {
    const now = Date.now();
    let oldest = null;
    for (const [seq, v] of started) {
      if (ended.has(seq)) continue;
      if (!oldest || v.at < oldest.at) oldest = { seq, ...v };
    }
    if (oldest) {
      const held = now - oldest.at;
      holderSamples.set(oldest.seq, Math.max(holderSamples.get(oldest.seq) || 0, held));
      holderSamples._lastHead = holderSamples._lastHead || {};
      holderSamples._lastHead[oldest.seq] = oldest.head;
    }
  }, 500);

  await new Promise(r => setTimeout(r, WATCH_MS));
  clearInterval(sampler);
  try { ws.close(); } catch {}

  console.log(`\n=== attached worker sessions: ${workerSessions.size}  |  queries seen (START): ${startCount.n} ===`);
  console.log('=== THE HOLDER over time — queries that sat at the FRONT of the queue longest ===');
  console.log('   (the single connection is held by exactly ONE query at a time; this is who it was)');
  const ranked = [...holderSamples.entries()].filter(([k]) => typeof k !== 'string' && k !== '_lastHead')
    .map(([seq, ms]) => ({ seq, ms, head: holderSamples._lastHead?.[seq] || '' }))
    .sort((a, b) => b.ms - a.ms);
  if (!ranked.length) console.log('  (nothing was mid-flight at any 500ms sample — DB was idle/fast)');
  for (const h of ranked.slice(0, 12)) console.log(`  q#${h.seq}  front-of-queue >=${h.ms}ms  ${h.head.slice(0,100)}`);

  console.log('\n=== recent COMPLETED slow ops (>=250ms) this window ===');
  if (!slow.length) console.log('  (none)');
  for (const s of slow.slice(-12)) console.log(`  q#${s.seq}  ${s.ms}ms  ${s.head.slice(0,100)}`);
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
