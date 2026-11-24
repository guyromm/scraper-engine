<script>
  // Engine dashboard SHELL. Top header: app switcher + engine-global tabs. Body: either an
  // engine-global view (rendered here) or the selected app's dashboard (in the sandboxed
  // iframe, loaded from its DB package via the broker). App dashboards keep their OWN
  // sub-nav beneath this engine header.
  import { onMount } from 'svelte';
  import { query } from '../db/api.js';
  import LogsView from './views/LogsView.svelte';
  import DbInfo from './views/DbInfo.svelte';
  import SqlConsole from './views/SqlConsole.svelte';
  import AppsView from './views/AppsView.svelte';
  import NetworkView from './views/NetworkView.svelte';
  import SnapshotsView from './views/SnapshotsView.svelte';
  import SyncView from './views/SyncView.svelte';
  import ConfigView from './views/ConfigView.svelte';
  import LlmView from './views/LlmView.svelte';

  // Engine-global tabs (rendered by the shell itself).
  const ENGINE_TABS = [
    { id: 'snapshots', label: 'Snapshots' },   // ALL apps' snapshot tables + P2P exchange
    { id: 'network',   label: 'Network' },
    { id: 'sync',      label: 'Export' },       // incremental push to PostgREST remotes
    { id: 'config',    label: 'Config' },       // engine + app config export/import (JSON)
    // Assistant HIDDEN from the header (2026-08-09, user request) — the view still exists and is
    // reachable by hash (#/?eview=llm); only the tab is gone. Restore the entry to bring it back.
    // { id: 'llm',       label: 'Assistant' },
    { id: 'logs',      label: 'Logs' },
    // DB is now a CONTAINER: Info / SQL / Retire live inside it as sub-tabs (see DbInfo.svelte).
    // `sql` is no longer a top-level tab — it moved under DB. The 'sql' eview id still resolves
    // (deep links and the app-view hint below keep working); it just opens DB on its SQL tab.
    { id: 'db',        label: 'DB' },
    { id: 'apps',      label: 'Apps' },
  ];

  // ENGINE UPDATE BADGE. MV3 forbids an extension updating itself, so a stale install stays stale
  // until the user re-installs by hand. The Apps view carries the full banner + instructions; this
  // dot is what makes them LOOK there — otherwise the notice is invisible unless they happen to open
  // that tab. Same conservative rule as the banner: only when both shas are known and differ.
  let engineUpdate = $state(false);
  async function checkEngineUpdate() {
    try {
      const r = await query(
        // installed_sha IS the engine repo's current version in this DB (there is no `head` column —
        // the scraper table has installed_sha; refs live in scraper_git_ref).
        `SELECT (SELECT value FROM _meta WHERE key='running_build_sha')          AS running,
                (SELECT installed_sha FROM scraper WHERE scraper_id='engine')    AS head`);
      const running = String(r?.rows?.[0]?.running || '');
      const head = String(r?.rows?.[0]?.head || '');
      engineUpdate = !!running && running !== 'unknown' && !!head
        && !running.startsWith(head.slice(0, 12)) && !head.startsWith(running.slice(0, 12));
    } catch { engineUpdate = false; }
  }

  let apps = $state([]);          // [{slug, hasDashboard}]
  let active = $state(getHash()); // { kind:'app'|'engine', id }
  let iframeEl = $state(null);
  let dashError = $state(null);

  // Reserved top-level hash keys the host owns; everything else is the ACTIVE APP's own UI substate
  // (e.g. whatsapp's selected chat + search filters), which we persist in the SAME hash so it
  // survives a full page reload and hand back to the app on init.
  const HOST_KEYS = new Set(['app', 'eview']);
  function hashParams() { return new URLSearchParams((location.hash || '').replace(/^#\/?\??/, '')); }
  function getHash() {
    const h = hashParams();
    const app = h.get('app'); const view = h.get('eview');
    if (app) return { kind: 'app', id: app };
    if (view) return { kind: 'engine', id: view };
    return null;   // resolved after apps load
  }
  // The active app's substate = every hash param that isn't a host key, as a plain object.
  function getAppState() {
    const out = {};
    for (const [k, v] of hashParams()) if (!HOST_KEYS.has(k)) out[k] = v;
    return out;
  }
  function setHash(a) {
    if (a.kind === 'app') location.hash = '#/?app=' + a.id;
    else location.hash = '#/?eview=' + a.id;
  }
  // Keys whose change is a real NAVIGATION (a new place → deserves a browser history entry so Back
  // returns here). Everything else (search text, filter toggles) is INCIDENTAL state that should NOT
  // pollute history — otherwise Back steps through every keystroke instead of the previous view/item.
  // Computed lazily (a function, NOT a module-level const) — `bundle` is declared further down, so a
  // const referencing it here would hit the temporal-dead-zone and crash the whole host on load.
  // Apps name their nav keys via manifest.dashboard.navKeys; sensible defaults cover the WA dashboard.
  function navKeys() {
    return new Set([
      ...((bundle?.manifest?.dashboard?.navKeys) || []),
      'view', 'chat', 'msg', 'pk', 'pid',   // WA: active screen / open chat / message / person / cross-channel
    ]);
  }
  // Merge the app's reported substate into the hash WITHOUT disturbing the host key (app=/eview=).
  // Empty values are dropped so the URL stays clean. PUSHES a history entry only when a NAV key changed;
  // otherwise REPLACES in place (hashchange still fires; active app id unchanged so no iframe remount).
  function writeAppState(state) {
    const prev = getAppState();                       // current app substate (before this write)
    const h = hashParams();
    for (const k of [...h.keys()]) if (!HOST_KEYS.has(k)) h.delete(k);   // clear old app substate
    for (const [k, v] of Object.entries(state || {})) if (v != null && v !== '') h.set(k, v);
    const activeNow = getHash();
    const base = activeNow ? (activeNow.kind === 'app' ? 'app=' + activeNow.id : 'eview=' + activeNow.id) : '';
    const rest = [...h.entries()].filter(([k]) => !HOST_KEYS.has(k)).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    const nextHash = '#/?' + [base, rest].filter(Boolean).join('&');
    if (nextHash === location.hash) return;
    // Did any NAV key actually change value? If so, PUSH (Back returns to the prior place); else REPLACE.
    const next = {}; for (const [k, v] of h.entries()) if (!HOST_KEYS.has(k)) next[k] = v;
    let navChanged = false;
    for (const k of navKeys()) if (String(prev[k] || '') !== String(next[k] || '')) { navChanged = true; break; }
    const url = location.href.split('#')[0] + nextHash;
    if (navChanged) history.pushState(null, '', url);
    else history.replaceState(null, '', url);
    // pushState/replaceState do NOT fire hashchange; re-derive the active app id ourselves (no-op if same).
    active = getHash() || defaultActive();
  }
  // Back/Forward through our pushState entries fires POPSTATE (not hashchange). Re-derive the active
  // app AND push the restored substate down into the sandbox so the app repaints to that place.
  function onPopState() {
    active = getHash() || defaultActive();
    try { iframeEl?.contentWindow?.postMessage({ __appdash: true, kind: 'appstate', appState: getAppState() }, '*'); } catch {}
  }

  // ---- broker: relay the sandboxed app dashboard's chrome.runtime.* to the real one ----
  let bundle = null, sandboxReady = false, initPosted = false;
  function initSandbox() {
    if (!sandboxReady || !bundle || !iframeEl?.contentWindow) return;
    // Post 'init' AT MOST ONCE per loaded bundle. initSandbox() is called from BOTH
    // loadAppDashboard() (bundle arrived) and the 'sandbox-ready' handler — by design, since either
    // can complete last. But once both have happened, a second call posts a SECOND init, and the
    // sandbox eval'd the bundle again ⇒ the app mounted twice ⇒ the dashboard rendered DUPLICATED
    // (observed on Instagram). loadAppDashboard() resets this when switching apps.
    if (initPosted) return;
    initPosted = true;
    iframeEl.contentWindow.postMessage({
      __appdash: true, kind: 'init', code: bundle.code,
      manifest: { ...(bundle.manifest || {}), __id: chrome.runtime.id, version: chrome.runtime.getManifest().version },
      baseUrl: chrome.runtime.getURL(''),
      appState: getAppState(),      // restore the app's URL-persisted UI substate (selected chat, filters…)
      // Absolute top-frame URL (minus hash) so the app can build SHAREABLE permalinks to its own
      // deep state — the sandboxed iframe can't read the top location itself (cross-origin).
      permalinkBase: location.href.split('#')[0],
    }, '*');
  }
  async function loadAppDashboard(slug) {
    // Reset initPosted too — switching apps MUST be allowed to init the (reloaded) sandbox again;
    // the once-guard is per loaded bundle, not for the lifetime of the shell.
    dashError = null; bundle = null; sandboxReady = false; initPosted = false;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:dashboard-bundle', slug });
      if (!res || res.error) throw new Error(res?.error || 'no dashboard bundle');
      bundle = res; initSandbox();
    } catch (e) { dashError = e.message; }
  }

  function onMessage(e) {
    const d = e.data;
    if (d && d.__appdash && iframeEl && e.source === iframeEl.contentWindow) {
      if (d.kind === 'sandbox-ready') { sandboxReady = true; initSandbox(); }
      else if (d.kind === 'sendMessage') {
        // Reply to the window that ASKED (e.source), not iframeEl: the response arrives after an async DB
        // round-trip, and if the user switched to an engine view (e.g. Sync) meanwhile the app iframe is gone,
        // iframeEl is null, and 'iframeEl.contentWindow' threw an unhandled rejection (2026-10-14, eview=sync).
        const src = e.source;
        const reply = (result) => { try { src?.postMessage({ __appdash: true, kind: 'response', id: d.id, result }, '*'); } catch {} };
        // App dashboards may not change this instance's relay (ICE) config (board #43); same rule as the SW's for collectors.
        const m = d.msg || {};
        if (m.type === 'ice:set' || (m.type === 'set-storage' && Object.keys(m.items || {}).some((k) => /^p2p_ice/.test(k)))) {
          reply({ error: `${m.type}: not allowed from app code` });
          return;
        }
        chrome.runtime.sendMessage(d.msg).then(reply, (err) => reply({ error: String(err?.message) }));
      } else if (d.kind === 'open-url') {
        // OPEN A LINK ON THE APP'S BEHALF. An <a target="_blank"> INSIDE the sandboxed iframe opens a
        // tab that INHERITS THE SANDBOX (our sandbox CSP grants allow-popups but deliberately NOT
        // allow-popups-to-escape-sandbox). A sandboxed browsing context is not a normal top-level
        // one, so any site sending `X-Frame-Options: DENY` — instagram.com does — refuses to load and
        // the user gets ERR_BLOCKED_BY_RESPONSE. Typing the same URL by hand works, which is exactly
        // the sandbox difference.
        //
        // The fix is NOT to add allow-popups-to-escape-sandbox: that would weaken the sandbox for ALL
        // app dashboards, which run PEER-DISTRIBUTED code we do not control. Instead the host — a
        // normal extension page — opens the tab, so it is never sandboxed.
        //
        // http/https ONLY: the message crosses from sandboxed app code, so treat it as untrusted and
        // never let it reach javascript:, data:, file: or chrome-extension: URLs.
        try {
          const u = new URL(String(d.url || ''));
          if (u.protocol === 'http:' || u.protocol === 'https:') chrome.tabs.create({ url: u.href });
        } catch { /* malformed url — ignore rather than open anything */ }
      } else if (d.kind === 'open-appstate') {
        // OPEN ONE OF THE APP'S OWN SCREENS IN A NEW TAB (ctrl/cmd/middle-click on an in-app link, 2026-10-20).
        // A link inside the sandboxed iframe can't do it: the new tab would inherit the sandbox (and lose the
        // extension APIs), and open-url only takes http(s). The host builds the URL itself, for the ACTIVE app
        // only, from the given state's simple values, so the message can only point at this dashboard.
        try {
          const activeNow = getHash();
          if (activeNow?.kind === 'app') {
            const q = new URLSearchParams({ app: activeNow.id });
            for (const [k, v] of Object.entries(d.state || {})) if (!HOST_KEYS.has(k) && v != null && v !== '' && typeof v !== 'object') q.set(k, String(v));
            const url = location.href.split('#')[0] + '#/?' + q.toString();
            if (globalThis.chrome?.tabs?.create) chrome.tabs.create({ url, active: false });
            else window.open(url, '_blank', 'noopener');
          }
        } catch { /* never let a bad message break the host */ }
      } else if (d.kind === 'set-appstate') {
        // The app reported its UI substate (selected chat, filters…) — persist it in the top-frame
        // hash so it survives a full page reload. Host owns the URL; the sandboxed iframe can't.
        writeAppState(d.state);
      } else if (d.kind === 'error') { dashError = d.error; }
    }
  }
  // relay runtime broadcasts down into the sandbox (p2p:state, snap:progress, …).
  // Also re-sync the enabled-app list on any broadcast: an app can be ENABLED after the shell
  // first loaded (a fresh consumer auto-enables facebook only once P2P delivers the bundle — well
  // after onMount), and without a re-sync the navbar would stay stuck on "no enabled app" until a
  // manual page reload (the exact symptom). Broadcasts (p2p:state etc.) fire often, so this keeps
  // the tab list current cheaply; a slow interval below is the belt-and-suspenders fallback.
  // COALESCED (2026-10-18): during seed builds snap:progress/p2p:state broadcast several times a
  // second, and calling syncApps() on each ran scraper:list-summaries ~3x/s (130 in 40s, measured) —
  // HIGH-priority, so it queued ahead of capture inserts and SELECT 1 probes and wedged the DB queue
  // for minutes (PROBE-FAIL alarms). At most one in flight, at most once per 5s; a broadcast inside
  // the window schedules one trailing sync so a just-enabled app still shows up promptly.
  let _syncInFlight = false, _syncLastAt = 0, _syncTrailing = null;
  function syncAppsCoalesced() {
    if (_syncInFlight || _syncTrailing) return;
    const wait = 5000 - (Date.now() - _syncLastAt);
    const run = async () => {
      _syncTrailing = null; _syncInFlight = true; _syncLastAt = Date.now();
      try { await syncApps(); } finally { _syncInFlight = false; }
    };
    if (wait <= 0) run(); else _syncTrailing = setTimeout(run, wait);
  }
  function onRuntimeMsg(m) {
    iframeEl?.contentWindow?.postMessage({ __appdash: true, kind: 'broadcast', msg: m }, '*');
    syncAppsCoalesced();
  }

  // One-shot read of the current enabled-app set. Only OVERWRITES `apps` when it gets a real
  // answer (a scrapers array back from the worker); a failed/empty fetch leaves the list alone so
  // a transient worker hiccup can't blank an already-populated navbar.
  async function syncApps() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:list-summaries' });
      if (res && Array.isArray(res.scrapers)) {
        const next = res.scrapers.filter(s => s.enabled && s.slug !== 'engine');
        // Replace only if changed (stable identity avoids needless iframe churn).
        if (next.map(a => a.slug).join(',') !== apps.map(a => a.slug).join(',')) {
          apps = next;
          if (!active || (active.kind === 'engine' && active.id === 'apps' && apps.length)) {
            active = getHash() || defaultActive();
          }
        }
      }
    } catch { /* worker not ready — keep current list */ }
  }

  // Initial load: RETRY until the DB worker is up AND has produced an answer. On first page load
  // the offscreen/worker isn't ready — a single fetch returns empty and the switcher would wrongly
  // show "no enabled app". Keep retrying until we see at least one ENABLED app OR we've had several
  // stable non-empty (but all-disabled) reads (so a genuinely app-less install still resolves).
  async function loadApps() {
    let stableEmpty = 0;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'scraper:list-summaries' });
        if (res && Array.isArray(res.scrapers)) {
          apps = res.scrapers.filter(s => s.enabled && s.slug !== 'engine');
          if (apps.length) return;                       // have an enabled app — done
          if (res.scrapers.length) { if (++stableEmpty >= 6) return; }  // installed but none enabled yet — keep watching a while
        }
      } catch { /* worker not ready */ }
      await new Promise(r => setTimeout(r, 500));
    }
  }

  onMount(async () => {
    window.addEventListener('message', onMessage);
    chrome.runtime.onMessage.addListener(onRuntimeMsg);
    window.addEventListener('hashchange', () => { active = getHash() || defaultActive(); });
    window.addEventListener('popstate', onPopState);   // browser Back/Forward through our pushState entries
    await loadApps();
    // Check once on mount, then hourly: the engine sha only changes on a push/pull, so polling hard
    // would be pure load on the shared SQLite connection for a value that moves a few times a day.
    checkEngineUpdate();
    setInterval(checkEngineUpdate, 60 * 60 * 1000);
    // Prefer the hash; else default to the first app once apps are known.
    active = getHash() || defaultActive();
    // Fallback re-sync: even with no broadcasts, pick up a later enable within ~5s.
    const appPoll = setInterval(() => { if (!document.hidden) syncApps(); }, 15000);
    // Dev hot-reload: watch the active app's sha and remount the iframe when it changes (~1.5s).
    // 1.5s hot-reload polling ran scraper:list-summaries ~40x/min REGARDLESS of which view was open,
    // competing with capture on the single SQLite connection for a DEV convenience. 6s + hidden-tab
    // pause keeps hot-reload usable while cutting that load ~4x.
    const hotPoll = setInterval(() => { if (!document.hidden) pollDashHotReload(); }, 6000);
    return () => { clearInterval(appPoll); clearInterval(hotPoll); window.removeEventListener('message', onMessage); chrome.runtime.onMessage.removeListener(onRuntimeMsg); };
  });

  function defaultActive() {
    // default: first app if any, else the engine Apps view
    return apps.length ? { kind: 'app', id: apps[0].slug } : { kind: 'engine', id: 'apps' };
  }

  // When the active app changes, (re)load its dashboard bundle. The sandbox iframe is
  // keyed on the app id (+ a reload nonce) so switching apps OR a dev hot-reload remounts a clean iframe.
  let lastAppLoaded = null;
  let dashReloadNonce = $state(0);      // bump → remounts the iframe (fresh sandbox → re-eval new bundle)
  $effect(() => {
    if (active?.kind === 'app' && active.id !== lastAppLoaded) {
      lastAppLoaded = active.id;
      // give the keyed iframe a tick to mount before init
      setTimeout(() => loadAppDashboard(active.id), 0);
    }
  });

  // ---- DEV HOT-RELOAD ----
  // Poll the active app's installed_sha; when it changes (a dev `./app <slug> push` + enable, or a
  // watcher), remount the iframe so the freshly-checked-out dashboard bundle re-evals — no page
  // reload, no engine restart. Cheap (one summary query); harmless in production (sha rarely changes).
  let lastDashSha = null;
  async function pollDashHotReload() {
    if (active?.kind !== 'app' || !active.id) { lastDashSha = null; return; }
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:list-summaries' });
      const me = (res?.scrapers || []).find(s => s.slug === active.id);
      const sha = me?.installedHead || me?.head || null;   // head is the advertised master (#20/5), not what runs
      if (sha == null) return;
      if (lastDashSha == null) { lastDashSha = sha; return; }   // first observation: baseline, don't reload
      if (sha !== lastDashSha) {
        lastDashSha = sha;
        dashReloadNonce++;                                      // remount iframe
        setTimeout(() => loadAppDashboard(active.id), 0);       // re-fetch the new bundle after remount
      }
    } catch { /* worker busy — try next tick */ }
  }

  function pick(a) { active = a; setHash(a); }
