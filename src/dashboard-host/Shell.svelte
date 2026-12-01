<script>
  // Engine dashboard SHELL (#431 step 1, doc:ext-ui-review). ONE navigation model: a SCOPE switch (Engine, or one
  // app) and the SAME six screen kinds at every scope (Overview, Data, Targets, P2P, Config, Logs), plus engine-only
  // TOOLS (Apps, DB, Assistant). URL: #/?scope=engine|<slug>&tab=<kind>, or #/?tool=<id>. The old #/?eview=… and
  // #/?app=… links are rewritten on load (legacyRoute), so bookmarks keep working.
  // Step 1 mounts the EXISTING views under their new places; later steps replace them one screen kind at a time.
  // An app's own dashboard (sandboxed iframe, loaded from its DB package via the broker) is its Overview for now.
  import { onMount } from 'svelte';
  import { query, snapTablesByApp } from '../db/api.js';
  import LogsView from './views/LogsView.svelte';
  import DbInfo from './views/DbInfo.svelte';
  import AppsView from './views/AppsView.svelte';
  import SnapshotsView from './views/SnapshotsView.svelte';
  import ParsersPanel from './lib/ParsersPanel.svelte';
  import TableBrowser from './lib/TableBrowser.svelte';
  import { readViewKey, writeViewKey } from './lib/view-state.js';
  import ConfigTab from './views/ConfigTab.svelte';
  import EngineOverview from './views/EngineOverview.svelte';
  import AppLogs from './views/AppLogs.svelte';
  import MetaEditor from './views/MetaEditor.svelte';
  import LlmView from './views/LlmView.svelte';

  const KINDS = [
    { id: 'overview', label: 'Overview' },
    { id: 'data',     label: 'Data' },       // snapshot tables: run, dump/analyze/ingest (Snapshots' first four sub-tabs)
    { id: 'targets',  label: 'Targets' },
    { id: 'p2p',      label: 'P2P' },        // peers, seeds, downloads (Snapshots → Network)
    { id: 'config',   label: 'Config' },     // export/import + remotes (the old Config and Export tabs)
    { id: 'logs',     label: 'Logs' },
  ];
  const KIND_IDS = KINDS.map((k) => k.id);
  const TOOLS = [
    { id: 'apps',      label: 'Apps' },
    { id: 'db',        label: 'DB' },        // Info / SQL / HTTP-log retire (DbInfo sub-tabs)
    { id: 'assistant', label: 'Assistant' }, // local-LLM chat (the maintainer, 11-29: keep, under Tools)
  ];
  const TOOL_IDS = TOOLS.map((t) => t.id);
  const DATA_SUBTABS = ['snapshot', 'dump', 'analyze', 'ingest'];
  const TRANSFER_SUBTABS = ['dump', 'analyze', 'ingest'];
  // DATA tab (#431 step 3, doc:ext-ui-review mapping): 'tables' = the rowid-paged table browser, 'snapshot' = the
  // snapshot run and its history, 'transfer' = manual Dump / Analyze / Ingest in one sub-tab. In the URL as dsub. Old
  // links still land right: stab=snapshot opens the snapshot run, stab=dump/analyze/ingest opens transfer.
  const DATA_SUBS = [{ id: 'tables', label: 'Tables' }, { id: 'snapshot', label: 'Snapshot run' }, { id: 'transfer', label: 'Transfer' }];
  // Read on load AND on every hashchange, so a link or an edited hash that changes only dsub/stab switches the sub-tab.
  function dataSubFromHash() {
    const raw = hashParams().get('dsub') || '';
    if (/^app:[a-z0-9_-]+$/i.test(raw)) return raw;   // an app panel (manifest.dashboard.panels.data)
    const oldStab = hashParams().get('stab');
    return oldStab === 'snapshot' ? 'snapshot'
      : readViewKey('dsub', ['tables', 'snapshot', 'transfer'], TRANSFER_SUBTABS.includes(oldStab) ? 'transfer' : 'tables');
  }
  let dataSub = $state(dataSubFromHash());
  // TARGETS tab at app scope (#431 step 4): the app's manifest.dashboard.panels.targets, picked by tsub (first by default).
  let targetsSub = $state(hashParams().get('tsub') || '');
  // A targets panel: a screen change, so PUSH, like pickDataSub; the panel effect then applies the panel's state.
  function pickTargetsSub(id) {
    const h = hashParams(); h.set('tsub', id);
    history.pushState(null, '', location.href.split('#')[0] + '#/?' + h.toString());
    targetsSub = id;
  }
  function pickDataSub(id) {
    if (!String(id).startsWith('app:')) { dataSub = id; writeViewKey('dsub', id === 'tables' ? null : id); return; }
    // An app panel: a screen change, so PUSH (Back returns to the previous sub-tab), and the app substate becomes the
    // panel's declared initial state (dev-a: filters inside a panel keep replacing; the panel switch itself pushes).
    const panelDef = appPanels('data').find((p) => `app:${p.id}` === id);
    const h = hashParams();
    for (const k of [...h.keys()]) if (!HOST_KEYS.has(k)) h.delete(k);
    h.set('dsub', id);
    for (const [k, v] of Object.entries(panelDef?.state || {})) if (v != null && v !== '' && typeof v !== 'object') h.set(k, String(v));
    history.pushState(null, '', location.href.split('#')[0] + '#/?' + h.toString());
    dataSub = id;
  }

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
  let prefixOf = $state({});      // app slug -> table prefix (from snap:tables), for app-scoped Data / P2P
  let active = $state(getHash()); // { kind:'tab', scope:'engine'|<slug>, tab } | { kind:'tool', id }
  let iframeEl = $state(null);
  let dashError = $state(null);

  // Reserved top-level hash keys the host owns; everything else is the ACTIVE APP's own UI substate
  // (e.g. whatsapp's selected chat + search filters), which we persist in the SAME hash so it
  // survives a full page reload and hand back to the app on init. `app`/`eview` are the pre-#431 keys, still reserved
  // so a legacy link is never mistaken for app substate.
  // dsub (the Data sub-tab, incl. an app panel) is the engine's: the app substate written by writeAppState must not drop it.
  const HOST_KEYS = new Set(['scope', 'tab', 'tool', 'app', 'eview', 'dsub', 'tsub']);
  function hashParams() { return new URLSearchParams((location.hash || '').replace(/^#\/?\??/, '')); }

  // OLD LINKS -> NEW PLACES (doc:ext-ui-review section 3). Returns the rewritten params, or null when the hash has no
  // legacy key. Keys the old views own (stab, dbtab, sr, cmode, app substate…) are kept.
  function legacyRoute(h) {
    if (!h.has('app') && !h.has('eview')) return null;
    const out = new URLSearchParams();
    const app = h.get('app'), v = h.get('eview');
    const rest = [...h.entries()].filter(([k]) => k !== 'app' && k !== 'eview');
    if (app) { out.set('scope', app); out.set('tab', 'overview'); }
    else if (v === 'snapshots') { out.set('scope', 'engine'); out.set('tab', DATA_SUBTABS.includes(h.get('stab')) ? 'data' : 'p2p'); }
    else if (v === 'network') { out.set('scope', 'engine'); out.set('tab', 'p2p'); }
    else if (v === 'sync') { out.set('scope', 'engine'); out.set('tab', 'config'); out.set('ctab', 'remotes'); }
    else if (v === 'config') { out.set('scope', 'engine'); out.set('tab', 'config'); }
    else if (v === 'logs') { out.set('scope', 'engine'); out.set('tab', 'logs'); }
    else if (v === 'db') out.set('tool', 'db');
    else if (v === 'sql') { out.set('tool', 'db'); if (!h.has('dbtab')) out.set('dbtab', 'sql'); }
    else if (v === 'apps') out.set('tool', 'apps');
    else if (v === 'llm') out.set('tool', 'assistant');
    else { out.set('scope', 'engine'); out.set('tab', 'overview'); }
    for (const [k, val] of rest) if (!out.has(k)) out.set(k, val);
    return out;
  }
  // Rewrite a legacy hash in place (replace: the old URL is not a separate place to come Back to).
  function upgradeLegacyHash() {
    const next = legacyRoute(hashParams());
    if (next) history.replaceState(null, '', location.href.split('#')[0] + '#/?' + next.toString());
  }
  function getHash() {
    upgradeLegacyHash();
    const h = hashParams();
    const tool = h.get('tool'), scope = h.get('scope');
    if (tool && TOOL_IDS.includes(tool)) return { kind: 'tool', id: tool };
    if (scope) return { kind: 'tab', scope, tab: KIND_IDS.includes(h.get('tab')) ? h.get('tab') : 'overview' };
    return null;   // resolved after apps load
  }
  // The route's own part of the hash, for writers that rebuild the rest.
  function routeBase(a) {
    if (!a) return '';
    return a.kind === 'tool' ? 'tool=' + a.id : 'scope=' + encodeURIComponent(a.scope) + '&tab=' + a.tab;
  }
  // The app whose dashboard iframe is on screen: an app scope on its Overview.
  // APP PANELS (#431 step 3, contract agreed with dev-a in board thread 6029). An app lists panels per screen kind in
  // manifest.dashboard.panels ({ data: [{ id, label, state }], overview: [...] }); the engine shows them after its own
  // sub-tabs. ONE app iframe per scope: mounted the first time a panel (or the whole dashboard on Overview) is needed,
  // then kept, hidden on engine sub-tabs, so switching panels never reloads the app (dev-a: the FB dashboard's first load
  // reads for 20-33 s). The panel on screen reaches the app on its own channel (init field, 'panel' message).
  const appScopeOf = (a) => (a?.kind === 'tab' && a.scope !== 'engine') ? a.scope : null;
  let appManifest = $state(null);      // the active app's manifest (from its dashboard bundle), for its panel lists
  const appPanels = (kind) => (appManifest?.dashboard?.panels?.[kind] || []).filter((p) => p && /^[a-z0-9_-]+$/i.test(p.id || ''));
  // The panel the app frame should show: '<kind>:<id>', null (the whole dashboard), or undefined (frame not on screen).
  function framePanelFor(a, sub) {
    if (!appScopeOf(a)) return undefined;
    if (a.tab === 'overview') { const o = appPanels('overview')[0]; return o ? `overview:${o.id}` : null; }
    if (a.tab === 'data' && String(sub).startsWith('app:')) return `data:${String(sub).slice(4)}`;
    if (a.tab === 'targets') {
      const ps = appPanels('targets');
      if (!ps.length) return undefined;
      return `targets:${(ps.find((p) => p.id === targetsSub) || ps[0]).id}`;
    }
    return undefined;
  }
  const framePanel = $derived(framePanelFor(active, dataSub, targetsSub));
  // A panel comes on screen (a sub-tab click, a tab switch, Back): the app substate must be the panel's declared state
  // for the keys it declares, or the app would show whatever view it last had under the new panel's name. Rewrites the
  // substate only when a declared key differs (so filters set inside the panel survive), and REPLACES: the click or
  // tab switch that brought the panel already pushed its history entry.
  function applyPanelState(p) {
    const [kind, id] = String(p || '').split(':');
    const def = kind && appPanels(kind).find((x) => x.id === id);
    const want = def?.state || {};
    const cur = getAppState();
    if (!Object.keys(want).some((k) => String(cur[k] ?? '') !== String(want[k] ?? ''))) return;
    const h = hashParams();
    for (const k of [...h.keys()]) if (!HOST_KEYS.has(k)) h.delete(k);
    for (const [k, v] of Object.entries(want)) if (v != null && v !== '' && typeof v !== 'object') h.set(k, String(v));
    history.replaceState(null, '', location.href.split('#')[0] + '#/?' + h.toString());
  }
  let frameWanted = $state(false);     // set once this scope needed the frame; cleared on a scope change
  // Kept for the callers that ask "which app's dashboard is on screen" (open-appstate, hot reload).
  const appOnScreen = (a) => (appScopeOf(a) && framePanelFor(a, dataSub) !== undefined) ? a.scope : null;
  // The active app's substate = every hash param that isn't a host key, as a plain object.
  function getAppState() {
    const out = {};
    for (const [k, v] of hashParams()) if (!HOST_KEYS.has(k)) out[k] = v;
    return out;
  }
  function setHash(a) {
    location.hash = '#/?' + routeBase(a);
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
    const base = routeBase(activeNow);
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
    dataSub = dataSubFromHash();
    targetsSub = hashParams().get('tsub') || '';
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
    // The panel's declared state, applied HERE as well as in the panel effect: a direct link to a data panel
    // (dsub=app:listings, no view=) makes the panel known before the manifest is, so the effect found no definition
    // and set nothing, and the app opened on its default view (dev-a, board 6092: 'Cars has no overview view').
    // The bundle, and so the manifest, is always here by now.
    if (framePanel) applyPanelState(framePanel);
    iframeEl.contentWindow.postMessage({
      __appdash: true, kind: 'init', code: bundle.code,
      manifest: { ...(bundle.manifest || {}), __id: chrome.runtime.id, version: chrome.runtime.getManifest().version },
      baseUrl: chrome.runtime.getURL(''),
      appState: getAppState(),      // restore the app's URL-persisted UI substate (selected chat, filters…)
      panel: framePanel ?? null,    // the panel on screen ('<kind>:<id>'), null = the whole dashboard
      // Absolute top-frame URL (minus hash) so the app can build SHAREABLE permalinks to its own
      // deep state — the sandboxed iframe can't read the top location itself (cross-origin).
      permalinkBase: location.href.split('#')[0],
    }, '*');
  }
  async function loadAppDashboard(slug) {
    // Reset initPosted too — switching apps MUST be allowed to init the (reloaded) sandbox again;
    // the once-guard is per loaded bundle, not for the lifetime of the shell.
    dashError = null; bundle = null; sandboxReady = false; initPosted = false; appManifest = null;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:dashboard-bundle', slug });
      if (res?.none) { dashError = 'none'; return; }   // ships no dashboard: placeholder, not an error
      if (!res || res.error) throw new Error(res?.error || 'no dashboard bundle');
      bundle = res; appManifest = res.manifest || null; initSandbox();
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
          if (appOnScreen(activeNow)) {
            const q = new URLSearchParams({ scope: activeNow.scope, tab: 'overview' });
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
          if (!active || (active.kind === 'tool' && active.id === 'apps' && apps.length && !hashParams().has('tool'))) {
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
    window.addEventListener('hashchange', () => { active = getHash() || defaultActive(); dataSub = dataSubFromHash(); targetsSub = hashParams().get('tsub') || ''; });
    window.addEventListener('popstate', onPopState);   // browser Back/Forward through our pushState entries
    await loadApps();
    loadPrefixes();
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
    // default: the first app's Overview if any, else the Apps tool (install an app first)
    return apps.length ? { kind: 'tab', scope: apps[0].slug, tab: 'overview' } : { kind: 'tool', id: 'apps' };
  }

  // App slug -> table prefix, for the app-scoped Data and P2P tabs (SnapshotsView filters by prefix). One snap:tables
  // read (manifest-derived, no table scan); retried once later in case the worker wasn't ready.
  async function loadPrefixes() {
    for (let i = 0; i < 2; i++) {
      try {
        const m = {};
        for (const g of await snapTablesByApp()) if (g.app) m[g.app] = g.prefix || '';
        if (Object.keys(m).length) { prefixOf = m; return; }
      } catch { /* worker not ready */ }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  // Pick a scope, keeping the current screen kind (on P2P, picking Instagram shows Instagram's P2P).
  function pickScope(scope) {
    const tab = active?.kind === 'tab' ? active.tab : 'overview';
    pick({ kind: 'tab', scope, tab });
  }
  function pickTab(tab) {
    const scope = active?.kind === 'tab' ? active.scope : 'engine';
    pick({ kind: 'tab', scope, tab });
  }

  // When the active app changes, (re)load its dashboard bundle. The sandbox iframe is
  // keyed on the app id (+ a reload nonce) so switching apps OR a dev hot-reload remounts a clean iframe.
  let lastAppLoaded = null;
  let dashReloadNonce = $state(0);      // bump → remounts the iframe (fresh sandbox → re-eval new bundle)
  $effect(() => {
    const slug = appScopeOf(active);
    if (slug && slug !== lastAppLoaded) {
      lastAppLoaded = slug;
      frameWanted = false;    // a new scope starts without a frame; it mounts when a panel or Overview needs it
      // give the keyed iframe a tick to mount before init
      setTimeout(() => loadAppDashboard(slug), 0);
    } else if (!slug) {
      lastAppLoaded = null; frameWanted = false;   // engine scope or a tool: the frame unmounts
    }
  });
  // Mount the frame the first time this scope shows a panel; tell a running app when the panel changes.
  let lastPanelSent;
  $effect(() => {
    const p = framePanel;
    if (p === undefined) return;
    if (!frameWanted) { applyPanelState(p); frameWanted = true; lastPanelSent = p; return; }   // init will carry it
    if (p === lastPanelSent) return;
    lastPanelSent = p;
    applyPanelState(p);
    try { iframeEl?.contentWindow?.postMessage({ __appdash: true, kind: 'panel', panel: p, appState: getAppState() }, '*'); } catch {}
  });

  // ---- DEV HOT-RELOAD ----
  // Poll the active app's installed_sha; when it changes (a dev `./app <slug> push` + enable, or a
  // watcher), remount the iframe so the freshly-checked-out dashboard bundle re-evals — no page
  // reload, no engine restart. Cheap (one summary query); harmless in production (sha rarely changes).
  let lastDashSha = null;
  async function pollDashHotReload() {
    const slug = appOnScreen(active);
    if (!slug) { lastDashSha = null; return; }
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:list-summaries' });
      const me = (res?.scrapers || []).find(s => s.slug === slug);
      const sha = me?.installedHead || me?.head || null;   // head is the advertised master (#20/5), not what runs
      if (sha == null) return;
      if (lastDashSha == null) { lastDashSha = sha; return; }   // first observation: baseline, don't reload
      if (sha !== lastDashSha) {
        lastDashSha = sha;
        dashReloadNonce++;                                      // remount iframe
        setTimeout(() => loadAppDashboard(slug), 0);            // re-fetch the new bundle after remount
      }
    } catch { /* worker busy — try next tick */ }
  }

  function pick(a) { active = a; setHash(a); }
</script>

<div class="shell">
  <header class="engine-header">
    <span class="brand" title="engine">◆</span>
    <div class="scopes">
      <button class="tab" class:active={active?.kind === 'tab' && active.scope === 'engine'} onclick={() => pickScope('engine')}>Engine</button>
      <span class="divider"></span>
      {#each apps as a (a.slug)}
        <button class="tab app" class:active={active?.kind === 'tab' && active.scope === a.slug}
          onclick={() => pickScope(a.slug)}>{a.slug}</button>
      {/each}
      {#if apps.length === 0}<span class="hint">no enabled app</span>{/if}
    </div>
    <span class="sep"></span>
    <div class="kinds">
      {#each KINDS as k (k.id)}
        <button class="tab" class:active={active?.kind === 'tab' && active.tab === k.id} onclick={() => pickTab(k.id)}>{k.label}</button>
      {/each}
    </div>
    <div class="tools" title="Engine tools">
      {#each TOOLS as t (t.id)}
        <button class="tab tool" class:active={active?.kind === 'tool' && active.id === t.id}
          onclick={() => pick({ kind: 'tool', id: t.id })}>{t.label}{#if t.id === 'apps' && engineUpdate}<span class="updot" title="A newer version of the extension is available — open Apps for the update instructions">●</span>{/if}</button>
      {/each}
    </div>
  </header>

  <main>
    {#if active?.kind === 'tool'}
      {#if active.id === 'apps'}<AppsView />
      {:else if active.id === 'db'}<DbInfo />
      {:else if active.id === 'assistant'}<LlmView />{/if}
    {:else if active?.kind === 'tab' && active.scope === 'engine'}
      {#if active.tab === 'overview'}
        <EngineOverview onOpenApp={(slug) => pick({ kind: 'tab', scope: slug, tab: 'overview' })} />
      {:else if active.tab === 'targets'}
        <!-- No engine-wide Targets screen yet (step 4's engine table). Each app's targets are on its own Targets tab. -->
        <div class="pending-kind">
          <h2>{active.tab === 'overview' ? 'Overview' : 'Targets'} (all apps)</h2>
          <p>The engine-wide {active.tab === 'overview' ? 'overview' : 'targets and queues'} screen comes in a later step. For now, each app's {active.tab === 'overview' ? 'status' : 'targets and queues'} are on its own Overview:</p>
          <ul>{#each apps as a (a.slug)}<li><button class="link" onclick={() => pick({ kind: 'tab', scope: a.slug, tab: 'overview' })}>{a.slug}</button></li>{/each}</ul>
        </div>
      {:else if active.tab === 'data'}
        <div class="data-subs">{#each DATA_SUBS as d (d.id)}<button class:on={dataSub === d.id} onclick={() => pickDataSub(d.id)}>{d.label}</button>{/each}</div>
        {#if dataSub === 'tables'}<TableBrowser scope="engine" />
        {:else}{#key dataSub}<SnapshotsView scope="engine" only={dataSub === 'snapshot' ? ['snapshot'] : TRANSFER_SUBTABS} />{/key}{/if}
      {:else if active.tab === 'p2p'}<SnapshotsView scope="engine" only={['network']} />
      {:else if active.tab === 'config'}<ConfigTab />
      {:else if active.tab === 'logs'}<LogsView />{/if}
    {:else if active?.kind === 'tab'}
      {#if active.tab === 'overview'}
        {#if dashError}
          <!-- The selected app ships no dashboard (or it failed to load). Show a placeholder
               instead of an iframe — a stale iframe would keep rendering the PREVIOUS app's UI
               (e.g. yad2's seeds under the Facebook tab). -->
          <div class="no-dash">
            <p><strong>{active.scope}</strong> ships no dashboard UI.</p>
            <p>Its tables are on <button class="link" onclick={() => pickTab('data')}>Data</button> and its seeds on
               <button class="link" onclick={() => pickTab('p2p')}>P2P</button>, scoped to this app.</p>
          </div>
        {/if}
        <!-- otherwise the app frame below shows the whole dashboard (or the app's overview panel) -->
      {:else if (active.tab === 'data' || active.tab === 'p2p') && prefixOf[active.scope] == null}
        <div class="pending-kind"><p>Loading {active.scope}'s tables…</p></div>
      {:else if active.tab === 'data'}
        {#key active.scope}
          <div class="data-subs">{#each DATA_SUBS as d (d.id)}<button class:on={dataSub === d.id} onclick={() => pickDataSub(d.id)}>{d.label}</button>{/each}
            {#if appPanels('data').length}<span class="subs-sep"></span>{/if}
            {#each appPanels('data') as p (p.id)}<button class="panel" class:on={dataSub === `app:${p.id}`} onclick={() => pickDataSub(`app:${p.id}`)}>{p.label || p.id}</button>{/each}</div>
          {#if String(dataSub).startsWith('app:')}
            {#if dashError}<div class="no-dash"><p><strong>{active.scope}</strong>'s dashboard didn't load: {dashError}</p></div>{/if}
            <!-- the app frame below shows this panel -->
          {:else}
            <ParsersPanel slug={active.scope} />
            {#if dataSub === 'tables'}<TableBrowser scope={prefixOf[active.scope]} />
            {:else}{#key dataSub}<SnapshotsView scope={prefixOf[active.scope]} only={dataSub === 'snapshot' ? ['snapshot'] : TRANSFER_SUBTABS} />{/key}{/if}
          {/if}
        {/key}
      {:else if active.tab === 'p2p'}
        {#key active.scope}<SnapshotsView scope={prefixOf[active.scope]} only={['network']} />{/key}
      {:else if active.tab === 'config'}
        {#key active.scope}<MetaEditor scope={active.scope} />{/key}
      {:else if active.tab === 'logs' && prefixOf[active.scope] != null}
        {#key active.scope}<AppLogs slug={active.scope} prefix={prefixOf[active.scope]} />{/key}
      {:else if active.tab === 'targets' && appPanels('targets').length}
        {#if appPanels('targets').length > 1}
          <div class="data-subs">{#each appPanels('targets') as p, i (p.id)}<button class="panel" class:on={framePanel === `targets:${p.id}`} onclick={() => pickTargetsSub(p.id)}>{p.label || p.id}</button>{/each}</div>
        {/if}
        {#if dashError}<div class="no-dash"><p><strong>{active.scope}</strong>'s dashboard didn't load: {dashError}</p></div>{/if}
        <!-- the app frame below shows the targets panel -->
      {:else}
        <!-- Step 1: Targets / Config / Logs per app come in later steps (4 and 6). -->
        <div class="pending-kind">
          <h2>{KINDS.find((k) => k.id === active.tab)?.label} ({active.scope})</h2>
          <p>This screen kind isn't split out per app yet. {active.tab === 'targets' ? `${active.scope}'s targets and queues are on its` : 'For now see'}
             <button class="link" onclick={() => pickTab('overview')}>Overview</button>{active.tab === 'targets' ? '.' : ', or the engine-wide'}
             {#if active.tab !== 'targets'}<button class="link" onclick={() => pickScope('engine')}>{KINDS.find((k) => k.id === active.tab)?.label}</button>.{/if}</p>
        </div>
      {/if}
    {/if}
    {#if appScopeOf(active) && frameWanted && !dashError}
      {#key active.scope + ':' + dashReloadNonce}
        <iframe bind:this={iframeEl} title="app dashboard" src="sandbox.html" class="app-frame"
          class:in-subtab={active.tab === 'data' || (active.tab === 'targets' && appPanels('targets').length > 1)} class:hidden-frame={framePanel === undefined}></iframe>
      {/key}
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
  .scopes, .kinds, .tools { display: flex; gap: 4px; align-items: center; }
  .tools { margin-left: 10px; padding-left: 10px; border-left: 1px solid #45475a; }
  .tool { font-size: 12px; color: #a6adc8; }
  .divider { width: 1px; height: 18px; background: #45475a; margin: 0 4px; }
  .sep { flex: 1; }
  .tab { background: transparent; border: 1px solid transparent; color: #cdd6f4;
    padding: 4px 10px; border-radius: 5px; cursor: pointer; font-size: 13px; }
  .tab:hover { background: #313244; }
  .tab.active { background: #89b4fa; color: #1e1e2e; font-weight: 600; }
  .scopes .app { text-transform: capitalize; }
  .hint { color: #6c7086; font-size: 12px; padding: 4px; }
  main { flex: 1; overflow: auto; }
  .app-frame { border: 0; width: 100%; height: 100%; display: block; }
  .app-frame.in-subtab { height: calc(100% - 44px); }   /* under the Data sub-tab row */
  .app-frame.hidden-frame { display: none; }             /* kept loaded while an engine sub-tab is on screen */
  .subs-sep { width: 1px; background: #ccc; margin: 2px 6px; }
  .data-subs button.panel { font-style: normal; }
  .err { color: #f38ba8; padding: 16px; }
  .data-subs { display: flex; gap: 4px; padding: 10px 16px 0; }
  .data-subs button { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 4px 12px; cursor: pointer; font-size: 13px; }
  .data-subs button.on { background: #e8f0fe; border-color: #1a73e8; color: #1a73e8; font-weight: 600; }
  .no-dash { padding: 32px; color: #a6adc8; line-height: 1.6; }
  .no-dash strong { color: #cdd6f4; }
  .no-dash .link, .pending-kind .link { background: none; border: 0; color: #1a73e8; cursor: pointer; padding: 0; font: inherit; text-decoration: underline; }
  .no-dash .link { color: #89b4fa; }
  .pending-kind { padding: 24px 32px; color: #444; line-height: 1.6; max-width: 760px; }
  .pending-kind h2 { font-size: 18px; margin: 0 0 8px; text-transform: capitalize; }
</style>
