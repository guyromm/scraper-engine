# Feasibility: seed the ENGINE DEV ENV as a git package over P2P

**Question:** can we seed the whole extension *dev environment* — the `ext-pg` source
repo WITH `.git` history + `tools/` + `tmux.sh` (minus the apps) — as a git package, so a
remote peer can save/clone/instantiate a full dev env from an installed extension?

**Verdict: YES, and it's small + reuses everything we built.** The dev-env repo is the
already-existing scraper-git machinery pointed at a *second* repo (the engine itself).
The only real gaps are (a) a build step the recipient must run, and (b) a couple of files
that live outside this repo. No MV3 wall here — this is git transfer, not code execution.

## The numbers (why it's cheap)

- `ext-pg/.git` = **14 MB**; `git archive HEAD` = **1.4 MB**; **1556 objects, 72 commits**.
- The 11 GB working tree is `.cft-profile` (the runtime OPFS DB) — **gitignored, NOT part
  of the dev env**. So is `node_modules` (338M), `dist` (6.8M), `apps/` (nested repo),
  `ext-pg.zip`. A dev-env package is ~1.5 MB of source + 14 MB of history — trivial to
  move over the existing P2P bundle transport.

## What's IN the dev-env git package (tracked in this repo)

- All `src/` (engine source — background, worker, offscreen, dashboard, db, shared).
- All `sql/` (engine schema/config).
- **`tools/`** (app.mjs, db.mjs, git-remote-p2p.mjs, ext-health.sh, fix-devmode.sh, …) ✓
- **`tmux.sh`** ✓ (tracked here), `vite.config.js`, `package.json`, `build.sh`, `CLAUDE.md`.
- Full `.git` history (72 commits) — clone gives genealogy/branching like any repo.

## What's NOT in it (correctly excluded / gaps)

- **apps/** — gitignored + a nested git repo (own `.git`). Excluded as requested
  ("minus the apps"). Apps travel separately as their own git-seeds (the work we built).
- **`.cft-profile`, `node_modules`, `dist`** — gitignored. Recipient must
  `npm install && ./build.sh` to get a runnable extension. (Dev env ≠ ready-to-run; it's
  source you build, vs. the self-package zip which is the prebuilt runtime.)
- **GAP: `chrome.sh` lives only in the PARENT repo** (`yad2-intercept/`), not in `ext-pg`,
  and the parent's `tmux.sh` DIFFERS from this one. So a clone of *ext-pg alone* gets this
  repo's `tmux.sh` + `tools/` but is missing `chrome.sh` (the CfT launcher tmux.sh calls).
  Options: (1) vendor a copy of `chrome.sh` into `ext-pg/` and track it; (2) document that
  the dev env needs the parent harness too; (3) seed the parent repo instead/as well.
  Recommend (1) — make ext-pg self-contained for dev.

## How to seed + clone + instantiate it (reuses what exists)

1. **Push the engine source repo into the DB git store** as a second repo — exactly like
   `./app yad2 push`, but for the `ext-pg` repo under a slug like `engine`:
   `git push p2p://local/engine` (the git-remote-p2p helper already does local push), OR
   an `./app engine push` from this dir. Objects land in `scraper_git_object` under
   scraper_id `engine`.
2. **Advertise it** in the P2P catalog (the catalog already lists scraper repos w/ head +
   objectCount — `engine` shows up alongside `yad2`).
3. **A peer clones it** via the machinery we built: `git clone p2p://<peer>/engine` (once
   the peer-pull lands it as a tracking branch) OR the Apps-screen Clone/Pull, OR
   exportBundle→importBundle. They get full source + `.git` history + tools + tmux.sh.
4. **Instantiate the dev env**: the peer checks the repo out to a working dir
   (`./app engine checkout <dir>` / `git clone`), then `npm install && ./build.sh` → a
   loadable unpacked extension + the full CLI harness. This is a real dev env, not a
   consumer install — they can edit, rebuild, branch, and re-seed.

## Distinctions worth keeping straight

- **Consumer zip** (self-package, built): runnable extension, no source/history. For users.
- **Dev-env git package** (this): source + `.git` + tools, ~15 MB, must be built. For
  forkers/collaborators. Carries genealogy so a peer's engine fork relates to ours.
- **Engine *update* (apply)**: still bounded by MV3 — a peer can clone the dev env and
  BUILD a new extension, but installing it is the manual Load-unpacked step
  (doc/p2p-engine-update.md). Seeding the dev env doesn't change that; it just makes the
  *source* propagate P2P so a peer can build it themselves.

## Security note

The dev-env package is **source code**, not privileged running code — cloning it is as
safe as cloning any git repo (you inspect before building). The dangerous step is
running/installing what you build from it, which is the same manual-install gate as any
unpacked extension. So seeding the dev env is LOW risk; the trust decision is at build/
install time, made by the recipient, with the source visible.

## Recommended minimal build (if we proceed)

1. Vendor `chrome.sh` into `ext-pg/` (close the parent-repo gap) so the dev env is
   self-contained.
2. `./app engine push` (or `git push p2p://local/engine`) to put the engine repo in the
   DB store under slug `engine`; add a `scraper`-registry-style row (or a lightweight
   `engine` entry) so it's advertised.
3. Surface `engine` in the Apps screen Remote/Local list so Clone/Pull/genealogy work on
   it exactly like a scraper app.
4. Document the recipient flow: clone → npm install → ./build.sh → load unpacked.

Nothing here needs new transport or fights MV3 — it's the scraper-git system applied to
one more repo (the engine), plus closing the chrome.sh gap and a build-step doc.
