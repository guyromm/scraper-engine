# Feasibility: the extension distributing & updating *itself* over P2P

Scope of this report (two related questions the user asked):
1. **Self-distribution** — can the extension produce a source bundle / installable
   zip of *itself*, so any existing user can spread it to a new user?
2. **P2P engine self-update** (task #40) — can a peer receive a newer version of the
   *extension's own code* over P2P and apply it (not just scraper apps)?

Short answer: **(1) is straightforwardly feasible and small.** **(2) is partially
feasible but fundamentally gated by MV3 — the engine can be *delivered* peer-to-peer,
but it cannot *self-apply*; a manual "load unpacked" / Web-Store step is unavoidable.**

---

## The governing constraint: MV3 CSP + no remote code

`manifest.json` (extension) declares:

```
"content_security_policy": { "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" }
```

`script-src 'self'` means **privileged extension contexts** (background service worker,
offscreen doc, dashboard, popup) may only execute JavaScript that ships **inside the
loaded package**. They cannot `eval`, `new Function`, or load `<script src=remote>`.
`'wasm-unsafe-eval'` permits the WASM (SQLite) — that's the only exception.

This is **why scraper apps work but the engine is different**:
- A scraper's collector runs as a `chrome.userScripts` registration in the
  **USER_SCRIPT world** — a separate, page-side execution context that MV3 *does* allow
  to run dynamically-supplied code (gated behind the "Allow User Scripts" toggle). That
  is the entire reason the app-distribution design (#27–#35) is possible: app code never
  runs in the privileged context.
- The **engine** (background/worker/dashboard) is privileged. Its JS is fixed at load
  time. There is **no MV3-sanctioned way to swap it at runtime** from fetched/P2P bytes.
  `chrome.runtime.reload()` only re-runs the *already-installed* package.

Consequence: an engine update can be **distributed** (the bytes can travel peer→peer),
but **applying** it requires reinstalling the package — which only happens via
(a) the Chrome Web Store auto-update channel, (b) an `update_url` in the manifest, or
(c) the user manually re-loading an unpacked/zipped build. None of those are something
the running extension can do to itself silently.

---

## Question 1 — self-distribution (produce an installable bundle of itself)

**Feasibility: HIGH. This is mostly already true.**

- The build output `dist/` (6.7 MB) is a **complete loadable-unpacked extension**:
  `dist/manifest.json` + all bundled JS/WASM/HTML, no `src/` or `node_modules` needed at
  runtime. `ext-pg.zip` in the repo root is exactly this — a 9.6 MB zip of a built dist.
- So "an installable zip of itself" already exists as a build artifact. The only new
  capability needed is letting the **running extension** hand that bundle to a peer /
  to the user for download.

**What the running extension can access about itself:**
- Every file in its own package is readable at runtime via
  `fetch(chrome.runtime.getURL('<path>'))` — the background SW already does this to read
  the collector code. So the extension *can* read its own bundled `dist/` files.
- It can enumerate them: the file list is fixed at build, or discoverable by fetching a
  generated manifest of paths (cheapest: emit a `dist/files.json` at build time listing
  every asset, so the runtime doesn't have to guess).
- It can then assemble those bytes into a zip **in-page** (JSZip-style, or the same
  `CompressionStream` machinery already used for gzip dump/restore) and either:
  - offer it as a download (`chrome.downloads` or an `<a download>` blob URL), or
  - ship it over the existing P2P transport (it's just bytes — WebTorrent for the bulk
    zip, mirroring data-seed transfer, or chunked Trystero).

**Architecture changes required (small):**
1. **Build step**: emit `dist/files.json` (manifest of packaged asset paths) so the
   runtime can enumerate itself. ~10 lines in `vite.config.js` (the `buildStampPlugin`
   already writes `build-stamp.txt` — same hook).
2. **A "package self" routine** (background or offscreen): fetch each listed file →
   zip → blob. Reuses `CompressionStream`. ~100 lines.
3. **A delivery surface**: a dashboard button "Download installable zip" (trivial), and
   optionally a P2P "offer my build" advertisement + transfer (reuses the seed/bundle
   transport — moderate).
4. **The recipient still installs manually** — chrome://extensions → Load unpacked, or
   (if zipped as `.crx` + signed) drag-to-install with warnings. **There is no
   silent-install path for an unpacked/side-loaded extension.** This is a hard browser
   rule, not a design gap.

**The source-code variant**: the extension could also distribute its **source repo**
rather than the built dist — and we already have the machinery for that: the engine's
own source is a git tree; we could store it as a scraper-git-style repo in the DB and
ship it with the same bundle/exportBundle path. But source needs a build step
(`npm install && ./build.sh`) before it's loadable, so for "spread to a new user" the
**built dist zip is the practical artifact**; the source repo is for developers/forkers.

**CLI dev machinery (`tmux.sh`, `chrome.sh`, `tools/`) — the "plus, not a must":**
Feasible and cheap to include, with a caveat. These are **outside** `dist/` (they live in
the repo root / `tools/`), so they are NOT in the extension package and NOT readable via
`chrome.runtime.getURL`. To bundle them we'd either (a) copy them into `dist/_dev/` at
build time so the runtime can read+zip them like any asset, or (b) ship the whole git
**source repo** (which already contains them) as above. Both are straightforward. The
caveat: these are host-side Linux scripts (paths like `/home/yad2`, tmux, CfT launch) —
useful only to someone setting up a dev/collection rig, and they'd need
path/profile adjustment. So: include them as an optional `_dev/` payload in the zip,
clearly marked, but they don't make the recipient's extension self-sufficient — they're
a convenience for someone who wants to run the full collection harness.

---

## Question 2 — P2P-update the engine itself (task #40)

**Feasibility: distribute YES, auto-apply NO (MV3 hard limit).**

| Step | Possible in-extension? | How |
|---|---|---|
| Advertise "I have engine v2.1" | ✅ | catalog field, like scraper advertise (#30) |
| Transfer the new engine bundle/source p2p | ✅ | reuse bundle/seed transport |
| Verify integrity (hash/sig) | ✅ | SHA over the zip; ideally a signature (see security) |
| **Apply it (run the new privileged code)** | ❌ | **CSP forbids; needs reinstall** |
| Prompt user to install the received build | ✅ | save zip + instruct "Load unpacked" |
| Silent self-update | ❌ | only Web Store / update_url, not P2P |

So a realistic "P2P engine update" flow is **consent + manual apply**:
1. Peer A (newer engine) advertises its engine version + build hash.
2. Peer B auto-downloads the engine bundle (disabled/staged, never executed), exactly
   like the disabled-by-default scraper import.
3. B's dashboard shows "An engine update v2.1 is available from peer X (hash …)". B's
   user reviews, downloads the zip, and **manually reloads** the unpacked extension.
   (Or, if we publish to the Web Store with an `update_url`, P2P is moot — Chrome
   auto-updates. P2P only matters for the off-store / self-hosted distribution model.)

**This is the honest ceiling**: P2P can make a new engine *travel* and *be offered*, but
the last inch (executing new privileged code) is a manual install the browser mandates.

### Why this is acceptable / where it differs from apps
Scraper apps are sandboxed USER_SCRIPT code with narrow reach (a content script on
matched pages). The **engine** has `debugger`, `<all_urls>`, `tabs`, full DB access —
running a peer-supplied engine is running arbitrary privileged code from an untrusted
source. The manual-install gate is therefore also a **safety feature**, not just a
limitation: it forces the user through Chrome's own "you are installing an unpacked
extension" friction. Any P2P engine-update design **must** add: build-hash pinning, ideally
code signing + a trust list of peer identities, and a visible diff/changelog before the
user installs. The blast radius of a malicious engine update is total (it's the browser's
most-privileged surface), versus a malicious app (sandboxed, consent-gated, disabled by
default).

---

## Recommended architecture (incremental, lowest-risk first)

1. **Self-package (Q1)** — build emits `dist/files.json`; add a "Download installable
   zip" dashboard action that fetches+zips the package. Immediately useful, no new trust
   surface (the user downloads their own extension's bytes). *Small.*
2. **Optional `_dev/` payload** — build copies `tmux.sh`/`chrome.sh`/`tools/` into
   `dist/_dev/` so they ride along in the zip, clearly marked host-side dev tooling. *Small.*
3. **P2P offer of the self-package** — advertise build hash + transfer the zip over the
   existing P2P transport; recipient saves it and is told to Load-unpacked. *Moderate.*
4. **Engine-update consent flow (Q2/#40)** — staged download + dashboard "update
   available" + hash pin + manual reinstall. **No auto-apply.** Add signing/trust before
   this is safe to enable by default. *Moderate + security work.*

Nothing here requires abandoning MV3 or fighting the platform — the only thing that is
*not* possible (silent privileged self-update) is correctly out of scope; everything
else reuses transport and packaging machinery the extension already has.
