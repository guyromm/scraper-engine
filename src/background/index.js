// Service worker entry point.
// Routes messages between extension contexts, manages the offscreen document,
// and loads the appropriate network capture module for the current browser.

import { ensureOffscreen, MSG } from '../shared/messaging.js';
// ENGINE CAPABILITIES. Ask "can I do X?" (caps.debugger, captureBackend), not "am I on Firefox?".
// `isFirefox` is still exported for the few places where the ENGINE genuinely is the question
// (which module to load), but a check that is really about an API must use the capability — a
// Chromium build without chrome.debugger would sail past `!isFirefox` and then throw.
import { isFirefox, caps, captureBackend, heavyHost } from '../shared/browser-caps.js';
// Collector injection backend: chrome.userScripts on Chromium, browser.scripting on Firefox.
// Thin by design — the register/recovery LOGIC below stays exactly as it is; only the API calls
// are swapped. See src/shared/script-registry.js.
import {
  configureMessaging, getRegisteredScripts, unregisterScripts, registerScripts,
  registrationBackend, supportsRuntimeCode,
} from '../shared/script-registry.js';
// Heavy host (SQLite worker / P2P / compute). STATIC import — a dynamic one fails on Firefox because
// Vite inlines these modules into the single background bundle (see the note at the call site).
// ensureHeavyHost() no-ops on Chromium, so importing it here is free there.
import { ensureHeavyHost, sendToHeavyHost } from '../shared/heavy-host.js';

// ---- OFFSCREEN PORT STATE — MUST BE DECLARED BEFORE ANY chrome.* LISTENER REGISTRATION ----
// These four bindings back getOffscreenPort() / the offscreen relay. They are `let`/`const`, so they
// live in the temporal dead zone until this line evaluates.
//
// THE BUG THIS FIXES (2026-07-26): they used to be declared ~line 704, but listeners registered far
// earlier — chrome.runtime.onInstalled/onStartup (268/269), chrome.alarms.onAlarm (437) and
// chrome.tabs.onUpdated (535). An alarm survives a service-worker restart and fires IMMEDIATELY on
// wake, i.e. while this module is still evaluating. Its handler reached getOffscreenPort(), which
// read `offscreenPort` before the declaration ran, throwing
//   ReferenceError: Cannot access 'offscreenPort' before initialization
// (minified: "Cannot access 'M' before initialization" at background/index.js:50). That failure hit
// `scraper:runtimes`, so `_scraperRuntimes` stayed EMPTY — which meant NO capture config and NO
// worker tabs were ever launched. The collector was stone dead (0 reactions, 0 posts) while the
// database itself was perfectly healthy and answering queries, which made it look like a DB outage.
//
// RULE: any `let`/`const` reachable from a chrome.* event handler must be declared ABOVE every
// listener registration in this file. Function declarations hoist; `let`/`const` bindings do not.
let offscreenPort = null;
const portPending = new Map(); // msgId → sendResponse
let portMsgId = 1;
let _portWaiters = [];

// ---- Dynamic collector registration (multitenant validation) ----
// Instead of a static manifest content_scripts entry, the collection content script
// is registered at RUNTIME via chrome.userScripts, with its JS supplied as a STRING.
// This is the mechanism by which a scraper's collection code can live in the DB
// (here we fetch the built bundle as a stand-in for "code from the DB"). Proves
// dynamic, DB-delivered collection works under MV3 + <all_urls>.
//
// Per-scraper this would read manifest.collector.userScript + manifest.match.hosts;
// for the validation we use the yad2 collector + patterns.
// Collectors + capture config are DRIVEN BY THE INSTALLED SCRAPER'S MANIFEST (#29),
// not hardcoded here. The worker resolves each enabled scraper's manifest + collector
// code (DB package first, build-glob fallback) and the SW registers a userScript per
// scraper from manifest.collector.{id,codeUrl,matches,world,runAt}. The capture filter
// (host pattern, __NEXT_DATA__ extraction) comes from manifest.capture — see
// getCaptureConfigs(), consumed by capture-chrome.js.
//
// Latest runtimes fetched from the worker, cached for the capture module + alarm.
let _scraperRuntimes = [];           // [{ slug, manifest, collectorCode }]
// wi (worker index) → chrome tab id. Populated when worker tabs are launched; used by nav-cold to
// find the right worker tab AFTER it navigates to a permalink (which strips the #_wi hash, so URL
// matching fails). The tab id is the durable identity; the URL is not.
// PERSISTED IN chrome.storage.session (2026-10-11). It was an in-memory Map, emptied by every MV3 SW
// respawn (~1/min), so the worker-tab reconcile could not recognise the FB worker while it sat on a post
// permalink (no #_fbw marker): it created a fresh FB tab at the home page and CLOSED the real worker
// mid-collection, every 2-min ensure cycle (2026-10-11: react-goto -> 'loaded' on home, 1 of ~7 reaction
// navigations collected). Session storage survives SW respawns and is cleared on browser restart, when
// tab ids are reissued anyway. Writes are fire-and-forget; reads restore entries not set since boot.
const WTI_KEY = 'workerTabIds';
const _persistWorkerTabIds = () => {
  try { chrome.storage.session.set({ [WTI_KEY]: [...workerTabIds.entries()] }).catch(() => {}); } catch {}
};
const workerTabIds = new (class extends Map {
  set(k, v) { const changed = super.get(k) !== v; super.set(k, v); if (changed) _persistWorkerTabIds(); return this; }
  delete(k) { const had = super.delete(k); if (had) _persistWorkerTabIds(); return had; }
})();
const _workerTabIdsLoaded = (async () => {
  try {
    const d = await chrome.storage.session.get(WTI_KEY);
    for (const [k, v] of (d?.[WTI_KEY] || [])) if (!workerTabIds.has(k)) Map.prototype.set.call(workerTabIds, k, v);
  } catch {}
})();
let _collectorIds = ['yad2-collector']; // ids we manage (for getScripts checks); seeded with the legacy id

// CLICKING THE EXTENSION ICON OPENS THE DASHBOARD DIRECTLY (2026-08-06).
// There used to be a popup whose main content was an "Open dashboard" button — an extra click for
// the thing people actually want. Removing `action.default_popup` from the manifest makes Chrome
// fire this listener on click instead.
//
// MUST STAY AT MODULE TOP LEVEL. This first lived inside ensureCollectorsRegistered(), which is
// called on EVERY service-worker eval and re-affirmed by a 1-minute alarm heartbeat — so every call
// stacked ANOTHER listener and a single click opened the dashboard N times. MV3 listeners must be
// registered once, at the top level, on each SW eval.
//
// FOCUS AN EXISTING TAB rather than piling up duplicates: the dashboard is a long-lived page (it
// polls, and app dashboards keep state), so opening a fresh copy each click is worse than useless.
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('src/dashboard-host/host.html');
  try {
    // Match on the base url, ignoring the #hash — the dashboard stores its active view/sort/filter
    // there, so an exact-url match would miss a tab the user has simply navigated within.
    const tabs = await chrome.tabs.query({ url: url + '*' });
    if (tabs && tabs.length) {
      await chrome.tabs.update(tabs[0].id, { active: true });
      if (tabs[0].windowId != null) await chrome.windows.update(tabs[0].windowId, { focused: true });
      return;
    }
  } catch { /* query/update can fail on a torn-down tab — fall through and open a new one */ }
  try { await chrome.tabs.create({ url }); } catch (e) { console.warn('[background] open dashboard failed:', e.message); }
});

// chrome.userScripts is `undefined` until the "Allow User Scripts" toggle is on — dev
// flips it ~2s after launch (enable-userscripts.mjs). setTimeout retries are unreliable
// in MV3, so a chrome.alarms heartbeat re-affirms registration until it sticks —
// surviving the toggle race AND silent SW respawns. registerCollectors() is idempotent.
function ensureCollectorsRegistered() {
  // Re-affirm the heartbeat alarm on every SW eval (a single boot create was observed
  // not to survive a rebuild restart → heartbeat never fired → collection never healed).
  try { chrome.alarms.create('register-collectors', { periodInMinutes: 1 }); } catch {}
  // registrationBackend, not chrome.userScripts: on FF (browser.scripting) this must still run — it
  // also populates _scraperRuntimes, which capture reads. See _registerCollectorsImpl.
  if (registrationBackend !== 'none') registerCollectors().catch(() => {});
}
chrome.alarms?.onAlarm.addListener((a) => {
  // Re-affirm EVERY tick against the LIVE getScripts set (never a stale in-memory flag —
  // that bug once let the alarm skip re-registration forever after a registration loss).
  // SELF-HEAL THE EXPORT ALARM. `sync-push` is created once at module load; if the service worker was
  // respawned in a state where that failed (or a stray clear removed it), export would stay dead
  // until the next Chrome restart with NOTHING reporting it. Re-arm on the 1-min tick — alarms.create
  // on an existing alarm with the same period is a no-op, so this is free.
  if (a.name === 'ensure-offscreen') {
    // Callback form — this listener is not async.
    try {
      chrome.alarms.get('sync-push', (ex) => {
        if (!ex) {
          chrome.alarms.create('sync-push', { periodInMinutes: 10, delayInMinutes: 1 });
          console.warn('[background] sync-push alarm was MISSING — re-armed');
        }
      });
      chrome.alarms.get('priority-lists', (ex) => {
        if (!ex) {
          chrome.alarms.create('priority-lists', { periodInMinutes: 30, delayInMinutes: 1 });
          console.warn('[background] priority-lists alarm was MISSING — re-armed');
        }
      });
      chrome.alarms.get('import-lists', (ex) => {
        if (!ex) {
          chrome.alarms.create('import-lists', { periodInMinutes: 30, delayInMinutes: 2 });
          console.warn('[background] import-lists alarm was MISSING — re-armed');
        }
      });
      chrome.alarms.get('queue-remotes', (ex) => {
        if (!ex) {
          chrome.alarms.create('queue-remotes', { periodInMinutes: 5, delayInMinutes: 2 });
          console.warn('[background] queue-remotes alarm was MISSING — re-armed');
        }
      });
    } catch {}
  }
  if (a.name === 'register-collectors' && registrationBackend !== 'none') {
    // ALSO re-run if _scraperRuntimes is empty: the userScript registration is PERSISTED by
    // Chrome (survives SW restart), but _scraperRuntimes is in-memory SW state that resets
    // on suspend — and CAPTURE config (getCaptureConfigs) reads it. If it's empty, capture
    // has NO patterns → listing responses (_next/data) aren't captured even though the
    // collector still injects. So check BOTH: userScript presence AND runtimes populated.
    const runtimesEmpty = _scraperRuntimes.length === 0;
    getRegisteredScripts(_collectorIds)
      .then((scripts) => {
        // A SHORT/EMPTY set here is POSITIVE EVIDENCE the registration is missing — force past the
        // fingerprint guard, which would otherwise say "already registered" from a fingerprint that
        // survived the browser restart in chrome.storage.local (see the FORCE note in the impl).
        // runtimesEmpty alone is NOT evidence of lost scripts (it is in-memory SW state), so that
        // case stays unforced and the guard may legitimately skip the tab-disrupting re-register.
        const missing = !scripts || scripts.length < _collectorIds.length;
        if (missing || runtimesEmpty) { registerCollectors(missing).catch(() => {}); return; }
        // A NEWLY INSTALLED APP REV must reach the page (2026-10-11). Neither condition above fires
        // when an app push changes installed_sha while this SW stays alive: the in-memory runtimes
        // still hold the OLD collector code, so the fingerprint pre-gate says "unchanged" and the new
        // collector waited for an unrelated SW respawn (measured: facebook d0273b5 installed 14:42,
        // still running the old code 5+ min later). Compare the shas cheaply (one tiny indexed row
        // read); on a mismatch, re-fetch the runtimes and run an unforced register —
        // the fingerprint guard then re-registers only if the collector code actually changed.
        workerRequest({ type: 'db:query', sql: 'SELECT id, installed_sha FROM scraper WHERE enabled = 1', params: [] }, 15000)
          .then((res) => {
            const held = new Map(_scraperRuntimes.map(r => [r.slug, r.installedSha || null]));
            // A NEWLY ENABLED app counts too (2026-10-28): enabled through a path that bypasses the SW's post-enable
            // hook (ext-msg / P2P / a restore), it was never held, so `held.has` skipped it and its capture config
            // stayed unloaded — FB/IG tabs captured nothing until a forced re-register.
            const changed = (res?.rows || []).filter(r => !held.has(r.id) || held.get(r.id) !== (r.installed_sha || null));
            if (!changed.length) return;
            console.log('[background] app rev changed (' + changed.map(r => r.id + '@' + String(r.installed_sha).slice(0, 8)).join(', ') + ') — refreshing collectors');
            // Swap in the fresh runtimes BEFORE registering (never empty them: capture reads
            // _scraperRuntimes, and an empty array is dead capture for the whole refetch).
            return workerRequest({ type: 'scraper:runtimes' }, 15000).then((rt) => {
              if (rt?.runtimes?.length) _scraperRuntimes = rt.runtimes;
              return registerCollectors();
            });
          })
          .catch(() => {});
      })
      .catch(() => { registerCollectors(true).catch(() => {}); });
  }
});

// Capture configs for the network-capture module: one per enabled scraper, derived PURELY
// from manifest.capture (app-provided). No hardcoded fallback. CRITICAL: _scraperRuntimes
// is in-memory SW state that resets on MV3 suspend — if it's empty, capture has NO patterns
// and silently drops all listing data (the collector still injects, so it LOOKS fine). So:
//   - if empty, LAZILY self-heal (kick a runtimes refresh) + log LOUDLY (never silent).
let _captureEmptyWarned = 0;
let _lazyRefreshing = false;
export function getCaptureConfigs() {
  // CARRY THE SLUG (2026-08-09). The capture config previously dropped it, so capture-chrome.js
  // merged every scraper's hostPattern into ONE regex and could not tell which app a request
  // belonged to. r.app needs that attribution at insert time — the only alternative is
  // `page_url LIKE '%host%'`, a forbidden full scan of a 118 GB table.
  const cfgs = _scraperRuntimes
    .filter(r => r.manifest?.capture)
    .map(r => ({ ...r.manifest.capture, slug: r.slug }));
  if (cfgs.length === 0) {
    // Empty capture config = dead capture. Surface it and try to repopulate immediately,
    // rather than waiting for the ≤60s register-collectors alarm (a minute of lost data).
    const now = Date.now();
    if (now - _captureEmptyWarned > 10000) {
      _captureEmptyWarned = now;
      console.warn('[background] CAPTURE CONFIG EMPTY — _scraperRuntimes lost (SW restart?). No listing capture until repopulated. Refreshing…');
    }
    if (!_lazyRefreshing && registrationBackend !== 'none') {
      _lazyRefreshing = true;
      registerCollectors().catch(() => {}).finally(() => { _lazyRefreshing = false; });
    }
  }
  return cfgs;
}

// chrome.tabs.query match patterns for the enabled apps' collector pages — derived from
// each manifest's collector.matches (e.g. '*://*.yad2.co.il/*'). Used to find/heal/close
// worker tabs without hardcoding any app's host. Empty when no app is loaded.
export function getWorkerTabPatterns() {
  const pats = new Set();
  for (const r of _scraperRuntimes) {
    for (const m of (r.manifest?.collector?.matches || [])) pats.add(m);
  }
  return [...pats];
}

