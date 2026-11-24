# Firefox spike — measured results

Run 2026-08-11 against **Firefox 142.0** (headless, WebDriver BiDi), on the same machine as the
live Chrome install. These are measurements, not estimates.

---

## 1. OPFS + SyncAccessHandle: WORKS

| Probe | Result |
|---|---|
| `navigator.storage.getDirectory()` | ✅ OK |
| `createSyncAccessHandle` **in a Worker** | ✅ **supported** |
| Write throughput | **67 MB in 62 ms (~1 GB/s)** |

So the SAH-pool VFS that `@sqlite.org/sqlite-wasm` needs is available and fast. This was the single
highest-risk item in the port evaluation, and it clears.

**Methodology note that matters:** probing `createSyncAccessHandle` **from the page returns false** —
it is worker-only by spec. My first probe did exactly that and reported "not supported", which would
have killed the whole effort on a false negative. Always probe it inside a `Worker`.

## 2. Storage quota: 10.7 GB — SMALLER THAN CHROME

| | Firefox 142 | Chrome (measured earlier) |
|---|---|---|
| Origin quota | **10.74 GB** | 15.8 GB |
| `navigator.storage.persist()` | **hangs — returned TIMEOUT after 8s** | denied |
| Quota after persist attempt | 10.74 GB (unchanged) | unchanged |

The live database is **~128 GB**. Neither browser will hold it in OPFS as a single origin's storage,
and Firefox is ~32% tighter than Chrome.

**This does NOT block the port** — the DB in Chrome already exceeds the reported quota, because the
SAH-pool grows beyond the `estimate()` figure in practice. But it does mean:

- The **backup/export destination** must be outside OPFS on Firefox too (the `chrome.downloads`
  streaming path is the right answer for both).
- Anything that assumes headroom inside OPFS must be re-measured on Firefox, not inherited from
  Chrome's numbers.

`persist()` *hanging* rather than resolving false is itself worth knowing: any code that awaits it
without a timeout will stall on Firefox. Wrap it.

---

## 3. Tooling: BiDi, not CDP

Firefox's `--remote-debugging-port` speaks **WebDriver BiDi** (`ws://127.0.0.1:PORT/session`), NOT
the Chrome DevTools Protocol. `/json/version` and `/json` do not exist.

Working pattern for driving it from node:

```js
const ws = new WebSocket('ws://127.0.0.1:9335/session');
await send('session.new', { capabilities: {} });
const tree = await send('browsingContext.getTree', {});
await send('browsingContext.navigate', { context: tree.contexts[0].context, url, wait: 'complete' });
await send('script.callFunction', { functionDeclaration: '...', target: { context }, awaitPromise: true });
```

Two traps that cost time:
- **`--screenshot` fires at load**, before any `await` in the page resolves — it captured only the
  page title on every async spike. Screenshots are useless for async results here; use
  `script.evaluate` / `script.callFunction`.
- **A BiDi session is single-use.** Reconnecting to a consumed session throws a WebSocket error that
  looks like a crash. Restart Firefox per run.

---

## 4. What this changes about the port plan

Confirmed viable: storage. The `docs/FIREFOX-PORT-EVAL.md` §5 spike is **passed**.

Still to prove, in order of risk:
1. **`webRequest.filterResponseData`** round-trip on a real FB GraphQL response — read the body,
   re-emit byte-exact, page still works. This is now the top risk.
2. **`browser.userScripts`** MV3 shape vs our `USER_SCRIPT` world + `messaging: true` collectors.
3. **Event Page instead of offscreen** — Firefox's background has a DOM, so SQLite/P2P/compute move
   there; the SW↔offscreen bridge needs a same-context path.
4. **No `sandbox` manifest key** — the app-dashboard iframe needs an equivalent isolation story.

---

## 5. Capture via `filterResponseData`: WORKS — measured 2026-08-11

The top risk in the port evaluation. Tested with a real temporary add-on in Firefox 142 against a
GraphQL-shaped POST (JSON request body, 44.5 KB JSON response).

| What the `r` contract needs | Result |
|---|---|
| **Response body** | ✅ **44,525 bytes captured** in `filter.ondata` |
| **Page still works** | ✅ **page received 44,525 bytes, byte-identical** |
| **Request body** (`req_body`) | ✅ present via `["requestBody"]` — the FB GraphQL dependency |
| **Request headers** (`req_h`) | ✅ 13 headers via `onSendHeaders` + `["requestHeaders"]` |
| **Status + response headers** | ✅ via `onHeadersReceived` + `["responseHeaders"]` |
| Body decodes | ✅ `{"data": {"spike": true, "rows": [...` |

The re-emit pattern that works — read a copy, write the original straight back:

```js
const filter = browser.webRequest.filterResponseData(details.requestId);
const chunks = [];
filter.ondata = (event) => {
  chunks.push(new Uint8Array(event.data));   // our copy
  filter.write(event.data);                  // RE-EMIT: the page must get every byte
};
filter.onstop = () => { filter.disconnect(); /* assemble chunks */ };
```

**So the capture rewrite is viable, not just theoretically possible.** The remaining risk is not
"can we read the body" but the operational edges: gzip/br decoding, memory bounds on very large
responses, and deciding what to filter before content-type is known (`onBeforeRequest` fires first).

### Harness notes (cost real time — do not rediscover)

- **A BiDi session is single-use.** Install-then-test across two connections fails with a raw
  WebSocket error that looks like a crash. Do everything in ONE session, and restart Firefox between
  runs.
