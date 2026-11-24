#!/usr/bin/env node
// E2E TEST: a downloaded CONSUMER extension P2P-syncs the dev instance's enabled APPS + DATA, hands-off.
//
// Flow:
//   1. Preflight the DEV instance (default port 9223): read its P2P displayName, enabled apps, and per
//      snapshot-table row counts → the expected target state.
//   2. Build a CONSUMER payload = dev's built dist/ + a bootstrap.json that trusts the dev peer PEER-WIDE
//      (autoPullPeer.slug='*') and lists its tables for auto-download. (Byte-equivalent to what the
//      dashboard's downloadExtensionZip produces.)
//   3. Launch a CLEAN-PROFILE consumer Chrome (fresh profile dir + distinct debug port) loading the
//      consumer ext unpacked, via tools/e2e-consumer-sync.sh (mirrors tmux.sh's CfT recipe).
//   4. Wait, HANDS-OFF, for P2P to: discover the dev peer → auto-install+enable its apps → auto-download
//      its data (the trusted-peer auto-download path). NO manual p2p:download.
//   5. Assert the four success criteria: enabled-app set matches, installed_sha (app HEAD) matches,
//      snapshot row counts ≥ THRESHOLD of dev's, and the consumer's collector is REGISTERED.
//   6. Teardown: kill the consumer Chrome, remove its temp dirs. NEVER touch the dev instance/profile.
//
// Usage:  node tools/e2e-consumer-sync.mjs [--dev-port 9223] [--consumer-port 9333] [--timeout 900]
// Exit 0 on all-pass, non-zero on any failure. Standalone (raw CDP over the global WebSocket, no deps).

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, cpSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST = join(ROOT, 'dist');
const LAUNCHER = join(ROOT, 'tools', 'e2e-consumer-sync.sh');

// ---- args ----
const argv = process.argv.slice(2);
const argOf = (name, def) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
const DEV_PORT = Number(argOf('--dev-port', '9223'));
const CONSUMER_PORT = Number(argOf('--consumer-port', '9333'));
const TIMEOUT_S = Number(argOf('--timeout', '900'));       // 15 min default — P2P over public relays is slow
const ROW_THRESHOLD = Number(argOf('--row-threshold', '0.9'));

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- minimal CDP client (same idiom as tools/db.mjs) ----
async function pickTarget(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => null);
  if (!res) return null;
  // Prefer the offscreen doc (owns the DB + P2P), else dashboard host, else any extension page.
  // NEVER the service_worker (CDP Runtime.evaluate hangs on MV3 SWs).
  const off = res.find((t) => (t.url || '').includes('offscreen.html'));
  const dash = res.find((t) => (t.url || '').includes('host.html'));
  const ext = res.find((t) => (t.url || '').startsWith('chrome-extension://') && t.type === 'page');
  const t = off || dash || ext;
  return t?.webSocketDebuggerUrl || null;
}

// The dashboard host.html target — the extension PAGE that has the chrome.userScripts API (the offscreen
// doc does NOT). Used for the collector-registered assertion.
async function pickDashTarget(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => null);
  if (!res) return null;
  const dash = res.find((t) => (t.url || '').includes('host.html'))
    || res.find((t) => (t.url || '').startsWith('chrome-extension://') && t.type === 'page' && !(t.url || '').includes('offscreen'));
  return dash?.webSocketDebuggerUrl || null;
}

function evalOnTarget(wsUrl, expr, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { return reject(e); }
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('cdp eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true, timeout: timeoutMs - 500 } }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== 1) return;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (m.result?.exceptionDetails) return reject(new Error(m.result.exceptionDetails.exception?.description || 'eval exception'));
      resolve(m.result?.result?.value);
    };
    ws.onerror = (e) => { clearTimeout(timer); reject(new Error('ws error: ' + (e?.message || e))); };
  });
}

// Send a chrome.runtime message on a target and return its result (unwrapped).
async function sendMsg(port, msg, timeoutMs = 30000) {
  const ws = await pickTarget(port);
  if (!ws) throw new Error(`no CDP target on port ${port}`);
  const expr = `(async()=>{ try { const r = await chrome.runtime.sendMessage(${JSON.stringify(msg)}); return JSON.stringify(r ?? null); } catch(e){ return JSON.stringify({__err: String(e)}); } })()`;
  const raw = await evalOnTarget(ws, expr, timeoutMs);
  const parsed = raw ? JSON.parse(raw) : null;
  if (parsed && parsed.__err) throw new Error(parsed.__err);
  return parsed;
}
const dbQuery = async (port, sql, timeoutMs = 30000, params = []) => (await sendMsg(port, { type: 'db:query', sql, params }, timeoutMs))?.rows || [];

