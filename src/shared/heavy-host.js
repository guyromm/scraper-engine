// HEAVY-WORK HOST — where the SQLite worker, P2P node and compute sandbox live.
//
//   Chromium: an OFFSCREEN DOCUMENT. MV3 forbids DOM/WASM in the service worker, so the SW opens
//             `src/offscreen/offscreen.html` and talks to it over a long-lived
//             `chrome.runtime.connect({name:'offscreen-db'})` port.
//   Firefox:  the EVENT PAGE ITSELF. Its background context HAS a DOM and can spawn Workers, so
//             there is nothing to bridge — the same modules are imported directly and called
//             in-process.
//
// ADD, DO NOT REFACTOR (docs/FIREFOX-SPIKE-RESULTS.md §11). `src/offscreen/index.js` is the spine of
// a system currently capturing ~500 rows/minute across three apps, and its watchdog/reconnect logic
// was paid for with real outages. This module does NOT modify it and is NOT imported by it. On
// Chromium nothing here runs at all: `ensureHeavyHost()` returns immediately because the offscreen
// path already owns the work.
//
// What differs is ONLY the transport:
//   Chromium  dashboard → SW → port.postMessage → offscreen → worker.postMessage → sqlite-worker
//   Firefox   dashboard → event page → (direct call) → worker.postMessage → sqlite-worker
// The message VOCABULARY (`db:*`, `p2p:*`, `compute:*`, `sync:*`, `snap:*`) is identical, so app
// code, the dashboard and the worker itself are untouched.

import { caps, heavyHost, ext } from './browser-caps.js';
// STATIC import: a dynamic import() of this module FAILS on Firefox because the bundler inlines it
// into the background bundle, so there is no file at that path to fetch at runtime. (Measured: the
// heavy host never started, and every db:query answered "Receiving end does not exist".)
import { startWorkerHost, handleMessage } from './heavy-host-worker.js';

let _started = null;

/**
 * Start the heavy host for this engine, once.
 *
 * Chromium: NO-OP by design — `chrome.offscreen` + the existing `ensure-offscreen` alarm already
 * create and maintain the document. Calling this must not perturb that path.
 *
 * Firefox: import the SQLite worker bridge into THIS context (the event page) and expose a direct
 * `handleMessage()` so the background's own message listener can serve dashboard requests without a
 * port hop.
 */
export async function ensureHeavyHost() {
  if (heavyHost !== 'background') return { host: 'offscreen', started: false };
  if (_started) return _started;
  _started = (async () => {
    // The event page has a DOM and Worker; this is exactly what makes the offscreen doc unnecessary.
    if (!caps.backgroundHasDom) {
      console.error('[heavy-host] background has no DOM/Worker and there is no offscreen API — '
        + 'the SQLite worker cannot be hosted on this engine.');
      return { host: 'none', started: false };
    }
    await startWorkerHost();
    return { host: 'background', started: true, handle: handleMessage };
  })();
  return _started;
}

/**
 * Route one heavy-work message. Same vocabulary as the offscreen port, so callers do not branch.
 * On Chromium this forwards over the existing port; on Firefox it calls the in-process handler.
 */
export async function sendToHeavyHost(msg) {
  if (heavyHost === 'background') {
    const h = await ensureHeavyHost();
    if (!h.handle) return { error: 'heavy host not started' };
    return h.handle(msg);
  }
  // Chromium: the SW already owns the offscreen port. Callers there use the existing helper; this
  // path exists so shared code can be written once without an `isFirefox` check at every call site.
  try {
    return await ext.runtime.sendMessage(msg);
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

/** One-line summary for logs/diagnostics. */
export function heavyHostSummary() {
  return `heavyHost=${heavyHost} backgroundHasDom=${caps.backgroundHasDom} offscreen=${caps.offscreen}`;
}
