// BROWSER CAPABILITIES — the single place that knows which engine we are running on.
//
// THIS IS NOT A PORT AND NOT A FORK. One source tree, one build of each module, runtime branches.
// Every Chrome/Firefox difference is named HERE as a capability, and callers ask "can I do X?"
// rather than "am I on Chrome?". That keeps the divergence in one auditable file instead of
// scattered `if (isFirefox)` checks that rot independently.
//
// The differences are real and measured (see docs/FIREFOX-SPIKE-RESULTS.md):
//
//   capture      Chrome: chrome.debugger + CDP Network.* (passive observer, getResponseBody)
//                Firefox: webRequest.onBeforeRequest(+requestBody) / onSendHeaders /
//                         onHeadersReceived + filterResponseData (we become the stream)
//   heavy work   Chrome: offscreen document (MV3 forbids DOM/WASM in the service worker)
//                Firefox: the Event Page itself has a DOM — no offscreen API, none needed
//   userScripts  both have one, different MV3 shapes
//   sandbox      Chrome: manifest `sandbox` key; Firefox: no such key, needs a CSP'd iframe
//
// PROVEN EQUAL on both (do not re-litigate): OPFS + createSyncAccessHandle in a Worker (~1 GB/s on
// Firefox 142), so SQLite-WASM on the SAH-pool VFS is the storage layer everywhere.

// NOTE THE `typeof` GUARDS ON BOTH SIDES. A bare `chrome` reference is a ReferenceError (NOT
// `undefined`) in a context where the global does not exist — and because this module is imported
// at the TOP of the background script, that error would abort the ENTIRE script rather than
// degrade. Every global read here must therefore be `typeof`-guarded.
const api = (typeof browser !== 'undefined' && browser?.runtime)
  ? browser
  : (typeof chrome !== 'undefined' ? chrome : undefined);

/** The extension API namespace. `browser` on Firefox, `chrome` on Chromium. */
export const ext = api;

/**
 * Engine detection. Deliberately feature-based where possible; the UA check is only a fallback for
 * contexts where the distinguishing APIs are not exposed.
 */
export const isFirefox = (() => {
  try {
    // browser.runtime.getBrowserInfo exists only on Firefox.
    if (typeof browser !== 'undefined' && typeof browser.runtime?.getBrowserInfo === 'function') return true;
    // webRequest.filterResponseData is Firefox-only and is our capture primitive.
    if (typeof browser !== 'undefined' && typeof browser.webRequest?.filterResponseData === 'function') return true;
  } catch {}
  try { return /\bGecko\/|\bFirefox\//.test(navigator.userAgent || ''); } catch {}
  return false;
})();

export const isChromium = !isFirefox;

export const caps = {
  /** CDP debugger attach — Chromium only. The current capture implementation. */
  debugger: (() => { try { return !!api?.debugger?.attach; } catch { return false; } })(),

  /** Firefox-only streaming filter — the capture implementation there. */
  filterResponseData: (() => { try { return typeof api?.webRequest?.filterResponseData === 'function'; } catch { return false; } })(),

  /** Offscreen documents — Chromium only, and only needed there. */
  offscreen: (() => { try { return !!api?.offscreen; } catch { return false; } })(),

  /** Dynamic user scripts. Present on both, but the register() options differ. */
  userScripts: (() => { try { return !!api?.userScripts; } catch { return false; } })(),

  /** Can heavy DOM/WASM work run directly in the background context? True on a Firefox Event Page. */
  backgroundHasDom: (() => {
    try { return typeof document !== 'undefined' && typeof Worker !== 'undefined'; } catch { return false; }
  })(),
};

/** Which capture backend this engine uses. Callers switch on this, never on the engine name. */
export const captureBackend = caps.debugger ? 'cdp' : (caps.filterResponseData ? 'webrequest' : 'none');

/**
 * Where heavy work (SQLite worker, P2P, compute sandbox) is hosted.
 * 'offscreen' on Chromium; 'background' on Firefox, whose Event Page has a DOM.
 */
export const heavyHost = caps.offscreen ? 'offscreen' : 'background';

/**
 * navigator.storage.persist() HANGS on Firefox 142 rather than resolving (measured: still pending
 * after 8s). Any bare `await navigator.storage.persist()` stalls boot there, so always race it.
 */
export async function tryPersistStorage(timeoutMs = 3000) {
  try {
    // `typeof` guard: a service worker has `navigator`, but a bare/test context may not, and an
    // unguarded read is a ReferenceError rather than undefined.
    if (typeof navigator === 'undefined' || !navigator?.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await Promise.race([
      navigator.storage.persist(),
      new Promise((r) => setTimeout(() => r(false), timeoutMs)),
    ]);
  } catch { return false; }
}

/** One-line summary for logs/diagnostics — makes "which engine is this" answerable from a log line. */
export function capsSummary() {
  return `${isFirefox ? 'firefox' : 'chromium'} capture=${captureBackend} heavy=${heavyHost} userScripts=${caps.userScripts}`;
}