</script>

<div class="shell">
  <header class="engine-header">
    <span class="brand" title="engine">◆</span>
    <div class="apps">
      {#each apps as a (a.slug)}
        <button class="tab" class:active={active?.kind === 'app' && active.id === a.slug}
          onclick={() => pick({ kind: 'app', id: a.slug })}>{a.slug}</button>
      {/each}
      {#if apps.length === 0}<span class="hint">no enabled app</span>{/if}
    </div>
    <span class="sep"></span>
    <div class="engine-tabs">
      {#each ENGINE_TABS as t (t.id)}
        <button class="tab" class:active={active?.kind === 'engine' && active.id === t.id}
          onclick={() => pick({ kind: 'engine', id: t.id })}>{t.label}{#if t.id === 'apps' && engineUpdate}<span class="updot" title="A newer version of the extension is available — open Apps for the update instructions">●</span>{/if}</button>
      {/each}
    </div>
  </header>

  <main>
    {#if active?.kind === 'app'}
      {#if dashError}
        <!-- The selected app ships no dashboard (or it failed to load). Show a placeholder
             instead of an iframe — a stale iframe would keep rendering the PREVIOUS app's UI
             (e.g. yad2's seeds under the Facebook tab). Point the user at the engine-global
             views, which show this app's data scoped correctly. -->
        <div class="no-dash">
          <p><strong>{active.id}</strong> ships no dashboard UI.</p>
          <p>Use the engine views above — <button class="link" onclick={() => pick({ kind: 'engine', id: 'snapshots' })}>Snapshots</button>,
             <button class="link" onclick={() => pick({ kind: 'engine', id: 'sql' })}>SQL</button>,
             <button class="link" onclick={() => pick({ kind: 'engine', id: 'db' })}>DB</button> — they show this app's tables scoped to it.</p>
        </div>
      {:else}
        {#key active.id + ':' + dashReloadNonce}
          <iframe bind:this={iframeEl} title="app dashboard" src="sandbox.html" class="app-frame"></iframe>
        {/key}
      {/if}
    {:else if active?.kind === 'engine'}
      {#if active.id === 'snapshots'}<SnapshotsView scope="engine" />
      {:else if active.id === 'network'}<NetworkView />
      {:else if active.id === 'sync'}<SyncView />
      {:else if active.id === 'config'}<ConfigView />
      {:else if active.id === 'llm'}<LlmView />
      {:else if active.id === 'sql'}<DbInfo initialTab="sql" />
      {:else if active.id === 'logs'}<LogsView />
      {:else if active.id === 'db'}<DbInfo />
      {:else if active.id === 'apps'}<AppsView />{/if}
    {/if}
  </main>
</div>

<style>
  /* Update dot on the Apps tab. The Apps view holds the full banner + install steps; this is the
     only thing that makes a user LOOK there, since MV3 means a stale extension never self-updates. */
  .updot { color: #d2802f; font-size: 15px; line-height: 1; margin-left: 5px; vertical-align: -1px; }

  :global(body) { margin: 0; background: #fafafa; font-family: system-ui, sans-serif; }
  .shell { display: flex; flex-direction: column; height: 100vh; }
  .engine-header { display: flex; align-items: center; gap: 6px; padding: 6px 10px;
    background: #1e1e2e; color: #cdd6f4; flex: none; }
  .brand { font-size: 16px; color: #89b4fa; }
  .apps, .engine-tabs { display: flex; gap: 4px; }
  .sep { flex: 1; }
  .tab { background: transparent; border: 1px solid transparent; color: #cdd6f4;
    padding: 4px 10px; border-radius: 5px; cursor: pointer; font-size: 13px; }
  .tab:hover { background: #313244; }
  .tab.active { background: #89b4fa; color: #1e1e2e; font-weight: 600; }
  .apps .tab { text-transform: capitalize; }
  .hint { color: #6c7086; font-size: 12px; padding: 4px; }
  main { flex: 1; overflow: auto; }
  .app-frame { border: 0; width: 100%; height: 100%; display: block; }
  .err { color: #f38ba8; padding: 16px; }
  .no-dash { padding: 32px; color: #a6adc8; line-height: 1.6; }
  .no-dash strong { color: #cdd6f4; }
  .no-dash .link { background: none; border: 0; color: #89b4fa; cursor: pointer; padding: 0; font: inherit; text-decoration: underline; }
</style>
