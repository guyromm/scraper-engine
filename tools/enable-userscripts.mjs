#!/usr/bin/env node
// Enable the per-extension "Allow User Scripts" toggle via CDP.
//
// chrome.userScripts (used to register DB-delivered collector scripts dynamically)
// is gated behind a toggle on chrome://extensions → <ext> → Details that Chrome
// requires a user to flip — it is NOT enabled by --load-extension, Developer mode,
// or editing Preferences. This drives the toggle through the real UI (the only
// thing Chrome honors). Idempotent: no-op if already on. Safe to run on every
// chrome startup (tmux.sh chrome worker calls it).
//
// Usage: node tools/enable-userscripts.mjs [extensionId]
import { readFileSync, readdirSync } from 'node:fs';

// Explicit override (arg/env) wins; otherwise the ID is DISCOVERED at runtime from
// the live Chrome (below). The old hardcoded fallback went stale when the unpacked
// extension's id changed (manifest key/path), silently leaving the "Allow User
// Scripts" toggle OFF → chrome.userScripts undefined → collectors never registered.
const EXT_ID_OVERRIDE = process.argv[2] || process.env.EXT_ID || null;

function candidatePorts() {
  const env = process.env.CfT_PORT || process.env.CDP_PORT;
  if (env) return [Number(env)];
  const ports = [];
  try {
    for (const pid of readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
      let cmd; try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
      if (cmd.includes('--scraper-engine-side-instance')) continue;   // a side instance (chrome-tiktok) is reached only via CfT_PORT
      const m = cmd.match(/--remote-debugging-port=(\d+)/);
      if (m) ports.push(Number(m[1]));
    }
  } catch {}
  return [...new Set(ports)];
}

// OPEN OUR OWN TAB — NEVER HIJACK AN EXISTING ONE (fixed 2026-08-11).
//
// This used to do `ts.find(t => t.type === 'page')`, i.e. grab whatever tab happened to be first
// and navigate it to chrome://extensions. That KILLED CHROME on a freshly-started browser: right
// after a restart the only page target IS the browser's single new-tab page, so the script
// navigated away the one tab keeping Chrome alive, toggled the extension (which reloads it), and
// Chrome shut down ~60-70s later with NO crash and NO error in its log.
//
// It never showed up before because the browser normally had ~184 tabs, so "the first page target"
// was never the last one. It only bites when tab count is low — i.e. exactly after a restart, when
// this script runs. Symptom seen: Chrome up ~64-76s, then a clean exit, repeatedly; collection dead.
//
// Fix: create a DEDICATED tab, use it, and close it when done. It also stops the script from
// stealing the user's tab and leaving it parked somewhere unexpected.
async function findPageTarget(port) {
  // PUT /json/new opens a tab we own. (CfT requires the URL as a query param.)
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
    if (r.ok) {
      const t = await r.json();
      if (t && t.webSocketDebuggerUrl) return { ...t, __ours: true };
    }
  } catch {}
  // Fallback: reuse an existing tab, but ONLY if closing/navigating it cannot leave Chrome with
  // zero tabs. With a single page target, navigating it is what caused the shutdown above.
  const ts = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const pages = ts.filter(t => t.type === 'page');
  if (pages.length <= 1) return null;   // refuse rather than risk killing the browser
  return pages[0];
}

// Discover our extension's id from a live chrome-extension:// target (dashboard /
// offscreen are always ours). Unpacked ids are 32 chars in [a-p].
async function discoverExtId(port) {
  try {
    const ts = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    for (const t of ts) {
      const m = (t.url || '').match(/^chrome-extension:\/\/([a-p]{32})/);
      if (m) return m[1];
    }
  } catch {}
  return null;
}

function cdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 1; const cbs = new Map();
    const t = setTimeout(() => reject(new Error('ws timeout')), 5000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve({
      call: (m, p = {}) => new Promise((res, rej) => { const i = id++; cbs.set(i, { res, rej }); setTimeout(() => rej(new Error('call timeout ' + m)), 15000); ws.send(JSON.stringify({ id: i, method: m, params: p })); }),
      close: () => ws.close(),
    }); });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('ws error')); });
    ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && cbs.has(m.id)) { const { res, rej } = cbs.get(m.id); cbs.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } });
  });
}