// ONE APP'S WORKER TABS (2026-11-13). The per-app recovery reload (reloadSlug) looked tabs up by
// manifest.collector.matches, and no app declares it (the collector then registers for *://*/*): the lookup was
// always empty, so a forced recovery re-registered and reloaded NOTHING. An app's tabs are the ones on its site (its
// declared matches, else its baseUrl host and subdomains), and of those ONLY ITS WORKER TABS: a tracked worker tab id
// or the app's worker marker in the URL. The user's own tabs on that site (their Facebook, their Instagram) are never
// reloaded: that would lose a half-written post (agent-a, review #33).
async function appWorkerTabs(rt) {
  let pats = rt?.manifest?.collector?.matches || [];
  if (!pats.length) {
    const base = rt?.manifest?.collection?.baseUrl || rt?.manifest?.collector?.baseUrl;
    let host = ''; try { host = new URL(base).host.replace(/^www\./, ''); } catch {}
    pats = host ? [`*://${host}/*`, `*://*.${host}/*`] : [];
  }
  if (!pats.length) return [];
  await _workerTabIdsLoaded;
  const tracked = new Set(workerTabIds.values());
  const marker = rt?.manifest?.collection?.workerHash || '_w';
  const tabs = await chrome.tabs.query({ url: [...new Set(pats)] });
  return tabs.filter((t) => {
    if (tracked.has(t.id)) return true;
    try { return new URLSearchParams((new URL(t.url).hash || '').replace(/^#/, '')).has(marker); } catch { return false; }
  });
}

// Per-SW-session nonce shared between a MAIN-world collector and its USER_SCRIPT DB bridge, so only
// code the engine injected (which carries this nonce) can drive DB queries through the bridge — not
// arbitrary page or 3rd-party script. Regenerated each SW boot; both scripts re-register together.
const _bridgeNonce = (() => {
  const a = new Uint8Array(16); crypto.getRandomValues(a);
  return [...a].map(b => b.toString(16).padStart(2, '0')).join('');
})();

// Code (USER_SCRIPT world) relaying a window.postMessage RPC to the worker DB and posting the reply
// back. Accepts db:query (returns {rows,columns}), db:exec ({changes}), db:exec-batch ({results}).
// Gated: message must be from THIS window and carry the shared nonce. Injected at document_start so
// the bridge is listening before the MAIN collector runs.
function dbBridgeCode(nonce) {
  return `(() => {
  'use strict';
  const NONCE = ${JSON.stringify(nonce)};
  const ALLOWED = new Set(['db:query', 'db:exec', 'db:exec-batch', 'log:write']);
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;                 // only same-window (our MAIN collector)
    const d = ev.data;
    if (!d || d.__wadb !== true || d.nonce !== NONCE) return;
    const { reqId, type, sql, params, statements } = d;
    if (!ALLOWED.has(type)) { window.postMessage({ __wadbReply: true, nonce: NONCE, reqId, error: 'type not allowed' }, '*'); return; }
    const msg = type === 'db:exec-batch' ? { type, statements } : { type, sql, params };
    chrome.runtime.sendMessage(msg).then(
      (result) => window.postMessage({ __wadbReply: true, nonce: NONCE, reqId, result: result ?? null }, '*'),
      (err) => window.postMessage({ __wadbReply: true, nonce: NONCE, reqId, error: String(err && err.message || err) }, '*')
    );
  });
})();`;
}

// Helper (MAIN world) prepended to a MAIN collector: window.__wadb(type, sql, params) → Promise of the
// worker's result (rows for db:query). Correlates replies by reqId; carries the shared nonce.
function mainWorldDbShim(nonce) {
  return `(() => {
  'use strict';
  const NONCE = ${JSON.stringify(nonce)};
  const pending = new Map();
  let seq = 0;
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__wadbReply !== true || d.nonce !== NONCE) return;
    const p = pending.get(d.reqId);
    if (!p) return;
    pending.delete(d.reqId);
    if (d.error) p.reject(new Error(d.error)); else p.resolve(d.result);
  });
  globalThis.__wadb = (type, sqlOrStatements, params) => new Promise((resolve, reject) => {
    const reqId = 'wadb_' + (++seq) + '_' + Date.now();
    pending.set(reqId, { resolve, reject });
    const base = { __wadb: true, nonce: NONCE, reqId, type };
    if (type === 'db:exec-batch') base.statements = sqlOrStatements; else { base.sql = sqlOrStatements; base.params = params || []; }
    window.postMessage(base, '*');
    setTimeout(() => { if (pending.has(reqId)) { pending.delete(reqId); reject(new Error('wadb timeout: ' + type)); } }, 30000);
  });
  globalThis.__wadbQuery = (sql, params) => globalThis.__wadb('db:query', sql, params).then(r => (r && r.rows) || []);
  globalThis.__wadbExec = (sql, params) => globalThis.__wadb('db:exec', sql, params);
  globalThis.__wadbBatch = (statements) => globalThis.__wadb('db:exec-batch', statements);
})();`;
}

// SERIALISE registerCollectors() (2026-08-01). It is called from many places — the 1-minute alarm,
// onInstalled/onStartup, the enable path, and the lazy self-heal in getCaptureConfigs() which fires
// on EVERY capture with an empty config. Each call awaits `scraper:runtimes` (up to 15s) before it
// reaches the fingerprint guard, so dozens of callers pile up inside that window, ALL see the
// pre-write state, and ALL re-register. Measured: 92 re-registrations in 60 SECONDS while the stored
// fingerprint and the live scripts were byte-identical — the guard was correct, it was simply raced.
// Every register() re-injects into open tabs, restarting the collector mid-cycle: 31 `loaded` marks
// and 16 tile-scroll timeouts in 12 minutes, with ZERO post visits completed.
// One in flight at a time; concurrent callers share its promise instead of stacking.
let _registerInFlight = null;
// force = the CALLER has positively established that the registration is missing (it read
// getScripts() and saw a short/empty set). The fingerprint guards inside the impl must NOT veto that
// — see the FORCE note at the guard for the outage this caused.
// COLLECTOR CODE FINGERPRINT = length + FNV-1a hash (2026-10-14). It was the code LENGTH alone, so a change
// that keeps the length never re-registered — not even a forced register: instagram 9e22b1c changed the
// minified REST gap 'Le=900*1e3' -> 'Le=720*1e3' (same length) and the live script stayed on the old pace.
// A 32-bit FNV-1a over a ~50 KB string is microseconds; length stays in the key for readability.
// The MAIN-world DB bridge/shim embeds a per-SW-boot random nonce (const NONCE = "<32 hex>";). Length-only
// fingerprints tolerated that by accident; a content hash must normalise it, or every SW respawn would read
// as a code change and re-inject into open tabs every minute (the churn documented above).
function codeFp(code) {
  const c = (code || '').replace(/const NONCE = "[0-9a-f]{32}";/g, 'const NONCE = "";');
  let h = 0x811c9dc5;
  for (let i = 0; i < c.length; i++) { h ^= c.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return c.length + '.' + h.toString(16);
}
async function registerCollectors(force = false, reloadSlug = null) {
  if (_registerInFlight) return _registerInFlight;
  _registerInFlight = (async () => {
    try { return await _registerCollectorsImpl(force, reloadSlug); }
    finally { _registerInFlight = null; }
  })();
  return _registerInFlight;
}
async function _registerCollectorsImpl(force = false, reloadSlug = null) {
  // GATE ON THE REGISTRATION BACKEND, NOT raw chrome.userScripts (2026-08-24). Firefox has NO
  // userScripts API — it registers collectors via browser.scripting. The old `!chrome.userScripts`
  // return bailed this ENTIRE function on FF, and since this is the ONLY path that populates
  // `_scraperRuntimes` (from scraper:runtimes), getCaptureConfigs() stayed empty forever →
  // inCaptureScope() returned false for every request → CAPTURE NEVER FIRED on Firefox (measured:
  // instagram requests seen by the webRequest listener, all rejected with n=0 configs). The runtime
  // fetch that feeds capture MUST run on every backend; only the script INJECTION differs (and the
  // script-registry already branches userScripts↔scripting internally).
  if (registrationBackend === 'none') {
    console.error('[background] no script-registration backend (neither userScripts nor scripting) — collectors cannot register');
    return;
  }
  const _hasUserScripts = registrationBackend === 'userScripts';
  // FAST PRE-GATE, BEFORE THE 15s RUNTIMES FETCH (2026-08-01).
  // The real guard lives after `scraper:runtimes`, which can take up to 15s. Callers arriving
  // AFTER an in-flight call completes therefore still walk the whole path and re-register even when
  // nothing changed — measured 8 re-registrations per minute with the stored fingerprint and the
  // live scripts BYTE-IDENTICAL. Each register() re-injects into open tabs, so the IG collector was
  // restarted mid-cycle (3 `loaded` marks immediately before every click) and never reached
  // collectLikers(): 2 clicks in 12 minutes produced ZERO liker outcomes.
  // Here we can decide cheaply: if the code we would register (from the runtimes we ALREADY hold)
  // matches the stored fingerprint AND Chrome still reports scripts present, there is nothing to do.
  // Deliberately requires live.length > 0 — an empty getScripts() (MV3 respawn) falls through to the
  // full path so a genuinely lost registration is still restored.
  try {
    if (force) throw new Error('force');   // skip BOTH fast pre-gates; go straight to a real register
    if (_scraperRuntimes.length) {
      const quickFp = _scraperRuntimes
        .filter((r) => r.collectorCode)
        .map((r) => `${r.slug}-collector:${codeFp(r.collectorCode)}`)
        .sort().join('|');
      const storedFp = (await chrome.storage.local.get('collector_fp'))?.collector_fp || null;
      if (quickFp && storedFp === quickFp) {
        const live = await getRegisteredScripts();
        if (live.length) return;   // already registered with identical code — do not disturb tabs
      }
    } else {
      // FRESH SERVICE WORKER: _scraperRuntimes is in-MEMORY state, so an MV3 respawn empties it and
      // the branch above cannot run at all. That is the common case here — the SW restarts about
      // once a minute, each restart logs `CAPTURE CONFIG EMPTY` and forces a full re-register, and
      // every register() RE-INJECTS into open tabs: 58 `loaded` marks and 40 tile-scroll timeouts in
      // 30 minutes with ZERO post clicks. The collector never survived long enough to work.
      // We do not need the runtimes to answer the question. Chrome itself still holds the
      // registration across an SW respawn, so compare the LIVE scripts against the fingerprint we
      // stored when we registered them. If they match, the registration is intact and re-doing it
      // would only disrupt tabs. Runtimes get repopulated by the normal path on the next tick.
      const live = await getRegisteredScripts();
      if (live.length) {
        const liveFp = live
          .map((s) => `${s.id}:${codeFp(s.js?.[0]?.code)}`)
          .sort().join('|');
        const storedFp = (await chrome.storage.local.get('collector_fp'))?.collector_fp || null;
        if (storedFp && storedFp === liveFp) {
          // REPOPULATE RUNTIMES, THEN RETURN. We must NOT just bail: the caller at the
          // ensure-collectors alarm invokes us BECAUSE _scraperRuntimes is empty, and
          // getCaptureConfigs() reads that same array — leaving it empty means capture has no
          // patterns and listing responses are silently dropped (dead capture that still LOOKS
          // healthy because the collector is injected). So refresh the in-memory runtimes, but skip
          // the unregister/register that would re-inject and restart every open worker tab.
          let codeChanged = false;
          try {
            const res = await workerRequest({ type: 'scraper:runtimes' }, 15000);
            if (res?.runtimes?.length) _scraperRuntimes = res.runtimes;
            // ...UNLESS THE COLLECTOR CODE ITSELF CHANGED (2026-10-11). A newly installed app rev
            // arrives here as fresh runtimes, and this branch used to return regardless — the live
            // scripts match the fingerprint because they are still the OLD code. Since the SW respawns
            // about once a minute, this was the path almost every tick took, so a pushed collector
            // (yad2 674a792, installed 14:50) stayed unregistered until an unrelated forced register or
            // a Chrome restart. Compare each USER_SCRIPT collector's new code length against its live
            // registration (MAIN-world code is wrapped at register time, so its length never matches
            // the raw code — skip it rather than re-register every tick); a mismatch falls through to
            // the full path below, whose own fingerprint check then does the real re-register.
            const liveLen = new Map(live.map((s) => [s.id, codeFp(s.js?.[0]?.code)]));
            for (const rt of _scraperRuntimes) {
              const col = rt.manifest?.collector;
              if (!col || !rt.collectorCode || (col.world || 'USER_SCRIPT') === 'MAIN') continue;
              const id = col.id || `${rt.slug}-collector`;
              if (liveLen.has(id) && liveLen.get(id) !== codeFp(rt.collectorCode)) { codeChanged = true; break; }
            }
          } catch {}
          if (!codeChanged) return;
          console.log('[background] collector code changed (new app rev) — re-registering');
        }
      }
    }
  } catch {}
  try {
    // Pull enabled scrapers' runtimes (manifest + collector code) from the worker. If
    // the worker isn't reachable yet (SW boot), keep the last-known runtimes so a retry
    // still registers something. The alarm heartbeat re-runs this until it sticks.
    try {
      const res = await workerRequest({ type: 'scraper:runtimes' }, 15000);
      if (res?.runtimes?.length) {
        _scraperRuntimes = res.runtimes;
        console.log(`[background] scraper:runtimes → ${res.runtimes.length} runtime(s): ${res.runtimes.map(r => r.slug + (r.manifest?.capture ? '(cap)' : '(NO-CAP)') + (r.collectorCode ? '' : '(NO-CODE)')).join(', ')}`);
      } else {
        console.warn(`[background] scraper:runtimes returned EMPTY (res=${JSON.stringify(res)?.slice(0, 120)}) — capture stays dead until this succeeds`);
      }
    } catch (e) {
      console.warn('[background] scraper:runtimes fetch FAILED (will retry):', e.message, '\nSTACK:', e.stack);
    }
    // BREAK-GLASS: drop apps listed in chrome.storage.local `app_block` (array of slugs).
    // An app whose PAGE kills the browser (WhatsApp: web.whatsapp.com takes the whole browser down
    // via the GPU/Mojo fault — see tmux.sh CHROME_EXTRA_FLAGS) creates a DEADLOCK: the engine opens
    // its worker tab on boot, Chrome dies seconds later, and the extension page never lives long
    // enough to disable the app in the DB. Storage is readable/writable over CDP without the DB, so
    // this is the one lever that can break that loop. It is a DEV/RECOVERY escape hatch, NOT a fix
    // and NOT a substitute for the app's user_disabled flag — clear it once the app is safe again.
    try {
      const blocked = (await chrome.storage.local.get('app_block'))?.app_block;
      if (Array.isArray(blocked) && blocked.length) {
        const before = _scraperRuntimes.length;
        _scraperRuntimes = _scraperRuntimes.filter(r => !blocked.includes(r.slug));
        if (_scraperRuntimes.length !== before) {
          console.warn(`[background] app_block active — dropped ${before - _scraperRuntimes.length} runtime(s): ${blocked.join(', ')}`);
        }
      }
    } catch {}

    if (!_scraperRuntimes.length) { console.warn('[background] no scraper runtimes yet — retry on next alarm'); return; }

    // USER_SCRIPT world keeps scripts isolated but able to chrome.runtime.sendMessage
    // back to the extension (the collector uses messaging to reach the DB).
    await configureMessaging();

    const scripts = [];
    const ids = [];
    // A MAIN-world collector (e.g. WhatsApp — its data lives in the page's own webpack modules, which
    // an isolated USER_SCRIPT world can't reach, and the page's CSP blocks injecting a main-world
    // <script> bridge) has NO chrome.runtime, so it can't reach the DB directly. For each such app we
    // ALSO register a small USER_SCRIPT "DB bridge" that relays a window.postMessage request/response
    // protocol to the worker (SELECTs return rows, not just writes). A per-registration NONCE is
    // shared MAIN↔bridge so arbitrary page/3rd-party JS can't drive the DB through the bridge.
    const bridgeMatchesByApp = {};   // slug → matches[] for apps needing the MAIN→DB bridge
    for (const rt of _scraperRuntimes) {
      const col = rt.manifest?.collector;
      if (!col || !rt.collectorCode) {
        console.warn(`[background] scraper '${rt.slug}' has no collector code/manifest — skipping`);
        continue;
      }
      const id = col.id || `${rt.slug}-collector`;
      const world = col.world || 'USER_SCRIPT';
      ids.push(id);
      let code = rt.collectorCode;
      if (world === 'MAIN') {
        // The MAIN collector reaches the DB via the bridge; hand it the shared nonce + the postMessage
        // RPC helper (prepended so the bundle can `await __wadb('db:query', sql, params)`).
        code = mainWorldDbShim(_bridgeNonce) + '\n' + code;
        bridgeMatchesByApp[rt.slug] = col.matches || [`*://*/*`];
      }
      // FIREFOX (scripting backend): collectors can't be code STRINGS — browser.scripting loads a
      // PACKAGED FILE by path. The FF build emits each enabled app's collector bundle to
      // `/collectors/<slug>.js` (web_accessible_resources'd). The path MUST be ROOT-RELATIVE (leading
      // slash) — a bare `collectors/…` resolves against the caller's dir and 404s. MAIN-world isn't
      // available on FF (script-registry maps it to ISOLATED); the packaged file cannot carry the
      // per-registration nonce shim, so a MAIN collector's DB bridge is a follow-up — the common
      // USER_SCRIPT→ISOLATED collector reaches the DB via chrome.runtime.sendMessage and works today.
      if (supportsRuntimeCode) {
        scripts.push({ id, matches: col.matches || [`*://*/*`], js: [{ code }], runAt: col.runAt || 'document_idle', world });
      } else {
        scripts.push({ id, matches: col.matches || [`*://*/*`], js: [`/collectors/${rt.slug}.js`], runAt: col.runAt || 'document_idle', world });
      }
    }
    // Register ONE USER_SCRIPT bridge per MAIN-world app (scoped to that app's match hosts).
    for (const [slug, matches] of Object.entries(bridgeMatchesByApp)) {
      const bid = `${slug}-dbbridge`;
      ids.push(bid);
      scripts.push({ id: bid, matches, js: [{ code: dbBridgeCode(_bridgeNonce) }], runAt: 'document_start', world: 'USER_SCRIPT' });
    }
    if (!scripts.length) { console.warn('[background] no registerable collectors'); return; }
    _collectorIds = ids;

    // Idempotent across SW restarts/rebuilds: replace any prior registration. Unregister by the
    // ACTUAL currently-registered ids (not the ids we're about to register) — chrome.userScripts
    // .unregister({ids}) REJECTS the whole call if ANY listed id is absent, so passing a stale set
    // (e.g. containing a bridge id that never registered) would abort the unregister, leaving the old
    // scripts in place → register() then dies on "Duplicate script ID". Querying the live set and
    // clearing exactly what exists makes register() always start from a clean slate.
    // DO NOT RE-REGISTER WHEN NOTHING CHANGED (2026-08-01).
    // This ran unregister+register on EVERY register-collectors tick — i.e. once a minute, forever.
    // chrome.userScripts.register() INJECTS INTO ALREADY-OPEN MATCHING PAGES, so each tick restarted
    // the collector script inside the live worker tab, wiping its in-progress cycle. Signature: a
    // `loaded` mark (emitted at script top level) every ~20-60s with NO Page.frameNavigated event at
    // all — 5 reloads in 3 minutes on a tab that never navigated. The IG collector needs ~12s to get
    // from claim to navigation, so it was killed mid-claim indefinitely: ZERO goto-post-inapp /
    // spa-route / goto-post-cold marks in 40 minutes while the claim query itself returned a valid
    // post in 312ms. It looked like a wedged claim; it was the engine restarting the script.
    // Compare the live registration against what we are about to register and skip the churn when it
    // already matches. The self-heal still works: if a script is missing or its code changed, the
    // sets differ and we re-register as before.
    // FINGERPRINT WHAT WE REGISTERED, IN STORAGE — NOT getScripts() ALONE (2026-08-01).
    // getScripts() returns ∅ inside this function every minute even though a direct call from a
    // devtools context returns both scripts consistently. The MV3 service worker suspends and
    // respawns constantly, and on respawn the API read here comes back empty — so a guard that
    // trusts it ALWAYS decides "nothing is registered", unregisters, and registers again. Chrome
    // RE-INJECTS on register(), which restarts the collector inside every open worker tab. The IG
    // collector needs ~35s per cycle and was being restarted every ~40s, so it never reached the
    // navigation step: ZERO goto-post-inapp / spa-route / goto-post-cold marks in 40+ minutes while
    // the claim query itself returned a valid post in 312ms. It looked like a wedged claim.
    // chrome.storage.local survives SW respawn, so record the id set + code sizes we last
    // registered and compare against that. Fall back to trusting getScripts() only when it actually
    // returns something (a genuinely different set still triggers a real re-register).
    const fingerprint = scripts
      .map(s => `${s.id}:${codeFp(s.js?.[0]?.code)}`)
      .sort().join('|');
    let stored = null;
    try { stored = (await chrome.storage.local.get('collector_fp'))?.collector_fp || null; } catch {}
    let live = [];
    try { live = await getRegisteredScripts(); } catch {}
    // TRUST THE STORED FINGERPRINT ALONE. Requiring `live.length` as corroboration defeated the
    // whole guard: getScripts() reads back EMPTY inside this function on a respawned SW (verified —
    // it returns both scripts when called from a devtools context at the same moment), so the
    // condition never held and we re-registered every tick anyway. The fingerprint is written only
    // after a register() actually succeeded, so if it matches, our scripts ARE registered.
    // Genuine loss is still handled: the caller re-registers when getScripts() shows a SHORT set
    // (index.js:91) and on install/startup/enable, and a code change alters the fingerprint.
    // Skip ONLY when the fingerprint matches AND Chrome still reports our ids. Trusting the
    // fingerprint alone broke recovery: tools/reload-collectors.mjs unregisters on purpose and then
    // nudges a re-register, but the stored fingerprint still matched, so this returned early and
    // left ZERO scripts registered ("no user scripts registered after nudge — collectors would be
    // DEAD"). getScripts() reading ∅ on a respawned SW is the case we must tolerate, NOT the case
    // where it returns a set that is genuinely missing our ids — so require a POSITIVE mismatch
    // (live.length > 0 and ids differ) to force the re-register, and treat ∅ as "cannot tell,
    // trust the fingerprint".
    const liveIds = live.map(s => s.id).sort().join('|');
    const wantIds = scripts.map(s => s.id).sort().join('|');
    const liveContradicts = live.length > 0 && liveIds !== wantIds;
    // FORCE OVERRIDES THE FINGERPRINT (2026-08-07). THIS GUARD CAUSED REPEATED TOTAL COLLECTION
    // OUTAGES, most recently ~2h20m after a power cut.
    // The chain: Chrome restarts → the userScript registration is GONE (getScripts() = []) → but
    // `collector_fp` lives in chrome.storage.local and SURVIVES the restart → so `stored ===
    // fingerprint` is true, and `liveContradicts` is FALSE because it requires `live.length > 0`
    // (an empty read was deliberately treated as "cannot tell, trust the fingerprint", to tolerate
    // getScripts() reading ∅ on a respawned SW). Both conditions therefore said "already registered"
    // while ZERO scripts existed. The register-collectors alarm detected the loss correctly every
    // minute and called us — and we returned early every minute, forever. Capture kept landing
    // page furniture, so it LOOKED alive while nothing was being collected.
    // The ambiguity is only in OUR read of getScripts(); the CALLER at the alarm already did that
    // read and established the set is short. When it says force, that is positive evidence of loss
    // and must beat a fingerprint that merely records what we registered before the restart.
    if (!force && stored === fingerprint && !liveContradicts) {
      return;   // already registered with identical code — re-registering would only disrupt tabs
    }
    const want = scripts.map(s => s.id).sort().join('|');
    const have = live.map(s => s.id).sort().join('|');
    const codeChanged = live.some((s) => {
      const nw = scripts.find(x => x.id === s.id);
      if (!nw) return true;
      try { return codeFp(s.js?.[0]?.code) !== codeFp(nw.js?.[0]?.code); }
      catch { return true; }
    });
    if (!force && have === want && !codeChanged) {
      return;   // already registered with identical code — re-registering would only disrupt tabs
    }
    // Say WHY we are about to disrupt every open worker tab. Without this the re-registration was
    // invisible: the collector kept restarting mid-cycle (a `loaded` mark with NO page navigation)
    // and there was no way to tell whether the id set or the code had changed, or which script.
    // Which apps' collector CODE changed since our last registration (from the stored fingerprint, which survives SW
    // respawns; getScripts() can read back empty). Their open tabs are reloaded below.
    const fpById = (s) => new Map(String(s || '').split('|').filter(Boolean).map((p) => { const i = p.lastIndexOf(':'); return [p.slice(0, i), p.slice(i + 1)]; }));
    const prevFp = fpById(stored), nextFp = fpById(fingerprint);
    const changedSlugs = stored ? _scraperRuntimes.map((rt) => rt.slug)
      .filter((slug) => {
        const rt = _scraperRuntimes.find((r) => r.slug === slug);
        const own = new Set([rt?.manifest?.collector?.id || `${slug}-collector`, `${slug}-dbbridge`]);   // exact ids: yad2 vs yad2-june
        return [...nextFp].some(([id, fp]) => own.has(id) && prevFp.get(id) !== fp);
      }) : [];
    console.warn(`[background] re-registering collectors (ids ${have || '∅'} -> ${want}, codeChanged=${codeChanged}) — open worker tabs will restart`);
    try {
      const present = live.map(s => s.id);
      if (present.length) await unregisterScripts(present);
    } catch (e) { console.warn('[background] pre-register unregister failed:', e?.message); }
    await registerScripts(scripts);
    // Remember exactly what we registered so the next tick (possibly on a freshly respawned SW,
    // where getScripts() reads back empty) can tell "already correct" from "genuinely missing".
    try { await chrome.storage.local.set({ collector_fp: fingerprint }); } catch {}
    const bridgeSlugs = Object.keys(bridgeMatchesByApp);
    console.log(`[background] registered ${scripts.length} script(s): ${ids.join(', ')}${bridgeSlugs.length ? ` (MAIN→DB bridge for: ${bridgeSlugs.join(', ')})` : ''}`);

    // RECOVERY REGISTRATION MUST RELOAD THE WORKER TABS (2026-08-07).
    // chrome.userScripts.register() injects into pages that navigate AFTERWARDS. A tab that was
    // ALREADY open when the registration was lost keeps running with no collector until something
    // reloads it — so registering alone leaves collection dead on exactly the tabs that matter.
    // This is the second half of the post-restart outage: `tools/reload-collectors.mjs` recovered it
    // only because it reloads tabs too, which is why a dev script was required to bring collection
    // back after every Chrome restart. Doing it here removes that crutch.
    // ONLY on a FORCED (recovery) registration: a routine re-register must never reload tabs, or we
    // resurrect the "collector restarted mid-cycle" bug documented at length above — that wiped the
    // IG collector's in-progress cycle every tick and produced ZERO liker outcomes.
    // reloadSlug: a recovery for ONE silent app reloads only THAT app's tabs. Reloading every app's tabs killed the
    // healthy collectors mid-cycle (2026-11-04: hulyo, silent ~60 min between visits by design, forced this every
    // 30 min since 10-30 and each time cut IG's keyword-search replay short — 'מרק סלק' stopped at page 70 of 100).
    // AN APP UPDATE RELOADS THAT APP'S TABS (2026-11-13). Re-registering a changed collector stopped the copy running
    // in the open worker tab and did not inject the new one: daka90's tab sat on its page from 16:21 with no collector
    // after its update at 16:43 (no `loaded` mark, no round at 17:21), while hulyo and lastminute, unchanged, ran on.
    // Only the changed apps' tabs reload, so the other collectors keep their cycle.
    if (!force && changedSlugs.length) {
      try {
        let n = 0;
        for (const slug of changedSlugs) {
          const tabs = await appWorkerTabs(_scraperRuntimes.find((r) => r.slug === slug));
          for (const t of tabs) { try { await chrome.tabs.reload(t.id); n++; } catch {} }
        }
        console.log(`[background] collector code changed for ${changedSlugs.join(', ')} → reloaded ${n} tab(s) so the new code runs`);
      } catch (e) { console.warn('[background] changed-collector tab reload failed:', e.message); }
    }
    if (force) {
      try {
        const rts = reloadSlug ? _scraperRuntimes.filter(r => r.slug === reloadSlug) : _scraperRuntimes;
        const tabs = [...new Map((await Promise.all(rts.map(appWorkerTabs))).flat().map((t) => [t.id, t])).values()];
        let n = 0;
        for (const t of tabs) { try { await chrome.tabs.reload(t.id); n++; } catch {} }
        console.log(`[background] recovery register → reloaded ${n} worker tab(s) so the collectors actually inject`);
      } catch (e) { console.warn('[background] recovery tab reload failed:', e.message); }
    }
  } catch (e) {
    console.error('[background] registerCollectors FAILED:', e.message, e.stack);
  }
}

// ---- Offscreen document lifecycle ----

// Ensure offscreen document is alive and open dashboard on startup.
// onInstalled fires on first install / version bump; onStartup on every browser launch.
async function onBoot() {
  ensureCollectorsRegistered();
  await ensureOffscreen();
  // Reuse existing dashboard tab if one is already open. The dashboard is served by the
  // app-agnostic HOST (host.html), which loads the enabled app's dashboard bundle from its
  // DB package into a sandboxed iframe. The engine ships no app UI.
  const dashUrl = chrome.runtime.getURL('src/dashboard-host/host.html');
  const existing = await chrome.tabs.query({ url: dashUrl + '*' });
  if (existing.length > 0) {
    await chrome.tabs.reload(existing[0].id);
    await chrome.tabs.update(existing[0].id, { active: true });
  }
  // DO NOT AUTO-OPEN THE DASHBOARD (2026-07-29).
  // onBoot fires on every onInstalled AND onStartup — i.e. every Chrome restart and every extension
  // reload — so this spawned a dashboard tab again and again. It caused FIVE separate capture
  // outages today: the dashboard polls the DB continuously (and defaulted to the snapshots/network
  // view, one of the heaviest), which starves the SINGLE SQLite connection that capture, the
  // collectors' diag writes and the snapshot tick all share. Measured each time: closing the tabs
  // took a query from >105s (timing out) to 92ms, and capture resumed immediately.
  // The dashboard is a DEBUG surface, not part of collection — it must be opened deliberately
  // (toolbar action / chrome-extension://<id>/src/dashboard-host/host.html), never on its own.
}
chrome.runtime.onInstalled.addListener(onBoot);
chrome.runtime.onStartup.addListener(onBoot);

// CRITICAL: MV3 silently respawns the service worker (~30s idle) firing NO lifecycle
// event, which previously LOST the userScripts registration → collection silently
// died until the next onInstalled/onStartup. So register at TOP-LEVEL too: this runs
// on every SW script evaluation, including silent respawns. Idempotent + retries until
// the "Allow User Scripts" toggle makes chrome.userScripts available.
// Create the retry alarm SYNCHRONOUSLY at top level (every SW eval) so it exists even
// if the immediate attempt fails or the SW suspends mid-async.
try { chrome.alarms.create('register-collectors', { periodInMinutes: 1 }); } catch {}
ensureCollectorsRegistered();

// ---- Self-heal orphaned worker tabs after an extension reload ----
// chrome.runtime.reload() (dev rebuild via build-stamp poll, restore, or update)
// restarts the service worker but fires NO lifecycle event (onInstalled/onStartup)
// and does NOT re-inject content scripts into already-open yad2 tabs. Those tabs keep
// showing the feed but stop collecting until reloaded. chrome.storage.session is wiped
// on every extension reload/update, so an unset guard flag means "fresh extension
// lifetime" — the moment to re-inject. We ping each yad2 tab and reload only the
// orphaned ones (a freshly restored tab on browser startup still has a live script).
async function selfHealWorkerTabs() {
  try {
    const FLAG = 'selfHealRan';
    const ses = await chrome.storage.session.get(FLAG);
    if (ses[FLAG]) return;                  // already healed this extension lifetime
    await chrome.storage.session.set({ [FLAG]: true });

    const pats = getWorkerTabPatterns();
    if (!pats.length) return;   // no app loaded → no worker tabs to heal
    const tabs = await chrome.tabs.query({ url: pats });
    let healed = 0;
    for (const tab of tabs) {
      if (await contentScriptAlive(tab.id)) continue;   // still injected — leave it
      console.log(`[background] self-heal: reloading orphaned worker tab ${tab.id} (${tab.url})`);
      await chrome.tabs.reload(tab.id).catch(() => {});
      healed++;
    }
    if (tabs.length) console.log(`[background] self-heal: reloaded ${healed}/${tabs.length} worker tab(s)`);
  } catch (err) {
    console.warn('[background] selfHealWorkerTabs failed:', err?.message);
  }
}

// A live content script answers { pong: true } synchronously. Only a real pong
// counts as alive: an ORPHANED content script (extension reloaded out from under it)
// may still have its old onMessage listener attached, so sendMessage yields
// "message port closed" rather than "Receiving end does not exist" — but it can no
// longer respond. Treating only a genuine pong as alive avoids that false positive.
function contentScriptAlive(tabId) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      chrome.tabs.sendMessage(tabId, { type: 'ping' }, (resp) => {
        void chrome.runtime.lastError;       // consume to silence unchecked-error warning
        done(!!(resp && resp.pong === true)); // anything but a real pong → reload it
      });
    } catch { done(false); }
    setTimeout(() => done(false), 1000);     // no answer in time → treat as orphaned
  });
}

// Run on every service-worker startup (including the cold start after a reload,
// which fires no lifecycle event). The session-flag guard makes it a no-op on
// ordinary SW wake-ups within the same extension lifetime.
selfHealWorkerTabs();

