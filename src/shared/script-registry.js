// SCRIPT REGISTRATION BACKEND — the collector-injection counterpart to the capture backend.
//
// Chromium: `chrome.userScripts.*`   (USER_SCRIPT world, code STRINGS, needs configureWorld)
// Firefox:  `browser.scripting.*`    (registerContentScripts, packaged FILES only)
//
// THIS MODULE IS DELIBERATELY THIN. The caller (src/background/index.js registerCollectors) holds
// hard-won recovery logic — the `force` override, the stored-fingerprint guard, and the "getScripts()
// reads ∅ on a respawned SW" tolerance — each of which was paid for with a multi-hour collection
// outage. Those must keep working EXACTLY as they do today, so this layer swaps ONLY the four API
// calls and returns the same shapes. It does not decide when to register, what to register, or
// whether registration was lost.
//
// Measured facts behind this (docs/FIREFOX-SPIKE-RESULTS.md §6-§8):
//   - Firefox 142 has NO `browser.userScripts` AT ALL, even with the permission declared and
//     extensions.userScripts.mv3.enabled=true. `browser.scripting` covers the same ground.
//   - `world: 'MAIN'` IS accepted by Firefox's registerContentScripts (WhatsApp's collector needs it).
//   - Firefox has no `configureWorld({messaging:true})` — and does not need it: content scripts there
//     have runtime messaging by default. On Chromium it is REQUIRED or a USER_SCRIPT-world collector
//     cannot sendMessage to reach the DB.
//   - Firefox's registerContentScripts takes `js: ['packaged-file.js']` — it CANNOT run a code
//     string. Every route from a runtime string to execution is refused by CSP (extension pages,
//     content scripts, AND the page's MAIN world). See `registerScripts` below.

import { caps, ext } from './browser-caps.js';

/**
 * Which registration API this engine uses. Callers branch on the CAPABILITY, never the engine name.
 *   'userScripts' — Chromium: accepts `js: [{ code }]`, so P2P-delivered collectors run as-is.
 *   'scripting'   — Firefox: packaged files only.
 *   'none'        — neither; collector injection is impossible and must be reported LOUDLY.
 */
export const registrationBackend = (() => {
  if (caps.userScripts) return 'userScripts';
  try { if (ext?.scripting?.registerContentScripts) return 'scripting'; } catch {}
  return 'none';
})();

/**
 * Can this engine inject a collector delivered at RUNTIME as a code string?
 *
 * True on Chromium. FALSE on Firefox — and that is a hard architectural boundary, not a gap to
 * work around: a peer-received app can still contribute schema, views, snapshots and a dashboard,
 * but its COLLECTOR cannot run until it ships as a packaged file in a signed XPI.
 * Callers MUST check this and surface the limitation rather than silently registering nothing.
 */
export const supportsRuntimeCode = registrationBackend === 'userScripts';

/** Chromium's USER_SCRIPT world needs messaging switched on; on Firefox this is a no-op. */
export async function configureMessaging() {
  if (registrationBackend !== 'userScripts') return;   // FF content scripts have messaging already
  try { await ext.userScripts.configureWorld({ messaging: true }); }
  catch (e) { console.warn('[script-registry] configureWorld:', e?.message); }
}

/**
 * List currently-registered collector scripts.
 *
 * Returns `[{ id, js: [{ code }] }]` on BOTH engines so the caller's fingerprint/id comparisons keep
 * working unchanged. On Firefox there is no code string to report, so `code` is the empty string —
 * the caller's length-based `codeChanged` check then compares '' vs '', i.e. "unchanged", which is
 * correct there because a packaged file only changes when the XPI itself is replaced.
 *
 * NEVER let this throw: the caller treats an empty read as "cannot tell, trust the fingerprint",
 * which is load-bearing for post-restart recovery.
 */
