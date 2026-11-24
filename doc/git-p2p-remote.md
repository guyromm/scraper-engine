# Standard `git` CLI ↔ P2P / DB remotes (research + implementation)

**Goal:** `git push p2p`, `git pull p2p`, `git clone p2p://<peer>/<scraper>` — treat the
extension's DB repos and peers' repos as ordinary git remotes, without `./app`.

**Verdict: feasible and implemented** via a git **remote helper** (`git-remote-p2p`).

## How git remote helpers work

When git encounters a remote URL with transport `X` (e.g. `p2p://…`), and `git` has no
built-in handler, it execs **`git-remote-X`** from `$PATH`, passing `<remote-name> <url>`,
and speaks a small line protocol on stdin/stdout:

```
→ capabilities          ← we print supported commands (one per line), blank line
→ list [for-push]       ← we print "<sha> <refname>" per ref, blank line
→ fetch <sha> <ref>     ← we make the objects for <sha> available locally, blank line
→ push <src>:<dst>      ← we store the pushed ref/objects, print "ok <dst>", blank line
```

There are two capability styles:
- **`import`/`export`** — git drives `git fast-import`/`fast-export` streams; the helper
  translates the stream ↔ the remote. Powerful but we'd parse fast-import.
- **`fetch`/`push`** — the helper moves git objects itself and just reports refs. This
  matches **exactly** what `./app` already does (enumerate `rev-list`, copy loose
  objects, set refs), so we reuse that logic. **We use this style.**

## The transport bridge

The P2P engine + the DB live **inside the browser extension**; the helper is a host CLI
process. So the helper reaches the extension over the **same CDP `db:query` channel**
`./app`/`db.mjs` already use (`tools/db.mjs` auto-discovers the CfT debug port). Object
bytes cross hex-encoded (`x'…'` write, `hex()` read) — identical to `./app`.

Remote addressing (`url` in `.git/config`):
- `p2p://local/<slug>`     → this extension's own DB repo (what `./app` targets today).
- `p2p://<peerName>/<slug>` → a connected peer's repo. `<peerName>` resolves via the
  p2p layer (display name / `p2p_peer_names` / catalog) to a peerId; fetch pulls the
  peer's bundle (reqbundle), push offers ours (the peer imports DISABLED — consent model).

So in a working scraper repo:
```
git remote add ext   p2p://local/yad2          # the extension's own copy
git remote add peer  p2p://warm-hare/yad2       # a peer's copy
git fetch peer        # pull their objects+refs into FETCH_HEAD
git merge peer/master
git push ext          # write back into the extension DB (== ./app push)
git clone p2p://warm-hare/yad2 yad2             # clone a peer's repo fresh
```

## Implementation (this repo)

`tools/git-remote-p2p.mjs` — the helper. Capabilities: `fetch`, `push`, plus `list`.
- **list**: read refs from the target (DB via db.mjs, or peer via a p2p fetch of the
  graph/bundle) → print `<sha> <ref>`.
- **fetch**: pull the target's objects into the LOCAL working repo's `.git/objects`
  (write loose files verbatim — they're already on-disk zlib form), report done.
- **push**: read the local repo's objects reachable from the pushed ref, write them into
  the target store (DB: insert into scraper_git_object; peer: send a bundle), update the
  target ref. For peer push, the receiving peer imports DISABLED (consent).

Install: symlink/copy onto `$PATH` as `git-remote-p2p` (e.g. `ln -s
$PWD/tools/git-remote-p2p.mjs ~/.local/bin/git-remote-p2p`). Then `p2p://` URLs work
with stock git. (For the `local` target this fully supersedes `./app push/checkout`.)

### Scope notes
- `local` target (extension's own DB) is implemented first and standalone-testable
  (no peer needed) — it's `./app` re-expressed as a git remote.
- `peer` target rides the existing reqbundle/sendbundle + reqgraph transport; push to a
  peer is consent-gated (peer imports disabled), matching the app-distribution model.
- This is git plumbing only — no merge logic here; `git merge`/`git pull` use git's own
  merge once `fetch` has the objects. (The in-extension merge engine, #37, is the
  *engine-side* equivalent for users who don't have the CLI.)