// ---- Ensure worker tabs exist (heartbeat-driven, dup-safe) ----
// autoLaunchWorkerTabs() (offscreen boot) runs ONCE; a worker tab lost afterward is never recreated,
// so a 2-min alarm re-checks. BUT the check must be dup-safe: naively asking the offscreen to
// relaunch every 2 min RACED itself when the DB was slow — autoLaunchWorkerTabs()'s DB reads took
// >2 min, so successive alarms overlapped and each CREATED a fresh worker tab (observed: 3 duplicate
// #_fbw tabs, 3 collectors hammering the single-connection DB → the very DB-slow the alarm was meant
// to survive). Fix: (1) a re-entrancy guard so only one ensure runs at a time; (2) a CHEAP tab-count
// check first (chrome.tabs.query, no DB) — only kick the expensive offscreen relaunch when a worker
// tab is genuinely MISSING. When one already exists, this is a pure no-op with zero DB load.
let _ensuringWorkerTabs = false;
let _launchChain = Promise.resolve();   // serializes launch-worker-tabs handling (see the LAUNCH_WORKER_TABS dispatch)
let _rbXfers = null;   // in-flight r-backup multi-message download transfers, keyed by xferId
// Hosts that mean "a bot wall is holding this tab", not "the page is loading".
// Detected by ORIGIN because the interstitial's markup/title changes but the host does not — the
// same reason the yad2 collector's isBotWallOrigin() checks the hostname (apps/yad2/content/index.js).
const BOT_WALL_HOSTS = [/(^|\.)perfdrive\.com$/i];

// BOT-WALL COOLDOWN (2026-09-24). PerfDrive/Radware is an IP/behaviour wall, not a solvable puzzle:
// waiting for a human to "clear the challenge" (the old policy) meant yad2 sat DEAD on a stranded
// perfdrive tab indefinitely — measured 0 captures for ~29h with the tab just hanging there. The right
// unattended behaviour is the collector-rules one: a dead/blocked page is an EXIT, not a wait — CLOSE
// the walled tab, back OFF for a cooldown, then RETRY from a fresh tab (a fresh navigation after a pause
// often clears the wall). We hold the walled app's worker slot back ONLY while its cooldown is active;
// when it expires ensureWorkerTabsPresent relaunches the slot. Per-marker so a yad2 wall never blocks
// FB/IG. Cooldown is stored in _meta ('bot_wall_cooldown:<marker>' = epoch-ms until which to hold).
const BOT_WALL_COOLDOWN_MS = 10 * 60 * 1000;   // 10 min back-off before retrying a walled slot
const BOT_WALL_COOLDOWN_MAX_MS = 120 * 60 * 1000;   // cap of the doubling back-off
const BOT_WALL_STREAK_RESET_MS = 60 * 60 * 1000;    // wall >1h after the last back-off ended = fresh streak
const _botWallStreak = new Map();                    // marker -> { n, endedAt } (mirrored in _meta bot_wall_streak:*)
// In-memory mirror of the active cooldowns so the hot ensure-path costs no DB read; the DB copy
// (written on arm) is the source of truth that survives an SW respawn and is loaded on boot.
const _botWallCooldownUntil = new Map();        // marker (e.g. '_w') -> epoch-ms
function botWallCooldownActive(marker) {
  const until = _botWallCooldownUntil.get(marker) || 0;
  return until > Date.now();
}
// Load durable per-marker cooldowns from _meta into the in-memory mirror (on boot / SW respawn), so a
// restart mid-cooldown still honours the back-off instead of immediately relaunching into the wall.
let _botWallCooldownsLoaded = false;
async function loadBotWallCooldowns() {
  if (_botWallCooldownsLoaded) return;
  try {
    const r = await workerRequest({
      type: 'db:query',
      sql: `SELECT key, value FROM _meta WHERE key LIKE 'bot_wall_cooldown:%' OR key LIKE 'bot_wall_streak:%'`,
    }, 10000);
    if (r?.error) throw new Error(r.error);   // {error} reply (DB offline at boot) is a FAILED read, not an empty one
    // Mark loaded only on a SUCCESSFUL read (2026-10-09): it was set before the query, so a read that
    // failed at boot (DB busy) was never retried — the streak was lost and every wall after a Chrome
    // restart counted as the first (09:23/09:33/09:41 walls all streak 1, cooldown stuck at 10min).
    _botWallCooldownsLoaded = true;
    for (const row of (r?.rows || [])) {
      const key = String(row.key);
      if (key.startsWith('bot_wall_streak:')) {   // MV3 respawns the SW constantly — keep the streak
        try { _botWallStreak.set(key.slice('bot_wall_streak:'.length), JSON.parse(row.value)); } catch {}
        continue;
      }
      const mk = key.slice('bot_wall_cooldown:'.length);
      const until = Number(row.value) || 0;
      if (until > Date.now()) _botWallCooldownUntil.set(mk, until);
    }
  } catch { /* DB busy — cooldowns re-arm on the next wall detection anyway */ }
}

function isBotWallUrl(url) {
  try { return BOT_WALL_HOSTS.some((re) => re.test(new URL(url).hostname)); }
  catch { return false; }
}

/**
 * Worker tabs currently sitting on a bot wall.
 *
 * These still carry their `#_w=`/`#_fbw=`/`#_igw=` marker (the redirect preserves the fragment),
 * which is exactly what makes them identifiable — and what makes them INVISIBLE to the host-pattern
 * query in ensureWorkerTabsPresent().
 */
