// Remote UI channel — lets a web UI (e.g. scraper.example.com) drive this engine's OWN dashboard.
//
// The engine dials OUT to a relay over a WebSocket (no inbound port, no CDP, no dev tooling) and:
//   • forwards each remote request into the SAME runtime message bus the extension dashboard uses
//     (chrome.runtime.sendMessage -> the SW handles or relays it), returning the reply;
//   • serves the extension's own files (fetch(chrome.runtime.getURL(path))) so the web page runs the
//     exact dashboard code this engine ships — no second build, no version skew;
//   • streams runtime BROADCASTS (p2p:state, snap progress, rbackup chunks, ...) back to the UI;
//   • bridges named runtime ports (e.g. 'llm-stream') for streaming features.
// Config lives in the DB (_meta): remote_ui_url (wss://…/relay/ext) and remote_ui_token. Absent = off.
// Reconnects with backoff forever, so it survives relay restarts, network blips and engine reboots.

const BCAST_RE = /(^|[:-])(state|progress|run-progress|download-done|done|chunk|share-state)$/;
let queryWorker = null, ws = null, cfg = null, backoff = 1000, started = false;
const ports = new Map();   // pid -> chrome.runtime.Port

const send = (o) => { try { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(o)); return true; } } catch {} return false; };
// LOST REQUESTS (2026-12-03): twice a relayed request got no answer at all (12-02 18:09Z scraper:list-summaries,
// 12-03 04:34Z snap:seed-histogram); the relay gave up after 180 s with a bare "timeout" while the DB was not blocked,
// and nothing on this side said why. chrome.runtime.sendMessage has no timeout (a handler that never answers leaves it
// pending for good), and send() dropped a reply silently when the socket had reconnected meanwhile. Now a request
// gets REQ_DEADLINE_MS (below the relay's 180 s) and a named error, and a hung, slow or undeliverable reply is
// logged in app_log (source remote-ui) with its message type and timing, so the next one shows where it stopped.
const REQ_DEADLINE_MS = 170_000, SLOW_REQ_MS = 30_000;
function logRemote(level, event, msg, fields) {
  try {
    queryWorker?.(`INSERT INTO app_log (scope, source, level, event, msg, fields) VALUES ('engine', 'remote-ui', ?, ?, ?, ?)`,
      [level, event, String(msg).slice(0, 300), JSON.stringify(fields || {})])?.catch?.(() => {});
  } catch {}
}
const isBroadcast = (m) => !!(m && typeof m.type === 'string' && BCAST_RE.test(m.type));

async function loadConfig() {
  try {
    // Bounded: an unanswered worker query must not stall the reconnect loop forever.
    const r = await Promise.race([
      queryWorker(`SELECT key, value FROM _meta WHERE key IN ('remote_ui_url','remote_ui_token')`, []),
      new Promise((_, rej) => setTimeout(() => rej(new Error('config read timeout')), 20_000)),
    ]);
    const kv = Object.fromEntries((r?.rows || []).map((x) => [x.key, x.value]));
    return kv.remote_ui_url && kv.remote_ui_token ? { url: kv.remote_ui_url, token: kv.remote_ui_token } : null;
  } catch (e) {
    console.warn('[remote-ui] config read failed:', e?.message || e);
    return cfg;   // keep the last known config rather than going dark on a slow DB
  }
}

function b64(buf) {
  const u8 = new Uint8Array(buf); let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

async function handle(m) {
  if (m.t === 'req') {
    const type = String(m.msg?.type || '?'), t0 = Date.now();
    let timer, reply;
    try {
      const deadline = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`no answer from the extension in ${REQ_DEADLINE_MS / 1000}s`)), REQ_DEADLINE_MS); });
      const result = await Promise.race([chrome.runtime.sendMessage(m.msg), deadline]);
      reply = { t: 'res', rid: m.rid, ok: true, result };
    } catch (e) {
      reply = { t: 'res', rid: m.rid, ok: false, error: String(e?.message || e) };
      if (Date.now() - t0 >= REQ_DEADLINE_MS) logRemote('warn', 'remote_ui.req_hung', `${type}: ${reply.error}`, { type, ms: Date.now() - t0 });
    } finally { clearTimeout(timer); }
    const ms = Date.now() - t0;
    if (!send(reply)) logRemote('warn', 'remote_ui.reply_dropped', `${type}: reply after ${ms} ms not delivered (relay socket not open)`, { type, ms });
    else if (ms >= SLOW_REQ_MS && ms < REQ_DEADLINE_MS) logRemote('info', 'remote_ui.req_slow', `${type} answered in ${ms} ms`, { type, ms });
  } else if (m.t === 'asset') {
    try {
      const r = await fetch(chrome.runtime.getURL(String(m.path || '').replace(/^\//, '')));
      send({ t: 'asset-res', rid: m.rid, status: r.status, ctype: r.headers.get('content-type') || '', b64: b64(await r.arrayBuffer()) });
    } catch (e) {
      send({ t: 'asset-res', rid: m.rid, status: 404, ctype: 'text/plain', b64: btoa(String(e?.message || e)) });
    }
  } else if (m.t === 'port-open') {
    const port = chrome.runtime.connect({ name: m.name || '' });
    ports.set(m.pid, port);
    port.onMessage.addListener((msg) => send({ t: 'port-msg', pid: m.pid, msg }));
    port.onDisconnect.addListener(() => { ports.delete(m.pid); send({ t: 'port-close', pid: m.pid }); });
  } else if (m.t === 'port-msg') {
    try { ports.get(m.pid)?.postMessage(m.msg); } catch {}
  } else if (m.t === 'port-close') {
    try { ports.get(m.pid)?.disconnect(); } catch {}
    ports.delete(m.pid);
  }
}

async function connect() {
  cfg = await loadConfig();
  if (!cfg) { setTimeout(connect, 60_000); return; }          // off until configured; re-check each minute
  // Offscreen documents expose only part of chrome.runtime — getManifest() is NOT available here
  // (it threw in onopen, so no hello was sent and the relay closed us with 4001). Read the file instead.
  let build = '', version = '';
  try { build = (await (await fetch(chrome.runtime.getURL('build-stamp.txt'))).text()).trim(); } catch {}
  try { version = (await (await fetch(chrome.runtime.getURL('manifest.json'))).json()).version || ''; } catch {}
  try { ws = new WebSocket(cfg.url); } catch (e) { console.warn('[remote-ui] bad url', e?.message); setTimeout(connect, 60_000); return; }
  ws.onopen = () => {
    backoff = 1000;
    send({ t: 'hello', token: cfg.token, version, extId: chrome.runtime.id, build });
    console.log('[remote-ui] connected to', cfg.url);
  };
  ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } handle(m); };
  ws.onclose = (e) => {
    for (const [, p] of ports) { try { p.disconnect(); } catch {} }
    ports.clear(); ws = null;
    console.warn(`[remote-ui] disconnected (${e.code}) — retry in ${backoff}ms`);
    setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 60_000);
  };
  ws.onerror = () => {};   // onclose follows and handles the retry
}

export function init(_queryWorker) {
  if (started) return; started = true;
  queryWorker = _queryWorker;
  // Broadcasts sent by OTHER contexts (the SW) arrive here; broadcasts THIS document sends do not
  // (a context never receives its own runtime messages), so tee our own sendMessage too.
  chrome.runtime.onMessage.addListener((msg) => { if (isBroadcast(msg)) send({ t: 'bcast', msg }); return false; });
  const orig = chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage = (msg, ...rest) => { if (isBroadcast(msg)) send({ t: 'bcast', msg }); return orig(msg, ...rest); };
  connect();
}