// Read the target state (enabled apps + per-table counts + installed_sha) from an instance.
async function readState(port, timeoutMs = 30000) {
  const displayName = (await dbQuery(port, `SELECT value AS v FROM _meta WHERE key='p2p_display_name'`, timeoutMs))[0]?.v || null;
  const scrapers = await dbQuery(port, `SELECT id, enabled, user_disabled, installed_sha FROM scraper WHERE id <> 'engine' ORDER BY id`, timeoutMs);
  const enabled = scrapers.filter((s) => s.enabled && !s.user_disabled).map((s) => s.id).sort();
  const shaBySlug = Object.fromEntries(scrapers.map((s) => [s.id, s.installed_sha]));
  const tablesResp = await sendMsg(port, { type: 'snap:tables' }, timeoutMs);
  const tables = tablesResp?.tables || [];
  const counts = {};
  for (const t of tables) {
    try { counts[t] = Number((await dbQuery(port, `SELECT count(*) AS c FROM "${t}"`, timeoutMs))[0]?.c || 0); }
    catch { counts[t] = null; }   // table may not exist yet on the consumer
  }
  return { displayName, enabled, shaBySlug, tables, counts };
}

let consumerProc = null, workDir = null;

function cleanup() {
  try { if (consumerProc && !consumerProc.killed) process.kill(-consumerProc.pid, 'SIGKILL'); } catch {}
  try { if (workDir && existsSync(workDir)) rmSync(workDir, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

async function main() {
  // 0. Sanity: dist must exist (the built extension the consumer copies).
  if (!existsSync(DIST)) { log('FAIL: dist/ not found — run ./build.sh first'); process.exit(2); }

  // 1. Preflight dev instance.
  log(`preflight dev instance (port ${DEV_PORT})…`);
  const dev = await readState(DEV_PORT).catch((e) => { log('FAIL: cannot read dev instance:', e.message); process.exit(2); });
  if (!dev.displayName) { log('FAIL: dev has no P2P displayName — connect P2P first (bootstrap impossible)'); process.exit(2); }
  if (dev.enabled.length === 0) { log('FAIL: dev has no enabled apps to sync'); process.exit(2); }
  log(`dev: displayName=${dev.displayName} enabledApps=[${dev.enabled}] tables=${dev.tables.length}`);
  log(`dev counts: ${JSON.stringify(dev.counts)}`);

  // 2. Build consumer payload = dist/ + bootstrap.json (trust dev peer-wide + auto-download its tables).
  workDir = mkdtempSync(join(tmpdir(), 'e2e-consumer-'));
  const extDir = join(workDir, 'consumer-ext');
  const profileDir = join(workDir, 'consumer-profile');
  cpSync(DIST, extDir, { recursive: true });
  const bootstrap = {
    autoPullPeer: { peer_label: dev.displayName, slug: '*', enabled: 1 },
    autoDownload: Object.fromEntries(dev.tables.map((t) => [t, { flavors: ['ids', 'data'] }])),
    generatedAt: 1,   // Date.now() unavailable here anyway; fixed value is fine for the guard
  };
  writeFileSync(join(extDir, 'bootstrap.json'), JSON.stringify(bootstrap, null, 2));
  log(`built consumer payload at ${extDir} (bootstrap trusts '${dev.displayName}', ${dev.tables.length} tables)`);

  // 3. Launch clean-profile consumer Chrome (detached process group so we can kill the whole tree).
  log(`launching consumer Chrome (port ${CONSUMER_PORT})…`);
  consumerProc = spawn('bash', [LAUNCHER, extDir, profileDir, String(CONSUMER_PORT)], { detached: true, stdio: 'inherit' });

  // 4. Wait for CDP to come up on the consumer.
  let up = false;
  for (let i = 0; i < 40; i++) {
    await sleep(2000);
    if (await pickTarget(CONSUMER_PORT).catch(() => null)) { up = true; break; }
  }
  if (!up) { log('FAIL: consumer Chrome did not expose CDP'); process.exit(2); }
  log('consumer CDP up — waiting for hands-off P2P sync…');

  // 5. Poll for sync progress until success or timeout.
  const deadline = Date.now() + TIMEOUT_S * 1000;
  let last = '';
  let sawPeer = false, bootstrapped = false;
  let lastCounts = {};          // remember last successfully-observed counts (a poll timeout
                                // during a heavy ingest is a SIGN of progress, not a reset)
  let staleTimeouts = 0;        // consecutive poll iterations that couldn't observe state
  while (Date.now() < deadline) {
    await sleep(8000);
    try {
      // Bootstrap applied?
      if (!bootstrapped) {
        const bp = (await dbQuery(CONSUMER_PORT, `SELECT value AS v FROM _meta WHERE key='bootstrap_applied'`))[0]?.v;
        if (bp) { bootstrapped = true; log('✓ bootstrap applied on consumer'); }
      }
      // Peer discovered?
      const st = await sendMsg(CONSUMER_PORT, { type: 'p2p:get-state' });
      const state = st?.state || st || {};
      const peers = Object.values(state.peers || {});
      if (!sawPeer && peers.some((p) => p.displayName === dev.displayName)) { sawPeer = true; log(`✓ discovered dev peer '${dev.displayName}'`); }
      // Consumer's current state.
      const cur = await readState(CONSUMER_PORT);
      staleTimeouts = 0;
      lastCounts = cur.counts;
      const appsMatch = JSON.stringify(cur.enabled) === JSON.stringify(dev.enabled);
      const rowsOk = dev.tables.every((t) => (dev.counts[t] || 0) === 0 || (cur.counts[t] || 0) >= dev.counts[t] * ROW_THRESHOLD);
      const remaining = Math.round((deadline - Date.now()) / 1000);
      const summary = `peer=${sawPeer} boot=${bootstrapped} apps=[${cur.enabled}] counts=${JSON.stringify(cur.counts)} dls=${(state.downloads || []).length} (${remaining}s left)`;
      if (summary !== last) { log('…', summary); last = summary; }
      if (appsMatch && rowsOk && cur.enabled.length > 0) { log('✓ apps + data reached target'); break; }
    } catch (e) {
      // A cdp-eval-timeout almost always means the consumer's single DB connection is busy
      // ingesting a large batch (a GOOD sign — data is flowing). Do NOT abandon: keep polling
      // until the real deadline. Just note it so a persistently-dead consumer is visible.
      staleTimeouts++;
      log(`… (consumer busy/ingesting — poll ${staleTimeouts}, last counts=${JSON.stringify(lastCounts)}):`, e.message);
    }
  }

  // 6. Final assertions.
  log('running final assertions…');
  // The consumer may still be finishing an ingest when the loop ends — a single readState could
  // hit a busy connection and time out. Retry a few times with a generous timeout so we assert on
  // the settled state, not a transient wedge.
  let cur = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try { cur = await readState(CONSUMER_PORT, 60000); break; }
    catch (e) { log(`… final readState attempt ${attempt} failed (${e.message}) — waiting for ingest to settle`); await sleep(15000); }
  }
  if (!cur) { log('FAIL: consumer never became responsive for final assertions'); process.exit(2); }
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok, detail }); log(`${ok ? 'PASS' : 'FAIL'} — ${name}: ${detail}`); };

  // a. Enabled-app set matches.
  check('enabled-app set matches', JSON.stringify(cur.enabled) === JSON.stringify(dev.enabled),
    `consumer=[${cur.enabled}] dev=[${dev.enabled}]`);

  // b. App code HEAD (installed_sha) matches per enabled app.
  const shaOk = dev.enabled.every((slug) => cur.shaBySlug[slug] && cur.shaBySlug[slug] === dev.shaBySlug[slug]);
  check('app code HEAD matches', shaOk,
    dev.enabled.map((s) => `${s}: ${String(cur.shaBySlug[s]).slice(0, 8)} vs ${String(dev.shaBySlug[s]).slice(0, 8)}`).join(', '));

  // c. Snapshot row counts within tolerance.
  const rowDetail = dev.tables.map((t) => `${t}: ${cur.counts[t] ?? 'none'}/${dev.counts[t]}`).join(', ');
  const rowsOk = dev.tables.every((t) => (dev.counts[t] || 0) === 0 || (cur.counts[t] || 0) >= dev.counts[t] * ROW_THRESHOLD);
  check(`snapshot rows ≥ ${ROW_THRESHOLD * 100}% of dev`, rowsOk, rowDetail);

  // d. Consumer collector registered (operational).
  let collectorRegistered = false, collDetail = 'no dashboard target for getScripts';
  try {
    // chrome.userScripts.getScripts() is available on the dashboard host.html PAGE (not the offscreen doc).
    const ws = await pickDashTarget(CONSUMER_PORT);
    if (ws) {
      const reg = await evalOnTarget(ws, `(async()=>{ try { if(!chrome.userScripts?.getScripts) return 'no-api'; const s=await chrome.userScripts.getScripts(); return JSON.stringify(s.map(x=>x.id)); } catch(e){ return 'err:'+e.message; } })()`, 15000);
      collDetail = String(reg);
      collectorRegistered = /facebook|collector/i.test(collDetail);
    }
  } catch (e) { collDetail = e.message; }
  check('consumer collector registered', collectorRegistered, collDetail);

  const allPass = results.every((r) => r.ok);
  log('');
  log(`E2E RESULT: ${allPass ? 'PASS ✅' : 'FAIL ❌'}  (${results.filter((r) => r.ok).length}/${results.length} checks)`);
  // Confirm dev instance untouched (still reachable + same enabled apps).
  try {
    const devAfter = await readState(DEV_PORT);
    if (JSON.stringify(devAfter.enabled) !== JSON.stringify(dev.enabled)) log('WARN: dev enabled-apps changed during run (unexpected)');
    else log('✓ dev instance untouched');
  } catch { log('WARN: could not re-read dev instance after run'); }

  cleanup();
  process.exit(allPass ? 0 : 1);
}

main().catch((e) => { log('FATAL:', e.stack || e.message); cleanup(); process.exit(2); });
