# Porting the extension to Firefox — full-capability port

Status: **EVALUATION ONLY.** Nothing built. Written 2026-08-09 against the current tree.
Revised after the requirement was set: **Firefox must capture and perform every function the Chrome
engine and apps do.** The reduced-capability "consumer" option is therefore out of scope.

**Verdict: technically achievable, ~6-10 weeks.** BOTH make-or-break spikes have now PASSED on
Firefox 142 — see `FIREFOX-SPIKE-RESULTS.md`:
  * **OPFS + SyncAccessHandle in a Worker: works**, ~1 GB/s (67 MB in 62 ms).
  * **`filterResponseData` capture: works** — 44,525-byte response body captured AND re-emitted
    byte-identical to the page, with request body and headers all available.
Storage quota is 10.7 GB on Firefox (vs 15.8 on Chrome) and `persist()` HANGS rather than resolving,
so backups must stream out of the browser on both — which the chrome.downloads path already does.
Nothing in the requirement is impossible on Firefox. But capture must be **rebuilt on a different
mechanism with a worse failure mode**, and the result is a permanent second implementation of the
most safety-critical file in the project. Read §2 and §6 before committing.

---

## 1. API inventory

Measured call sites in `src/`.

| API | Uses | Firefox |
|---|---:|---|
| `runtime.sendMessage` / `onMessage` / `connect` | 71 | ✅ |
| `tabs.*` | 39 | ✅ |
| `storage.local` / `.sync` | 22 | ✅ |
| `alarms.*` | 19 | ✅ |
| `runtime.getURL` / `reload` | 19 | ✅ |
| **`debugger.*`** | **14** | ❌ **does not exist** |
| **`userScripts.register`** | **8** | ⚠️ different shape |
| **`offscreen`** | **3** | ❌ **does not exist** (not needed — see §3) |

Manifest: MV3, `permissions: [debugger, webNavigation, storage, tabs, alarms, offscreen,
userScripts]`, `host_permissions: [<all_urls>]`, `background.service_worker`, plus a `sandbox`
section (Firefox has no `sandbox` manifest key — the app-dashboard iframe needs re-hosting; see §4).

---

## 2. Capture — the one hard problem

### The contract capture must satisfy

`INSERT INTO r (url, method, req_h, req_body, resp_h, s, v, page_url, tab_id, browser_ip, op, ts)`

So every capture needs: URL, method, **request headers**, **request body**, **response headers**,
status, **response body**, and the originating page URL.

Request bodies are not optional: **2,361 of the last 5,000 rows carry one**, and the Facebook app
depends on them entirely — `fb_api_req_friendly_name` and the GraphQL variables exist *only* in the
POST body, which is what `extractOpName()` reads to set `r.op`.

### Chrome today (one stream)

```
debugger.attach(tabId) → Network.enable
  Network.responseReceived  → url, method, headers, status, page_url, request.postData
  Network.loadingFinished   → then Network.getResponseBody → body
```

Passive observer. If our handler throws, we lose a capture; the page is unaffected.

### Firefox equivalent (three listeners, stitched)

| Field | Firefox source |
|---|---|
| url, method, tabId | `webRequest.onBeforeRequest` |
| **req_body** | `webRequest.onBeforeRequest` with `extraInfoSpec: ['requestBody']` |
| req_h | `webRequest.onSendHeaders` (`['requestHeaders']`) |
| resp_h, status | `webRequest.onHeadersReceived` (`['responseHeaders']`) |
| **response body** | `webRequest.filterResponseData(requestId)` — **Firefox-only** |
| page_url | `tabs.get(tabId).url` or the request's `documentUrl` |

All correlated by `requestId`. Every field is obtainable. **The requirement is satisfiable.**

### Why this is still the risk

`filterResponseData` is not an observer — **you become the stream**. The extension receives the raw
bytes and must re-emit every one of them; the page gets what you write.

| | Chrome CDP (today) | FF `filterResponseData` |
|---|---|---|
| Failure mode | miss a capture | **break the page** |
| Decide before request completes | no | **yes**, in `onBeforeRequest` |
| Encoding (gzip/br/chunked) | CDP decodes | **we decode** |
| Large responses | fetch on demand | **buffer in memory** |
| Cost when we don't want the body | zero | filter still attached |

That last row matters more than it looks. Capture today **skips bodies for CSS/JS/fonts/images**
and only fetches JSON/API/HTML. On Firefox the filter attaches in `onBeforeRequest` — *before* the
content type is known — so either we filter everything (buffering every asset through our code) or
we make an early guess from the URL and accept misses. Neither matches current behaviour exactly.

**The honest framing: this is not a port of capture. It is a second implementation.** Both must be
maintained forever, and a bug in the Firefox one corrupts pages rather than dropping rows.

**Estimate: 3-5 weeks** including encoding handling, memory bounds for large bodies, and the long
tail of "site X renders wrong only in Firefox".

---

## 3. Offscreen → background page (a simplification)

