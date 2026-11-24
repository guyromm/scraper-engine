// FIREFOX MANIFEST — DERIVED from the Chrome manifest, never hand-maintained in parallel.
//
// WHY DERIVED: two hand-written manifests drift. A permission added for a new app would land in
// manifest.json and be silently missing on Firefox, and the failure would show up as "that app
// doesn't capture on FF" weeks later. So this reads manifest.json and transforms it — anything the
// two engines share is written ONCE.
//
// THE PERMISSION SURFACE IS FROZEN ON PURPOSE (see docs/FIREFOX-SPIKE-RESULTS.md §10). A Firefox
// update that requests NEW permissions does NOT auto-install: Firefox prompts, and if the user
// declines THE OLD VERSION KEEPS RUNNING. That is a silently stalled update — a peer running old
// code forever with no visible failure. So `<all_urls>` + the full API set is declared up front and
// must not be widened per-app.

import fs from 'node:fs';
import path from 'node:path';

/**
 * Transform the Chrome MV3 manifest into a Firefox MV3 manifest.
 *
 * The differences are structural, not cosmetic — each is a capability Firefox implements
 * differently (docs/FIREFOX-SPIKE-RESULTS.md):
 *
 *   background      Chrome: service_worker (no DOM). Firefox: Event Page `scripts` — HAS a DOM,
 *                   which is why the SQLite worker/P2P/compute move there instead of an offscreen doc.
 *   offscreen       Chromium-only API; dropped. Firefox needs no equivalent (see above).
 *   userScripts     ABSENT on Firefox 142 even with the permission — `scripting` covers it (§6).
 *   debugger        Chromium-only. Firefox captures via webRequest.filterResponseData (§5).
 *   sandbox         No `sandbox` manifest key on Firefox — app dashboards need a CSP'd iframe instead.
 *   gecko id        REQUIRED for signing + for a stable identity across updates.
 */
export function toFirefoxManifest(chromeManifest, opts = {}) {
  const m = structuredClone(chromeManifest);

  // --- identity: required for AMO signing and for update continuity ------------------------
  m.browser_specific_settings = {
    gecko: {
      id: opts.geckoId || 'engine@yad2-intercept',
      // 142 is the floor, and it is load-bearing rather than cautious:
      //   - `data_collection_permissions` below is only supported from FF 140 (142 on Android);
      //     declaring a lower floor makes web-ext lint fail with KEY_FIREFOX_UNSUPPORTED_BY_MIN_VERSION.
      //   - 142 is also the version every measurement in docs/FIREFOX-SPIKE-RESULTS.md was taken on,
      //     so it is the only version where our capture/registration story is actually PROVEN.
      strict_min_version: opts.minVersion || '142.0',
      // REQUIRED for AMO submission (web-ext lint: MISSING_DATA_COLLECTION_PERMISSIONS). Firefox
      // surfaces this to the user at install/update time as a consent disclosure.
      //
      // WE MUST DECLARE HONESTLY. This engine captures HTTP request/response bodies from the sites
      // the user browses — that is literally its purpose — so claiming `["none"]` (as a
      // non-collecting extension does) would be a false declaration to both Mozilla and the user,
      // and is grounds for rejection or removal.
      //
      // `browsingActivity` = the pages/URLs visited; `websiteContent` = the content of those pages,
      // which is what `r` stores. Everything stays LOCAL (OPFS) and moves only to peers the user
      // explicitly trusts — but the categories describe what is COLLECTED, not where it goes.
      data_collection_permissions: opts.dataCollection || {
        required: ['browsingActivity', 'websiteContent'],
      },
    },
  };
  // NOTE: deliberately NO `update_url`. Distribution is P2P — the signed .xpi is gossiped between
  // peers and installed with one click. An update_url would reintroduce a central point of failure
  // (a domain/cert/host we own) that the P2P design exists to avoid. See §10.

  // --- background: Event Page, not service worker ------------------------------------------
  // `persistent: false` keeps it an event page (MV3 requires non-persistent). The DOM it provides
  // is the whole reason the offscreen document is unnecessary on Firefox.
  m.background = {
    scripts: ['src/background/index.js'],
    type: 'module',
    persistent: false,
  };

  // --- permissions: drop Chromium-only, add Firefox equivalents ----------------------------
  const drop = new Set([
    'debugger',   // Chromium-only; FF captures via filterResponseData
    'offscreen',  // Chromium-only API
    'userScripts', // absent on FF 142 even when requested (§6)
  ]);
  const perms = new Set((m.permissions || []).filter((p) => !drop.has(p)));
  // webRequest + webRequestBlocking + webRequestFilterResponse are what make capture possible at
  // all on Firefox; `scripting` replaces userScripts for collector registration.
  perms.add('webRequest');
  perms.add('webRequestBlocking');
  perms.add('webRequestFilterResponse');
  perms.add('scripting');
  perms.add('downloads'); // streaming backup/export target, same role as on Chrome
  m.permissions = [...perms];

  // --- CSP: no `sandbox` key on Firefox ----------------------------------------------------
  // Keep extension_pages (wasm-unsafe-eval is needed by sqlite-wasm and IS honoured on Firefox);
  // drop the sandbox entry, which Firefox does not implement.
  if (m.content_security_policy) {
    const csp = { ...m.content_security_policy };
    delete csp.sandbox;
    m.content_security_policy = csp;
  }
  delete m.sandbox;

  // Chromium-only key; harmless but meaningless on Firefox.
  delete m.minimum_chrome_version;

  // --- web_accessible_resources for PACKAGED COLLECTORS (Firefox only) ----------------------
  // Chrome injects collectors as userScripts CODE STRINGS (no file, no WAR needed). Firefox has no
  // userScripts API: collectors register via browser.scripting.registerContentScripts, which loads a
  // PACKAGED FILE by path — and Firefox refuses to load a content-script file that is not exposed in
  // web_accessible_resources ("Unable to load script: moz-extension://…"). The FF build writes each
  // enabled app's collector bundle to `collectors/<slug>.js`, so expose that directory to the app's
  // own pages. (Kept broad on match — the collector only runs where scripting.registerContentScripts
  // scopes it; WAR just permits the file to load.)
  const war = Array.isArray(m.web_accessible_resources) ? [...m.web_accessible_resources] : [];
  war.push({ resources: ['collectors/*.js'], matches: ['*://*/*'] });
  m.web_accessible_resources = war;

  return m;
}

/** Vite plugin: emit manifest.json (Firefox flavour) into the FF build output. */
export function firefoxManifestPlugin(opts = {}) {
  return {
    name: 'firefox-manifest',
    apply: 'build',
    generateBundle() {
      const src = path.resolve(process.cwd(), 'manifest.json');
      const chrome = JSON.parse(fs.readFileSync(src, 'utf8'));
      const ff = toFirefoxManifest(chrome, opts);
      this.emitFile({
        type: 'asset',
        fileName: 'manifest.json',
        source: JSON.stringify(ff, null, 2),
      });
    },
  };
}