async function botWalledWorkerTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    // A worker tab that Radware redirects to validate.perfdrive.com has its `#_w=N` MARKER STRIPPED
    // by the redirect, so a marker-only test misses it → the slot looks EMPTY, the engine cannot tell
    // it's walled, and yad2 (a no-marker effort app) never auto-relaunched: the perfdrive tab neither
    // matched the host pattern nor the marker, so ensureWorkerTabsPresent thought no worker existed
    // AND saw no wall — it did nothing, requiring a human. FIX (2026-09-01): a tab on a bot-wall
    // origin is walled if EITHER it still carries a worker marker OR its tab id is one the SW itself
    // opened as a worker (workerTabIds survives the redirect — the id does not change). This makes the
    // wall detectable after the marker is gone, so the self-heal (clear + relaunch once the wall
    // lifts) works with NO manual intervention.
    const isWorkerId = (id) => { for (const v of workerTabIds.values()) if (v === id) return true; return false; };
    return tabs.filter((t) => isBotWallUrl(t.url || '')
      && (/[#&](_w|_fbw|_igw|_wi)=/.test(t.url || '') || isWorkerId(t.id)));
  } catch { return []; }
}

/**
 * A bot wall is handled UNATTENDED (2026-09-24): CLOSE every walled tab, arm a per-marker cooldown,
 * and let ensureWorkerTabsPresent RELAUNCH the slot once the cooldown expires (retry from a fresh tab).
 * We still surface it loudly and record it in the DB so the dashboard/monitors see it — but we no
 * longer wait for a human, because PerfDrive/Radware clears on its own after backing off. Previously
 * this kept one tab per slot "as evidence" and suspended relaunch forever, which is exactly the hang
 * the yad2 wall caused (0 captures ~29h on a stranded tab).
 */
async function reportBotWall(walled) {
  await loadBotWallCooldowns();   // the streak must survive an SW respawn, or every wall looks like the first
  // Group by marker SLOT to log/close, and collect the distinct MARKER PREFIXES to arm cooldowns on.
  const bySlot = new Map();
  const markers = new Set();
  for (const t of walled) {
    const m = (t.url || '').match(/[#&](_w|_fbw|_igw|_wi)=([^&]*)/);
    const slot = m ? `${m[1]}=${m[2]}` : 'unknown';
    if (m) markers.add(m[1] === '_wi' ? '_w' : m[1]);   // _wi is yad2's worker-index alias of _w
    else {
      // marker stripped by the redirect — recover the marker prefix from the known worker id
      for (const [key, id] of workerTabIds.entries()) {
        if (id === t.id) { const mm = String(key).match(/^(_w|_fbw|_igw|_slw)/); if (mm) markers.add(mm[1]); }
      }
    }
    if (!bySlot.has(slot)) bySlot.set(slot, []);
    bySlot.get(slot).push(t);
  }

  // CLOSE EVERY walled tab (not "keep one as evidence") — a hanging captcha tab collects nothing and
  // leaks memory. The DB record below is the durable evidence; the tab is not.
  let closed = 0;
  for (const t of walled) {
    try { await chrome.tabs.remove(t.id); closed++; } catch {}
  }

  // Arm a cooldown per walled marker: hold that slot's relaunch until it expires, then retry.
  // GROWING BACK-OFF (2026-10-06). A fixed 10 min retried a PERSISTENT yad2 wall every ~13 min forever
  // (relaunch at 05:03 -> walled 05:06 -> relaunch 05:16 -> ...): each retry is a fresh captcha hit that
  // collects nothing. Double per consecutive wall, capped. Self-healing, no success signal guessed: a
  // wall arriving long (>STREAK_RESET_MS) after the previous back-off ENDED means the slot had been
  // working in between, so the streak restarts at 1.
  const now = Date.now();
  let streak = 1;
  for (const mk of markers) {
    const prev = _botWallStreak.get(mk);
    const n = (prev && now - prev.endedAt < BOT_WALL_STREAK_RESET_MS) ? prev.n + 1 : 1;
    if (n > streak) streak = n;
  }
  const cooldownMs = Math.min(BOT_WALL_COOLDOWN_MS * 2 ** (streak - 1), BOT_WALL_COOLDOWN_MAX_MS);
  const until = now + cooldownMs;
  for (const mk of markers) { _botWallCooldownUntil.set(mk, until); _botWallStreak.set(mk, { n: streak, endedAt: until }); }

  const wasArmed = _botWallArmed;
  _botWallArmed = true;
  const slots = [...bySlot.keys()].sort().join(', ');
  const cooldownMin = Math.round(cooldownMs / 60000);
  if (!wasArmed) console.error('[background] *** BOT WALL DETECTED ***');
  console.error(`[background] BOT WALL: ${bySlot.size} worker slot(s) hit a captcha (${slots}); `
    + `closed ${closed} tab(s). Backing off ${cooldownMin}min then retrying from a fresh tab `
    + `(markers: ${[...markers].sort().join(', ') || 'unknown'}).`);

  // Persist for the dashboard/monitors + survive an SW respawn. Best-effort; never block the guard.
  try {
    await workerRequest({
      type: 'db:exec',
      sql: `INSERT INTO _meta (key,value) VALUES ('bot_wall_state', ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      params: [JSON.stringify({ at: new Date().toISOString(), slots: [...bySlot.keys()], closed,
                                markers: [...markers], streak, cooldown_min: cooldownMin,
                                retry_at: new Date(until).toISOString() })],
    }, 10000);
    // Durable per-marker cooldown so a boot after SW respawn still honours the back-off.
    for (const mk of markers) {
      await workerRequest({
        type: 'db:exec',
        sql: `INSERT INTO _meta (key,value) VALUES ('bot_wall_cooldown:' || ?, ?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
        params: [mk, String(until)],
      }, 10000).catch(() => {});
      await workerRequest({
        type: 'db:exec',
        sql: `INSERT INTO _meta (key,value) VALUES ('bot_wall_streak:' || ?, ?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
        params: [mk, JSON.stringify(_botWallStreak.get(mk))],
      }, 10000).catch(() => {});
    }
  } catch { /* DB busy — the in-memory cooldown + console error still stand */ }

  try {
    await chrome.action.setBadgeText({ text: 'CAP' });
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
  } catch {}
}

// Clear the bot-wall alert once no worker tab is walled any more. Tracked in memory so the common
// case (no wall) costs nothing — the DB write only happens on an actual state CHANGE.
let _botWallArmed = false;
let _botWallPersistedCleared = false;   // the once-per-SW-life _meta cleanup (see clearBotWallIfSet)

async function clearBotWallIfSet() {
  // Clear when nothing is walled AND no cooldown is still holding a slot back — otherwise a slot whose
  // wall tab we already closed (so nothing is "walled" right now) but whose back-off has NOT elapsed
  // would look clear and get relaunched early, straight back into the wall.
  // _botWallArmed is IN-MEMORY: after a Chrome restart it is false while _meta still holds the last wall,
  // so the old `!armed → return` never deleted it and monitors kept reporting a wall that had ended
  // (2026-10-09: yad2 collecting again at 11:07, bot_wall_state still the 10:17 wall). When not armed,
  // clear the persisted state ONCE per SW life — after loading the durable cooldowns, so a back-off that
  // is still running (and only known from _meta) is never cleared early.
  await loadBotWallCooldowns();
  if (!_botWallCooldownsLoaded) return;            // DB unreadable: cannot tell whether a back-off is active
  const cooldownStillActive = [..._botWallCooldownUntil.values()].some((u) => u > Date.now());
  if (cooldownStillActive) return;                 // keep the state until the back-off elapses
  if (!_botWallArmed && _botWallPersistedCleared) return;
  _botWallPersistedCleared = true;
  const wasArmed = _botWallArmed;
  _botWallArmed = false;
  _botWallCooldownUntil.clear();
  if (wasArmed) console.warn('[background] BOT WALL CLEARED — worker tab is off the captcha; relaunch resumed.');
  try {
    const res = await workerRequest({
      type: 'db:exec',
      sql: `DELETE FROM _meta WHERE key='bot_wall_state' OR key LIKE 'bot_wall_cooldown:%'`,
    }, 10000);
    // workerRequest RESOLVES with {error} while the DB is offline (boot / dump) — retry next tick.
    if (res?.error) _botWallPersistedCleared = false;
  } catch { _botWallPersistedCleared = false; }
  try { await chrome.action.setBadgeText({ text: '' }); } catch {}
}

// WORKER TABS STUCK ON A NETWORK ERROR PAGE (2026-10-02). When a worker tab's navigation fails
// (ERR_TIMED_OUT / ERR_TUNNEL_CONNECTION_FAILED — e.g. the proxy cannot reach the host), Chrome shows its
// error page but tab.url keeps the worker URL + marker, so every presence check counts the tab as healthy,
// while no collector script can run on an error page. Nothing ever retried it: FB sat on
// ERR_TUNNEL_CONNECTION_FAILED for ~14h (2026-09-29); IG on ERR_TIMED_OUT for an hour+ (2026-10-02).
// Detect it via webNavigation.getFrame().errorOccurred and reload, backing off per tab (2,4,8..32 min)
// so a dead route is not hammered; the backoff resets once the tab loads cleanly.
const _errTabBackoff = new Map();   // tabId -> { next: epoch-ms, delay: ms }
// THE ROUTE CAME BACK: RETRY NOW, NOT AFTER THE BACKOFF (2026-12-11, #65). 12-11 00:23-07:54Z the Chrome proxy's host
// was offline; every worker tab sat on ERR_TIMED_OUT and each one's backoff grew to the 32-min cap. When the proxy
// answered again the self-drive apps re-homed within minutes, but the yad2 tabs waited out their backoff and resumed
// only at 08:17Z (23 min of lost collection). When a pass finds EVERY worker tab on an error page (a network-wide
// outage, not one site refusing us), the first later pass that finds a worker tab LOADED CLEANLY (status 'complete',
// no errorOccurred: a tab mid-load also reads errorOccurred=false, so loading tabs do not count) clears all backoffs,
// so the remaining error tabs reload at once. A single site failing while others load never sets the flag, and keeps
// the slow backoff.
let _errTabsAllDown = false;
async function reloadWorkerTabsOnErrorPages(tabs) {
  const now = Date.now();
  const frames = [];
  for (const t of tabs || []) {
    let fr = null;
    try { fr = await chrome.webNavigation.getFrame({ tabId: t.id, frameId: 0 }); } catch { continue; }
    frames.push({ t, err: !!(fr && fr.errorOccurred), clean: !!fr && !fr.errorOccurred && t.status === 'complete' });
  }
  // Only SETTLED tabs judge "all down": during an outage the self-drive apps keep re-homing, so their tabs are often
  // mid-load (errorOccurred=false) and would otherwise hide that every finished load failed. An error frame counts as
  // settled whatever chrome.tabs says: a failed load can leave the tab 'loading' for good (see recoverDeadWorkerTabs).
  const settled = frames.filter((f) => f.err || f.t.status === 'complete');
  if (settled.length && settled.every((f) => f.err)) _errTabsAllDown = true;
  else if (_errTabsAllDown && frames.some((f) => f.clean)) {
    _errTabsAllDown = false;
    if (frames.some((f) => f.err)) console.warn('[background] a worker tab loads again after a network-wide outage — retrying every error-page tab now');
    _errTabBackoff.clear();
  }
  for (const { t, err } of frames) {
    if (!err) { _errTabBackoff.delete(t.id); continue; }
    const b = _errTabBackoff.get(t.id) || { next: 0, delay: 2 * 60 * 1000 };
    if (now < b.next) continue;
    console.warn('[background] worker tab on a network ERROR page — reloading (backoff ' + Math.round(b.delay / 60000) + 'min):', String(t.url).slice(0, 80));
    try { await chrome.tabs.reload(t.id); } catch {}
    _errTabBackoff.set(t.id, { next: now + b.delay, delay: Math.min(b.delay * 2, 32 * 60 * 1000) });
  }
}

// A worker SLOT is a marker=value pair in the tab's hash (_w=2, _fbw=1, _igw=1 ...). Returns the first
// slot held by 2+ tabs, or null. Each slot must have exactly one tab: two copies double the traffic.
function duplicatedWorkerSlot(tabs) {
  const seen = new Set();
  for (const t of tabs || []) {
    let h; try { h = new URLSearchParams((new URL(t.url || '').hash || '').replace(/^#/, '')); } catch { continue; }
    for (const k of ['_w', '_fbw', '_igw', '_slw']) {
      if (!h.has(k)) continue;
      const slot = `${k}=${h.get(k)}`;
      if (seen.has(slot)) return slot;
      seen.add(slot);
    }
  }
  return null;
}

async function ensureWorkerTabsPresent() {
  if (_ensuringWorkerTabs) return;                 // an ensure is already in flight — don't stack
  _ensuringWorkerTabs = true;
  try {
    try { await reloadWorkerTabsOnErrorPages(await chrome.tabs.query({ url: getWorkerTabPatterns() })); } catch {}
    await loadBotWallCooldowns();                  // honour a back-off that survived an SW respawn
    const pats = getWorkerTabPatterns();
    if (!pats.length) return;                      // no app loaded → nothing to ensure
    // Identify GENUINE worker tabs by their marker HASH (#<workerHash>=...), NOT by the app's host
    // pattern. A self-drive collector navigates ITS worker tab into a permalink/sub-page (e.g. FB
    // reaction/comment collection), stripping the marker — and orphaned sub-tabs also match the host
    // pattern. The old gate did `chrome.tabs.query({url: pats}); if (existing.length) return`, so ANY
    // tab on the host (an orphan permalink, a stray) made the engine believe the worker existed →
    // it never relaunched the real worker AND never reaped the orphans. Worse, patterns from ALL apps
    // were pooled, so a stray FB tab suppressed the WHATSAPP relaunch too (observed: whatsapp
    // enabled+autocollect on but no worker tab, while 2 orphaned FB permalink tabs sat open).
    //
    // Correct check: for each enabled self-drive app, is there a tab still carrying THAT app's marker
    // hash? If every self-drive app already has its marker tab, no-op. Otherwise relaunch — and
    // launch-worker-tabs will both (re)open the missing worker AND close the orphan/surplus tabs.
    const markers = [];
    for (const r of _scraperRuntimes) {
      const c = r.manifest?.collection;
      if (c?.selfDrive && c?.workerHash) markers.push(c.workerHash);
    }
    let allTabs = [];
    try { allTabs = await chrome.tabs.query({ url: pats }); } catch {}

    // BOT-WALL GATE — DO NOT RELAUNCH INTO A CAPTCHA (2026-08-12).
    //
    // When Yad2's Radware anti-bot redirects a worker tab to validate.perfdrive.com, that tab STOPS
    // MATCHING the app's host patterns, so `chrome.tabs.query({url: pats})` above cannot see it.
    // The slot therefore looks EMPTY, we relaunch, the new tab is bounced too — and this repeats on
    // the 2-minute ensure alarm. Observed: 8 stranded captcha tabs, 3× `#_w=1`, 3× `#_w=2`, 2× `#_w=3`
    // (duplicates PER SLOT), and previously 179 of them at ~25 GB of Chrome RSS.
    //
    // A captcha is a HUMAN-ATTENTION event, not a missing tab. Relaunching cannot solve it — only a
    // person can clear the challenge — so the correct behaviour is: STOP relaunching, keep exactly
    // ONE tab per slot as evidence, and RAISE AN ALERT. Multiplying tabs both hides the problem and
    // burns memory. (The sweeper in handleOpenTab deliberately never reaps worker tabs, so these
    // cannot be cleaned up there either.)
    const walled = await botWalledWorkerTabs();
    // PER-APP BOT-WALL, NOT GLOBAL (2026-09-18). This used to `return` on ANY walled tab, suppressing
    // relaunch for EVERY app. So a Yad2 captcha (its `_w=` slots on validate.perfdrive.com) blocked the
    // FACEBOOK/INSTAGRAM worker relaunch too: whenever an FB/IG tab lost its marker while yad2 was
    // walled, ensureWorkerTabsPresent bailed and the #1-metric app sat with NO worker tab until a human
    // closed the yad2 captcha tabs. Observed FOUR times in a week, each a hand-recovery. A captcha on
    // ONE app is not a reason to starve the others. So: still report the wall (evidence + alert), but
    // only treat the WALLED APP's own slots as unrelaunchable — the healthy apps below still relaunch.
    // Which worker MARKERS are currently walled (a captcha tab still carries #_w=/#_fbw=/#_igw=, or its
    // id is a known worker id whose slot we can recover from workerTabIds). We compare by marker PREFIX
    // (`_w`, `_fbw`, ...) so a walled `_w=2` blocks only the `_w` (yad2) slot, not `_fbw` (facebook).
    const walledMarkers = new Set();
    for (const t of walled) {
      const m = (t.url || '').match(/[#&](_w|_fbw|_igw|_slw)=/);
      if (m) walledMarkers.add(m[1]);
      else {
        // marker stripped by the redirect but a known worker id → find its marker from workerTabIds key
        for (const [key, id] of workerTabIds.entries()) {
          if (id === t.id) { const mm = String(key).match(/^(_w|_fbw|_igw|_slw)/); if (mm) walledMarkers.add(mm[1]); }
        }
      }
    }
    if (walled.length) await reportBotWall(walled);   // alert + keep one tab per slot as evidence
    // SELF-HEALING: clear the alert state only when NOTHING is walled (the human cleared it, or the tab
    // navigated on). While a subset stays walled we keep the alert but still relaunch the healthy apps.
    if (!walled.length) await clearBotWallIfSet();
    const hashHasMarker = (url, marker) => {
      try { return new URLSearchParams((new URL(url).hash || '').replace(/^#/, '')).has(marker); }
      catch { return false; }
    };
    // A self-drive app is "satisfied" (skip relaunch) if it has its marker tab OR its slot is walled
    // AND STILL IN COOLDOWN (2026-09-24). Relaunching into a captcha immediately is futile, but we no
    // longer wait for a human: once the back-off expires (botWallCooldownActive false) the walled slot
    // is treated as missing → relaunched, retrying from a fresh tab. Only the WALLED-and-cooling app is
    // held back; every other missing-worker app relaunches normally.
    const everySelfDriveHasWorker = markers.length > 0 &&
      markers.every(m => (walledMarkers.has(m) && botWallCooldownActive(m))
                         || allTabs.some(t => hashHasMarker(t.url || '', m)));
    // NON-SELF-DRIVE (effort-table) apps, e.g. yad2 — checked PER APP against ITS OWN hosts
    // (2026-09-30). This used to be a pooled "any tab on any app's host" heuristic that only ran when
    // there were NO self-drive apps at all; with FB/IG present the function returned as soon as they
    // had their marker tabs, so a missing yad2 worker was NEVER relaunched (observed: all 3 yad2 tabs
    // gone, relaunched only by hand after worker-tab-monitor alarmed). Its hosts live in
    // manifest.match.hosts (collector.matches is absent for yad2). A walled legacy slot ('_w') still
    // cooling down is held back like a self-drive one.
    const effortAppsMissing = [];
    for (const r of _scraperRuntimes) {
      const m = r.manifest;
      if (!m?.collector || m?.collection?.selfDrive) continue;
      const appPats = m.collector.matches || m.match?.hosts || [];
      if (!appPats.length) continue;
      if (walledMarkers.has('_w') && botWallCooldownActive('_w')) continue;
      let appTabs = [];
      try { appTabs = await chrome.tabs.query({ url: appPats }); } catch {}
      // PER SLOT, NOT PER APP (2026-10-21). "Missing" used to mean NO tab of the app at all, so after a bot wall
      // was cleared with one slot back (_w=3 collecting) the other two (_w=1, _w=2) were never relaunched. Each
      // enabled effort worker (as the launcher reads it, incl. this machine's allowed_workers) needs its #_w=<n> tab.
      // NO ENABLED WORKER => NO TAB IS MISSING (2026-11-17): yad2 moved to dev-b (#214) and dev-a has every effort
      // disabled; the bare "no tab of the app" test still asked for a relaunch every 2 min that launches nothing.
      try {
        const table = m.collection?.effortTable || ((m.tablePrefix || '') + 'collection_effort');
        const res = await workerRequest({ type: 'db:query',
          sql: `SELECT DISTINCT worker FROM "${table}" WHERE enabled = true AND worker > 0`, params: [] }, 15000);
        let want = (res?.rows || []).map((x) => Number(x.worker));
        const st = await chrome.storage.local.get('allowed_workers');
        if (st?.allowed_workers?.length) { const ok = new Set(st.allowed_workers.map(Number)); want = want.filter((w) => ok.has(w)); }
        if (!want.length) continue;
        if (!appTabs.length) { effortAppsMissing.push(r.slug); continue; }
        const have = new Set(appTabs.map((t) => Number((String(t.url || '').match(/[#&]_w=(\d+)/) || [])[1])).filter(Boolean));
        const gone = want.filter((w) => !have.has(w));
        if (gone.length) { console.warn(`[background] ${r.slug}: worker slot(s) ${gone.map((w) => '_w=' + w).join(',')} have no tab`); effortAppsMissing.push(r.slug); }
      } catch { if (!appTabs.length) effortAppsMissing.push(r.slug); }   // effort table unreadable: keep the old no-tab rule
    }
    if (effortAppsMissing.length) {
      console.warn('[background] effort-table app(s) with NO worker tab → relaunching:', effortAppsMissing.join(','));
    } else if (markers.length === 0) {
      if (allTabs.length > 0 && !duplicatedWorkerSlot(allTabs)) return;   // effort-table worker(s) present → no-op
    } else if (everySelfDriveHasWorker) {
      // DUPLICATES ARE A FAULT TOO (2026-10-19). The reconcile that closes surplus tabs ran only when a
      // worker was MISSING, so a duplicated worker (two tabs with the same marker) never triggered it and
      // both copies collected for 80 min. If any marker sits on 2+ tabs, fall through to the reconcile.
      const dup = duplicatedWorkerSlot(allTabs);
      if (!dup) return;                            // every self-drive app has exactly its worker tab
      console.warn('[background] worker slot on 2+ tabs → reconciling surplus:', dup);
    }
    // A worker tab is genuinely missing (or only orphans remain) → ask the offscreen (owns launch
    // logic + DB) to (re)launch. launch-worker-tabs reopens the missing worker and reaps orphans.
    await ensureOffscreen();
    await workerRequest({ type: 'scraper:relaunch-workers' }, 30000);
  } catch (e) {
    console.warn('[background] ensureWorkerTabsPresent failed:', e?.message);
  } finally {
    _ensuringWorkerTabs = false;
  }
}

// Periodic keep-alive alarm
chrome.alarms.create('ensure-offscreen', { periodInMinutes: 1 });
// Co-located with ensure-offscreen because THIS create reliably sticks on every SW
// eval (incl. the lifecycle-event-less reload), whereas the earlier top-level create
// of 'register-collectors' was observed NOT to land in the alarm list after a build
// reload — leaving the collector heartbeat dead and collection silently stopped.
// Recreating it here (idempotent) guarantees the heartbeat exists wherever ensure-offscreen does.
chrome.alarms.create('register-collectors', { periodInMinutes: 1 });

// Snapshot + cleanup cadence lives HERE (the SW), via chrome.alarms — NOT in the worker.
// The worker's setInterval timers were suspended by MV3 when the offscreen doc went
// idle, silently stopping snapshots+seeding (a ~35h gap). Alarms survive suspension and
// wake the SW to fire; we then message the worker to run the job. This is the
// platform-correct cadence mechanism and needs no monitor/heartbeat to recover.
// 10min was tuned on a small DB. On the current ~30GB DB a snapshot pass can EXCEED 10 minutes, so
// the next alarm fires while the previous run still holds the single SQLite connection — they stack,
// the connection is never free, `scraper:runtimes` times out, the capture config empties and CAPTURE
// DIES while the snapshot job itself looks healthy. 30min gives a pass room to finish and leaves the
// connection idle in between. Snapshot lag is cheap (it catches up in one pass); lost capture is
// permanent. If a pass ever exceeds 30min, raise this again rather than letting runs overlap.
chrome.alarms.create('snapshot', { periodInMinutes: 30, delayInMinutes: 6 });
// EXTERNAL PRIORITY LISTS (2026-10-16): refresh every configured _meta 'priority_list_url:<app>' (offscreen fetch,
// see src/offscreen/priority-lists.js). Cheap no-op when none is configured. First run 3 min after boot.
chrome.alarms.create('priority-lists', { periodInMinutes: 30, delayInMinutes: 3 });
// Import lists (import_remote rows → app tables, see src/offscreen/import-lists.js). Each remote keeps its own
// every_minutes; this alarm only checks which are due. Cheap no-op when none is configured.
chrome.alarms.create('import-lists', { periodInMinutes: 30, delayInMinutes: 4 });
// Pull queues (queue_remote rows → queue_item, outcomes reported back; src/offscreen/queue-remote.js). Each remote keeps
// its own every_minutes; this alarm only checks which are due, so finished outcomes go back within ~5 min.
chrome.alarms.create('queue-remotes', { periodInMinutes: 5, delayInMinutes: 5 });
chrome.alarms.create('cleanup-r', { periodInMinutes: 60 });
// r BACKUP → BROWSER DOWNLOAD (2026-09-21, hourly 2026-09-22). Incremental export of new `r` rows to a
// file on the HOST filesystem (off-OPFS — a backup in OPFS is worthless; see CLAUDE.md). Runs in the
// offscreen doc (the SW cannot blob-download), which PACES itself (3s/segment) and CAPS work per firing
// (~40 segments) so it never hammers Chrome (an unpaced burst destabilised Chrome on 2026-09-22). HOURLY
// so a large first backlog (~1200 segments) drains over ~a day across many small firings; steady state
// is a tiny increment each hour (mostly a no-op). Re-registers on boot like every alarm, so it CANNOT
// silently stop the way the dev tmux r-backup did — that silent stop lost 2 weeks of raw r on 09-18.
// 20min (was 60min) — 2026-09-26: the hourly cadence + 40-segment cap only backed up ~84k rows/day while
// `r` grows ~110k/day, so the backup fell permanently behind (476k rows unprotected). Firing 3x more
// often (with the raised per-firing cap + tighter pace in runScheduledRBackup) lets it CATCH UP past
// r_max, then it is a small increment each firing (mostly a no-op). Still paced/capped per firing so no
// destabilising burst. delay 5min so boot settles first.
chrome.alarms.create('r-backup', { periodInMinutes: 20, delayInMinutes: 5 });
// r.op history backfill: ONE bounded chunk per minute until done, then the alarm clears itself.
// Deliberately NOT part of runMigrations — a full-table backfill there runs at DB open before the
// worker serves any message and blocked the whole extension (capture included) for ~2 hours.
// Chrome clamps alarm periods to >=1min, so each firing does ~20s of chunked work rather than one
// tiny chunk — otherwise 317k rows at one chunk/min would take days. Clears itself when done.
// DISABLED 2026-07-27 — DO NOT RE-ARM WITHOUT MEASURING ON THE LIVE 30GB DB.
// This backfill repeatedly timed out (`backfill-op:run timed out`) and held the single SQLite
// connection long enough to starve `scraper:runtimes`, which left CAPTURE COMPLETELY DEAD while the
// collectors kept driving pages (diag marks advanced, zero rows reached `r`). Capture is the #1
// priority; a history backfill must NEVER be able to block it. `r.op` is set inline at capture time
// for all NEW rows, so the index works for everything going forward — only pre-v21 history lacks it.
// Re-enable only once it is proven it cannot exceed its lock budget on a 30GB DB.
// chrome.alarms.create('backfill-op', { periodInMinutes: 1, delayInMinutes: 1 });
// REMOTE PUSH-SYNC: push new snapshot rows to configured PostgREST remotes, incrementally by each
// snapshot's observedAt watermark. Runs in the offscreen (needs fetch). Cheap no-op when no remote
// is configured/enabled. First run ~2min in so boot settles; every 5min after.
// sync-push scans snapshot tables with `SELECT * ... WHERE seen_at > wm` and was measured holding the
// connection 19-52s per call. At 5min it competed constantly with capture; its remotes are disabled
// anyway. Hourly, well after boot.
// GATED ON THERE BEING AN ENABLED REMOTE (2026-07-29). This alarm was created UNCONDITIONALLY at
// module load, so it was resurrected by EVERY Chrome restart even with all remotes disabled — and
// runSyncPush still opened a cycle and held the single SQLite connection while landing nothing. That
// wedged the DB repeatedly tonight: collectors could not write diag marks, capture stalled, and
// clearing the alarm at runtime was undone by the next restart. Only arm it when a remote is actually
// enabled; otherwise clear any alarm a previous boot left behind.
(async () => {
  try {
    const r = await workerRequest({ type: 'db:query', sql: 'SELECT COUNT(*) n FROM sync_remote WHERE enabled=1', params: [] }, 30000);
    const n = Number(r?.rows?.[0]?.n || 0);
    // 10 min, not 60. This is the SHIPPED export path — a real user has no shell, no tmux, no CDP —
    // so it must keep up on its own. Each tick now drains until caught up or its 45s budget expires
    // (see MAX_BATCHES/BUDGET_MS in sync-push.js), so a backlog closes over successive ticks instead
    // of never closing at 8 batches/hour. The budget is what protects capture, not the interval.
    if (n > 0) chrome.alarms.create('sync-push', { periodInMinutes: 10, delayInMinutes: 5 });
    else await chrome.alarms.clear('sync-push');
  } catch {
    // DB NOT READY IS THE NORMAL CASE AT BOOT — DO NOT GIVE UP HERE.
    // This block runs at module load, while the sqlite worker is still opening a 40GB DB, so the
    // query above routinely times out. Swallowing that left `sync-push` UNARMED until the next
    // Chrome restart — i.e. export silently dead. Observed: remote 5 sat 65,460 rows / 21 hours
    // behind while a manual runSyncPush(5) pushed 1,859 rows instantly, proving the push path was
    // fine and only the SCHEDULING was missing. Arm it unconditionally instead: an armed alarm on a
    // system with no enabled remotes is harmless (runSyncPush returns 'no enabled remotes' without
    // touching the DB), whereas an unarmed alarm means the shipped export never runs at all.
    try { chrome.alarms.create('sync-push', { periodInMinutes: 10, delayInMinutes: 5 }); } catch {}
  }
})();
// PER-APP BACKGROUND COMPUTE: run one INCREMENTAL tick of every enabled app's compute jobs (face
// detect/embed/cluster …) in the offscreen WASM sandbox. Watermark-driven — never re-runs the whole
// set; a caught-up job is a cheap no-op. First run ~4min in (let boot + collection settle); every
// 3min after. The jobs themselves are throttled by their manifest batch size.
// DISABLED 2026-07-27 — CAPTURE OUTRANKS FACE DETECTION.
// The WhatsApp face-detect compute job re-reads multi-MB ONNX model blobs from the DB
// (`SELECT data_b64 FROM _compute_asset`) and was MEASURED holding the single SQLite connection for
// 33-44 SECONDS PER CALL, over and over. That starves `scraper:runtimes`, which leaves the capture
// config empty, which kills capture entirely — the exact chain that kept collection dead today.
// Re-enable ONLY after the model blobs are served from outside the DB (or the job gets its own
// connection). Verify with the offscreen log: no `_compute_asset` read may exceed ~1s.
//
// RE-ENABLED 2026-08-02 — the blocking condition above does not apply to the job that runs now.
// The 33-44s DB stalls came from the WhatsApp face job re-reading multi-MB ONNX blobs out of
// `_compute_asset` on every tick. That job CANNOT run today: the whatsapp scraper is enabled=0 and
// its `wa_face_enabled` key is absent, and the framework skips a job whose app/enabledKey is off.
// The only live compute job is Instagram's `vlm`, which reads NO assets at all — it holds no model
// locally, it POSTs images to a remote llama.cpp endpoint — so it never touches `_compute_asset`
// and never holds the SQLite connection across an inference. Its DB work is a small candidate
// SELECT plus one UPSERT per post.
// IF THE WHATSAPP FACE JOB IS EVER RE-ENABLED, this alarm must go back off until its model blobs
// are served from outside the DB. Capture still outranks compute — verify with the offscreen log
// that no `_compute_asset` read exceeds ~1s before running both.
chrome.alarms.create('compute', { periodInMinutes: 3, delayInMinutes: 1 });
// SOFT-THROTTLE recovery probe: while collecting, FB may withhold the timeline feed (soft throttle)
// — the tab sits loaded but no ProfileCometTimelineFeed responses arrive. Every 30s, if we're
// throttled AND autocollect is on, RELOAD the open worker tab(s). This both retries to break
// through and DETECTS recovery: when a reload finally makes the feed query fire again, the throttle
// signature clears and we stop reloading. (0.5 min = the alarms minimum.)
// 30s was affordable on a small DB. At 40GB the per-tick DB reads (collection-config, throttle
// state) pile onto a single connection where a trivial SELECT can take tens of seconds, and the
// queue never drains — capture then cannot get a turn to start. 3 minutes still recovers a dead
// tab promptly while cutting this alarm's DB load ~6x.
chrome.alarms.create('throttle-refresh', { periodInMinutes: 3 });
// ENSURE WORKER TABS EXIST. autoLaunchWorkerTabs() (offscreen boot) runs ONCE at startup — so a
// worker tab lost AFTER boot (Chrome restart racing DB-not-ready, tab crash, manual close, or an
// SW/offscreen respawn where boot's launch didn't land) is NEVER recreated → collection silently
// dies with autocollect still on (observed: 90 min dead, zero worker tabs, 310 jobs claimable).
// Nothing else recovers it: self-heal only RELOADS existing worker tabs, it can't CREATE a missing
// one. This heartbeat re-runs the (idempotent) launch every 2 min: a no-op when the tab already
// exists, and re-opens it when it's gone. Mirrors the register-collectors self-heal pattern.
chrome.alarms.create('ensure-worker-tabs', { periodInMinutes: 2 });

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'ensure-offscreen') {
    await ensureOffscreen();
  } else if (alarm.name === 'ensure-worker-tabs') {
    await ensureWorkerTabsPresent();
  } else if (alarm.name === 'snapshot') {
    try { await workerRequest({ type: 'snap:run' }, 600000); }
    catch (e) { console.warn('[background] snapshot alarm → worker failed:', e.message); }
  } else if (alarm.name === 'backfill-op') {
    // One chunk, then yield. Clears its own alarm when there is nothing left to fill, so this
    // costs nothing forever after (new captures set r.op inline at insert time).
    try {
      // 500-row chunks (worst single stall ~0.07s) looped for up to 20s per invocation. Small
      // chunks keep the DB from ever blocking noticeably; the 20s budget is what makes it finish in
      // hours rather than days. Timeout is generously above the budget so a slow disk cannot make
      // the caller give up on work that IS progressing.
      const r = await workerRequest({ type: 'backfill-op:run', chunk: 500, budgetMs: 20000 }, 60000);
      if (r?.done) {
        await chrome.alarms.clear('backfill-op');
        console.log('[background] r.op backfill COMPLETE — alarm cleared');
      } else if (r && !r.skipped) {
        console.log(`[background] r.op backfill: ${r.remaining} rows remaining`);
      }
    } catch (e) { console.warn('[background] backfill-op failed (will retry):', e?.message); }
  } else if (alarm.name === 'cleanup-r') {
    try { await workerRequest({ type: 'cleanup:run' }, 600000); }
    catch (e) { console.warn('[background] cleanup alarm → worker failed:', e.message); }
  } else if (alarm.name === 'sync-push') {
    // Push new snapshot rows to configured PostgREST remotes (handled in the offscreen doc).
    try { await ensureOffscreen(); await workerRequest({ type: 'sync:push-run' }, 300000); }
    catch (e) { console.warn('[background] sync-push alarm failed:', e.message); }
  } else if (alarm.name === 'priority-lists') {
    // Refresh external priority lists (offscreen fetch → priority_list rows). Failures are recorded and
    // logged loudly by the offscreen module itself (priority_list_status:<app>, app_log).
    try { await ensureOffscreen(); await workerRequest({ type: 'priority:run' }, 120000); }
    catch (e) { console.warn('[background] priority-lists alarm failed:', e.message); }
  } else if (alarm.name === 'import-lists') {
    // Poll due import lists (offscreen fetch → app table). Failures are recorded and logged loudly by the
    // offscreen module itself (import_remote_status:<id>, app_log import.fetch_failed).
    try { await ensureOffscreen(); await workerRequest({ type: 'import:run' }, 120000); }
    catch (e) { console.warn('[background] import-lists alarm failed:', e.message); }
  } else if (alarm.name === 'queue-remotes') {
    // Pull due queues and report outcomes (offscreen fetch). Failures are recorded and logged by the module itself
    // (queue_remote_status:<id>, app_log queue.pull_failed / queue.report_failed).
    try { await ensureOffscreen(); await workerRequest({ type: 'queue:run' }, 120000); }
    catch (e) { console.warn('[background] queue-remotes alarm failed:', e.message); }
  } else if (alarm.name === 'compute') {
    // Run one incremental compute tick (per-app WASM jobs in the offscreen sandbox).
    try { await ensureOffscreen(); await workerRequest({ type: 'compute:tick' }, 300000); }
    catch (e) { console.warn('[background] compute alarm failed:', e.message); }
  } else if (alarm.name === 'r-backup') {
    // Daily incremental backup of `r` → a browser download on the host filesystem (offscreen doc runs
    // it; the SW cannot blob-download). Off-OPFS by design. The offscreen LOOPS bounded passes until
    // caught up (each pass row-capped so the download buffer stays flat), so a full-history first backup
    // drains in one firing over many passes. The offscreen ACKS IMMEDIATELY and runs the loop detached
    // (it logs its own result + advances the watermark), so we only need a short timeout for the ack.
    try { await ensureOffscreen(); await workerRequest({ type: 'r-backup:run' }, 30000); }
    catch (e) { console.warn('[background] r-backup alarm trigger failed:', e.message); }
  } else if (alarm.name === 'throttle-refresh') {
    try { await recoverDeadWorkerTabs(); } catch (e) { console.warn('[background] tab recovery failed:', e.message); }
    try { await throttleRefreshTick(); }
    catch (e) { console.warn('[background] throttle-refresh failed:', e.message); }
  }
});

// ---- WORKER TABS MUST NEVER HOLD FOCUS (central guard) ----
// A worker tab lives in the SAME window as the user's tabs and can BE the window's active tab. When a
// self-driving collector advances that tab with an in-page top-level navigation (window.location.assign
// to the next permalink or back to its #_fbw base), Chrome RAISES the window to the foreground — the
// tab steals the user's focus every job cycle. updateWorkerTabPreservingFocus only covers SW-initiated
// navs; the collector's OWN in-page assigns bypass it entirely. This guard covers BOTH paths generically:
// whenever a worker tab is/becomes the active tab in a window that also holds a non-worker tab, flip the
// active tab to that non-worker tab. The worker keeps loading in the background (it does not need focus —
// capture is via the debugger, driving is via the collector). Never touches a window that is ALL worker
// tabs (nothing better to focus). This is the real fix for "facebook.com/#_fbw=1 steals focus".
function isWorkerTabUrl(url) {
  // A worker tab is identified by its app marker hash (#_fbw / #_waw / …) — the same markers
  // getWorkerTabPatterns/ensure-worker-tabs use. A collector that navigated into a permalink strips
  // the marker, but workerTabIds still tracks it (checked by id in the guard below).
  try {
    const hash = (new URL(url).hash || '').replace(/^#/, '');
    const params = new URLSearchParams(hash);
    for (const r of _scraperRuntimes) {
      const m = r.manifest?.collection?.workerHash;
      if (m && params.has(m)) return true;
    }
  } catch {}
  return false;
}
function isTrackedWorkerTabId(tabId) {
  for (const id of workerTabIds.values()) if (id === tabId) return true;
  return false;
}
// A tab on a COLLECTED APP'S HOST is a worker tab even without the marker and even if we never
// tracked its id (2026-07-29). Both other tests miss real cases: a collector that navigated into a
// permalink STRIPS the #_fbw marker, and workerTabIds only knows tabs the SW itself created — a tab
// created any other way is untracked forever. The guard then classifies it as a USER tab and
// "restores" focus onto it, so deflecting the IG worker dumped the user on the FB worker instead of
// their own page. Hosts come from the installed manifests (getWorkerTabPatterns), never hardcoded.
function isAppHostUrl(url) {
  try {
    const h = new URL(url).host;
    for (const p of getWorkerTabPatterns()) {
      const m = /^\*:\/\/(?:\*\.)?([^/]+)\//.exec(p);
      const host = m && m[1];
      if (host && (h === host || h.endsWith('.' + host))) return true;
    }
  } catch {}
  return false;
}
function isWorkerTab(tabId, url) {
  return isTrackedWorkerTabId(tabId) || isWorkerTabUrl(url || '') || isAppHostUrl(url || '');
}

// OBSERVED root cause (SW focus-event trace, 2026-07-22): the collector's IN-PAGE top-level
// window.location.assign to a permalink lands on a tab that is active=false, and Chrome then AUTO-
// ACTIVATES + RAISES that tab (a browser behavior for top-level navigations, NOT an SW tabs.update
// call). So the steal arrives as a chrome.tabs.onActivated on the worker tab, moments AFTER its
// onUpdated(url) — deflecting only on onUpdated (when the tab is still inactive) misses it entirely.
// Fix: remember which NON-worker tab the user last had active per window (userActiveTab), record each
// worker-tab navigation time (lastWorkerNav), and on a worker-tab ACTIVATION that happens within a
// short window of its own navigation (→ the auto-raise, not a manual click) immediately restore the
// user's tab. A worker activation with NO recent nav is treated as a deliberate manual inspect and
// left alone.
const userActiveTab = new Map();     // windowId → last non-worker tabId the user had active
const lastWorkerNav = new Map();     // worker tabId → ts of its last top-level navigation
const AUTO_RAISE_MS = 2500;          // activation within this of a nav = the browser auto-raise
// Worker tabs the USER deliberately opened (activated with no recent nav of their own). While such a tab stays active
// its navigations are the user's own clicks, never deflected (2026-10-20: the maintainer clicking the profile circle in the IG
// worker tab to switch account was thrown back to a blank tab on every click, because IG's in-app navigation fires
// onUpdated(url) on an active worker tab). Cleared as soon as another tab in that window becomes active.
const userInspecting = new Set();

async function restoreUserTab(windowId, workerTabId) {
  try {
    const tabs = await chrome.tabs.query({ windowId });
    // ONLY ever restore to a tab the USER ACTUALLY CHOSE. This used to fall back to "any non-worker
    // tab in the window" when userActiveTab had no entry — which is the common case right after a
    // Chrome restart, or in a window the user has not switched tabs in yet. The guard then yanked
    // focus to an ARBITRARY tab during ordinary browsing, which is worse than the focus-steal it
    // exists to prevent: stealing focus to a random tab is still stealing focus.
    // No recorded choice ⇒ DO NOTHING. Leaving the worker tab focused is a smaller harm than moving
    // the user somewhere they never asked to be, and the next genuine activation records a choice.
    const prefId = userActiveTab.get(windowId);
    if (prefId == null) return;
    const target = tabs.find(t => t.id === prefId && t.id !== workerTabId);
    if (target) await chrome.tabs.update(target.id, { active: true });
  } catch {}
}

// Track the user's real (non-worker) active tab per window, so we can restore to the RIGHT one.
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  chrome.tabs.get(tabId, (t) => {
    if (chrome.runtime.lastError || !t) return;
    // DEFLECT ONLY A TAB WE POSITIVELY KNOW IS A WORKER (2026-08-06). isWorkerTab() also returns true
    // for isAppHostUrl() — ANY tab on a collected app's host — so the user's OWN instagram.com or
    // facebook.com tab was classified as a worker: never recorded as their active tab, and actively
    // deflected away from while they were browsing it. That host-based test exists for a real reason
    // (a collector that navigates into a permalink strips its #_fbw marker), but it cannot tell the
    // user's tab from the collector's, so it must not drive a FOCUS decision.
    // Identity we can trust: the marker hash, or a tab id the SW itself created. Nothing else.
    const isWorker = isTrackedWorkerTabId(tabId) || isWorkerTabUrl(t.url || '');
    if (isWorker) {
      // A worker tab just became active. If it navigated in the last few seconds, this is the browser
      // auto-raising it after an in-page nav — kick focus back to the user's tab. Otherwise it's a
      // deliberate manual click; leave it so the user can inspect the collector.
      const navTs = lastWorkerNav.get(tabId) || 0;
      if (Date.now() - navTs < AUTO_RAISE_MS) restoreUserTab(windowId, tabId);
      else userInspecting.add(tabId);       // a manual click: the user is now driving this worker tab
    } else {
      userActiveTab.set(windowId, tabId);   // remember the user's genuine choice
    }
    for (const id of userInspecting) if (id !== tabId) {
      chrome.tabs.get(id, (o) => { if (chrome.runtime.lastError || !o || o.windowId === windowId) userInspecting.delete(id); });
    }
  });
});
// Record every worker-tab top-level navigation so the activation handler can tell auto-raise from
// manual click. Also deflect straight away if the tab is ALREADY active at commit time.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url) return;                          // only a real top-level navigation
  // Same positive-identity test as the activation handler above — a bare app-host match is NOT
  // enough to deflect, or we hijack the user's own instagram.com/facebook.com browsing.
  if (!(isTrackedWorkerTabId(tabId) || isWorkerTabUrl(tab?.url || ''))) return;
  lastWorkerNav.set(tabId, Date.now());
  if (tab?.active && !userInspecting.has(tabId)) restoreUserTab(tab.windowId, tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => { lastWorkerNav.delete(tabId); userInspecting.delete(tabId); netErrorRehomeAt.delete(tabId); });

// RECOVER DEAD worker tabs. A reaction cold-nav (chrome.tabs.update to a permalink) can FAIL to
// load and leave the tab on chrome-error://chromewebdata/ (or otherwise off facebook.com). Our
// userScript only injects on facebook.com, so NO collector runs on an error page → the tab is
// permanently frozen and its worker stops (the recurring reaction stall). The tab can't fix itself
// (no collector there), so the SW does it: any tab we track as a worker (wi→tabId) that is now on a
// non-facebook / error URL gets navigated back to the base worker URL, where a fresh collector
// loads and resumes. Its half-claimed reaction job is released so it re-queues.
const netErrorRehomeAt = new Map();   // tabId → last re-home from a network-error page (rate limit, see below)
const staleRehomeAt = new Map();      // app slug → last re-home of its on-host tab for silence (one per stale window)
async function recoverDeadWorkerTabs() {
  // MUST be per-app. A worker tab is "dead" only if it went to an ERROR page or off ITS OWN app's
  // host — NEVER "off facebook.com". The old code picked the FIRST self-drive app (facebook) and
  // treated ANY tracked worker tab not on facebook.com as dead, so it navigated a SECOND app's worker
  // (e.g. WhatsApp's web.whatsapp.com tab) to facebook.com every 30s — destroying the WhatsApp worker
  // and spawning a duplicate FB tab ("2 FB, 0 WA"). Recover each app's worker back to ITS OWN base.
  let cfg; try { cfg = await workerRequest({ type: 'scraper:collection-config' }, 8000); } catch { cfg = null; }
  let apps = (cfg?.apps || []).filter(a => a.selfDrive && a.baseUrl);
  // ATTRIBUTION USES EVERY SELF-DRIVE APP, RE-HOMING ONLY THE ACTIVE ONES (2026-11-17/18). The paused filter below
  // also drops an app whose autocollect read merely TIMED OUT (fail-closed, 8 s). With facebook dropped, apps was
  // [instagram]: the FB worker tab matched no app by host or marker, fell to the "adopt for the app needing a worker"
  // fallback (apps.length === 1 → instagram), and was navigated to instagram.com/#_igw=1. FB lost its worker and IG
  // got a duplicate (dev-a 11-17 21:35Z, 11-18 23:04Z). A tab that belongs to a known app is that app's, paused or not.
  const allSelfDrive = apps.slice();
  // A PAUSED APP HAS NO WORKER TO RECOVER (2026-10-27). The launcher opens no tab while an app's
  // autocollect flag is off, but this path did not ask: a paused FB collector is "silent", so every 3 min
  // it re-homed whatever facebook.com tab was open (IG's login_sync tab) into an #_fbw worker, and the
  // next collector registration started FB collection with fb_autocollect=0. Same gate as the launcher.
  const paused = new Set();
  for (const a of apps) {
    if (!a.autocollectKey) continue;
    try {
      const f = await workerRequest({ type: 'db:query', sql: `SELECT value FROM _meta WHERE key = ?`, params: [a.autocollectKey] }, 8000);
      if (f?.rows?.[0]?.value !== '1') paused.add(a.slug);
    } catch { paused.add(a.slug); }   // unknown → don't open/re-home a tab the user may have paused
  }
  apps = apps.filter(a => !paused.has(a.slug));
  if (!apps.length) return;

  // Host matcher per app, derived from its baseUrl (no hardcoded facebook.com). A tab is "on this
  // app's host" if its URL host ends with the app's baseUrl host.
  const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
  const appHost = (a) => hostOf(a.baseUrl);
  // AN APP MAY SPAN SEVERAL SITES (2026-12-04). Its own hosts are its baseUrl host plus every manifest match host
  // (collection.hosts): the websites app walks levontin7, lessin, gagarin and tmu-na in one worker tab, and with the
  // baseUrl host alone its tab on any other site counted as "off its own host" and was re-homed to the baseUrl
  // mid-visit (the collector then read the wrong site's listing as the current one).
  const onAppHost = (a, h) => !!h && [appHost(a), ...((a.hosts || []))].some(x => x && (h === x || h.endsWith('.' + x)));
  // Which app does a tracked worker tab belong to? Prefer its CURRENT on-host match; a fully
  // navigated-away/error tab loses that signal, so fall back to the marker in its URL hash.
  const appForTab = (url) => {
    const h = hostOf(url);
    let byHost = allSelfDrive.find(a => onAppHost(a, h));
    if (byHost) return byHost;
    try {
      const params = new URLSearchParams((new URL(url).hash || '').replace(/^#/, ''));
      return allSelfDrive.find(a => params.has(a.workerHash || '_w')) || null;
    } catch { return null; }
  };

  // Candidate dead tabs: tracked workers (wi→tabId) + any chrome-error tab.
  const candidates = new Map();   // tabId → wi (or null)
  for (const [wi, tabId] of [...workerTabIds]) {
    // keys are a bare wi (number) or a full 'self:<slug>:<wi>' worker id — candidates carry the number
    const n = typeof wi === 'number' ? wi : Number(String(wi).match(/:(\d+)$/)?.[1]);
    try { await chrome.tabs.get(tabId); candidates.set(tabId, Number.isFinite(n) ? n : null); } catch { workerTabIds.delete(wi); }
  }
  try {
    const errTabs = await chrome.tabs.query({ url: ['chrome-error://*/*'] });
    for (const t of errTabs) if (t?.id != null && !candidates.has(t.id)) candidates.set(t.id, null);
  } catch {}

  const appHasLiveWorker = {};
  try {
    const all = await chrome.tabs.query({});
    for (const a of apps) {
      appHasLiveWorker[a.slug] = all.some(t => t.status !== 'loading' && onAppHost(a, hostOf(t.url || '')));
    }
  } catch {}
  const appNeedingWorker = () => apps.find(a => !appHasLiveWorker[a.slug]) || (apps.length === 1 ? apps[0] : null);

  // ALIVE-BY-URL IS NOT ALIVE (2026-08-03). A THIRD wedge shape, hit three times in one night: the
  // worker tab sits on the app's BARE HOMEPAGE (https://www.facebook.com/#_fbw=1&_wi=0) — on-host,
  // not an error page, `status` complete — so every check above says healthy, while the collector
  // emits ZERO diag marks and ZERO captures for half an hour. It happens when the collector navigates
  // to a post permalink mid-run and Facebook bounces it to the feed; nothing re-homes it, and only a
  // manual tools/reload-collectors.mjs brought it back each time (a dev crutch a real user does not
  // have). Signature from the marks: normal work, then a lone `loaded`, then silence.
  // So judge the tab by its OUTPUT: if an app's collector has written no diag mark for
  // COLLECTOR_STALE_MS, its worker tab is wedged regardless of what its URL says — re-home it.
  const COLLECTOR_STALE_MS = 12 * 60 * 1000;   // > the slowest normal cycle (cursor-replay ~5min)
  const staleApps = new Set();
  try {
    for (const a of apps) {
      const tbl = `${a.tablePrefix || ''}collector_diag`;
      let lastMs = null;
      try {
        const res = await workerRequest({ type: 'db:query', sql:
          `SELECT (julianday('now') - julianday(MAX(at))) * 86400000 AS age_ms FROM ${tbl}` }, 8000);
        const v = res?.rows?.[0]?.age_ms;
        if (v != null) lastMs = Number(v);
      } catch { continue; }        // no diag table for this app: nothing to judge it by
      // An app that sleeps between visits by design declares its normal silence (manifest collection.maxSilentMinutes).
      const staleMs = Math.max(COLLECTOR_STALE_MS, (Number(a.maxSilentMinutes) || 0) * 60 * 1000);
      if (lastMs == null || !(lastMs > staleMs)) continue;
      // Stale: mark this app as NEEDING a worker so the adoption path below re-homes one, and add
      // its on-host tabs as candidates so an existing wedged tab is re-navigated rather than duped.
      appHasLiveWorker[a.slug] = false;
      staleApps.add(a.slug);
      try {
        const onHost = (await chrome.tabs.query({})).filter(t => onAppHost(a, hostOf(t.url || '')));
        for (const t of onHost) if (t?.id != null && !candidates.has(t.id)) candidates.set(t.id, null);
        console.warn(`[background] ${a.slug} collector silent ${Math.round(lastMs / 60000)}min — re-homing worker tab`);
      } catch {}
      // SILENT THROUGH RE-HOMING = THE SCRIPTS ARE NOT INJECTING (2026-10-18). Re-homing only re-navigates the tab;
      // when the userScripts are registered but no longer inject, the tab loads clean and the collector still
      // never runs: FB was silent 2.5 h and IG 5 h overnight with "re-homing worker tab" logged every 3 min, and
      // only tools/reload-collectors.mjs (unregister + register + reload) brought them back — a dev crutch. Past
      // 2x the stale window, force that same recovery registration here, at most once per 30 min.
      if (lastMs > 2 * staleMs && Date.now() - (globalThis.__lastForcedReregister || 0) > 30 * 60 * 1000) {
        globalThis.__lastForcedReregister = Date.now();
        console.warn(`[background] ${a.slug} collector still silent after re-homing (${Math.round(lastMs / 60000)}min) — forcing collector re-registration + reload of its worker tab(s)`);
        registerCollectors(true, a.slug).catch((e) => console.warn('[background] forced re-register failed:', e?.message));
      }
    }
  } catch {}

  // Which self-drive apps currently have a LIVE worker tab ON THEIR HOST? A chrome-error:// tab loses
  // both its host AND its #_fbw marker, so appForTab can't attribute it — and it would be skipped
  // forever (this is the 2-hour wedge: a failed cold-nav left the FB worker on chrome-error://, no
  // marker, unattributable → never recovered). Fallback: if an error/tracked tab can't be attributed,
  // adopt it for a self-drive app that has NO live worker on its host — recovering such a tab is
  // always safe (it just re-homes a missing worker to its base). Compute the "needs a worker" set once.

  let recovered = 0;
  const freeWiByApp = {};
  for (const [tabId, mappedWi] of candidates) {
    let tab; try { tab = await chrome.tabs.get(tabId); } catch { continue; }
    const url = tab.url || '';
    // A tab MID-NAVIGATION is not dead — it's in transition. The collector drives post→post with an
    // in-page location.assign, during which chrome.tabs.get can briefly report about:blank / an empty
    // / not-yet-loaded URL; recovering then WRONGLY yanks the live worker tab to the base home URL
    // (the "redirects a post to facebook.com/#_fbw=1 and steals focus" bug). Skip loading tabs and the
    // transient about:blank entirely — only a SETTLED tab off its host is genuinely dead.
    // A LOAD THAT FAILED IS NOT IN TRANSITION (2026-12-11). After ERR_CONNECTION_CLOSED, chrome.tabs can report the tab
    // 'loading' for good while its main frame shows the network-error page (webNavigation: errorOccurred=true). The
    // skip above then kept the websites worker on gesher-theatre's error page from 11:33Z with no collector running.
    // Ask the frame: an error frame is settled and goes on to the checks below.
    if (tab.status === 'loading') {
      let fr = null; try { fr = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }); } catch {}
      if (!(fr && fr.errorOccurred)) continue;
    }
    if (!url || url === 'about:blank' || url.startsWith('about:')) continue;
    const isErrorPage = url.startsWith('chrome-error:') || url.startsWith('chrome://');
    let owner = appForTab(url);
    // Attribution fallback for the unrecoverable case: an error page (or a tracked worker) that lost
    // its host + #_fbw marker. Adopt it for a self-drive app that currently has no live worker, so a
    // failed cold-nav on chrome-error:// gets re-homed instead of wedging forever. Only for genuinely-
    // dead tabs (error page) or tabs we KNOW we spawned (mappedWi != null) — never hijack a stray page.
    if (!owner && (isErrorPage || mappedWi != null)) {
      owner = appNeedingWorker();
      if (owner) appHasLiveWorker[owner.slug] = true;   // claim it so a 2nd dead tab won't double-adopt
    }
    if (!owner) continue;                         // still can't attribute → leave it alone (don't hijack)
    if (paused.has(owner.slug)) continue;         // a paused (or unreadable) app's tab: not ours to re-home now
    const onOwnHost = onAppHost(owner, hostOf(url));
    // AN HTTP ERROR PAGE IS NOT A chrome-error:// PAGE (2026-07-29).
    // A 429/5xx is a SERVER response, so the tab keeps its real https URL and its own host — it looks
    // perfectly alive to both checks above and was never recovered. Worse, Chrome's error shell runs
    // NO content script (chrome.runtime is undefined there), so the collector cannot mark itself
    // blocked, cannot trigger its own backoff, and cannot navigate away: the worker parks on the dead
    // page indefinitely. Observed: the IG worker sat on an HTTP 429 permalink for ~40min with the
    // collector "alive" by every other signal while liker collection was flatlined.
    // Detect it by ASKING THE PAGE (a real content read, not a URL guess) and re-home to the app base,
    // which is a different URL — profiles/home kept serving 200 while /p/ permalinks were refused.
    let httpErrorShell = false, netErrorPage = false;
    if (!isErrorPage && onOwnHost) {
      // Read the page via the DEBUGGER, which capture already attaches to every worker tab — no
      // "scripting" permission needed (the extension deliberately does not request one).
      // A NETWORK-ERROR PAGE KEEPS ITS REAL URL IN chrome.tabs (2026-11-12, board #20/2 item 4a). When a load fails
      // below HTTP (DNS, tunnel, offline: DNS_PROBE_FINISHED_NXDOMAIN, ERR_TUNNEL_CONNECTION_FAILED), chrome.tabs
      // reports the URL that FAILED (https://www.facebook.com/...) with status 'complete', never chrome-error://, and
      // chrome.tabs.query({url:'chrome-error://*/*'}) finds nothing. So such a worker looked alive here and was never
      // re-navigated: after the 10-24 DNS outage both hosts needed a Chrome restart. Inside the page the location IS
      // chrome-error://chromewebdata/ and the body has class "neterror" (measured), so ask the page.
      try {
        const ev = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: "location.protocol==='chrome-error:'||(document.body&&document.body.classList.contains('neterror'))?'net':(/HTTP ERROR \\d{3}|This page isn't working|isn't available right now/i.test(document.body&&document.body.innerText||'')?'http':'')",
          returnByValue: true,
        });
        netErrorPage = ev?.result?.value === 'net';
        httpErrorShell = ev?.result?.value === 'http';
      } catch { /* debugger not attached / mid-nav → treat as alive, never yank a live worker */ }
    }
    // While the network stays down every re-home lands on the error page again; one attempt per tab per 2 min is enough.
    if (netErrorPage) {
      const last = netErrorRehomeAt.get(tabId) || 0;
      if (Date.now() - last < 2 * 60 * 1000) continue;
      netErrorRehomeAt.set(tabId, Date.now());
      console.warn(`[background] worker tab ${tabId} is on a network-error page — re-homing to ${owner.slug} base`);
    }
    // A SILENT APP'S TAB IS DEAD ON ITS OWN HOST TOO (2026-11-13). The stale check above adds the on-host tabs as
    // candidates "so an existing wedged tab is re-navigated", but this test then kept every on-host tab as alive, so
    // a tab whose collector had stopped on the app's own page (daka90 after its 16:43 update) was never re-homed.
    // At most one re-home per app per stale window: if the collector still writes nothing, the forced
    // re-registration above takes over.
    let staleRehome = false;
    if (onOwnHost && staleApps.has(owner.slug)) {
      const last = staleRehomeAt.get(owner.slug) || 0;
      const win = Math.max(COLLECTOR_STALE_MS, (Number(owner.maxSilentMinutes) || 0) * 60 * 1000);
      if (Date.now() - last >= win) { staleRehome = true; staleRehomeAt.set(owner.slug, Date.now()); }
    }
    const dead = isErrorPage || !onOwnHost || httpErrorShell || netErrorPage || staleRehome;
    if (!dead) continue;                          // still on its own host (e.g. an FB permalink) → alive
    if (httpErrorShell) {
      // ONE re-home per throttle window, not one every 30s. This tick runs on throttle-refresh, so
      // an app that is being rate-limited got its tab yanked back to base twice a minute — fighting
      // the collector's own navigation, re-triggering the block, and (with baseUrl = the bare host)
      // dumping it on a tile-less homepage where the in-app click path cannot work. If a hold is
      // already armed for this app, leave the tab alone and let the backoff do its job.
      let holdActive = false;
      try {
        const q = await workerRequest({ type: 'db:query',
          sql: `SELECT value FROM _meta WHERE key='${(owner.tablePrefix||'').replace(/_$/,'')}_throttled_until_ms'`, params: [] }, 8000);
        holdActive = Date.now() < Number(q?.rows?.[0]?.value || 0);
      } catch {}
      if (holdActive) { console.warn(`[background] ${owner.slug} tab on error shell but hold is active — leaving it`); continue; }
      console.warn(`[background] worker tab ${tabId} is on an HTTP error shell — re-homing`);
      // SET THE THROTTLE HOLD FROM HERE — the page CANNOT do it (2026-07-29).
      // The collector's own noteThrottled() lives in the content script, and Chrome's HTTP-error
      // shell runs NO content script. So on a 429 the collector can never mark itself throttled:
      // recovery re-homes the tab, the collector immediately re-claims the SAME post, hits 429 again,
      // and recovery fires again — observed 24 identical goto-post marks in 15 minutes, which burns
      // rate budget and guarantees the block never lifts. Only the service worker can see this state,
      // so the service worker must arm the backoff. Exponential, matching the in-page ladder.
      try {
        // ARM ONLY ON EVIDENCE THAT *OUR* OPS ARE BEING REFUSED (2026-07-31).
        // A tab landing on an HTTP error shell is NOT sufficient proof that Instagram is
        // rate-limiting our collection. Measured repeatedly: the 1675004 "Rate limit exceeded"
        // responses in these windows belonged to PolarisProfileSuggestedUsersWithPreloadableQuery
        // and StoriesTrayRectangularQuery — IG's OWN sidebar/stories widgets — and even to a
        // FACEBOOK op, while our collection ops (PolarisProfilePostsQuery / TabContentQuery /
        // the liker ops) had ZERO rate-limits in the same window. Arming on that froze IG
        // collection for 30-240 minutes at a time over page furniture we do not care about.
        // Check the last few minutes of OUR ops; if none were refused, re-home the tab but do NOT
        // arm the backoff. Bounded by id so this never scans the ~30GB r table.
        let ourOpsRefused = 0;
        try {
          const q2 = await workerRequest({ type: 'db:query',
            sql: `SELECT COUNT(*) AS n FROM r
                   WHERE id > (SELECT MAX(id) - 4000 FROM r)
                     AND op IN ('PolarisProfilePostsQuery','PolarisProfilePostsTabContentQuery_connection','PolarisPostLikedByListDialogQuery','IGRestMediaLikers')
                     AND v LIKE '%1675004%'`, params: [] }, 12000);
          ourOpsRefused = Number(q2?.rows?.[0]?.n || 0);
        } catch { ourOpsRefused = 1; }   // cannot tell → assume refused (fail safe, keep old behaviour)
        // NOTE: the tab is STILL re-homed below either way (it is sitting on an error shell);
        // when our ops are clean we simply skip ARMING the backoff, so collection resumes at once.
        if (!ourOpsRefused) {
          console.warn('[background] IG error shell but NO rate-limit on our own ops — re-homing WITHOUT arming a hold');
        } else {
        const cur = await workerRequest({ type: 'db:query',
          sql: "SELECT value FROM _meta WHERE key='ig_throttle_streak'", params: [] }, 8000);
        const streak = Math.min(Number(cur?.rows?.[0]?.value || 0) + 1, 4);
        const mins = Math.min(30 * Math.pow(2, streak - 1), 240);
        const until = Date.now() + mins * 60000;
        await workerRequest({ type: 'db:exec',
          sql: "INSERT INTO _meta (key,value) VALUES ('ig_throttled_until_ms',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          params: [String(until)] }, 8000);
        await workerRequest({ type: 'db:exec',
          sql: "INSERT INTO _meta (key,value) VALUES ('ig_throttle_streak',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          params: [String(streak)] }, 8000);
        console.warn(`[background] armed IG throttle hold: ${mins}min (streak ${streak})`);
        }
      } catch (e) { console.warn('[background] could not arm throttle hold:', e.message); }
    }
    const marker = owner.workerHash || '_w';
    const wi = mappedWi != null ? mappedWi : (freeWiByApp[owner.slug] = (freeWiByApp[owner.slug] || 0), freeWiByApp[owner.slug]++);
    try {
      await updateWorkerTabPreservingFocus(tabId, { url: `${owner.baseUrl}/#${marker}=1&_wi=${wi}` });
      workerTabIds.set(Number(wi), tabId);
      recovered++;
      // FB-only: release any reaction job this worker optimistically claimed but didn't complete.
      if (owner.slug === 'facebook') {
        try {
          await workerRequest({ type: 'db:exec',
            sql: `UPDATE fb_reaction_queue SET last_collected_at=NULL
                   WHERE last_collected_at IS NOT NULL
                     AND (julianday('now')-julianday(last_collected_at))*1440.0 < 30
                     AND permalink_url IN (SELECT permalink_url FROM fb_reaction_queue_status WHERE is_complete=0)`, params: [] }, 8000);
        } catch {}
      }
    } catch {}
  }
  if (recovered) console.log(`[background] recovered ${recovered} dead worker tab(s) → their app's base`);
}

// SOFT-THROTTLE detection + recovery. Throttled = a worker tab is OPEN and LOADED (so the feed
// *should* be arriving) yet ZERO ProfileCometTimelineFeed responses landed in the recent window,
// while PseudoBlocked checks fired (FB's tell that it's gating the feed). When that holds and
// autocollect is on, reload the worker tab(s) to retry + probe for recovery.
async function throttleRefreshTick() {
  // Only when this app's autocollection is on (don't reload tabs the user paused).
  let autocollectOn = false;
  try {
    const r = await workerRequest({ type: 'db:query', sql: `SELECT value FROM _meta WHERE key='fb_autocollect'`, params: [] }, 8000);
    autocollectOn = r?.rows?.[0]?.value === '1';
  } catch {}
  if (!autocollectOn) return;

  // The worker tab(s) must actually be open (nothing to refresh otherwise).
  const pats = getWorkerTabPatterns();
  const workerTabs = pats.length ? await chrome.tabs.query({ url: pats }) : [];
  if (!workerTabs.length) return;

  // Throttle signature — the DEFINITIVE one: FB returns HTTP 200 with an error body
  //   "errors":[{"message":"Rate limit exceeded","severity":"CRITICAL","code":1675004}]
  // when it rate-limits a GraphQL request. But reactions and the timeline FEED throttle
  // INDEPENDENTLY, and reloading the worker tab only helps a FEED throttle (the tab sits on a
  // profile page waiting for timeline responses that aren't coming). A REACTION throttle happens on
  // a post-permalink tab and reloading it is useless churn (it just re-shows FB's "This information
  // isn't available" error — the exact loop the user hit). So only reload when the FEED is throttled:
  // count 1675004 on TIMELINE-feed requests specifically, NOT reactor-dialog ones. (Reaction throttle
  // is handled in the collector: it backs off reactions and works posts instead.)
  let feedThrottled = false;
  try {
    const q = await workerRequest({ type: 'db:query', sql:
      `SELECT count(*) AS ratelimited FROM r
        WHERE ts>=datetime('now','-10 minutes')
          AND req_body LIKE '%ProfileCometTimelineFeedRefetchQuery%'
          AND (v LIKE '%"code":1675004%' OR v LIKE '%Rate limit exceeded%')`,
      params: [] }, 8000);
    if (q?.rows?.[0]) feedThrottled = Number(q.rows[0].ratelimited) > 0;
  } catch {}
  if (!feedThrottled) return;   // no FEED rate-limit → nothing a tab-reload would fix

  // Reload every worker tab to retry the feed + probe for recovery.
  let n = 0;
  for (const t of workerTabs) { try { await chrome.tabs.reload(t.id); n++; } catch {} }
  console.log(`[background] soft-FEED-throttle: reloaded ${n} worker tab(s) to retry/probe recovery`);
}

// ---- Port-based relay to offscreen document ----
// chrome.runtime.sendMessage does NOT reliably reach offscreen documents in
// Chrome MV3 (tested Chrome 149). So we use a long-lived port instead:
//   offscreen doc connects → SW stores the port → SW forwards db: messages
//   over the port → offscreen responds on the port → SW relays back.

// (offscreenPort / portPending / portMsgId / _portWaiters are declared at the TOP of this module —
// see the TDZ note there. They must exist before ANY listener registration, so they deliberately do
// not live here.)

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'offscreen-db') return;
  offscreenPort = port;
  console.log('[background] offscreen port connected');

  // Notify any waiters
  for (const w of _portWaiters) w(port);
  _portWaiters = [];

  port.onMessage.addListener((resp) => {
    // resp: { _portMsgId, ...result }
    const cb = portPending.get(resp._portMsgId);
    if (!cb) return;
    const { _portMsgId, ...result } = resp;

    // Chunked binary response: keep callback alive until all chunks sent
    if (result._chunked || result._chunk !== undefined) {
      cb(result);
      // Delete callback after last chunk
      if (result._chunk !== undefined && cb._chunkCount !== undefined && result._chunk >= cb._chunkCount - 1) {
        portPending.delete(_portMsgId);
      }
      // Store chunk count from header
      if (result._chunked) cb._chunkCount = result.chunkCount;
      return;
    }

    portPending.delete(_portMsgId);
    // Skip JSON size guard for binary responses (ArrayBuffer can't be stringified)
    if (!result._binary) {
      try {
        const est = JSON.stringify(result).length;
        if (est > 100_000_000) {
          console.warn(`[background] response too large (${(est/1e6).toFixed(1)}MB) for id=${_portMsgId}`);
          cb({ error: `response too large: ${(est/1e6).toFixed(1)}MB` });
          return;
        }
      } catch { /* ignore stringify errors */ }
    }
    cb(result);
  });

  port.onDisconnect.addListener(() => {
    console.log('[background] offscreen port disconnected');
    offscreenPort = null;
    // Reject any pending callbacks
    for (const [id, cb] of portPending) {
      cb({ error: 'offscreen disconnected' });
    }
    portPending.clear();
  });
});

// Durably flush the DB to OPFS before an extension reload. Without this, the
// worker is killed mid-flight and OpfsAhp's newest WAL backing file may never be
// physically written → on reboot Postgres PANICs ("could not locate a valid
// checkpoint record") → Aborted(). Sends db:flush over the port and waits (with a
// hard timeout so a wedged worker can't block reload forever).
// Despite the name this now CLOSES the DB and releases its OPFS handles (db:close-for-reload) — a plain
// flush left the handles held, and the reloaded worker could not reopen the DB. 30s lets an in-flight
// statement finish under the worker's mutex first.
async function flushBeforeReload(timeoutMs = 30000) {
  try {
    if (!offscreenPort) return; // no worker connected, nothing to flush
    await new Promise((resolve) => {
      const mid = portMsgId++;
      const timer = setTimeout(() => { portPending.delete(mid); resolve(); }, timeoutMs);
      portPending.set(mid, () => { clearTimeout(timer); resolve(); });
      try { offscreenPort.postMessage({ _portMsgId: mid, type: 'db:close-for-reload' }); }
      catch { clearTimeout(timer); resolve(); }
    });
    console.log('[background] DB closed before reload');
  } catch (e) {
    console.warn('[background] flushBeforeReload error (continuing):', e?.message);
  }
}

// Get or wait for the offscreen port. Ensures the offscreen document is alive,
// and if the port is missing (SW restarted), waits for the offscreen doc to
// reconnect. The offscreen doc auto-reconnects when its port disconnects.
// (_portWaiters is declared ABOVE the onConnect listener — see the TDZ note there. Re-declaring it
// here would both shadow that binding and reset the queue, so it deliberately lives up top.)
async function getOffscreenPort() {
  if (offscreenPort) return offscreenPort;

  await ensureOffscreen();

  // Port might already be connected now (offscreen doc connects on load)
  if (offscreenPort) return offscreenPort;

  // Wait for the offscreen doc to connect (up to 5s)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      _portWaiters = _portWaiters.filter(w => w !== waiter);
      reject(new Error('offscreen port connection timeout'));
    }, 5000);
    const waiter = (port) => { clearTimeout(timer); resolve(port); };
    _portWaiters.push(waiter);
  });
}

// Send a message to the offscreen/worker and await its single response. Used by the LLM tool-loop
// (which needs the DB worker for gather-tools/run-tool) from inside the streaming port handler.
// A hard timeout guards against a dropped/unrouted message hanging the caller forever.
function callWorker(msg, timeoutMs = 30000) {
  return new Promise(async (resolve, reject) => {
    let done = false;
    try {
      const port = await getOffscreenPort();
      const id = portMsgId++;
      const timer = setTimeout(() => {
        if (done) return; done = true;
        portPending.delete(id);
        reject(new Error(`callWorker timeout (${msg.type})`));
      }, timeoutMs);
      portPending.set(id, (result) => { if (done) return; done = true; clearTimeout(timer); resolve(result); });
      port.postMessage({ _portMsgId: id, ...msg });
    } catch (err) { if (!done) { done = true; reject(err); } }
  });
}

// ---- Binary-safe port relay for dashboard dump/restore ----
// chrome.runtime.sendMessage uses JSON serialization which destroys ArrayBuffers.
// The dashboard connects via a 'dashboard-binary' port for dump/restore operations.
// Ports use structured cloning, so ArrayBuffers survive the round trip.

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'dashboard-binary') return;

  port.onMessage.addListener(async (msg) => {
    try {
      const oPort = await getOffscreenPort();
      const id = portMsgId++;
      portPending.set(id, (result) => {
        try { port.postMessage(result); } catch {}
      });
      oPort.postMessage({ _portMsgId: id, ...msg });
    } catch (err) {
      try { port.postMessage({ error: err.message }); } catch {}
    }
  });
});

// One non-streaming chat completion → the raw message object (may contain tool_calls). Used for the
// tool-calling rounds of the assistant loop (streaming partial tool-call JSON is fragile).
async function llmComplete(messages, { tools, tool_choice, max_tokens = 512, temperature = 0.2, signal } = {}) {
  const body = { messages, max_tokens, temperature, stream: false };
  if (tools?.length) { body.tools = tools; body.tool_choice = tool_choice || 'auto'; }
  const r = await fetch(`${LLM_BASE}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const data = await r.json();
  return { message: data?.choices?.[0]?.message || {}, timings: data?.timings || null };
}

// Stream one chat completion, invoking onDelta(text) per token; resolves { content, timings }.
async function llmStream(messages, { max_tokens = 512, temperature = 0.2, signal } = {}, onDelta = () => {}) {
  const r = await fetch(`${LLM_BASE}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, max_tokens, temperature, stream: true }), signal,
  });
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = '', content = '', timings = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const p = line.slice(5).trim();
      if (p === '[DONE]') continue;
      try {
        const j = JSON.parse(p);
        const d = j?.choices?.[0]?.delta?.content ?? '';
        if (d) { content += d; onDelta(d); }
        if (j?.timings) timings = j.timings;
      } catch { /* partial/keepalive */ }
    }
  }
  return { content, timings };
}