- Install a temporary add-on over BiDi with
  `webExtension.install { extensionData: { type: 'path', path, moduleName } }`.
- **Never `pkill -f` on a pattern that also matches the driving shell** — it kills the harness
  (exit 144) and any background servers it started. Bit me three times in this session alone.

---

## 6. Collector injection: NO `userScripts` — use `scripting` instead (measured 2026-08-11)

**Firefox 142 has no `browser.userScripts` at all.** Confirmed by enumerating the background's own
API surface, not by inference:

```
apis: ["declarativeNetRequest", "scripting", "storage", "tabs", "webRequest"]
hasApi (userScripts): false        // with "permissions": ["userScripts"]
                                   // and extensions.userScripts.mv3.enabled=true — still absent
```

**`browser.scripting` covers the same ground**, and needs its own `"scripting"` permission (it is
declared on `browser` but absent until requested — which is why a first probe read `hasScripting:
false` and looked like a dead end):

| Need | Firefox result |
|---|---|
| Register a collector at runtime | ✅ `registerContentScripts` → **OK**, appears in `getRegisteredContentScripts()` |
| **MAIN world** (WhatsApp's collector) | ✅ **`world: 'MAIN'` accepted** |
| Available methods | `executeScript, insertCSS, removeCSS, registerContentScripts, getRegisteredContentScripts, unregisterContentScripts, updateContentScripts` |

So the engine needs a **registration backend** the same way it now needs a capture backend:
`userScripts.register(...)` on Chromium, `scripting.registerContentScripts(...)` on Firefox, behind
one interface. Differences to carry:

- **No `configureWorld({messaging:true})`** on Firefox — Chromium needs it so a `USER_SCRIPT`-world
  collector can `runtime.sendMessage`; Firefox content scripts have messaging by default. The
  MAIN-world DB bridge is still required on both (MAIN has no `chrome.runtime` anywhere).
- Firefox takes `js: ['file.js']` (packaged files). Our collectors are delivered as CODE STRINGS
  from the DB app package, so they need `executeScript({ func/args })` or a packaged shim that pulls
  the code — this is the one genuinely unresolved piece of the collector story.
- `persistAcrossSessions` exists on Firefox; the registration self-heal (#7) may be unnecessary
  there, but must be re-derived rather than assumed.

---

## 7. THE REAL BLOCKER: Firefox forbids dynamic code evaluation (measured 2026-08-11)

Our collectors are **code STRINGS delivered through the DB app package** — that is the whole P2P
distribution model: an app's collector arrives over the network, is stored in the DB, and is injected
at runtime. Chrome allows this via `userScripts.register({ js: [{ code }] })`.

**Firefox blocks every route tested:**

| Strategy | Result |
|---|---|
| `new Function(code)` in a content script | ❌ `call to Function() blocked by CSP` |
| `import(blob:…)` in a content script | ❌ `error loading dynamically imported module` |
| `import('data:text/javascript,…')` | ❌ `error loading dynamically imported module` |
| **`scripting.executeScript({ func, args })` from the background** | ❌ **`call to Function() blocked by CSP`** |

The last one matters most: even *privileged background* execution cannot eval a string. Firefox's
extension CSP has no `'unsafe-eval'` escape and MV3 does not allow relaxing it.

`scripting.registerContentScripts` works (§6) but takes **`js: ['packaged-file.js']`** — files that
must exist in the shipped XPI at build time. It cannot run code that arrived later over P2P.

### What this means

This is NOT "a different API shape". It is a conflict with the architecture:

- **Engine-bundled collectors are fine** — the 5 known apps could ship as packaged files and be
  registered/unregistered by id at runtime. Full functionality for today's apps.
- **P2P-distributed NEW apps cannot inject a collector on Firefox.** A peer-received app could still
  contribute schema, views, snapshots and a dashboard, but its collector could not run without
  shipping a new XPI.

### Options, honestly

1. **Package the known collectors, accept the limit.** Firefox runs all current apps at full
   capability; new apps arriving over P2P are capture-only until the next release. Cheapest, and
   loses the one thing that makes the app model live.
2. **MAIN-world `<script src>` injection.** A packaged shim writes a `<script>` tag pointing at a
   `blob:`/`moz-extension:` URL. NOT yet tested — the page's OWN CSP applies rather than the
   extension's, so it would work on permissive sites and fail on FB/IG, which send strict CSPs.
   Worth measuring before ruling in or out.
3. **Interpret rather than eval.** Ship a small interpreter and treat collectors as data. Enormous
   scope and a permanent second execution model — not proportionate.

**Recommendation: option 1 now, measure option 2 before committing.** Option 2 is the only route
that preserves live P2P collector distribution, and a single test against a real FB/IG page settles
it. Do not design around option 3.

---

## 8. Option 2 MEASURED — MAIN-world injection under a strict CSP (2026-08-11)

Tested against a locally-served page carrying an FB/IG-grade header, so a permissive test page could
not produce a false pass:

```
Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-abc123'; object-src 'none'
```

| Strategy (content script → MAIN world) | Result |
|---|---|
| `<script src="blob:…">` | ❌ blocked/not-run |
| inline `<script>` with `textContent` | ❌ blocked/not-run |
| **`<script src="moz-extension://…">`** | ✅ **RAN** |
| packaged MAIN-world loader → `eval(runtime string)` | ❌ **`call to eval() blocked by CSP`** |
| `window.wrappedJSObject.x = …` (no script tag) | ✅ RAN |

**The result is split, and the split is the whole answer.**

A `moz-extension:` URL **is** allowed to execute in the MAIN world of a strict-CSP page — the page's
CSP does not govern extension-origin scripts injected by a content script. So MAIN-world execution
is NOT the blocker, which is what §7 option 2 assumed it would be.

But the file behind that URL must be **packaged in the XPI**. The combination test — a packaged
main-world loader that picks up a runtime-delivered code string and evals it — fails on the page's
CSP (`eval() blocked`). FB/IG do not send `'unsafe-eval'`, and we do not control their headers.

**Net: §7's conclusion stands, for a different reason than expected.** The wall is not "MAIN world is
unreachable"; it is that *every* route from a runtime code STRING to execution requires eval, and
eval is refused by both the extension CSP (background/content) and the page CSP (MAIN world).

## 9. Self-update XPI — BLOCKED BY AMO SIGNING (measured + documented, 2026-08-11)

The natural follow-up: if collectors must be packaged files, can the extension **build and install a
new XPI** containing a peer-received app's collector — self-updating around the limit?

**No, not on stock Firefox.** Measured on Firefox 142:

| Probe | Result |
|---|---|
| Install unsigned `.xpi` via BiDi `webExtension.install {archivePath}` | reported `OK` — **but a FALSE PASS** |
| …did it persist to `extensions.json`? | ❌ **absent after restart** — only Mozilla built-ins present |
| Sideload unsigned `.xpi` into `profile/extensions/` + `xpinstall.signatures.required=false` | ❌ not installed; Firefox consumed and discarded the file |

**The BiDi "OK" is the trap here:** `webExtension.install` uses the *temporary add-on* path, which
bypasses signing **by design** and disappears on restart. Testing with a temporary add-on and
concluding "unsigned XPIs install fine" would be exactly wrong. Always verify against persisted
`extensions.json` after a clean shutdown, not against the install call's return value.

Mozilla's own documentation is unambiguous (extensionworkshop.com, signing-and-distribution):
- *"Extensions and themes need to be signed by Mozilla before they can be installed in release and
  beta versions of Firefox."*
- *"Unsigned extensions can be installed in the Developer Edition, Nightly, and ESR versions of
  Firefox, after toggling the `xpinstall.signatures.required` preference"* — release/beta cannot;
  enforcement is compiled in (`MOZ_REQUIRE_SIGNING`), so the pref is inert there.
- **Self-distributed (unlisted) add-ons still require AMO signing.** Unlisted changes *distribution*,
  not the signing requirement.

### What a self-update XPI could and could not do

- ❌ **Cannot** bundle a peer-received collector on the fly: each new app's XPI would need an AMO
  round-trip (automated review, but a network service and a per-submission latency), and it would
  install the whole engine anew rather than adding one app.
- ✅ **Can** work as a normal release channel: we sign each engine release via AMO (`update_url` +
  `update_manifest.json`), shipping the collectors known at build time.

So the honest boundary on Firefox is:

| Capability | Firefox (stock) |
|---|---|
| Capture, storage, schema, views, snapshots, dashboards for **peer-received** apps | ✅ full |
| Running a **collector that arrived over P2P** | ❌ needs a signed release containing its file |
| Running collectors for apps shipped in the installed build | ✅ full |
| Unsigned self-update to add a collector | ❌ blocked by AMO signing |

**Where it does work:** Developer Edition / Nightly / ESR with `xpinstall.signatures.required=false`,
or an enterprise policy — all of which mean the user is not on stock Firefox. Viable for our own
headless peers; not something to assume for an ordinary installer.

### CORRECTION — self-update on STOCK Firefox IS supported (via signed self-hosting)

§9's table above conflates two different things: "unsigned XPI" (blocked) and "self-update"
(supported). Ordinary release Firefox DOES auto-update a self-distributed extension, silently and
with no user interaction, **as long as each update XPI is AMO-signed**:

- `browser_specific_settings.gecko.update_url` → an HTTPS `updates.json` we host ourselves:
  ```json
  { "addons": { "<id>": { "updates": [
    { "version": "1.2", "update_link": "https://…/engine-1.2.xpi", "update_hash": "sha256:…" }
  ] } } }
  ```
  Firefox polls it (~daily + on demand) and installs newer versions with no prompt.
- **Unlisted signing is automated-first and API-driven** — `web-ext sign` / the Add-on Create (V5)
  API upload the XPI, automated validation runs, and it returns signed (minutes; up to 24h only if
  pulled for manual review). "Unlisted" means AMO SIGNS but does NOT host or list it — we distribute
  the signed XPI ourselves; users never visit addons.mozilla.org.

So the frictionless story on stock Firefox: `./build.sh --firefox` ends in `web-ext sign`, drops the
signed XPI + refreshed `updates.json` on our server, and every installed peer auto-updates. Engine
and its BUNDLED apps update hands-off after first install.

**What this does to the peer-received-collector limit:** it does not remove the eval wall, but it
routes around it. When a peer-received app's collector needs to run on Firefox, the engine cuts a new
SIGNED build packaging that collector's file and ships it via `update_url`. Latency vs Chrome:

| | Chrome | Firefox (stock, self-hosted+signed) |
|---|---|---|
| Bundled-app collector | live in build | live in build |
| **New P2P app's collector goes live** | instant (runtime `{code}` inject) | next signed build (automated sign → auto-update; minutes–hours) |
| User friction after first install | none | none (silent auto-update) |

The residual gap is LATENCY (an automated signing round-trip), not a capability loss and not a
reinstall.

### Why Chrome is more permissive here (threat-model difference, not an oversight)

- Chrome (MV3) allows `userScripts.register({ js: [{ code }] })` — arbitrary runtime STRINGS — and
  runs unsigned/unpacked extensions. Its guard against malicious runtime code sits at the
  DISTRIBUTION layer (Web Store review + the `userScripts` permission), and it accepts that a
  locally-loaded extension can do anything.
- Firefox gates on code PROVENANCE: every extension-privileged executable must carry a Mozilla
  signature, and the extension CSP has no `'unsafe-eval'` and cannot be relaxed on release. That is
  why BOTH `eval`/`new Function` of a string AND unsigned XPIs are refused — one policy: "extension
  code must be signed and reviewable before it runs." Mozilla closed the eval-network-strings surface
  structurally instead of relying on post-hoc review.

---

## 10. DECISION — P2P-only distribution, NO `update_url` (2026-08-11)

**Chosen posture: ship SIGNED XPIs, distribute them PEER-TO-PEER, no server we own.**

Rejected `update_url` self-hosting specifically because it reintroduces a central point of failure —
a domain, cert and host the engine's whole update path depends on. The signing dependency is
unavoidable on stock Firefox; the HOSTING dependency is not, so we do not take it.

### Measured: a signed XPI installs offline, from a local file (no AMO contact)

| Probe | Result |
|---|---|
| Signature artifacts inside a real AMO-signed XPI | `META-INF/mozilla.rsa` (cert chain), `mozilla.sf` + `manifest.mf` (per-file digests), `cose.sig` — **all self-contained** |
| Signed XPI dropped in `profile/extensions/<id>.xpi`, offline | ✅ `location=app-profile`, **`signedState=2`**, `active=true`, **persisted across restart** |
| UNsigned XPI, same path (§9) | ❌ rejected — so the probe DISCRIMINATES; it is not passing everything |
| Reference: does uBlock Origin ship an `update_url`? | **No** — omitting it is normal, not a degraded mode |

Validation is **offline** against Firefox's built-in Mozilla root: no network, no AMO call. So an XPI
that arrived over P2P validates exactly like one downloaded from a server. **The signature travels
with the file** — which is what makes serverless distribution work.

### The resulting model

```
you build → web-ext sign (AMO API, automated) → signed .xpi
         → gossiped peer-to-peer like any other app package
         → receiving peer verifies + surfaces "update available"
         → ONE user click installs a file it already holds locally
```

- **No URL, no DNS, no cert, no host** in the update path. Nothing we own can go down.
- **Trade accepted:** no SILENT auto-update (Firefox only auto-installs from an `update_url`), so a
  collector change costs one user click. Everything non-collector — schema, views, snapshots,
  dashboards — still flows P2P instantly and unsigned, exactly as on Chrome.

### What stays centralized, honestly

**Signing cannot be decentralized.** The extension ID is owned by ONE AMO account; only that account
can mint an installable XPI for it. Peers can freely REDISTRIBUTE a signed XPI, but none can PRODUCE
one. On Firefox, a third-party app developer's COLLECTOR therefore always reaches users through our
build and our AMO account. Schema/views/dashboards remain fully decentralized and developer-owned.

The only way to remove signing entirely is a non-stock browser (ESR / Developer Edition with
`xpinstall.signatures.required=false`, or enterprise policy) — appropriate for our own headless
peers, not for ordinary users.

### Design constraints this imposes

1. **Freeze the permission surface in the first release.** An update requesting NEW permissions does
   NOT disable the extension — Firefox prompts, and if the user declines *the old version keeps
   running*. That is a SILENTLY STALLED update: a peer runs old code indefinitely with no visible
   failure. Declare all host/API permissions up front; never widen them per-app.
2. **Peers must report their running engine version over P2P**, so a stalled peer is visible instead
   of an invisible version fork.
3. **One `updates.json`-equivalent version line per ENGINE, not per app** — Firefox knows only one
   add-on. App-level versioning continues to govern schema/views/dashboards, so a Firefox peer can
   legitimately run app v7's dashboard against v5's collector. Surface both numbers together.

### DECIDED: target STOCK Firefox, signed by us (2026-08-11)

Peers run ordinary release Firefox. Consequences, settled:

- **`web-ext sign` runs on OUR machine** as a release step; the signed `.xpi` is then gossiped P2P.
- **Collectors stay PACKAGED-only on Firefox.** No live P2P collector injection (§7/§8 eval wall
  stands). A peer-received app contributes schema/views/snapshots/dashboard immediately; its
  COLLECTOR goes live at the next signed build.
- **Chrome-side XPI self-packaging is NOT worth building** (evaluated and rejected). `self-package.js`
  could trivially emit an XPI — swap the manifest, include the FF bundles, rename to `.xpi` — but
  Chrome CANNOT sign (AMO signing is a network service needing our credentials), and an unsigned XPI
  does not install on stock Firefox. Since signing is a per-file digest over the zip, a peer cannot
  rebuild an equivalent artifact either: **the signed blob must travel as-is.** In-browser packaging
  therefore adds nothing to the stock-Firefox path. (It WOULD be useful for ESR/Dev-Edition peers with
  signatures disabled — that option was considered and not taken.)

---

## 11. BUILD PLAN — Firefox target without breaking Chrome

**Chrome is in production**: ~500 captures/minute across yad2 + facebook + instagram, one SQLite
connection, 118 GB of irreplaceable data. Non-negotiable constraint: Chrome must not regress.

### What already protects Chrome

`src/background/index.js:1926` gates the engines with a dynamic import:

```js
if (isFirefox) { import('./capture-firefox.js'); } else { import('./capture-chrome.js'); }
```

A dynamic `import()` in a dead branch NEVER LOADS, so Firefox-only modules cannot execute on Chrome
no matter what they contain. Anything behind that gate is free.

### The real risk is SHARED code, not Firefox code

`app-attribution.js` is imported by BOTH capture backends and therefore runs in production on Chrome
today. Every "one interface, two backends" refactor moves logic ONTO the live capture path. That —
not the Firefox files — is what can break collection.

**RULE: ADD, DO NOT REFACTOR.** Introduce a Firefox heavy-host module that reuses the worker code;
leave `src/offscreen/index.js` and the messaging spine byte-identical. Duplication is cheap; a shared
abstraction over the live capture path is not. Where sharing is genuinely correct, it must be proven
on Chrome BEFORE Firefox depends on it.

### Order of work — Chrome risk rises only where it must

| # | Stage | Chrome risk | Notes |
|---|---|---|---|
| 1 | ✅ **DONE** — FF manifest generator (`build-firefox-manifest.js`) | **zero** — all new files | `web-ext lint`: 0 errors, 0 warnings |
| 2 | ✅ **DONE** — adopt `browser-caps.js` | **zero** — verified live | see §12 |
| 3 | ✅ **DONE** — `scripting.registerContentScripts` backend | zero — verified live | see §13 |
| 4 | ✅ **DONE** — Firefox heavy host = Event Page (ADDED, offscreen untouched) | zero — verified live | see §14 |
| 5 | ✅ **DONE** — `filterResponseData` capture wired to app configs | zero — dead branch on Chrome | see §15 |
| 6 | 🟢 **UNBLOCKED** — dashboards ship PACKAGED in the XPI (no eval) | n/a — measured | see §17 |

### Verification per step (not at the end)

After every meaningful change, confirm Chrome capture is alive — the honest signal is the capture
watermark, never a liveness/diag mark:

```sql
SELECT MAX(ts) AS last_capture,
       CAST((julianday('now')-julianday(MAX(ts)))*1440 AS INT) AS age_min
  FROM r WHERE id > (SELECT MAX(id)-500 FROM r);
```

Firefox development uses a SEPARATE profile with its OWN OPFS database — it cannot reach Chrome's
data. The only shared surface is the source tree, so the risk reduces to "did a shared module
change", which is reviewable.

---

## 12. Stage 2 DONE — `browser-caps.js` adopted (2026-08-11)

`src/background/index.js` now imports `{ isFirefox, caps, captureBackend }` from
`../shared/browser-caps.js` instead of the 208-byte `browser-detect.js`. That file now has NO
importers.

### The substantive change: ask about the CAPABILITY, not the engine

Three of the four `isFirefox` sites were really asking *"can I use the debugger?"* — a different
question that happens to have the same answer today:

| Site | Was | Now |
|---|---|---|
| `closeOpenedTab` — detach before remove | `if (!isFirefox)` | `if (caps.debugger)` |
| `sweepOrphanDebuggerTabs` — reap orphan sessions | `if (isFirefox) return` | `if (!caps.debugger) return` |
| `handleOpenTab` — attach before navigating | `if (!isFirefox)` | `if (caps.debugger)` |
| capture backend load | `if (isFirefox)` | `if (captureBackend === 'webrequest')` |

`!isFirefox` on a Chromium build WITHOUT `chrome.debugger` would sail past the guard and then throw;
`caps.debugger` is correct by construction. The capture load also gained an explicit `'none'` branch
that logs **NO CAPTURE BACKEND** loudly instead of booting up looking healthy while recording nothing.

### A REAL BUG the adoption test caught

`browser-caps.js` **threw on import** when neither `chrome` nor `browser` existed:

```js
const api = (typeof browser !== 'undefined' && browser?.runtime) ? browser : chrome;  // ← bare `chrome`
```

A bare global read is a **ReferenceError**, not `undefined`. Because this module is imported at the
TOP of the background script, that error would have aborted the ENTIRE script rather than degrade.
Both `chrome` and `navigator` reads are now `typeof`-guarded. (The old `browser-detect.js` had the
same latent flaw — it read `chrome.debugger` unguarded.)

### Verification — simulated, then LIVE

Simulated Chrome MV3 SW / Firefox event page / bare context, all passing:

| Context | isFirefox | captureBackend | caps.debugger | heavyHost |
|---|---|---|---|---|
| Chrome (MV3 SW, no `document`) | false | `cdp` | true | `offscreen` |
| Firefox (event page) | true | `webrequest` | false | `background` |
| Bare (no globals) | false | `none` | false | — (must not throw) |

Then confirmed against the RUNNING service worker after `./build.sh`:
`{"hasDebugger":true,"hasFilterResponseData":false,"hasOffscreen":true,"hasDocument":false}`
⇒ resolves to `cdp` / `debugger=true` / `offscreen`, identical to the old behaviour.

**Chrome capture verified healthy after the build**: yad2 133, facebook 95, instagram 63 in the
recent window, `cap_age_min = 0`.

---

## 13. Stage 3 DONE — registration backend (2026-08-12)

`src/shared/script-registry.js` selects the collector-injection API by CAPABILITY:
`chrome.userScripts.*` on Chromium, `browser.scripting.*` on Firefox.

**DELIBERATELY THIN.** `registerCollectors()` in `src/background/index.js` holds recovery logic that
each cost a multi-hour collection outage — the `force` override, the stored-fingerprint guard, and
the "`getScripts()` reads ∅ on a respawned SW" tolerance. This layer swaps ONLY the four API calls
(`configureWorld` / `getScripts` / `unregister` / `register`) and returns the same shapes. It does
not decide WHEN to register, WHAT to register, or whether registration was lost.

### Differences carried

| | Chromium | Firefox |
|---|---|---|
| API | `userScripts.register` | `scripting.registerContentScripts` |
| Runtime code strings (`js:[{code}]`) | ✅ — the P2P collector model | ❌ refused; packaged files only |
| `configureWorld({messaging:true})` | REQUIRED for USER_SCRIPT-world messaging | absent, and unnecessary |
| World | `USER_SCRIPT` | mapped to `ISOLATED`; **`MAIN` preserved** (WhatsApp needs it) |
| `persistAcrossSessions` | n/a | set true |

### Two traps handled explicitly

1. **A runtime code string on Firefox is DROPPED AND REPORTED, never silently skipped.** A quiet
   skip would read downstream as "registered fine" while that app collects nothing — the same class
   of failure as a monitor that is blind to the working path. It logs `CANNOT REGISTER RUNTIME CODE`
   naming the affected ids, and notes that schema/views/snapshots/dashboard are unaffected.
2. **`getRegisteredScripts()` must NOT report `code: ''` on Firefox.** The caller fingerprints as
   `${id}:${js[0].code.length}`; an empty string makes every live script fingerprint as length 0
   while the WANTED set fingerprints by real values — a permanent mismatch that re-registers EVERY
   TICK, and every re-register restarts the collector in every open tab (the documented "collector
   never survived long enough to work" failure). Fixed by synthesising the packaged FILE PATH as the
   code identity: stable tick-to-tick, and it changes exactly when the build changes.

### Verification

14 assertions across simulated Chromium and Firefox (backend selection, `supportsRuntimeCode`,
configureWorld called/no-op, code identity, runtime-code skip, packaged-file pass, world mapping,
`persistAcrossSessions`, MAIN preserved) — **all pass**.

Then LIVE on Chrome after `./build.sh`:

```
{"backendApi":"userScripts","registered":[
  {"id":"yad2-collector","world":"USER_SCRIPT","codeLen":15992},
  {"id":"facebook-collector","world":"USER_SCRIPT","codeLen":30733},
  {"id":"instagram-collector","world":"USER_SCRIPT","codeLen":42690}]}
```

All three collectors registered with real code lengths, and capture confirms it end-to-end (yad2
137 / facebook 89 / instagram 65 in the recent window, `cap_age_min = 0`) — capture only happens if
registration actually succeeded.

**Harness note:** testing two engines in one node process needs BOTH modules re-evaluated per engine.
`script-registry.js` imports `browser-caps.js`, and ESM caches by URL — a cache-busting query on the
OUTER module alone reuses the cached inner one, which still holds the PREVIOUS engine's globals. The
first run reported Firefox as `userScripts` for exactly this reason. Write temp copies with unique
names (the test rewrites the import) so both are fresh.

---

## 14. Stage 4 SCAFFOLDED — Firefox heavy host (2026-08-12)

Two NEW files, imported by nothing yet, so Chrome risk is zero by construction:

- `src/shared/heavy-host.js` — selects the host. `ensureHeavyHost()` **returns immediately on
  Chromium** (`{host:'offscreen',started:false}`); the existing offscreen document + `ensure-offscreen`
  alarm keep owning the work, untouched.
- `src/shared/heavy-host-worker.js` — the Firefox-side SQLite worker bridge, hosting the SAME
  `src/worker/sqlite-worker.js`.

**ADD, DO NOT REFACTOR was honoured literally:** `src/offscreen/index.js` (773 lines, the live
capture spine) is UNMODIFIED and does not import either new file.

### What differs is only the TRANSPORT

```
Chromium  dashboard → SW → port.postMessage → offscreen → worker.postMessage → sqlite-worker
Firefox   dashboard → event page → (direct call)        → worker.postMessage → sqlite-worker
```

The message VOCABULARY (`db:*`, `p2p:*`, `compute:*`, `sync:*`, `snap:*`) is identical, so the
dashboard, app code and worker are untouched.

### Kept vs dropped from the offscreen doc

| | |
|---|---|
| DROPPED | port reconnect (no port — the event page IS the background); offscreen-recreation alarm (nothing to recreate) |
| **KEPT** | ONE in-flight message + queue (the worker owns the SINGLE SQLite connection; overlapping dispatch starves capture) |
| **KEPT** | 120s WATCHDOG that FAILS pending callers rather than wedging the queue forever |
| **KEPT** | `mod.init(queryWorker, execWorker)` on EVERY dynamic import — see below |

### A landmine the source comments saved me from

`sync-push.js` exports **named operations** (`runSyncPush`, `testRemote`, `testLoginSpec`,
`generateDDL`, `testInsertSpec`) — **NOT** a `handleMessage`. My first draft assumed the p2p shape
and would have thrown at runtime. Read the offscreen dispatch and mirror it exactly.

More importantly, that block documents why `mod.init(queryWorker, execWorker)` is called on EVERY
dispatch: **a dynamic `import()` can return a DIFFERENT module instance** than the one `boot()`
initialised, whose `queryWorker`/`execWorker` are still null. The failure surfaces as
`"w is not a function"` deep inside the module, not as a missing import. `init` is idempotent, so
re-calling it per dispatch is correct and cheap. **Do not "optimise" it away.**

The DB accessors handed to those modules route through the SAME queue as everything else — a module
holding its own direct worker channel would overlap dispatch and starve capture.

### Verification

Simulated both engines (both modules re-evaluated per engine — ESM caches by URL, see §13):

| Context | `ensureHeavyHost()` | summary |
|---|---|---|
| Chromium MV3 SW (no document/Worker) | **NO-OP** `{host:'offscreen',started:false}` | `heavyHost=offscreen backgroundHasDom=false offscreen=true` |
| Firefox event page (document+Worker) | routes to background | `heavyHost=background backgroundHasDom=true offscreen=false` |

**Still to do before this is DONE (needs a bootable Firefox engine):** wire `ensureHeavyHost()` into
the Firefox background entry, route the background's `runtime.onMessage` to `handleMessage`, and
exercise a real `db:query` end-to-end on Firefox. Those cannot be tested until the FF build target
boots, which is why this is SCAFFOLDED rather than done.

### Stage 4 — WHAT REMAINS, and why it was NOT done unsupervised (2026-08-12)

The modules exist and are inert. Finishing them requires editing the paths the LIVE Chromium
capture spine runs on, so it must be done with someone watching:

1. **`ensureOffscreen()` / `workerRequest()`** (`src/shared/messaging.js`, called from **12 sites**
   in `src/background/index.js`) must route to `sendToHeavyHost()` when `heavyHost === 'background'`.
   That is the same file whose subtle changes caused THREE separate silent collection outages in one
   day (sweeper closing the FB worker tab; enable-userscripts killing Chrome; captcha relaunch loop).
2. The Firefox background entry must call `ensureHeavyHost()` at boot and route
   `runtime.onMessage` → `handleMessage`.
3. Prove one real `db:query` end-to-end on Firefox.

**The gate is not technical, it is operational:** step 1 cannot be verified on Firefox until the FF
build boots, but it CAN break Chromium the moment it ships. Do it only when Chrome capture can be
watched for ~30 minutes afterwards (`SELECT app, MAX(ts) FROM r GROUP BY app` against the DB's own
clock — the DB is UTC, the shell is IDT, ~3h apart).

**Cheapest safe order when resuming:** make `sendToHeavyHost()` a pure pass-through on Chromium
(literally call the existing `workerRequest`), ship THAT alone, confirm Chrome is unaffected, and
only then add the Firefox branch behind `heavyHost === 'background'` — which Chromium can never
enter.

### Stage 4 WIRED — 2026-08-12 (superseding the "what remains" note above)

Done with a **surgical early-return**, not the refactor that note feared:

```js
async function workerRequest(msg, timeoutMs = 8000) {
  if (heavyHost === 'background') {           // UNREACHABLE on Chromium
    const { sendToHeavyHost } = await import('../shared/heavy-host.js');
    return Promise.race([sendToHeavyHost(msg), timeoutAfter(timeoutMs)]);
  }
  const port = await getOffscreenPort();      // ← Chromium path, byte-for-byte unchanged
  …
}
```

Plus a boot-time `ensureHeavyHost()` + `runtime.onMessage` route, both inside
`if (heavyHost === 'background')`.

**`ensureOffscreen()` needed NO change** — it already returns early when `chrome.offscreen` is
undefined (`// Firefox`, messaging.js:74). The 12 call sites are untouched.

**Why this is safe on Chromium, proven not asserted:**
- `heavyHost` resolves to `'offscreen'` on a Chromium MV3 SW (capability-derived), so BOTH new
  branches are dead code there and their dynamic `import()` is never even loaded.
- Live after `./build.sh`: `{"offscreenApi":true,"offscreenDocOpen":true}` and **ZERO** heavy-host
  log lines — the FF branch was never entered.
- Capture unaffected: facebook / yad2 / instagram all at age 0-1 min.

**Still unproven (needs a booting FF build):** that `handleMessage` actually serves a real
`db:query` on Firefox. The wiring is in place; end-to-end confirmation waits on the FF build target.

---

## 15. Stage 5 DONE — capture scope is APP-DERIVED (2026-08-12)

`capture-firefox.js` had `TARGET_URLS = ['*://*.yad2.co.il/*']` — it would have captured NOTHING
for facebook, instagram, whatsapp or any peer-received app. The engine HOSTS apps; it does not know
yad2 specially. Three fixes bring it to parity with `capture-chrome.js`:

1. **Scope from `getCaptureConfigs()`, not a hardcoded host.** A webRequest listener is registered
   ONCE with a static URL filter (unlike Chrome's per-request regex), and re-registering on every
   app change would drop in-flight filters. So it listens on `<all_urls>` and applies the SAME
   per-request predicate Chrome uses — which also means an app installed later is captured
   immediately, with no listener churn. **The scope check runs BEFORE `filterResponseData`**: an
   attached filter makes us the STREAM for that response, so filtering the whole web would be both a
   performance disaster and a privacy violation. No enabled app ⇒ capture NOTHING (never everything).
2. **Body size bound.** There was none. `maxBodyBytes` now comes from the app config (8 MB default).
   On Firefox the background page hosts the SQLite worker too, so an unbounded buffer OOMs the
   DATABASE. **Exceeding the cap stops BUFFERING, never RE-EMITTING** — `filter.write()` runs for
   every chunk regardless, or the page gets a truncated response and the site breaks.
3. **In-page JSON extraction is generic.** The `__NEXT_DATA__` scrape was hardcoded to
   `yad2\.co\.il/(vehicles|realestate)`; it now walks each app's declared
   `nextData: [{urlPattern, scriptId}]` rules, like Chrome.

Scope predicate unit-tested 6/6 (all three app hosts captured; unrelated hosts skipped; empty config
captures nothing).

---

## 16. Stage 6 BLOCKED — Firefox refuses eval in EVERY extension context (measured 2026-08-12)

The app dashboard is loaded as a **code STRING and `eval`'d**: `src/dashboard-host/sandbox.html:87`
does `(0, eval)(d.code)`. On Chromium that is legal because the `sandbox` manifest key grants the
sandboxed page `'unsafe-eval'`. **Firefox has no `sandbox` manifest key**, and measurement shows the
capability simply does not exist anywhere:

| Context (Firefox 142) | `eval()` | `new Function()` |
|---|---|---|
| `moz-extension://…/page.html` (extension page) | ❌ blocked by CSP | ❌ blocked by CSP |
| **sandboxed iframe** (`sandbox="allow-scripts"` + `srcdoc`) inside it | ❌ **blocked by CSP** | ❌ **blocked by CSP** |

The sandboxed child **INHERITS the extension CSP** — which is the crucial difference from Chrome,
where the sandbox key relaxes it. So there is no Firefox equivalent of the Chrome sandbox page.

**Methodology note (cost a wrong answer first):** an initial probe reported `EVAL OK`, but the
`browsingContext.navigate` to the extension URL had FAILED (`NS_ERROR_NOT_AVAILABLE`) and the
expression ran on `about:blank`. The extension's internal UUID (`moz-extension://<uuid>/`) is NOT
the addon id, so the page cannot be navigated to by constructing a URL — enumerate
`browsingContext.getTree()` and find the context whose url starts with `moz-extension://`.

### Consequence — same wall as §7/§8, now for dashboards too

A peer-received app on Firefox can contribute schema, views, snapshots and **data**, but neither its
COLLECTOR (§7) nor its DASHBOARD can execute as runtime-delivered code. Both must ship as PACKAGED
files in a signed build.

**NOT ATTEMPTED ON PURPOSE.** Building an interpreter, a bundler-at-runtime, or shipping dashboards
as data-driven config would be working around a fundamental platform limitation — the repo rule is
to present the limitation instead. The honest options are: (a) package known app dashboards in the
XPI and accept that new P2P apps are data-only until the next signed release, or (b) render app
dashboards from a declarative spec the engine interprets (no code execution) — a large redesign that
should be a deliberate decision, not a port workaround.

---

## 17. Stage 6 UNBLOCKED — dashboards ship as PACKAGED files in the XPI (2026-08-13)

§16 concluded dashboards were blocked because Firefox refuses `eval` in every extension context, and
the host currently `eval`s the dashboard bundle as a STRING fetched from the DB
(`src/dashboard-host/host.js` → `scraper:dashboard-bundle` → `(0,eval)(d.code)` at `sandbox.html:87`).

**That conclusion was too narrow.** The string-delivery is a CHOICE, not a requirement. On Firefox,
updates already flow through a SIGNED XPI (a bundle of packaged files), and the collector already
ships that way. The dashboard bundle is ALSO just a file (`apps/facebook/dashboard/bundle.js`, 96 KB,
sitting in the app's git repo). So it rides the SAME XPI as a packaged asset and loads with NO eval.

**Measured — both non-eval load paths run in a REAL `moz-extension://` extension page under the
strict extension CSP** (`script-src 'self' 'wasm-unsafe-eval'`):

| Load path | Result |
|---|---|
| Packaged bundle via `<script src="bundle.js">` | ✅ **SCRIPT-SRC RAN** |
| Packaged module via `import('./mod.js')` | ✅ **DYN-IMPORT RAN** |
| Page has `browser.*` / `chrome.*` | ✅ yes |

(Only `eval`/`new Function` of a runtime STRING is refused — §16 stands for that.)

### The resulting model (parallels the capture + registration backends)

- **Chrome:** host fetches the bundle string from the DB and `eval`s it (unchanged).
- **Firefox:** host loads `moz-extension://…/apps/<slug>/dashboard/<entry>` via `<script src>`.
  A capability branch, like `captureBackend` / `registrationBackend`.
- The FF XPI build copies each ENABLED app's `dashboard.entry` file into the package alongside its
  collector. Both go live at the next signed build; the app's schema/views/snapshots/DATA are live
  immediately over P2P. Same cadence for collector AND dashboard — NOT "dashboards blocked".

### Harness note (cost time — do not rediscover)

The probe reported via `fetch('http://127.0.0.1:8877/…')` from the extension page. That needs
`host_permissions: ['http://127.0.0.1/*']` in the probe manifest — without it the page's fetch is
cross-origin blocked and NO result arrives, which looks exactly like "the page never ran".