export async function getRegisteredScripts(ids) {
  try {
    if (registrationBackend === 'userScripts') {
      return await ext.userScripts.getScripts(ids ? { ids } : undefined);
    }
    if (registrationBackend === 'scripting') {
      const live = await ext.scripting.getRegisteredContentScripts(ids ? { ids } : undefined);
      // SYNTHESISE A STABLE CODE IDENTITY, DO NOT RETURN ''. The caller fingerprints scripts by
      // `${id}:${js[0].code.length}` and re-registers whenever that changes. Reporting an empty
      // string would make every live script fingerprint as length 0 while the WANTED scripts
      // fingerprint by their real file paths — a permanent mismatch, so the guard would re-register
      // on EVERY tick and re-injecting restarts the collector in every open tab (exactly the
      // "collector never survived long enough to work" failure this guard exists to prevent).
      // The file PATH is the right identity here: it is stable tick-to-tick and only changes when
      // the packaged build changes, which is precisely when a re-register IS wanted.
      return (live || []).map((s) => ({
        ...s,
        js: [{ code: (s.js || []).join(',') }],
      }));
    }
  } catch { /* fall through — an empty read is meaningful to the caller, an exception is not */ }
  return [];
}

/** Unregister by id. Tolerant: a missing id must not abort the surrounding re-registration. */
export async function unregisterScripts(ids) {
  if (!ids?.length) return;
  try {
    if (registrationBackend === 'userScripts') await ext.userScripts.unregister({ ids });
    else if (registrationBackend === 'scripting') await ext.scripting.unregisterContentScripts({ ids });
  } catch (e) {
    console.warn('[script-registry] unregister failed:', e?.message);
  }
}

/**
 * Register collector scripts.
 *
 * `scripts` is the Chromium shape the caller already builds:
 *   { id, matches, js: [{ code }] | ['file.js'], runAt, world }
 *
 * On Firefox the `js: [{ code }]` form CANNOT be honoured (no eval anywhere — see §7/§8). Rather
 * than throw an opaque API error or, worse, silently register nothing and let capture look healthy,
 * we DROP those entries and report exactly which app is affected. A packaged-file entry
 * (`js: ['collectors/foo.js']`) passes through and works.
 */
export async function registerScripts(scripts) {
  if (!scripts?.length) return { registered: [], skipped: [] };

  if (registrationBackend === 'userScripts') {
    await ext.userScripts.register(scripts);
    return { registered: scripts.map((s) => s.id), skipped: [] };
  }

  if (registrationBackend === 'scripting') {
    const ok = [], skipped = [];
    for (const s of scripts) {
      // A packaged file is a plain string; a runtime code blob is { code }.
      const files = (s.js || []).filter((j) => typeof j === 'string');
      if (files.length !== (s.js || []).length) { skipped.push(s.id); continue; }
      ok.push({
        id: s.id,
        matches: s.matches,
        js: files,
        runAt: s.runAt || 'document_idle',
        world: s.world === 'MAIN' ? 'MAIN' : 'ISOLATED',   // no USER_SCRIPT world on Firefox
        persistAcrossSessions: true,
      });
    }
    if (skipped.length) {
      // LOUD, not silent: this is the P2P-collector boundary being hit, and a quiet skip would read
      // downstream as "registered fine" while that app collects nothing.
      console.error('[script-registry] CANNOT REGISTER RUNTIME CODE on this engine — collectors '
        + `delivered as code strings cannot run here: ${skipped.join(', ')}. They must ship as `
        + 'packaged files in a signed build. Schema/views/snapshots/dashboard are unaffected.');
    }
    if (ok.length) await ext.scripting.registerContentScripts(ok);
    return { registered: ok.map((s) => s.id), skipped };
  }

  console.error('[script-registry] NO REGISTRATION BACKEND — collectors cannot be injected on this '
    + 'engine. Collection is DEAD until this is resolved.');
  return { registered: [], skipped: scripts.map((s) => s.id) };
}