// The engine-level ASSISTANT tool-loop, over a long-lived 'llm-stream' Port. The dashboard sends one
// { type:'llm:chat-stream', messages, useTools? }. If useTools, the SW gathers app-declared tools
// (worker), then loops: complete-with-tools → if the model emits tool_calls, run each declared tool
// (worker, read-only SQL), post {tool} (calling) + {table} (result) events, append results, repeat;
// once the model answers WITHOUT tool_calls, stream that final answer as {delta}…{done}. On
// disconnect the in-flight fetch is aborted. Non-tool chats stream directly (the old behavior).
// SMALL-MODEL RULE 1 (guy 12-02, board #6600): no example values in a prompt; a small model copies them when unsure.
const ASSISTANT_SYSTEM = 'You are an assistant embedded in a data-collection browser extension. You can call the provided tools to query the user\'s collected data. Prefer calling a tool over guessing. When a tool returns rows, briefly summarize them in prose — the UI renders the full table separately, so do not repeat every row. Be concise.';
const MAX_TOOL_ROUNDS = 4;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'llm-stream') return;
  let ac = null;
  port.onDisconnect.addListener(() => { try { ac?.abort(); } catch {} });

  port.onMessage.addListener(async (msg) => {
    if (!msg || msg.type !== 'llm:chat-stream') return;
    const { messages, useTools = false, max_tokens = 512, temperature = 0.2 } = msg;
    if (!Array.isArray(messages) || !messages.length) {
      try { port.postMessage({ error: 'messages[] required' }); } catch {}; return;
    }
    ac = new AbortController();
    const sig = ac.signal;
    try {
      // Simple (no-tools) path: stream directly, unchanged behavior.
      if (!useTools) {
        const { content, timings } = await llmStream(messages, { max_tokens, temperature, signal: sig }, (d) => { try { port.postMessage({ delta: d }); } catch {} });
        try { port.postMessage({ done: true, timings, content }); } catch {}
        return;
      }

      // Tool path: gather app-declared tools from the worker.
      let tools = [];
      try { const g = await callWorker({ type: 'llm:gather-tools' }); tools = g?.tools || []; } catch { tools = []; }
      const convo = [{ role: 'system', content: ASSISTANT_SYSTEM }, ...messages];
      let lastTimings = null;

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const { message, timings } = await llmComplete(convo, { tools, max_tokens, temperature, signal: sig });
        lastTimings = timings || lastTimings;
        const calls = message.tool_calls || [];
        if (!calls.length) {
          // No tool call → this is the final answer. Stream it for a live feel. If the model already
          // produced content in this non-streaming round, emit it; else do a final streaming pass.
          if (message.content) {
            try { port.postMessage({ delta: message.content }); } catch {}
            try { port.postMessage({ done: true, timings: lastTimings }); } catch {}
          } else {
            const { content, timings: t2 } = await llmStream(convo, { max_tokens, temperature, signal: sig }, (d) => { try { port.postMessage({ delta: d }); } catch {} });
            try { port.postMessage({ done: true, timings: t2 || lastTimings, content }); } catch {}
          }
          return;
        }
        // Record the assistant's tool-call turn, then execute each call.
        convo.push({ role: 'assistant', content: message.content || '', tool_calls: calls });
        for (const c of calls) {
          const name = c?.function?.name;
          let args = {};
          try { args = JSON.parse(c?.function?.arguments || '{}'); } catch {}
          try { port.postMessage({ tool: name, args }); } catch {}          // "calling …" chip
          let res;
          try { res = await callWorker({ type: 'llm:run-tool', name, args }); }
          catch (e) { res = { ok: false, error: String(e?.message || e) }; }
          if (res?.ok) {
            try { port.postMessage({ table: { tool: name, columns: res.columns, rows: res.rows, truncated: res.truncated } }); } catch {}
          } else {
            try { port.postMessage({ toolError: { tool: name, error: res?.error || 'failed' } }); } catch {}
          }
          // Feed the tool result back to the model (compact JSON; rows already capped worker-side).
          convo.push({ role: 'tool', tool_call_id: c.id, name,
            content: res?.ok ? JSON.stringify({ columns: res.columns, rows: res.rows, truncated: res.truncated }) : JSON.stringify({ error: res?.error }) });
        }
      }
      // Exhausted the round budget without a final answer.
      try { port.postMessage({ delta: '\n\n(Reached the tool-call limit.)' }); } catch {}
      try { port.postMessage({ done: true, timings: lastTimings }); } catch {}
    } catch (e) {
      if (e?.name === 'AbortError') { try { port.postMessage({ aborted: true }); } catch {}; return; }
      try { port.postMessage({ error: String(e?.message || e) }); } catch {}
    }
  });
});

