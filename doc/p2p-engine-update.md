# Research: P2P-updating the extension ENGINE itself (task #40)

**Question:** can a peer receive a newer version of the *extension's own code* (the
privileged engine — background SW, offscreen, dashboard, worker) over P2P and apply it,
the way we already distribute & instantiate scraper *apps*?

**Verdict:** the bytes can travel and be *offered* peer-to-peer, but the engine **cannot
silently self-apply** — MV3 forbids running fetched privileged code, so the last inch is
always a **manual install** (Load unpacked / Web Store). This is a hard platform rule and
also a correct safety boundary. Below: why, what IS buildable, and the minimal arch.

## Why apps work but the engine can't hot-swap

| | Scraper app | Engine |
|---|---|---|
| Execution context | `chrome.userScripts`, USER_SCRIPT world | privileged extension pages |
| MV3 allows dynamic code? | **Yes** (gated by "Allow User Scripts") | **No** — CSP `script-src 'self'` |
| Reach | content script on matched pages | `debugger`, `<all_urls>`, tabs, DB |
| Update at runtime? | yes — re-register the userScript | **no** — needs reinstall |

The extension's CSP is `script-src 'self' 'wasm-unsafe-eval'`. Privileged contexts run
only JS shipped *in the loaded package*; no `eval`, no remote `<script>`. So:
- We CAN distribute a new engine build (it's just bytes — reuse the self-package zip and
  the P2P bundle transport).
- We CANNOT execute it in place. `chrome.runtime.reload()` only re-runs the
  *already-installed* package. Applying new engine code = reinstalling the package, which
  only happens via: **(a) Chrome Web Store auto-update**, **(b) a manifest `update_url`**
  (self-hosted CRX), or **(c) the user manually loading the new unpacked/zipped build**.
  None is something the running extension can trigger on itself silently.

## What we already have that this builds on

- **Self-package** (`doc/self-distribution-feasibility.md`, implemented): the extension
  zips its own `dist/` (`files.json` → JSZip → download). That IS the deliverable engine
  build, producible at runtime.
- **P2P bundle transport** (#30) + **catalog advertisement** (#30): can carry/announce
  arbitrary payloads between peers.
- **Git object store + git-remote-p2p** (#36–#41): the engine's *source* could itself be
  a versioned git repo (like an app), distributable the same way — but source needs a
  build step before it's loadable, so for *spreading* the built zip is the artifact;
  source is for forkers.

## Buildable P2P engine-update flow (consent + manual apply)

```
Peer A (engine v2.1)                    Peer B (engine v2.0)
  ├─ advertises {engineVersion, buildHash} in catalog
  │                                       ├─ sees "engine update available from A"
  ├─ on request, sends the self-package zip (or source repo bundle)
  │                                       ├─ stores it (NEVER executes), verifies hash
  │                                       ├─ dashboard: "Engine v2.1 from A (hash…) —
  │                                       │   [Download] then chrome://extensions → reload"
  │                                       └─ user downloads → Load unpacked → done
```

Every step except the final manual install is in reach with existing machinery. The
manual step is mandatory and intentional.

## Security — why the manual gate is right, not just a limitation

A scraper app is sandboxed, consent-gated, imported DISABLED, and runs as a content
script. The **engine** holds `debugger` + `<all_urls>` + full local DB — running a
peer-supplied engine is running arbitrary code at the browser's most privileged surface.
The blast radius of a malicious engine update is **total**. So any engine-update feature
MUST add, before it's safe to enable:
- **build-hash pinning** (the offered hash shown + verified against the downloaded zip),
- ideally **code signing + a trust list** of peer identities allowed to offer engine
  updates (not every peer),
- a visible **version/changelog/diff** the user reviews before installing,
- and it must NEVER reduce to one-click silent apply — the Chrome "install unpacked"
  friction is part of the protection.

## Recommendation

- **Do**: advertise engine build hash/version + offer the self-package zip over P2P with
  an explicit dashboard "update available → download → manually reload" flow. Low new
  surface (it's the self-package + an advertisement + a download prompt).
- **Don't (can't)**: auto-apply. If silent auto-update is ever wanted, the answer is
  publishing to the Web Store with an `update_url` — at which point Chrome handles
  updates and P2P engine-update is moot (P2P only matters for the off-store model).
- **Gate behind signing/trust before enabling by default.** Until then, treat a
  peer-offered engine like a peer-offered binary: download + inspect + install yourself.

**Status:** research complete. No auto-apply implementation (it cannot exist under MV3).
The distribute/offer half is a thin layer over the already-built self-package + P2P
transport; left unbuilt pending the security work (signing/trust) it requires.