Chrome MV3 forbids DOM/WASM in the service worker, so SQLite-WASM (`@sqlite.org/sqlite-wasm`),
the P2P node and the compute sandbox live in an offscreen document.

Firefox MV3 uses an **Event Page**, which has a DOM — so all of that can live in the background
page directly. The offscreen document disappears.

Not free, though: the SW↔offscreen bridge (`getOffscreenPort`, the `_portMsgId` protocol, and the
**two independent allowlists** that cost me a debugging session on the logging work) exists only to
cross that boundary. A same-context path must be added alongside, and every message type has to be
re-checked. **3-5 days**, and it leaves the codebase simpler.

---

## 4. The rest

**userScripts (1-2 weeks).** Firefox has `browser.userScripts` but the MV3 shape differs —
`register` options, world semantics, `configureWorld`. Our collectors need `USER_SCRIPT` world +
`messaging: true`; WhatsApp additionally needs a MAIN-world collector with a nonce-gated DB bridge.
Every collector's injection path needs re-validation. The registration self-heal (#7) is
Chrome-SW-shaped and must be re-derived, not ported — on an Event Page the failure it guards
against may not exist, or may look different.

**Manifest `sandbox` (2-4 days).** Firefox does not support the `sandbox` manifest key. App
dashboards currently run in a sandboxed iframe with its own CSP — that is a **security boundary**
around peer-distributed app code, and the `ERR_BLOCKED_BY_RESPONSE` work depends on its semantics.
Firefox needs an equivalent isolation story (a `moz-extension:` iframe with an explicit CSP), and
it must be *verified* equivalent, not assumed.

**Service worker → Event Page (included above).** Much of the Chrome-specific scar tissue
(alarm heartbeats, registration self-heal, `getScripts()` reading empty on respawn) becomes
unnecessary. Do not delete it blindly — re-derive what the Event Page actually needs.

**Build/packaging (2-3 days).** A second vite target, Firefox manifest variant, `browser.*` vs
`chrome.*` (the `webextension-polyfill` shim covers most of it), AMO signing for distribution.

---

## 5. The spike that must happen first

**SQLite-WASM (`@sqlite.org/sqlite-wasm` 3.53) on the OPFS SyncAccessHandle pool, at our data
scale. One day, and it is the single highest-risk item in this document.**

**MEASURED 2026-08-09: the live DB is ONE 118 GB backing file** (`File System/001/t/00/00000001`;
122 GB total for the origin). The worker opens it with `storageBackend: 'opfs-sahpool'`.

Firefox supports OPFS and `createSyncAccessHandle`, but "supported" is not "supported for a single
118 GB file under a SAH-pool VFS with a live writer". Three distinct unknowns:

1. **Per-file size limits / quota behaviour.** Firefox's OPFS quota handling differs from Chrome's,
   and a 118 GB single file is far outside the size any browser vendor optimises for.
2. **SAH-pool semantics.** The pool VFS takes exclusive sync access handles. Firefox's locking
   implementation is not Chrome's, and this engine has ALREADY been bitten by handle conflicts on
   Chrome (a bare `npm run build` cost a 65-minute outage when handles were not released).
3. **Read/write throughput at scale.** Capture writes continuously while snapshot/dump jobs hold
   the same single connection. Chrome already stalls tens of seconds on this DB; Firefox being
   merely *slower* could push it past usable.

**If this fails, the port is dead and everything above is wasted.** Do it before anything else,
with a copy of a real DB — not an empty one, which proves nothing.

**If this fails, the port is dead and everything above is wasted.** Do it before anything else.

Second spike, half a day: **`filterResponseData` on a real FB GraphQL response** — confirm we can
read the body, re-emit it byte-exact, and that the page still works.

---

## 6. Plan and cost

| Phase | Work | Est. |
|---|---|---|
| 0 | **Spikes**: OPFS at scale, `filterResponseData` round-trip | **1.5 days** |
| 1 | Build target, manifest, `browser.*` shim | 2-3 days |
| 2 | Offscreen → background page | 3-5 days |
| 3 | **Capture rewrite** on webRequest + filterResponseData | **3-5 weeks** |
| 4 | userScripts + collector re-validation (all 5 apps) | 1-2 weeks |
| 5 | Sandbox/iframe isolation equivalent | 2-4 days |
| 6 | End-to-end validation per app; yield parity vs Chrome | 1-2 weeks |
| | **Total** | **~6-10 weeks** |

Phase 6 is not optional. The only proof the port works is **matching new-reactor yield against
Chrome on the same targets** — capture that silently drops a class of response would look perfectly
healthy by every other measure. That lesson is already written into this project's rules.

---

## 7. What I'd flag before starting

1. **Capture becomes two implementations, permanently.** Every future change gets done twice, and
   the Firefox one can break pages. That is the real cost, not the 6-10 weeks.
2. **Do the spikes first.** One day of OPFS testing can invalidate the entire plan.
3. **`filterResponseData` is Firefox-proprietary.** We would depend on a non-standard API that
   Chrome will never adopt and that Mozilla could revisit under MV3 pressure.
4. **Yield parity is the acceptance test**, not "it runs".