// ---- Message routing ----
// Messages from content scripts, popup, dashboard all arrive here.
// DB messages are forwarded to the offscreen document via port.
// Tab management messages are handled locally.

// Local LLM (llama.cpp / OpenAI-compatible) endpoint. The SW fetches this DIRECTLY (it has the
// <all_urls> host permission, so no CORS and no mixed-content page-context problem) rather than
// relaying to the offscreen DB worker — an LLM call is plain HTTP, unrelated to the database.
// TODO(config): move LLM_BASE into a config entity (_meta 'llm_base_url') so it's user-settable and
// portable via the Config screen; hardcoded here only to prove the plumbing.
const LLM_BASE = 'http://127.0.0.1:8085';

// Handle an llm:* message entirely in the service worker. Returns a promise of the response object.
//   llm:chat     { messages, model?, max_tokens?, temperature?, ... } → { ok, content, raw }
//   llm:health   {}                                                   → { ok, up }
async function handleLlm(msg) {
  if (msg.type === 'llm:health') {
    try {
      const r = await fetch(`${LLM_BASE}/health`, { method: 'GET' });
      return { ok: true, up: r.ok };
    } catch (e) { return { ok: true, up: false, error: String(e?.message || e) }; }
  }
  if (msg.type === 'llm:chat') {
    // Pass through OpenAI chat params; `messages` is required. Non-streaming for the plumbing test.
    const { messages, model, max_tokens = 512, temperature = 0.2, ...rest } = msg;
    if (!Array.isArray(messages) || !messages.length) return { ok: false, error: 'messages[] required' };
    try {
      const body = { messages, max_tokens, temperature, stream: false, ...rest };
      if (model) body.model = model;
      const r = await fetch(`${LLM_BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) return { ok: false, error: `HTTP ${r.status}: ${(await r.text()).slice(0, 300)}` };
      const data = await r.json();
      const content = data?.choices?.[0]?.message?.content ?? '';
      return { ok: true, content, raw: data };
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  }
  return { ok: false, error: `unknown llm message '${msg.type}'` };
}

let _lastCollectorReregister = 0;
const _relayInflight = new Map();   // relayed DB request id -> { t0, host, type } (see RELAY ROUND-TRIP OBSERVATION)
let _relayStats = new Map();
let _relaySweeps = 0;
function _relayStat(host) {
  let s = _relayStats.get(host);
  if (!s) _relayStats.set(host, (s = { sent: 0, late: 0, lateMax: 0, max: 0 }));
  return s;
}
setInterval(() => {
  const now = Date.now(), out = [];
  const stale = new Map();
  for (const [id, st] of _relayInflight) {
    const age = now - st.t0;
    if (age > 15000) stale.set(st.host, (stale.get(st.host) || 0) + 1);
    if (age > 300000) _relayInflight.delete(id);   // a reply this late is not coming; stop tracking it
  }
  const hosts = new Set([..._relayStats.keys(), ...stale.keys()]);
  // Every 5th minute log EVERY host (proves this sweep runs and gives request rates); otherwise only problems.
  const full = (++_relaySweeps % 5) === 0;
  for (const h of hosts) {
    const s = _relayStats.get(h) || { sent: 0, late: 0, lateMax: 0, max: 0 };
    if (full || s.late || stale.get(h)) out.push(`${h} sent=${s.sent} late=${s.late} lateMax=${s.lateMax}ms maxRtt=${s.max}ms outstanding>15s=${stale.get(h) || 0}`);
  }
  if (full) _relayStats = new Map(); else for (const s of _relayStats.values()) { s.late = 0; s.lateMax = 0; }
  if (out.length) {
    workerRequest({ type: 'log:write', lines: [{ scope: 'engine', source: 'relay', level: 'warn', event: 'relay-rtt', msg: 'relay-rtt: ' + out.join(' | ') }] }, 10000).catch(() => {});
  }
}, 60000);

// RELAY (TURN) CONFIG IS NOT APP-WRITABLE (2026-10-21, board #43). The ICE servers an instance adds at runtime live in
// chrome.storage.local (p2p_ice_extra), which neither app SQL (migrations) nor app code can reach directly. The only
// writers are 'ice:set' and 'set-storage', and both are refused from app code: USER_SCRIPT-world collectors (flagged
// below) and app dashboards (the host's sandbox forwarder refuses them too, see Shell.svelte isAppForbiddenMessage).
function isAppForbiddenMessage(msg) {
  if (!msg || typeof msg.type !== 'string') return false;
  if (msg.type === 'ice:set') return true;
  if (msg.type === 'set-storage' && Object.keys(msg.items || {}).some((k) => /^p2p_ice/.test(k))) return true;
  return false;
}

function handleRuntimeMessage(msg, sender, sendResponse) {
  if (sender?.__userScript && isAppForbiddenMessage(msg)) { sendResponse({ error: `${msg.type}: not allowed from app code` }); return false; }
  // { servers: RTCIceServer[] } — this instance's extra ICE servers (TURN), from dev tooling. Stored outside the DB, then
  // applied by the offscreen at once. Replies with urls only, never a credential.
  if (msg?.type === 'ice:set') {
    const servers = (Array.isArray(msg.servers) ? msg.servers : []).filter((e) => e && [].concat(e.urls || []).every((u) => /^(stun|turns?):/i.test(String(u))));
    chrome.storage.local.set({ p2p_ice_extra: servers }, async () => {
      try { sendResponse(await workerRequest({ type: 'p2p:reload-ice' }, 15000)); }
      catch (e) { sendResponse({ ok: true, stored: servers.length, applyError: String(e?.message || e) }); }
    });
    return true;
  }
  if (!msg || !msg.type) return false;

  // WHICH WORKER IS THIS TAB? (2026-11-04). A collector recognises its worker tab by the #marker in the URL, but a
  // site that rewrites its URL (hulyo: / -> /flights) drops it, and after a Chrome restart the restored tab has
  // neither the marker nor the collector's sessionStorage latch. The launcher still adopts that tab as the worker
  // (by host), so the collector stayed idle in it: hulyo ran 0 visits from 11:06 to 13:50 on 11-04. The SW knows
  // which tab it assigned to which worker; answer from that map ({ worker: 'self:<slug>:<wi>' } or null).
  // { urls, download? } -> { results: [{url, mime, b64, via} | {url, miss:true}] }: pictures this tab has already shown,
  // read from the browser; with download:true a picture the page never loaded is fetched once (via 'download'). See
  // cachedImages() in capture-chrome.js (#729).
  if (msg.type === 'img:cached') {
    const fn = globalThis.cachedImages;
    if (!fn) { sendResponse({ error: 'img:cached: no CDP capture backend in this browser' }); return false; }
    fn(sender?.tab?.id, msg.urls, { download: msg.download === true }).then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  // { mime, since } -> { results: [{url, mime, at, b64} | {..., miss|pending|skipped}] }: media responses (video player
  // bodies) this tab has already received, read from the browser (never a request). See cachedMedia() (#242/3/1).
  if (msg.type === 'media:cached') {
    const fn = globalThis.cachedMedia;
    if (!fn) { sendResponse({ error: 'media:cached: no CDP capture backend in this browser' }); return false; }
    fn(sender?.tab?.id, msg).then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  if (msg.type === 'worker:whoami') {
    const tid = sender?.tab?.id;
    _workerTabIdsLoaded.then(() => {
      let worker = null;
      for (const [k, v] of workerTabIds) if (v === tid && typeof k === 'string') { worker = k; break; }
      sendResponse({ worker });
    }, () => sendResponse({ worker: null }));
    return true;
  }

  // COLLECTOR SELF-HEAL REQUEST (2026-10-05). A collector whose DB query replies stop arriving (FB:
  // 1,400+ db-timeouts/hour, twice — its writes still landed, only replies were lost) recovered ONLY when
  // the collectors were re-registered (a plain page reload did not). Let the collector ask for that itself.
  // Rate-limited so one misbehaving tab cannot thrash registration.
  if (msg.type === 'collectors:reregister') {
    if (Date.now() - _lastCollectorReregister < 5 * 60 * 1000) { sendResponse({ ok: false, reason: 'rate-limited' }); return false; }
    _lastCollectorReregister = Date.now();
    console.warn('[background] collector requested re-registration (db reply loss):', sender?.tab?.url?.slice(0, 60));
    registerCollectors(true).then(() => sendResponse({ ok: true })).catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  // Broadcasts from offscreen → ignore (dashboard listens directly via onMessage)
  if (msg.type === 'p2p:state' || msg.type === 'p2p:download-done' || msg.type === 'snap:progress' || msg.type === 'restore-progress') return false;

  // r-BACKUP DOWNLOAD (2026-09-21) — the offscreen doc streams the r export in BYTE-CAPPED batches and
  // asks the SW to save each as a file, because chrome.downloads exists in the SW but NOT the offscreen,
  // and `r` (~46GB of full response bodies) is far too big to buffer into one Blob. Each batch is a small
  // compressed file (~100MB) passed as base64; the SW writes it via a data: URL (SW has no
  // URL.createObjectURL). Off-OPFS, to the host Downloads dir. Reply ok/err so the offscreen can advance
  // its watermark only on a saved file (never lose r to a silently-dropped download).
  // r-BACKUP via BLOB URL (2026-09-30) — see downloadSegment() in the offscreen. The offscreen minted a
  // tiny blob: URL; download it, WAIT for completion (the offscreen revokes the blob when we reply), erase
  // the download RECORD (the file stays), and only then report ok — so the watermark advances only on a
  // file that actually finished saving.
  // NO r-BACKUP RETENTION (2026-10-09, user): r segments are NEVER pruned. After a DB wipe they are the
  // only way to rebuild snapshots from raw captures (e.g. if old snapshot data turns out to be wrong).
  // Disk pressure is solved elsewhere — never by deleting r backups.
  if (msg.type === 'r-backup:download-url') {
    try {
      chrome.downloads.download({ url: msg.url, filename: msg.name, conflictAction: 'uniquify', saveAs: false }, (id) => {
        if (chrome.runtime.lastError || id == null) { sendResponse({ ok: false, error: chrome.runtime.lastError?.message || 'download failed' }); return; }
        let settled = false;
        const finish = (ok, error) => {
          if (settled) return; settled = true;
          chrome.downloads.onChanged.removeListener(onCh);
          try { chrome.downloads.erase({ id }); } catch {}   // erase the RECORD only — the file stays
          sendResponse(ok ? { ok: true, id } : { ok: false, error });
        };
        const onCh = (d) => {
          if (d.id !== id || !d.state) return;
          if (d.state.current === 'complete') finish(true);
          else if (d.state.current === 'interrupted') finish(false, 'interrupted: ' + (d.error?.current || '?'));
        };
        chrome.downloads.onChanged.addListener(onCh);
        // Already finished before the listener attached (a small local blob can complete instantly).
        chrome.downloads.search({ id }, (items) => {
          const st = items?.[0]?.state;
          if (st === 'complete') finish(true); else if (st === 'interrupted') finish(false, 'interrupted');
        });
        setTimeout(() => finish(false, 'timeout waiting for download to complete'), 120000);
      });
    } catch (e) { sendResponse({ ok: false, error: String(e?.message || e) }); }
    return true;   // async sendResponse
  }

  if (msg.type === 'r-backup:download') {
    try {
      // Reassemble the multi-message base64 transfer (pieces concatenate — each is base64 of a 3-byte-
      // aligned raw window, so joining them yields valid base64 of the whole segment). Accumulate by
      // xferId, download only on the final piece. The SW is short-lived but a segment transfer is a burst
      // of a few messages, well within its keep-alive; if it were ever evicted mid-transfer the offscreen
      // would get no ok and NOT advance the watermark (segment re-exports — never a silent gap).
      _rbXfers = _rbXfers || new Map();
      let x = _rbXfers.get(msg.xferId);
      if (!x) { x = { name: msg.name, parts: [] }; _rbXfers.set(msg.xferId, x); }
      x.parts[msg.seq] = msg.b64;
      if (!msg.done) { sendResponse({ ok: true, partial: true }); return true; }
      const b64 = x.parts.join('');
      _rbXfers.delete(msg.xferId);
      const url = `data:application/zstd;base64,${b64}`;
      // ERASE FINISHED BACKUP DOWNLOADS FROM CHROME'S DOWNLOAD LIST (2026-09-30). Chrome's download
      // service persists every download's SOURCE URL in the profile's shared_proto_db — and ours is a
      // tens-of-MB data: URL, so each hourly segment copied its whole payload into Chrome's own LevelDB.
      // Measured: shared_proto_db regrew to 4.7-5.3 GB (~0.5 GB/hour); the bloated LevelDB is what
      // corrupted and crash-looped Chrome (ThreadPoolForegroundWorker CHECK ~20-30s after boot),
      // forcing ext-health's cache clears, which in turn flipped Developer Mode off on every restart.
      // erase() removes the download RECORD (and its stored URL) only — the saved file stays on disk.
      // Sweep previously-finished r-backup entries first too: the SW can be evicted before its
      // onChanged listener fires, and this also cleans up entries from before this fix.
      try {
        chrome.downloads.search({ filenameRegex: 'r-backup-.*\\.jsonl\\.zst$', state: 'complete' }, (items) => {
          // data: records carry the payload (blob: records are erased as each download finishes).
          for (const it of (items || [])) { if (String(it.url || '').startsWith('data:')) { try { chrome.downloads.erase({ id: it.id }); } catch {} } }
        });
      } catch {}
      chrome.downloads.download({ url, filename: x.name, conflictAction: 'uniquify', saveAs: false }, (id) => {
        if (chrome.runtime.lastError || id == null) { sendResponse({ ok: false, error: chrome.runtime.lastError?.message || 'download failed' }); return; }
        const onCh = (d) => {
          if (d.id !== id || !d.state) return;
          if (d.state.current === 'complete' || d.state.current === 'interrupted') {
            chrome.downloads.onChanged.removeListener(onCh);
            try { chrome.downloads.erase({ id }); } catch {}
          }
        };
        chrome.downloads.onChanged.addListener(onCh);
        sendResponse({ ok: true, id });
      });
    } catch (e) { sendResponse({ ok: false, error: String(e?.message || e) }); }
    return true;   // async sendResponse
  }

  // Local LLM calls — handled in the SW itself (direct fetch), NOT relayed to the DB worker.
  if (msg.type.startsWith('llm:')) {
    handleLlm(msg).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  // DB operations + P2P + sync-push + compute commands → relay to offscreen document via port
  // `log:` is relayed like the rest so APPS (collectors, dashboards) reach the unified app_log
  // through the same channel they already use for db:. Without it, logEvent() from app code is
  // silently dropped at the SW — the exact "logging that isn't there when you need it" failure.
  if (msg.type.startsWith('db:') || msg.type.startsWith('snap:') || msg.type.startsWith('scraper:') || msg.type.startsWith('config:') || msg.type.startsWith('p2p:') || msg.type.startsWith('sync:') || msg.type.startsWith('priority:') || msg.type.startsWith('import:') || msg.type.startsWith('queue:') || msg.type.startsWith('compute:') || msg.type.startsWith('log:') || msg.type.startsWith('backfill-') || msg.type.startsWith('rvolume:') || msg.type.startsWith('rbackup:') || msg.type === 'get-logs' || msg.type === 'get-status') {
    (async () => {
      try {
        // ENABLING a scraper adds a NEW app whose collector must be registered NOW. The
        // register-collectors alarm's guard only re-fires when a registration is LOST
        // (scripts.length < _collectorIds.length) — it does NOT detect a newly-added app
        // (both counts are 1 before and after), so a freshly-enabled scraper would sit
        // uncollected until the next SW respawn. Wrap the sendResponse so that once the
        // worker confirms the enable, we re-register collectors (picks up the new app's
        // MAIN/USER_SCRIPT collector + its DB bridge) and ensure its worker tab exists.
        let cb = sendResponse;
        if (msg.type === 'scraper:enable') {
          cb = (resp) => {
            try { sendResponse(resp); } catch {}
            if (resp && resp.ok !== false && !resp.error) {
              registerCollectors()
                .then(() => ensureWorkerTabsPresent())
                .catch((e) => console.warn('[background] post-enable re-register failed:', e?.message));
            }
          };
        }

        // FIREFOX: there is no offscreen document and no port — the Event Page hosts the SQLite
        // worker itself, so relay in-process. THIS IS THE RELAY THE DASHBOARD AND CONTENT-SCRIPT
        // DB BRIDGE ACTUALLY USE (2026-08-13). Stage 4 fixed the INTERNAL workerRequest() but MISSED
        // this external-message path, so a content-script db:query reached the background and was
        // then forwarded to a nonexistent offscreen port — surfacing as
        // "Error: offscreen port connection timeout" for every dashboard/collector query while the
        // engine's own worker was open and healthy the whole time.
        if (heavyHost === 'background') {
          try { cb(await sendToHeavyHost(msg)); }
          catch (e) { cb({ error: String(e && e.message || e) }); }
          return;
        }

        const port = await getOffscreenPort();
        const id = portMsgId++;
        // RELAY ROUND-TRIP OBSERVATION (2026-10-15). The FB collector logs ~1,500 db-timeouts/hour (15 s) for
        // 30+ h while IG on the same relay logs ~5, and its own diag-mark WRITES still land — so requests get
        // through and only the reply (or its timing) fails. Record each relayed request; _relaySweep() logs per
        // sender host how many replies came back LATE (>15 s, with the max) and how many are still OUTSTANDING,
        // separating "slow queue" from "lost reply" with data instead of theory.
        const host = (() => { try { return new URL(sender?.tab?.url || sender?.url || '').host || 'ext'; } catch { return '?'; } })();
        const tag = (msg.sql && msg.sql.includes('Depth1CommentsListPaginationQuery')) ? host + '#cmtThrottle' : host;
        _relayInflight.set(id, { t0: Date.now(), host: tag, type: msg.type });
        _relayStat(tag).sent++;
        portPending.set(id, (resp) => {
          const st = _relayInflight.get(id);
          if (st) {
            _relayInflight.delete(id);
            const dt = Date.now() - st.t0, s = _relayStat(st.host);
            if (dt > 15000) { s.late++; if (dt > s.lateMax) s.lateMax = dt; }
            if (dt > s.max) s.max = dt;
          }
          cb(resp);
        });
        port.postMessage({ _portMsgId: id, ...msg });
      } catch (err) {
        console.log(`[bg:relay] error: ${err.message}`);
        sendResponse({ error: String(err) });
      }
    })();
    return true;
  }

  // Tab management
  if (msg.type === MSG.OPEN_TAB || msg.type === 'openTab') {
    handleOpenTab(msg, sendResponse);
    return true;
  }

  // Cold-navigate the SENDER's own tab to a URL, via about:blank first. A collector reusing its
  // worker tab across permalinks can't navigate itself in-tab — FB's SPA router bounces an in-tab
  // permalink navigation back to home. Routing through about:blank fully unloads FB so the
  // subsequent load is a COLD top-level load (not SPA-intercepted), which FB leaves on the post.
  // The engine does it because only it has chrome.tabs on the sender's tab id.
  if (msg.type === 'nav-cold') {
    handleNavCold(msg, sender, sendResponse);
    return true;
  }

  // A collector detected that its own tab is unusable (e.g. redirected to a bot-wall origin like
  // validate.perfdrive.com) and wants it closed. Only the engine has chrome.tabs on the sender.
  //
  // GUARD: never honour this for a WORKER tab. A worker tab IS the collection surface; closing one
  // stops collection for that worker until something relaunches it. A collector should only ask
  // for this from a transient item tab.
  if (msg.type === 'close-self-tab') {
    const tabId = sender?.tab?.id;
    const url = sender?.tab?.url || '';
    if (Number.isFinite(tabId) && !/[#&](_w|_fbw|_igw|_wi)=/.test(url)) {
      closeOpenedTab(tabId).then(async () => {
        const reg = await readOpenTabRegistry();
        if (reg[String(tabId)] != null) { delete reg[String(tabId)]; await writeOpenTabRegistry(reg); }
      }).catch(() => {});
    }
    sendResponse?.({ ok: true });
    return true;
  }

  if (msg.type === MSG.LAUNCH_WORKER_TABS) {
    // SERIALIZED (2026-10-19): two launches overlapping at boot (the offscreen's own boot launch + the
    // SW's ensure-worker-tabs relaunch) each queried the tabs BEFORE the other had created any, so each
    // opened a full worker set and kept its own: every worker ran as TWO tabs from 16:20 to 17:40,
    // doubling traffic until yad2's bot wall tripped. Chained, the second run sees the first run's tabs
    // and reuses them.
    _launchChain = _launchChain.then(() => handleLaunchWorkerTabs(msg, sendResponse)).catch(() => {});
    return true;
  }

  // A scraper was disabled → refresh the SW's runtime cache (drops the app from
  // _scraperRuntimes so getWorkerTabPatterns/capture no longer include it) and CLOSE that
  // app's open worker tabs. Without this, disabling an app leaves its tabs open and
  // self-heal keeps reloading them (the "yad2 tabs opening while disabled" bug).
  if (msg.type === 'scraper-disabled') {
    handleScraperDisabled(msg, sendResponse);
    return true;
  }

  // Collection enabled check (offscreen doc has no chrome.storage access)
  if (msg.type === 'get-enabled') {
    chrome.storage.sync.get('enabled', (d) => sendResponse({ enabled: d.enabled }));
    return true;
  }

  // Generic local storage read (offscreen doc + USER_SCRIPT-world collectors have
  // no chrome.storage access — they round-trip through here).
  if (msg.type === 'get-storage') {
    chrome.storage.local.get(msg.keys, (d) => sendResponse(d));
    return true;
  }

  // Generic local storage write (same rationale). { items: {k:v,...} }
  if (msg.type === 'set-storage') {
    chrome.storage.local.set(msg.items || {}, () => sendResponse({ ok: true }));
    return true;
  }

  // Badge update
  if (msg.type === MSG.BADGE) {
    chrome.action.setBadgeText({ text: msg.text || '' });
    chrome.action.setBadgeBackgroundColor({ color: msg.color || '#4688F1' });
    return false;
  }

  // Extension reload (requested by offscreen after restore extraction)
  if (msg.type === '_reload') {
    console.log('[background] reload requested, flushing DB then reloading...');
    flushBeforeReload().finally(() => setTimeout(() => chrome.runtime.reload(), 200));
    return false;
  }

  return false;
}

// Messages from extension contexts (dashboard, offscreen, popup) AND from the
// statically-or-dynamically registered content/collector scripts.
chrome.runtime.onMessage.addListener(handleRuntimeMessage);

// Messages from USER_SCRIPT-world collectors (chrome.userScripts.register +
// configureWorld({messaging:true})) arrive on a SEPARATE event by design — NOT
// onMessage — so route them through the same handler. This is what lets a
// dynamically-registered (DB-delivered) collector reach the DB via db:query/db:exec.
if (chrome.runtime.onUserScriptMessage) {
  // Flag the sender so handleRuntimeMessage can refuse what app code may not do (isAppForbiddenMessage).
  chrome.runtime.onUserScriptMessage.addListener((msg, sender, sendResponse) =>
    handleRuntimeMessage(msg, { ...sender, __userScript: true }, sendResponse));
}

// ---- Tab management (ported from extension/background.js) ----

// TAB LEAK — WHY THIS IS NOT JUST AN ALARM (measured 2026-08-11).
//
// Symptom: 179 stranded `validate.perfdrive.com` tabs (Yad2's Radware anti-bot interstitial),
// ALL of them with a debugger still attached — 184 attached targets, ~25.3 GB of Chrome RSS,
// one renderer process pinned per tab. Collection kept working, so nothing surfaced it.
//
// Diagnosis, in the order the evidence forced it:
//   - `chrome.alarms.getAll()` showed ZERO `close-tab-*` alarms left, yet the tabs were alive.
//     So every close alarm had already FIRED and the tab still survived.
//   - `chrome.tabs.remove()` on one of them returned REMOVED-OK (179 -> 178). So removal is NOT
//     refused by the attached debugger — that theory was WRONG and is recorded here so it is not
//     re-proposed.
//   - What is left: the close is a ONE-SHOT alarm whose delivery depends on the service worker
//     being alive to receive it. The SW respawns constantly under MV3; an alarm that fires into a
//     dead/restarting SW is delivered once and lost, and NOTHING ever retries. Each lost delivery
//     leaks a tab + a debugger session PERMANENTLY.
//
// THE FIX IS A SWEEPER, NOT A BIGGER TIMEOUT. Per-tab state goes in chrome.storage.session (it
// survives SW respawn, which an in-memory Map does not) and a periodic sweep reaps anything past
// its deadline. A sweep is idempotent and self-healing: a missed tick just reaps on the next one,
// which is exactly the property the one-shot alarm lacked.
const OPEN_TAB_REGISTRY_KEY = 'openTabDeadlines';

/** Read the {tabId: deadlineMs} registry. session storage survives SW respawn; a Map does not. */
async function readOpenTabRegistry() {
  try {
    const d = await chrome.storage.session.get(OPEN_TAB_REGISTRY_KEY);
    return d?.[OPEN_TAB_REGISTRY_KEY] || {};
  } catch { return {}; }
}

async function writeOpenTabRegistry(reg) {
  try { await chrome.storage.session.set({ [OPEN_TAB_REGISTRY_KEY]: reg }); } catch {}
}

/**
 * Close one collector-opened tab and release its debugger session.
 *
 * DETACH BEFORE REMOVE: the debugger session is the expensive part (it pins a renderer). Removing
 * the tab normally tears it down, but if the remove fails for any reason we must not leave the
 * session attached — that is what turned a tab leak into a multi-GB memory leak.
 */
async function closeOpenedTab(tabId) {
  // CAPABILITY, not engine: we detach because a debugger MIGHT be attached, which is true exactly
  // when the debugger API exists — not merely when we are "not Firefox".
  if (caps.debugger) {
    try { await chrome.debugger.detach({ tabId }); } catch { /* not attached / already gone */ }
  }
  try { await chrome.tabs.remove(tabId); } catch { /* already closed */ }
}

/**
 * Reap every collector-opened tab past its deadline, and drop registry entries for tabs that no
 * longer exist. Runs on a periodic alarm, so a missed tick self-heals on the next one.
 */
async function sweepOpenedTabs() {
  const reg = await readOpenTabRegistry();
  const ids = Object.keys(reg);
  if (!ids.length) return;

  const now = Date.now();
  const live = new Set();
  try { for (const t of await chrome.tabs.query({})) live.add(t.id); } catch { return; }

  let changed = false;
  for (const key of ids) {
    const tabId = parseInt(key, 10);
    if (!Number.isFinite(tabId)) { delete reg[key]; changed = true; continue; }
    if (!live.has(tabId)) { delete reg[key]; changed = true; continue; }  // already gone
    if (now >= reg[key]) {
      await closeOpenedTab(tabId);
      delete reg[key];
      changed = true;
    }
  }
  if (changed) await writeOpenTabRegistry(reg);
}

/**
 * BACKSTOP: reap orphans the registry never knew about.
 *
 * The registry only covers tabs opened AFTER this code shipped. Tabs leaked by the old alarm path
 * (and any opened by an SW instance that died before writing the registry) have no entry and would
 * otherwise leak forever. A tab that (a) has our debugger attached, (b) is not a worker tab, and
 * (c) is not in the registry is by definition an orphan of that kind.
 *
 * DELIBERATELY CONSERVATIVE: it only ever closes tabs whose debugger WE attached, and never a
 * worker tab (those carry the `#_w=`/`#_fbw`/`#_igw` markers and ARE the collection surface —
 * closing one kills collection, see [[dead-tab-recovery-and-collection-liveness]]).
 */
/**
 * Is this URL on a host that an ENABLED app collects from?
 *
 * Used as a conservative backstop by the orphan sweeper. The asymmetry is deliberate: a leaked
 * orphan tab is recoverable (the deadline sweep reaps it, and launch-worker-tabs closes surplus),
 * but closing a live WORKER tab silently stops collection for that app — which is exactly what this
 * sweeper did to Facebook. When in doubt, do not close.
 */
function isCollectedAppHost(url) {
  try {
    const host = new URL(url).hostname;
    for (const rt of _scraperRuntimes) {
      for (const m of (rt.manifest?.collector?.matches || [])) {
        // Match patterns look like `*://*.facebook.com/*` — compare on the host portion only.
        const mh = String(m).replace(/^\*:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, '');
        if (mh && mh !== '*' && (host === mh || host.endsWith('.' + mh))) return true;
      }
    }
  } catch {}
  return false;
}

async function sweepOrphanDebuggerTabs() {
  // Nothing to sweep where there is no debugger API — the orphans this reaps are debugger sessions.
  if (!caps.debugger) return;
  let targets = [];
  try { targets = await chrome.debugger.getTargets(); } catch { return; }

  const attachedTabIds = targets.filter((t) => t.attached && t.tabId != null).map((t) => t.tabId);
  if (!attachedTabIds.length) return;

  const reg = await readOpenTabRegistry();
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch { return; }
  const byId = new Map(tabs.map((t) => [t.id, t]));

  // WORKER TABS THAT LOST THEIR MARKER (fixed 2026-08-12 — THIS SWEEPER KILLED FB COLLECTION).
  //
  // The guard below used to test ONLY `tab.url` for the `#_fbw=`/`#_w=` marker. But a self-drive
  // collector NAVIGATES ITS OWN WORKER TAB to a reaction/comment permalink, and that navigation
  // STRIPS THE FRAGMENT. So within ~40s of launch the FB worker tab's URL no longer matched, the
  // guard fell through, and this sweeper CLOSED THE LIVE WORKER TAB — repeatedly, every minute.
  // Symptom: FB collection died within a minute of every (re)launch, `ensureWorkerTabsPresent`
  // could not keep a tab alive, and nothing in the logs said why. Proven by hooking
  // chrome.tabs.remove and reading the stack: closeOpenedTab ← sweepOrphanDebuggerTabs.
  //
  // The URL is NOT a reliable worker identity — the engine already learned this once for nav-cold
  // (`workerTabIds` maps wi → tabId precisely because "URL hash is not" reliable identity).
  // So: consult that map, and treat any tab the engine has EVER assigned as a worker as off-limits,
  // regardless of where the collector has since navigated it.
  let workerTabIdSet = new Set();
  try { workerTabIdSet = new Set(workerTabIds.values()); } catch {}

  for (const tabId of attachedTabIds) {
    if (reg[String(tabId)] != null) continue;          // tracked — the deadline sweep owns it
    const tab = byId.get(tabId);
    if (!tab) continue;
    const url = tab.url || '';
    // NEVER touch a worker tab — it is the collection surface, not a transient item tab.
    // Check BOTH the marker (fresh worker tab) AND the engine's wi→tabId map (worker tab that has
    // navigated away and lost its marker). Either is sufficient proof.
    if (/[#&](_w|_fbw|_igw|_wi)=/.test(url)) continue;
    if (workerTabIdSet.has(tabId)) continue;
    // Never touch our own extension pages (dashboard, offscreen).
    if (url.startsWith('chrome-extension://')) continue;
    // FINAL SAFETY: never close a tab on a host an ENABLED app collects from. An orphan item tab
    // and a worker tab share that host, so this is deliberately conservative — leaking a tab is
    // recoverable (the deadline sweep and launch-worker-tabs both reap surplus), whereas closing a
    // live worker tab silently stops collection for that app.
    if (isCollectedAppHost(url)) continue;
    await closeOpenedTab(tabId);
  }
}

async function handleOpenTab(msg, sendResponse) {
  try {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    // Attach the debugger before navigating so we capture the document request itself.
    // CDP-backed capture only: the webRequest backend needs no per-tab attach.
    if (caps.debugger) {
      try {
        await chrome.debugger.attach({ tabId: tab.id }, '1.3');
        await chrome.debugger.sendCommand({ tabId: tab.id }, 'Network.enable');
      } catch { /* already attached or tab gone */ }
    }
    await chrome.tabs.update(tab.id, { url: msg.url });
    const closeAfterMs = Math.max(5000, msg.closeAfterMs || 120000);

    // Record the deadline BEFORE the alarm. The alarm stays as the fast path (it closes on time in
    // the common case); the registry is what makes the close SURVIVE an SW respawn.
    const reg = await readOpenTabRegistry();
    reg[String(tab.id)] = Date.now() + closeAfterMs;
    await writeOpenTabRegistry(reg);

    chrome.alarms.create(`close-tab-${tab.id}`, { when: Date.now() + closeAfterMs });
    sendResponse({ ok: true, tabId: tab.id });
  } catch (err) {
    sendResponse({ ok: false, error: String(err) });
  }
}

// Navigate a WORKER tab's URL without stealing the user's focus. A chrome.tabs.update({url}) on a tab
// that lives in a non-focused window can RAISE that window (Chrome brings a top-level navigation
// forward) — so the FB worker tab yanks focus every time the collector advances. We snapshot which
// window was focused + which tab was active there BEFORE navigating, then restore both after, so the
// background collection never interrupts what the user is doing.
async function updateWorkerTabPreservingFocus(tabId, updateProps) {
  let focusedWinId = null, activeTabId = null;
  try {
    const win = await chrome.windows.getLastFocused();   // the window the user is actually looking at
    focusedWinId = win?.id ?? null;
    if (focusedWinId != null) {
      const act = await chrome.tabs.query({ active: true, windowId: focusedWinId });
      activeTabId = act?.[0]?.id ?? null;
    }
  } catch {}
  await chrome.tabs.update(tabId, updateProps);
  // Re-assert the prior focus if the worker-tab nav changed it. Cheap + idempotent when nothing moved.
  try {
    if (focusedWinId != null) await chrome.windows.update(focusedWinId, { focused: true });
    if (activeTabId != null && activeTabId !== tabId) await chrome.tabs.update(activeTabId, { active: true });
  } catch {}
}

// Cold-navigate the SENDER's own tab to msg.url through about:blank. Lets a collector reuse its
// worker tab across permalinks without FB bouncing an in-tab permalink nav to home: the about:blank
// hop unloads FB so the target loads cold (top-level, not SPA-routed). The tab keeps its debugger
// attachment across same-tab navigations, so capture continues on the target.
async function handleNavCold(msg, sender, sendResponse) {
  const _diag = (s) => { try { chrome.runtime.sendMessage({ type: 'db:exec', sql: `INSERT INTO fb_collector_diag (wi,phase,href,at) VALUES ('NAVCOLD',$1,$2,CURRENT_TIMESTAMP) ON CONFLICT(wi) DO UPDATE SET phase=excluded.phase,href=excluded.href,at=excluded.at`, params: [s, (msg.url||'').slice(-30)] }); } catch {} };
  try {
    _diag('enter wi=' + msg.wi + ' senderTab=' + (sender?.tab?.id));
    if (!msg.url) { sendResponse({ ok: false, error: 'no url' }); return; }
    // Resolve the tab to navigate. sender.tab is usually UNDEFINED for USER_SCRIPT-world messages,
    // so find the facebook worker tab by its _wi index (URL match patterns don't match the hash, so
    // query broadly and filter in JS). Fall back to the sole facebook tab when there's only one.
    let tabId = sender?.tab?.id;
    let tabs_count = -1;
    // PRIMARY: the durable wi→tabId map. A worker tab keeps its identity here even after it
    // navigates to a permalink and loses its #_wi hash — which is exactly when URL matching (below)
    // fails and, with >1 worker, wrongly resolves to no tab, wedging the collector + orphaning tabs.
    if (!tabId && msg.wi != null && workerTabIds.has(Number(msg.wi))) {
      const mapped = workerTabIds.get(Number(msg.wi));
      // still exists — and is a FACEBOOK tab (the map is keyed by bare wi, which IG's worker shares)
      try { const t = await chrome.tabs.get(mapped); if (/(^|\.)facebook\.com$/.test(new URL(t.url || t.pendingUrl || '').hostname)) tabId = mapped; }
      catch { workerTabIds.delete(Number(msg.wi)); }
    }
    if (!tabId) {
      const tabs = await chrome.tabs.query({ url: ['*://*.facebook.com/*'] });
      tabs_count = tabs.length;
      const wi = msg.wi != null ? String(msg.wi) : null;
      let match = null;
      if (wi != null) {
        match = tabs.find(t => {
          try { return new URLSearchParams((new URL(t.url).hash || '').replace(/^#/, '')).get('_wi') === wi; }
          catch { return false; }
        });
      }
      // Fall back to the only worker tab (hash carries _fbw), else the only facebook tab.
      if (!match) match = tabs.find(t => (t.url || '').includes('_fbw'));
      if (!match && tabs.length === 1) match = tabs[0];
      tabId = match?.id;
      if (tabId != null && msg.wi != null) workerTabIds.set(Number(msg.wi), tabId);   // learn it
    }
    if (!tabId) { _diag('NO TAB ID (' + tabs_count + ' fb tabs)'); sendResponse({ ok: false, error: 'nav-cold: no tab id' }); return; }
    // DIRECT top-level navigation. A chrome.tabs.update straight to a permalink is a real top-level
    // load (like a user-typed URL) — it STICKS, unlike FB's in-page SPA router which bounced
    // location.href/assign to home. (The earlier about:blank hop CAUSED bounces — removed.)
    _diag('updating tab ' + tabId);
    await updateWorkerTabPreservingFocus(tabId, { url: msg.url });   // navigate WITHOUT stealing focus
    _diag('updated ok ' + tabId);
    sendResponse({ ok: true, tabId });
  } catch (err) {
    _diag('ERROR ' + String(err).slice(0, 40));
    sendResponse({ ok: false, error: String(err) });
  }
}

// Launch worker tabs with dedup — reuse existing yad2 tabs for each worker
async function handleLaunchWorkerTabs(msg, sendResponse) {
  try {
    // A missing list is a MALFORMED request, not "the desired set is empty": treating it as [] made
    // the reconcile below close EVERY worker tab as surplus (2026-10-06: a bare {type:'launch-worker-tabs'}
    // closed the FB+IG tabs and launched nothing). Refuse instead of reaping.
    if (!Array.isArray(msg.workers)) { sendResponse({ ok: false, error: 'workers[] required' }); return; }
    const workers = msg.workers;
    // Find existing worker tabs by the enabled apps' collector match patterns (no
    // hardcoded host). Fall back to matching the worker URLs' own origins if no patterns.
    const pats = getWorkerTabPatterns();
    const existingTabs = pats.length ? await chrome.tabs.query({ url: pats }) : [];
    // TABS STILL LOADING COUNT TOO (2026-10-19). query({url}) matches the COMMITTED url; a worker tab
    // created seconds ago has url ''/about:blank and its target only in pendingUrl, so a launch right
    // after another one saw no workers and opened a second full set (every slot doubled at boot on both
    // hosts, even with launches serialized). Treat a tab whose pendingUrl carries a worker marker as
    // already on that url.
    try {
      const have = new Set(existingTabs.map(t => t.id));
      for (const t of await chrome.tabs.query({})) {
        if (have.has(t.id) || !t.pendingUrl || !/[#&](_w|_fbw|_igw|_slw)=/.test(t.pendingUrl)) continue;
        existingTabs.push({ ...t, url: t.pendingUrl });
      }
    } catch {}
    // Index existing tabs by their worker identity. Two shapes:
    //   effort-table (yad2): hash #_w=N → identity Number(N)
    //   self-drive (facebook): hash #<key>=1&_wi=<i> → identity 'self:<slug>:<i>'. There can be N
    //     self-drive tabs (configurable worker count), each with a distinct _wi index, so we match
    //     on BOTH the marker key AND the _wi index — otherwise all N would collapse onto one tab.
    const tabByWorker = new Map();
    // Tabs taken over by the lone-tab fallback below (no marker, not a known worker id): e.g. a LinkedIn tab a person
    // opened. They get the worker URL, or the collector (which only acts on a marked tab) never runs there (2026-12-01).
    // Only these: a known worker that lost its marker on a permalink is never touched (see the reload note below).
    const adoptedUnmarked = new Set();
    const selfDriveIds = workers.filter(w => typeof w.worker === 'string' && w.worker.startsWith('self:')).map(w => w.worker);
    for (const tab of existingTabs) {
      try {
        const params = new URLSearchParams((new URL(tab.url).hash || '').replace(/^#/, ''));
        const w = params.get('_w');
        if (w) { tabByWorker.set(Number(w), tab); continue; }
        // self-drive: match the tab to a requested self:<slug>:<i> worker by marker key + _wi index.
        const tabWi = params.get('_wi');
        for (const id of selfDriveIds) {
          const req = workers.find(x => x.worker === id)?.url || '';
          const key = req.match(/#([^=]+)=/)?.[1];
          const reqWi = req.match(/[#&]_wi=(\d+)/)?.[1];
          if (key && params.has(key) && String(tabWi) === String(reqWi)) { tabByWorker.set(id, tab); break; }
        }
      } catch {}
    }
    // A SELF-DRIVE WORKER ON A POST PERMALINK HAS NO MARKER IN ITS URL — match it by the persisted
    // wi -> tabId map before concluding the slot is empty. Without this the reconcile created a new tab
    // at the base URL and the surplus sweep below CLOSED the real worker mid-collection (see WTI_KEY).
    await _workerTabIdsLoaded;
    for (const id of selfDriveIds) {
      if (tabByWorker.has(id)) continue;
      const wi = Number(String(id).match(/:(\d+)$/)?.[1]);
      const mapped = workerTabIds.get(String(id)) ?? (Number.isFinite(wi) ? workerTabIds.get(wi) : undefined);
      const tab = mapped != null ? existingTabs.find(t => t.id === mapped) : null;
      // The map is keyed by bare wi, which apps share (FB and IG are both _wi=0): accept the mapped tab
      // only if it is on THIS worker's host, never another app's tab.
      let sameHost = false;
      try { sameHost = !!tab && new URL(tab.url).hostname === new URL(workers.find(x => x.worker === id)?.url || '').hostname; } catch {}
      if (tab && sameHost) tabByWorker.set(id, tab);
    }
    // STATELESS FALLBACK: the map does not survive everything (SW respawn before it is persisted, a
    // browser restart, a tab opened by session restore), and losing it here CLOSES the live worker.
    // If a self-drive worker is still unmatched and exactly ONE unassigned tab sits on its app's host,
    // that tab is the worker (collectors no longer spawn sub-tabs; nav-cold already resolves "the only
    // facebook tab" the same way) — adopt it rather than replace it. Verified 2026-10-11: the FB worker
    // was replaced every 2-2.5 min while on a post (tab ids ...336, ...338, ...340), killing collection.
    {
      const assigned = new Set([...tabByWorker.values()].map(t => t.id));
      for (const id of selfDriveIds) {
        if (tabByWorker.has(id)) continue;
        let host = '';
        try { host = new URL(workers.find(x => x.worker === id)?.url || '').hostname; } catch {}
        if (!host) continue;
        const sameSlotUnmatched = selfDriveIds.filter(x => !tabByWorker.has(x) && (() => { try { return new URL(workers.find(w => w.worker === x)?.url || '').hostname === host; } catch { return false; } })());
        const onHost = existingTabs.filter(t => { try { return !assigned.has(t.id) && new URL(t.url).hostname === host; } catch { return false; } });
        if (sameSlotUnmatched.length === 1 && onHost.length === 1) { tabByWorker.set(id, onHost[0]); assigned.add(onHost[0].id); adoptedUnmarked.add(onHost[0].id); }
      }
    }

    // WALLED SLOTS — DO NOT RE-CREATE INTO A CAPTCHA (2026-09-18). A worker tab redirected to a bot
    // wall (validate.perfdrive.com) no longer matches the app's host pattern, so it is invisible to the
    // existingTabs query above → the slot looks EMPTY → without this guard we'd create a NEW tab, which
    // is redirected too, and the slot MULTIPLIES on every alarm (the historical 179-tabs / 25 GB bug).
    // The global bot-wall `return` in ensureWorkerTabsPresent used to prevent this — but that also
    // starved the HEALTHY apps (a yad2 wall blocked the FB/IG relaunch). Now that the relaunch is
    // per-app, protect the effort slots HERE instead: skip re-creating a worker whose slot currently
    // holds a live bot-wall tab. A legit existing tab (matched above) still reloads; only the walled,
    // invisible slot is left alone for the human to clear.
    let walledNow = [];
    try { walledNow = await botWalledWorkerTabs(); } catch {}
    const walledSlotKeys = new Set();
    for (const t of walledNow) {
      const w = (t.url || '').match(/[#&]_w=(\d+)/);
      if (w) { walledSlotKeys.add(Number(w[1])); continue; }
      // marker stripped by the redirect → recover the slot id from workerTabIds (id survives redirect)
      for (const [k, id] of workerTabIds.entries()) if (id === t.id) walledSlotKeys.add(typeof k === 'string' && k.startsWith('self:') ? k : Number(String(k).replace(/^_w=?/, '')));
    }
    let launched = 0, reused = 0, skippedWalled = 0;
    const keptTabIds = new Set();
    for (const { url, worker } of workers) {
      const key = typeof worker === 'string' ? worker : Number(worker);
      const existing = tabByWorker.get(key);
      let tabId;
      if (!existing && walledSlotKeys.has(key)) {
        // This slot is sitting on a captcha (invisible to the host-pattern query). Re-creating it would
        // just spawn another walled tab. Leave it for the human; do not multiply.
        skippedWalled++;
        continue;
      }
      if (existing) {
        // DO NOT RELOAD A HEALTHY EXISTING WORKER (2026-10-11). It matched its worker identity (#_w=N /
        // marker + _wi), so it is alive; reloading it only restarts whatever it was doing. This relaunch
        // runs for ANY app the ensure cycle thinks is missing — and the FB worker loses its #_fbw marker
        // whenever it sits on a post permalink (reaction collection, most of the time) — so every 2-min
        // ensure reloaded ALL yad2 + IG tabs: measured Page reload exactly every 2:00 on yad2 _w=1, whose
        // feed walk then restarted at p1 forever, never completed, never rotated → yad2 cars got no turn
        // for 2 days (FEED DEAD). Re-injecting collectors after a lost registration is done by the forced
        // registerCollectors path, which reloads tabs itself.
        reused++;
        tabId = existing.id;
        if (adoptedUnmarked.has(existing.id)) {
          try {
            const sameDoc = String(existing.url || '').split('#')[0] === String(url).split('#')[0];
            await chrome.tabs.update(existing.id, { url });
            if (sameDoc) await chrome.tabs.reload(existing.id);   // a hash-only change loads no new document
            console.warn(`[background] adopted an unmarked tab as ${worker}: gave it the worker URL`);
          } catch (e) { console.warn('[background] could not mark the adopted tab:', e?.message); }
        }
      } else {
        const t = await chrome.tabs.create({ url, active: false });
        launched++;
        tabId = t?.id;
      }
      if (tabId != null) {
        keptTabIds.add(tabId);
        // Record wi → tabId so nav-cold can find THIS tab even after it navigates to a permalink
        // (which strips the #_wi hash). The map is the reliable tab identity; URL hash is not.
        const wiMatch = String(worker).match(/^self:.*:(\d+)$/);
        // Key by the FULL worker id too: bare wi collides across apps (FB and IG are both _wi=0, so the
        // IG iteration overwrote FB's entry and the FB worker was 'missing' whenever it sat on a post).
        // The bare-wi key stays for nav-cold, which is FB's (and checks the tab's host).
        if (wiMatch) { workerTabIds.set(String(worker), tabId); if (String(worker).startsWith('self:facebook:')) workerTabIds.set(Number(wiMatch[1]), tabId); }
      }
    }
    // CLOSE SURPLUS / ORPHAN worker tabs: any FB tab we did NOT assign to a worker this pass is a
    // leak — a duplicate worker tab, or an orphaned reaction-permalink tab left over from the
    // reaction flow (its collector is gone). Keep only the tabs we assigned; close the rest. This
    // reaps both the "extra tab on recollect" and the "orphan permalink tabs" leaks.
    let closed = 0;
    for (const tab of existingTabs) {
      if (tab?.id != null && !keptTabIds.has(tab.id)) {
        try { await chrome.tabs.remove(tab.id); closed++; } catch {}
      }
    }
    // Prune any stale wi→tabId entries whose tabs no longer exist.
    for (const [wi, tid] of [...workerTabIds]) {
      if (!keptTabIds.has(tid)) { try { await chrome.tabs.get(tid); } catch { workerTabIds.delete(wi); } }
    }
    sendResponse({ ok: true, launched, reused, closed });
  } catch (err) {
    sendResponse({ ok: false, error: String(err) });
  }
}

// Handle a scraper being disabled: close its open worker tabs, then refresh the SW runtime
// cache so capture/patterns/self-heal no longer include it. We capture the disabled app's
// collector match patterns from the CURRENT (pre-refresh) _scraperRuntimes — that's the only
// place the SW knows which host patterns belonged to the now-disabled app.
async function handleScraperDisabled(msg, sendResponse) {
  try {
    const slug = msg.slug;
    // Patterns for the disabled app (from the still-current cache). Fall back to closing all
    // worker tabs if we can't resolve the specific app (safe: they'll re-open for enabled apps).
    let pats = [];
    const rt = _scraperRuntimes.find(r => r.slug === slug);
    if (rt) pats = rt.manifest?.collector?.matches || [];
    if (pats.length) {
      const tabs = await chrome.tabs.query({ url: pats });
      let closed = 0;
      for (const tab of tabs) { await chrome.tabs.remove(tab.id).catch(() => {}); closed++; }
      console.log(`[background] scraper '${slug}' disabled — closed ${closed} worker tab(s)`);
    }
    // Rebuild _scraperRuntimes from the enabled set (drops the disabled app).
    await registerCollectors().catch(() => {});
    sendResponse?.({ ok: true });
  } catch (err) {
    console.warn('[background] handleScraperDisabled failed:', err?.message);
    sendResponse?.({ ok: false, error: String(err) });
  }
}

// Close-tab alarms — the FAST PATH. This closes on time whenever the SW happens to be alive to
// receive the alarm. It is NOT the guarantee: an alarm firing into a respawning SW is lost, which
// is what leaked 179 tabs (see handleOpenTab). `sweep-opened-tabs` below is the guarantee.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm.name.startsWith('close-tab-')) return;
  const tabId = parseInt(alarm.name.slice('close-tab-'.length), 10);
  if (!Number.isFinite(tabId)) return;
  // Detach the debugger too — a tab removed without detaching can leave the session pinned.
  closeOpenedTab(tabId).then(async () => {
    const reg = await readOpenTabRegistry();
    if (reg[String(tabId)] != null) { delete reg[String(tabId)]; await writeOpenTabRegistry(reg); }
  }).catch(() => {});
});

// THE GUARANTEE: periodic reaper for collector-opened tabs. Idempotent and self-healing — a missed
// tick simply reaps on the next one, which is precisely what the one-shot close alarm could not do.
chrome.alarms.create('sweep-opened-tabs', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'sweep-opened-tabs') return;
  sweepOpenedTabs().catch(() => {});
  sweepOrphanDebuggerTabs().catch(() => {});
});

// Keep the registry honest when a tab closes by any other route (user, crash, site navigation).
chrome.tabs.onRemoved.addListener((tabId) => {
  readOpenTabRegistry().then(async (reg) => {
    if (reg[String(tabId)] == null) return;
    delete reg[String(tabId)];
    await writeOpenTabRegistry(reg);
  }).catch(() => {});
});

// ---- DB helper for capture modules (fire-and-forget) ----
// Capture modules run inside the SW and cannot use chrome.runtime.sendMessage
// to reach the offscreen doc (MV3 limitation). They use this helper instead.
//
// Uses a separate port ('offscreen-capture') so that oversized messages from
// capture inserts cannot corrupt the main 'offscreen-db' port used for
// dashboard queries.

let capturePort = null;
let _capPortWaiters = [];

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'offscreen-capture') return;
  capturePort = port;
  for (const w of _capPortWaiters) w(port);
  _capPortWaiters = [];
  port.onDisconnect.addListener(() => { capturePort = null; });
});

async function getCapturePort() {
  if (capturePort) return capturePort;
  await ensureOffscreen();
  if (capturePort) return capturePort;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      _capPortWaiters = _capPortWaiters.filter(w => w !== waiter);
      reject(new Error('capture port timeout'));
    }, 5000);
    const waiter = (p) => { clearTimeout(timer); resolve(p); };
    _capPortWaiters.push(waiter);
  });
}

export async function dbExec(sql, params = []) {
  try {
    // FIREFOX: no offscreen port — the event page hosts the SQLite worker in-process, so the CAPTURE
    // WRITE must go through the same relay as workerRequest()/the external db: relay. This was the
    // LAST missed FF path (2026-08-24): getCapturePort() has nothing to connect to on FF, so every
    // capture INSERT was fire-and-forgotten into a dead port — the webRequest listener saw requests,
    // scope passed (n=1), the filter buffered and parsed the body, insertCapture() ran and issued the
    // INSERT (18× measured), yet `r` stayed EMPTY because the message reached no worker. Route it to
    // the in-process heavy host exactly like every other db: message on this engine.
    if (heavyHost === 'background') {
      const res = await sendToHeavyHost({ type: MSG.DB_EXEC, sql, params });
      if (res?.error) console.warn('[background] dbExec (FF) failed:', res.error);
      return;
    }
    const port = await getCapturePort();
    const id = portMsgId++;
    port.postMessage({ _portMsgId: id, type: MSG.DB_EXEC, sql, params });
  } catch (err) {
    console.warn('[background] dbExec failed:', err.message);
  }
}

// Fire-and-forget like dbExec, but several statements in ONE worker transaction (db:exec-batch). The capture path
// uses it to write a capture's content key with last_insert_rowid() right after its r row (#269/1).
export async function dbExecBatch(statements) {
  try {
    if (heavyHost === 'background') {
      const res = await sendToHeavyHost({ type: MSG.DB_EXEC_BATCH, statements });
      if (res?.error) console.warn('[background] dbExecBatch (FF) failed:', res.error);
      return;
    }
    const port = await getCapturePort();
    const id = portMsgId++;
    port.postMessage({ _portMsgId: id, type: MSG.DB_EXEC_BATCH, statements });
  } catch (err) {
    console.warn('[background] dbExecBatch failed:', err.message);
  }
}

// Request/response to the worker (unlike dbExec which is fire-and-forget). Resolves
// with the worker's result, or rejects on timeout. Used to pull scraper runtimes for
// collector registration / capture config (#29).
async function workerRequest(msg, timeoutMs = 8000) {
  // FIREFOX: there is no offscreen document and no port — the Event Page hosts the SQLite worker
  // itself, so dispatch in-process. This branch is UNREACHABLE on Chromium (`heavyHost` is
  // 'offscreen' there, decided by capability in browser-caps.js), so the Chromium path below is
  // byte-for-byte what it always was: same port, same timeout, same pending map.
  //
  // Deliberately placed as an early return rather than a refactor of the port logic. The port
  // path is the live capture spine — it carries every db:query, every capture insert, and its
  // reconnect/watchdog behaviour was paid for with real outages. Do not restructure it to
  // accommodate a second engine.
  if (heavyHost === 'background') {
    const { sendToHeavyHost } = await import('../shared/heavy-host.js');
    return Promise.race([
      sendToHeavyHost(msg),
      new Promise((_, rej) => setTimeout(
        () => rej(new Error(`worker request '${msg.type}' timed out`)), timeoutMs)),
    ]);
  }

  const port = await getOffscreenPort();
  const id = portMsgId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { portPending.delete(id); reject(new Error(`worker request '${msg.type}' timed out`)); }, timeoutMs);
    portPending.set(id, (result) => { clearTimeout(timer); resolve(result); });
    port.postMessage({ _portMsgId: id, ...msg });
  });
}

// ---- Load the network capture backend ----
//
// Switch on the BACKEND, not the engine name: 'cdp' (chrome.debugger + Network.*) or 'webrequest'
// (webRequest.filterResponseData). A dynamic import in the untaken branch is NEVER LOADED, which is
// what keeps the Firefox module completely inert on Chrome and vice versa.
//
// 'none' means neither primitive exists — capture is impossible, and we must SAY SO rather than
// start up looking healthy while silently recording nothing.
if (captureBackend === 'webrequest') {
  import('./capture-firefox.js');
} else if (captureBackend === 'cdp') {
  import('./capture-chrome.js');
} else {
  console.error('[background] NO CAPTURE BACKEND: neither chrome.debugger nor '
    + 'webRequest.filterResponseData is available. Capture is DEAD on this engine.');
}

// ---- Heavy host (SQLite worker / P2P / compute) ----
// Chromium: NOTHING happens here — the offscreen document + the `ensure-offscreen` alarm already
// own this, and ensureHeavyHost() returns immediately. The dynamic import in the untaken branch is
// never even loaded, so this cannot affect the Chromium path.
// Firefox: the Event Page has a DOM and Workers, so it hosts the worker directly and
// runtime.onMessage is routed into the same handler the offscreen port would have served.
if (heavyHost === 'background') {
  // STATIC import, not dynamic (fixed 2026-08-12). `import('../shared/heavy-host.js')` FAILED at
  // runtime on Firefox — "error loading dynamically imported module" — because Vite INLINES these
  // modules into the single background bundle, so the path does not exist as a file to fetch. The
  // heavy host therefore never started and the onMessage listener was never registered, which
  // surfaced as "Could not establish connection. Receiving end does not exist." for every db:query.
  //
  // A static import is safe here for the same reason the dynamic one was chosen: `heavyHost` is
  // resolved from capabilities, so on Chromium this whole block is skipped and the module's
  // ensureHeavyHost() returns immediately anyway (it no-ops when heavyHost !== 'background').
  // Importing it costs nothing on Chromium; NOT importing it broke Firefox entirely.
  Promise.resolve().then(async () => {
    const h = await ensureHeavyHost();
    console.log(`[background] heavy host started in the background page (${h.host})`);
    // Serve dashboard/content-script requests that Chromium would answer over the offscreen port.
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg?.type || !/^(db|snap|p2p|compute|sync|scraper|backfill|rvolume|rbackup|log):/.test(msg.type)) return false;
      h.handle(msg).then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
      return true;   // async response
    });
  }).catch((e) => console.error('[background] heavy host failed to start:', e?.message || e));
}