async function main() {
  let target = null, port = null;
  for (const p of candidatePorts()) {
    try { const t = await findPageTarget(p); if (t) { target = t; port = p; break; } } catch {}
  }
  if (!target) { console.error('[enable-userscripts] no page target / Chrome not reachable'); process.exit(1); }

  const EXT_ID = EXT_ID_OVERRIDE || await discoverExtId(port);
  if (!EXT_ID) { console.error('[enable-userscripts] could not discover extension id (no chrome-extension:// target open)'); process.exit(1); }

  const conn = await cdp(target.webSocketDebuggerUrl);
  try {
    await conn.call('Page.enable'); await conn.call('Runtime.enable');
    const startUrl = (await conn.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true })).result?.value || '';

    // Navigate to the extension detail page (where the toggle lives).
    await conn.call('Page.navigate', { url: `chrome://extensions/?id=${EXT_ID}` });
    await new Promise(r => setTimeout(r, 2500));

    const result = (await conn.call('Runtime.evaluate', {
      expression: `(() => {
        const mgr = document.querySelector('extensions-manager');
        if (!mgr) return 'no extensions-manager';
        const dv = mgr.shadowRoot.querySelector('extensions-detail-view');
        if (!dv) return 'no detail-view';
        const row = dv.shadowRoot.querySelector('#allow-user-scripts');
        if (!row) return 'no #allow-user-scripts toggle (permission missing?)';
        const tog = row.shadowRoot ? row.shadowRoot.querySelector('cr-toggle') : row.querySelector('cr-toggle');
        if (!tog) return 'no cr-toggle in row';
        if (tog.checked) return 'already-on';
        tog.click();
        return tog.checked ? 'enabled' : 'click-did-not-stick';
      })()`,
      returnByValue: true,
    })).result?.value;

    console.log(`[enable-userscripts] ${EXT_ID}: ${result}`);

    // Clean up the tab. If we OPENED it, close it. If we borrowed one, put it back where it was.
    // Never leave a tab parked on chrome://extensions.
    if (target.__ours) {
      try { await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`); } catch {}
    } else if (startUrl && !startUrl.startsWith('chrome://extensions')) {
      await conn.call('Page.navigate', { url: startUrl });
    }

    // The toggle only just made chrome.userScripts available — but the SW's own
    // boot-time registration already ran (with it undefined), and its retry path
    // (chrome.alarms / setInterval) does NOT fire reliably in this CfT service worker.
    // So we TRIGGER registration directly here, the reliable moment, right after the
    // toggle is on. Without this the collector never registers → no collection.
    if (result === 'enabled' || result === 'already-on') {
      await triggerCollectors(port).catch(e => console.error('[enable-userscripts] trigger:', e.message));
      process.exit(0);
    }
    process.exit(2);
  } finally { conn.close(); }
}

// Register the collector userScript directly in the service worker (the SW's own
// boot/alarm/timer registration is unreliable in this CfT setup — see triggerCollectors
// call site). Self-contained: fetches the built collector bundle and registers it for
// the yad2 host patterns. Retries until chrome.userScripts.getScripts() confirms it.
// NOTE: the matches/codeUrl mirror VALIDATION_COLLECTOR in src/background/index.js.
// VERIFY-ONLY. This used to FETCH `apps/yad2/content/index.js` from the extension and register a
// 'yad2-collector' itself. That path NO LONGER EXISTS (apps live in the DB, and yad2 is disabled), so
// every run failed with "Failed to fetch" and then "gave up after retries" — noise that masked real
// registration problems for a whole day.
// The engine registers collectors ITSELF from DB-stored app code (the `register-collectors` alarm in
// src/background/index.js). This tool's only remaining job is to flip the per-extension "Allow User
// Scripts" toggle (done above) and then CONFIRM the engine's own registration landed.
const COLLECTOR_REG = `(async()=>{try{
  if (!chrome.userScripts) return 'no-userScripts';
  await chrome.userScripts.configureWorld({ messaging: true }).catch(()=>{});
  const ids = (await chrome.userScripts.getScripts()).map(x => x.id);
  return ids.length ? 'registered:' + ids.join(',') : 'none-yet';
}catch(e){ return 'ERR ' + e.message; }})()`;

async function triggerCollectors(port) {
  // Wide window: at startup the SW target may not exist yet and the extension's
  // resources (the collector bundle) can 404 for several seconds before they're
  // serveable. Retry for ~60s so the auto-run reliably lands without a manual step.
  for (let attempt = 0; attempt < 30; attempt++) {
    await new Promise(r => setTimeout(r, 2000));
    let sw;
    try {
      const ts = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      // MUST filter to the EXTENSION's service worker. Sites we collect (WhatsApp, Instagram,
      // Facebook) register their OWN service workers, and a bare find(type==='service_worker')
      // frequently returns one of THOSE — where `chrome` is undefined, producing the misleading
      // "ERR chrome is not defined" and burning all 30 retries.
      sw = ts.find(t => t.type === 'service_worker' && (t.url || '').startsWith('chrome-extension://'));
    } catch { continue; }
    if (!sw) continue;
    let c;
    try { c = await cdp(sw.webSocketDebuggerUrl); } catch { continue; }
    try {
      const r = (await c.call('Runtime.evaluate', {
        expression: COLLECTOR_REG, awaitPromise: true, returnByValue: true,
      })).result?.value;
      console.log(`[enable-userscripts] collector register: ${r}`);
      // Success = ANY collector registered. This used to require 'yad2-collector' specifically —
      // but yad2 is disabled and the live collectors are facebook/instagram/whatsapp, so the check
      // could NEVER match: it retried 30x and logged "gave up after retries" even when registration
      // had actually SUCCEEDED. Never hardcode one app's name in a generic, multi-app check.
      if (typeof r === 'string' && r.startsWith('registered:') && /-collector/.test(r)) { c.close(); return; }
    } catch { /* retry */ } finally { try { c.close(); } catch {} }
  }
  console.warn('[enable-userscripts] collector register: gave up after retries');
}
main().catch(e => { console.error('[enable-userscripts]', e.message); process.exit(1); });