console.log('[background] service worker started');

// ---- Running-revision marker (readable via ./psql, no CDP) ----
// The stale-bundle problem: after a build the SW may keep running OLD code until the stamp-
// reload fires, and there was no way to tell WHICH revision is live without CDP (which steals
// the debugger + kills capture). stampRunningBuild() (below, on capture-port connect) writes the
// running build id into _meta. Read it with:  SELECT value FROM _meta WHERE key='sw_running_build'
// (2026-10-11: the function this comment described never existed. `running_build` is written by the DB
// WORKER, so build-check said FRESH while Chrome kept running a CACHED OLD service worker across three
// ./build.sh restarts — measured by the call-site column in a chrome.tabs.create stack: 10864 in the
// running SW vs 11745 in dist. Three rounds of engine fixes silently never ran. The SW now stamps its
// OWN baked build id so tools/build-check.sh can compare both halves.)
async function stampRunningBuild() {
  const bs = (typeof __BUILD_STAMP__ !== 'undefined') ? String(__BUILD_STAMP__) : 'dev';
  for (let i = 0; i < 20; i++) {   // the DB may not be up yet at SW start — retry, ~2 min max
    try {
      const r = await workerRequest({ type: 'db:exec',
        sql: "INSERT INTO _meta (key, value) VALUES ('sw_running_build', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params: [bs] }, 8000);
      if (r && !r.error) return;
    } catch {}
    await new Promise(res => setTimeout(res, 6000));
  }
  console.warn('[background] could not record sw_running_build');
}
stampRunningBuild();

// ---- Dev auto-reload ----
// Polls build-stamp.txt (written by Vite's buildStampPlugin on every build).
// When the stamp changes, calls chrome.runtime.reload() to pick up new code.
// Uses setInterval (the SW stays alive via the offscreen doc's active port).
// Falls back to an alarm check in case the SW wakes up cold.
{
  // Never auto-reload twice within this window. A genuine rebuild is always
  // far more than this apart; anything faster is a reload loop and is suppressed.
  // Persisted in storage.local so the guard SURVIVES the reload (an in-memory
  // flag would reset on the new SW instance and could not break a loop).
  const RELOAD_DEBOUNCE_MS = 20_000;
  let _buildStamp = null;

  async function checkBuildStamp() {
    try {
      const url = chrome.runtime.getURL('build-stamp.txt');
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) return;
      const stamp = (await resp.text()).trim();
      if (_buildStamp === null) {
        _buildStamp = stamp;
        return;
      }
      if (stamp === _buildStamp) return;

      const { lastAutoReload = 0 } = await chrome.storage.local.get('lastAutoReload');
      const now = Date.now();
      if (now - lastAutoReload < RELOAD_DEBOUNCE_MS) {
        console.warn(`[background] build-stamp changed (${_buildStamp} → ${stamp}) but auto-reload SUPPRESSED — only ${Math.round((now - lastAutoReload) / 1000)}s since last reload (loop guard)`);
        _buildStamp = stamp;            // accept the new stamp; do NOT reload
        return;
      }
      await chrome.storage.local.set({ lastAutoReload: now });
      console.log(`[background] build changed (${_buildStamp} → ${stamp}), flushing DB then reloading...`);
      await flushBeforeReload();        // durable WAL flush before teardown (avoids WAL truncation)
      chrome.runtime.reload();
    } catch { /* extension shutting down or file missing */ }
  }

  // Primary: poll every 1s while SW is alive (kept alive by offscreen port)
  setInterval(checkBuildStamp, 1000);
  // Backup: alarm wakes SW if it went idle (min 30s granularity)
  // dev-reload polls the build stamp so a rebuild auto-reloads the extension. That is a DEVELOPER
// convenience; at 30s it is another recurring hit on a saturated connection. 2 minutes keeps
// auto-reload usable without competing with capture.
chrome.alarms.create('dev-reload', { periodInMinutes: 2 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'dev-reload') checkBuildStamp();
  });
  checkBuildStamp();
}
