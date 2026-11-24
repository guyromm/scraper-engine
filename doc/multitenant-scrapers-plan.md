# Multi-tenant Scrapers — Implementation Plan (v2)

Status: DRAFT for review. Revised after validating the dynamic-collector mechanism
and incorporating scope decisions. No production code committed for the feature yet.

## 0. What changed since v1 (read first)

This revision folds in hard-won findings and user decisions:

- **VALIDATED: dynamic, DB-delivered collection code works.** A collector's JS,
  supplied as a *string* (as it would come from the DB), registered at runtime via
  `chrome.userScripts.register({ js:[{code}], world:'USER_SCRIPT' })`, runs in real
  yad2 pages, manipulates the DOM (feed-walking), and reaches the SQLite DB via
  `chrome.runtime.sendMessage`. Proven by a kill-test: unregister the userScript →
  reload page → collector footprint (`data-yad2cs`) disappears; re-register →
  returns. There is **no static `content_scripts` entry and no `eval`** — Chrome
  loads the code string; the extension never does.
- **DECISION: do NOT generalise the UI or collection-effort config.** The dashboard
  categories/filters/charts and the `collection_effort` model stay **yad2-specific**,
  living inside the yad2 scraper's box. We are NOT building a generic config-driven
  UI/effort layer extension-wide. Each scraper brings its own UI + collection logic.
- **CONFIRMED: capture into `r` is the service worker's job, not the collector's.**
  The SW `chrome.debugger` capture module is generic + extension-wide; it writes
  responses to a scraper's raw table based on registered URL patterns. The
  collector (userScript) only *drives the page* so requests happen.
- **DECISION: `<all_urls>` host permissions + developer mode; not shipping via the
  Chrome Web Store.** This removes the host-breadth trust tension from v1 §8.1.
- **DECISION: install scrapers from three sources — GitHub repos, files, and peer
  seeds — and in every case install the scraper's GIT HISTORY (commit DAG), not just
  a snapshot,** so upgrades can compute lineage, newer-vs-older, common ancestor,
  DB-compatibility, and the migration path. This is now a first-class subsystem (§5).
- **KNOWN CONSTRAINT: the USER_SCRIPT world is heavily sandboxed.** A collector can
  use `chrome.runtime.sendMessage` (with `configureWorld({messaging:true})`) but
  NOT `chrome.storage`, `chrome.tabs`, etc. Everything else must round-trip through
  the SW. (Surfaced as a real bug: the yad2 collector currently stalls at its
  `chrome.storage`-based "is enabled?" check under the userScript world — must route
  via messaging. See §8.)
- **KNOWN CONSTRAINT: "Allow User Scripts" is a one-time MANUAL per-user toggle.**
  `chrome.userScripts` is `undefined` until the user flips it at
  chrome://extensions → details. No API can enable it (we automate it in dev via
  CDP only). The dashboard must detect + guide. Accepted cost.

---

## 1. Goal

Host **many isolated scrapers** in one extension. Each scraper targets its own
site(s), is isolated from the others (own raw table(s), own snapshot pipeline, own
query UI), and **ships its full definition in the DB**: table DDL, collection
(userScript) code, snapshot/extraction SQL, business logic, and its own UI config.
Scrapers are **versioned with their git history** so that, before installing or
upgrading (from GitHub / a file / a peer), the user sees how their version relates
to the offered one — newer/older, common ancestor, DB-compatibility, migration path.

yad2 becomes "scraper #1" — the first tenant, not a special case in the engine.

---

## 2. Current architecture (the substrate)

### 2.1 Favourable: already code-as-data
- Schema + extraction is **SQL loaded as data** (`migrations.js` imports
  `sql/schema/*.sql`; the snapshot pipeline is `INSERT … SELECT … FROM <view>`).
- `collection_effort` is already a runtime table.
- P2P already exchanges a catalog + transfers JSONL snapshot rows over WebTorrent.

### 2.2 yad2 coupling to parameterise per-scraper
- **manifest** (now): `host_permissions:["<all_urls>"]`, `permissions:[…,"userScripts"]`,
  **no `content_scripts`**, CSP `script-src 'self' 'wasm-unsafe-eval'`.
- **Capture** (`background/capture-chrome.js` `TARGET_PATTERN=/yad2\.co\.il/`) — the
  host filter for what gets written to `r`. Must become per-scraper pattern routing.
- **Collector** (`content/index.js`) — yad2 feed-walker; now registered dynamically
  as a userScript (validated). Stays yad2-specific; other scrapers bring their own.
- **`r`** — single global raw table. Becomes per-scraper (`<prefix>r`).
- **SNAPSHOT_MAP / SNAPSHOT_TABLES** (`snapshot.js`, `snapshot-transfer.js`) —
  hardcoded yad2 view→table list. Becomes per-scraper, read from the registry.
- **categories.js / dashboard** — yad2-specific descriptors. Stay yad2-specific,
  but selected by the active scraper (a switcher), and table names prefixed.

### 2.3 The mechanism, proven (the spine)
DB collector string → SW `chrome.userScripts.register(matches, {code})` → Chrome
injects into matching pages (USER_SCRIPT world) → collector drives the page →
SW debugger captures responses → writes to the scraper's `<prefix>r`. No eval.

---

## 3. What "scraper code in the DB" means (the split)

Two artifact kinds, different execution paths — both DB-resident and versioned:

1. **Declarative (SQL + JSON):** table/view/index DDL, snapshot map, extraction
   views, UI config, collection config. The engine *interprets* these as data —
   CSP-safe, already how schema/snapshot work today.
2. **Imperative (collector JS):** the page-driving script. Stored as a **string**,
   handed to `chrome.userScripts.register` (Chrome loads it; we never eval). Runs in
   the sandboxed USER_SCRIPT world; reaches the engine only via `sendMessage`.

Both are just bytes in the scraper's versioned package → both diffable, hashable,
and shareable.

---

## 4. Data model: the DB IS a git remote (per scraper) + per-tenant isolation

Mental model (user's framing): **a P2P-distributed GitHub.** Each scraper is a real
git repository whose canonical home is the extension's DB. Git is the "blockchain"
(content-addressed Merkle DAG → integrity, dedup, lineage, fork/ancestor answers for
free); P2P is the distributed transport (peers sync git objects between their DBs).
You can `checkout` a scraper to a folder for dev and `push` it back into the DB;
pushing back makes the new history shareable to peers.

### 4.1 Registry + git object store (engine-owned, NOT prefixed)

```
scraper(
  id            TEXT PRIMARY KEY,   -- install slug (the namespace), e.g. 'yad2'
  name TEXT, description TEXT, homepage TEXT,
  scraper_id    TEXT,               -- the repo's canonical scraperId (may repeat —
                                    --   two installs of the same scraper under
                                    --   different slugs; forks keep their own id)
  table_prefix  TEXT NOT NULL,      -- ALWAYS set, derived from the slug, e.g. 'yad2_'
  installed_sha TEXT,               -- the commit SHA we currently run (our HEAD)
  enabled       INTEGER NOT NULL DEFAULT 0,
  source_kind   TEXT, source_ref TEXT,   -- provenance: github|file|peer + url/name/peerid
  created_at TEXT, updated_at TEXT
)

-- THE GIT OBJECT STORE. The DB literally holds the repo's loose objects, so any git
-- tool (native git, isomorphic-git) can reconstruct a working .git from these rows.
-- Decision: loose objects (start simple; repos are small, not space-constrained;
-- packfile compaction can come later).
scraper_git_object(
  scraper_id    TEXT NOT NULL,
  sha           TEXT NOT NULL,      -- git object id (sha1/sha256) = content identity
  type          TEXT NOT NULL,      -- 'blob' | 'tree' | 'commit' | 'tag'
  content       BLOB NOT NULL,      -- the zlib-deflated git object (as on disk in .git)
  PRIMARY KEY (scraper_id, sha)
)

-- Refs: branches, tags, HEAD — the named pointers into the object DAG.
scraper_git_ref(
  scraper_id    TEXT NOT NULL,
  ref           TEXT NOT NULL,      -- 'refs/heads/main','refs/tags/v2.3.0','HEAD'
  sha           TEXT NOT NULL,
  PRIMARY KEY (scraper_id, ref)
)

-- DERIVED CACHE (not source of truth): a parsed commit DAG over the objects above,
-- for fast UI queries (lineage, semver, list versions) without walking blobs.
-- Rebuilt from scraper_git_object by isomorphic-git on import/push.
scraper_commit_index(
  scraper_id TEXT NOT NULL, sha TEXT NOT NULL,
  parents TEXT NOT NULL,            -- JSON array of parent SHAs
  semver TEXT, message TEXT, committed_at TEXT, tree_sha TEXT,
  PRIMARY KEY (scraper_id, sha)
)
```

There is **no separate `scraper_blob` / `scraper_migration` table** — the package
files (`manifest.json`, `collector.js`, `schema/*.sql`, `migrations/*.sql`) live
INSIDE the git repo as ordinary tracked files. To run a version, the engine checks
out the tree at `installed_sha` (in-browser, via isomorphic-git) and reads those
files. Migrations are the `migrations/` files at the relevant commits.

The repo is the single source of truth for a scraper's *definition*; the registry
row + object store + ref table are how the DB hosts that repo.

### 4.2 The package = the repo's tree (a folder layout, not one blob)
A scraper repo is an ordinary git working tree:
```
manifest.json        # engine-facing metadata (below)
collector.js         # the userScript collection code (string the engine registers)
schema/*.sql         # SQLite-native DDL: tables, views, indexes. A literal {{p}}
                     #   placeholder is substituted with the install table_prefix.
config/*.sql         # init/boilerplate seed data for a fresh DB (the empty-DB
                     #   fixtures — like today's sql/config/ that config_dump emits:
                     #   collection_effort seed, _meta defaults, etc.). {{p}}-prefixed.
migrations/<from>__<to>.sql   # authored migration scripts between schema versions
ui/                  # yad2's categories/filters/charts descriptors (opaque to engine)
```
`manifest.json` is the engine's entry point:
```jsonc
{
  "scraperId": "yad2", "engineApi": 1,
  "match":   { "hosts": ["*://*.yad2.co.il/*"],
               "capture": [ { "urlRegex": "yad2\\.co\\.il/(vehicles|realestate|market)" } ] },
  "schema":  ["schema/r.sql","schema/views.sql", ...],   // DDL files, in apply order
  "config":  ["config/collection_effort.sql","config/_meta.sql"], // seed data, after schema
  "snapshotMap": [ { "view":"...", "table":"...", "conflict":"(token, seen_at)", "localOnly":true } ],
  "collector": { "file": "collector.js", "runAt": "document_idle" },
  "ui":      { "dir": "ui/" },          // opaque to engine
  "seeds":   [ /* default P2P-shared tables/flavors */ ]
}
```
The installer reads these files **from the checked-out tree at `installed_sha`** (via
isomorphic-git), substitutes `{{p}}` = `table_prefix`, and applies. `collection`/`ui`
stay **opaque to the engine** (no-generalise decision) — yad2's own UI consumes them.

### 4.3 Isolation
- **Slug-derived prefix, mandatory for every scraper** (yad2 → `yad2_`). The install
  slug is the namespace, so the SAME scraper repo can be installed twice under two
  slugs (e.g. `yad2`, `yad2_test`) into separate table sets, and a **fork** adapted to
  a different site is just another slug with its own prefix + its own repo lineage.
- **Prefix-namespaced objects** (`yad2_r`, `yad2_vehicles_cars_results_all`, …). No
  shared global `r`. Capture routes host→scraper→`<prefix>r`.
- **Snapshot/dump/P2P iterate installed scrapers** instead of a hardcoded map.
- **Collector registration per scraper**: on SW boot,
  `for (s of enabledScrapers) userScripts.register({ id:s.id, matches:s.match.hosts, js:[{code:s.collector.code}], world:'USER_SCRIPT' })`.
- **Dashboard**: a scraper switcher; the active scraper's `ui` descriptors drive the
  (yad2-style) views; table names prefixed; hash-state carries scraperId.

---

## 5. The git engine: checkout / commit / push / fetch (the new core)

A P2P-distributed GitHub. Decisions locked:
- **Storage:** loose git objects in the DB (`scraper_git_object` sha→zlib blob) +
  `scraper_git_ref`. The DB *is* the object store. (Start loose; packfile compaction
  is a later optional optimisation — repos are small, not space-constrained.)
- **Two git implementations, each where it's easiest:**
  - **Host CLI shells NATIVE `git`** for the developer loop (checkout to a folder,
    hack, commit, push back into the DB). Real git, real ergonomics.
  - **isomorphic-git (JS/WASM) INSIDE the extension** for everything the extension
    itself must do without a native dep: checkout-the-tree-to-run, version
    comparison (ancestor/merge-base/diff), apply-upgrade, and unpacking peer fetches.
- **P2P = cheap ref/DAG advertisement + opaque object bundle on demand.** Peers
  advertise refs (`ref→sha`) + the commit-DAG metadata in the catalog (kilobytes) so
  relationship analysis ("how does theirs relate to mine?") is precise BEFORE any
  download — same spirit as today's `.ids` pre-analysis. On "want", transfer an
  **opaque bundle** of the missing objects (a git packfile, or gzipped loose
  objects); the receiver unpacks + compares locally with isomorphic-git. We
  deliberately skip git's chatty have/want object negotiation — no economy at this
  scale.

### 5.1 The dev loop (native git ↔ DB)
A host tool (`./scraper`), talking to the live DB over the existing CDP/psql channel:
- `./scraper checkout <id> [dir]` — read the scraper's objects+refs from the DB,
  reconstruct a `.git` in `dir`, `git checkout`. Now it's a normal repo to hack on.
- `./scraper push <dir> <id>` — read the working repo's objects/refs and write any
  the DB lacks into `scraper_git_object`/`scraper_git_ref` (a real push: the DB is
  the remote `origin`). After push, the new commits are shareable to peers.
- Implementable simply: the DB-side of a git remote is "store these objects, move
  this ref" — a thin transport over native git's `git bundle` / `git fast-export`,
  or by reading/writing the loose object files directly.

### 5.2 In-extension git (isomorphic-git)
- **Run a version:** checkout the tree at `scraper.installed_sha` into OPFS (or read
  blobs directly by sha), read `manifest.json` + files, apply.
- **Compare versions:** standard DAG ops over the objects — `isAncestor`,
  `findMergeBase`, topo-order, tree/blob diff. This is what powers the upgrade UI.
- **Receive a peer/file/GitHub fetch:** write incoming objects into the store,
  update refs, rebuild `scraper_commit_index`.

### 5.3 Three install sources → all just "get objects + refs into the store"
Because identity is the git SHA, GitHub/file/peer are interchangeable and dedup
naturally (same content → same sha → no re-store).
- **GitHub:** fetch the repo's objects (GitHub API / a smart-HTTP-ish fetch, or
  download a tarball+history). Write objects+refs into the store. (Auth/rate-limits
  + history depth: §8. The repo layout IS the canonical authoring format — §4.2.)
- **File:** import a `git bundle` (git's native single-file repo export) or a
  `scraper_dump` JSON containing objects+refs. `./scraper export <id> <file>`
  produces it (round-trip tool, like `schema_dump`). Hand the file to anyone.
- **Peer:** the P2P catalog advertises the scraper's refs + commit-DAG (cheap). On
  "want", transfer the opaque object bundle; isomorphic-git unpacks it into the store.

### 5.4 Upgrade decision UX ("see before you install")
Given our `installed_sha` and an offered `sha` (now both in the object store, or the
offered DAG advertised pre-download), isomorphic-git computes:
1. **Relationship:** offered is a **descendant** (fast-forward upgrade) / **ancestor**
   (older → downgrade warning) / **divergent** (a FORK → show merge-base + both
   branches; no linear upgrade).
2. **Newer/older:** DAG topology first; semver (from tags/manifest) as label.
3. **Migration path:** collect the `migrations/<from>__<to>.sql` files along the path
   from our schema version to the offered one. Verdict = **clean** (unbroken chain —
   show each hop's SQL, diffable) / **rebuild** (drop+recreate snapshot tables; raw
   captures preserved, derived re-snapshotted; warn what's lost) / **manual /
   incompatible** (engineApi mismatch or a gap → block/override).
4. **Diffs:** real git diff of `schema/*` and `collector.js` between the two commits.
5. **Provenance:** source (github/file/peer), commit author, signature status (§7).

### 5.5 Applying
Transaction: run the migration chain; on failure ROLLBACK, keep `installed_sha`.
The single-file SQLite export (already built) is the pre-upgrade backup. On success:
flip `scraper.installed_sha`, re-checkout + re-apply the package objects, re-register
the collector userScript. The old commits stay in the object store (instant rollback
+ shareable history).

---

## 6. The collector under the userScript world (validated mechanism + its rules)

- **Register** per enabled scraper on SW boot (and on install/upgrade): a
  `userScripts` registration scoped to `match.hosts`, `world:'USER_SCRIPT'`, code =
  the package's collector string. `configureWorld({messaging:true})` once.
- **Messaging is the ONLY engine API the collector gets.** It must reach everything
  else (enabled-flag, open-tab, mark-effort) via `chrome.runtime.sendMessage` →
  routed in the SW by `chrome.runtime.onUserScriptMessage` (separate event from
  `onMessage`; both wired to the same handler — done in the validation).
- **Capture** is unchanged-in-spirit: the SW debugger writes matching responses to
  `<prefix>r`. Generalise `TARGET_PATTERN` into per-scraper capture rules + route to
  the right raw table.
- **Toggle gate:** detect `chrome.userScripts === undefined` in the dashboard →
  show a one-time "enable Allow User Scripts" guide.

---

## 7. Trust & security (scope-adjusted)

Given `<all_urls>`, developer-mode, no Web Store, and arbitrary peer collector JS,
this is a plugin-from-stranger trust model. Non-Web-Store lowers review pressure but
NOT user risk.

- **SQL name-scoping:** a scraper's DDL/SQL must only touch its own `<prefix>` —
  validate (parse + allowlist) so a malicious snapshot view can't read another
  scraper's tables or the registry.
- **Collector consent:** installing shows the exact `match.hosts` it will run on and
  that it executes arbitrary JS there. USER_SCRIPT-world + sendMessage-only limits
  blast radius to page content + the DB API, but that's still meaningful.
- **Signing (deferred — user decision):** v1 is "unsigned, show provenance + commit
  author, user-beware." Later (if at all): rather than a central key authority,
  explore a **web-of-trust** for author identities (peers vouch for authors; trust
  propagates), fitting the P2P/no-central-store model. Git commits can carry GPG
  signatures whenever we choose to verify them.
- **Resource safety:** per-scraper row/byte quotas + the bounded-operation discipline
  already learned (set-based INSERTs, watchdog) — validate a scraper's snapshot SQL
  by dry-running it in a temp DB on install (we lived through a 16 GB row-explosion).
- **Git/network fetch:** GitHub import runs in the SW/offscreen (has network); treat
  fetched content as untrusted input.

---

## 8. Hard constraints & risks (current, honest)

1. **USER_SCRIPT-world sandbox** (CONFIRMED bug): collectors get `sendMessage` only,
   no `chrome.storage`/`chrome.tabs`. The yad2 collector stalls at its
   `chrome.storage`-based enabled-check today. → Route all collector `chrome.*`
   needs through SW messaging. Mechanical but must be done for collection to flow.
2. **"Allow User Scripts" manual toggle** — one-time per user; unavoidable;
   dashboard must guide.
3. **Capture engine** (`chrome.debugger`) attaches per-tab + shows the debugging
   banner; must route host→scraper→`<prefix>r`. Banner UX scales with #sites.
4. **One SQLite DB / one OPFS pool shared by all scrapers** — atomic backup, but a
   runaway scraper hurts everyone (we have scars). Per-scraper quotas mandatory.
5. **Generalising snapshot/dump/P2P** touches `snapshot.js`, `snapshot-transfer.js`,
   `virtual-torrent.js`, `p2p-node.js` — hardcoded lists → per-scraper loops.
6. **GitHub import**: API rate limits + auth for private repos; fetching a full repo
   (objects+history). Repos are small so full-history is fine; large/old repos are
   the edge case (could shallow-fetch then deepen on demand).
7. **In-extension git engine weight**: isomorphic-git (WASM) must reconstruct/serve
   git objects from `scraper_git_object` rows (a custom backend over SQLite) for
   checkout/diff/unpack. Real work + a new dependency; validate it can read our
   loose-object rows and do `findMergeBase`/diff on a real repo early.
8. **Two-axis versioning** (engine `engineApi` vs scraper commit) — compat gate so an
   old engine won't run a too-new package.
9. **One-time yad2 data migration** to the prefixed layout (rename `r`→`yad2_r`,
   etc.) on a ~5 GB live DB — backup-first (tooling exists). Or grandfather yad2 at
   prefix='' (§10 Q1, decision pending).
10. **Object-store growth**: loose objects accumulate across commits; cheap at this
    scale, but add packfile compaction / GC of unreachable objects later if needed.

---

## 9. Phased implementation

Each phase ships independently, leaves the extension working.

**Phase A — Fix the collector under userScripts (unblocks everything).**
Route the yad2 collector's `chrome.storage`/other `chrome.*` calls through SW
messaging so it advances past the enabled-check and actually walks+captures under
the dynamic registration. Make `registerCollectors()` the real boot path (it
currently registers a single hardcoded collector). Acceptance: yad2 collects via the
dynamic userScript end-to-end (raw `r` grows), with NO static content_scripts.

**Phase 0 — De-yad2 the engine (no behaviour change).**
`scraper` + `scraper_git_object` + `scraper_git_ref` (+ derived `scraper_commit_index`)
tables. Author the yad2 scraper as a real repo (the §4.2 layout) capturing the current
schema/views/snapshotMap/capture-pattern/collector/ui; `./scraper push` it into the
DB; seed one `scraper` row pointing `installed_sha` at its HEAD. Move hardcoded
constants to read from the checked-out package. Acceptance: yad2 identical, but every
yad2-specific value flows from the DB-resident repo.

**Phase 1 — Isolation & namespacing.** `{{p}}`/`table_prefix` plumbing; capture
routes host→scraper→`<prefix>r`; snapshot/dump/P2P iterate installed scrapers. Decide
yad2 prefix (§10 Q1). Acceptance: a trivial second scraper installs into its own
namespace + snapshots independently.

**Phase 2 — Git engine: dev loop + in-extension git + install from FILE.**
`scraper_git_object`/`ref` store; `./scraper checkout`/`push`/`export` (native git);
isomorphic-git in the extension for checkout-to-run + version compare; install from a
`git bundle`/export file; the §5.4 upgrade-decision UI. File source first (no
network). Acceptance: checkout yad2 to a folder, edit, push back; export a file;
install v1 from a file, offer v2, UI shows relationship + migration verdict + diffs,
apply upgrades it; demo a rebuild path.

**Phase 3 — Install from GitHub.** Fetch a repo's objects+refs into the store; the
repo layout IS the package. Acceptance: install/upgrade a scraper from a GitHub URL.

**Phase 4 — Install from PEER (the distributed bit).** P2P catalog advertises each
scraper's refs + commit-DAG (cheap, pre-download relationship analysis); on "want",
transfer the opaque object bundle; isomorphic-git unpacks + the §5.4 review +
§7 consent. Acceptance: peer A pushes a scraper repo into its DB, peer B sees the
refs/DAG, reviews relationship+diff, pulls + installs, then collects + shares data.

**Phase 5 — Multi-tenant dashboard.** Scraper switcher; active scraper's `ui`
descriptors + prefixed tables; hash-state scraperId. (yad2 UI stays yad2-specific —
just selected + prefixed.) Acceptance: switching scrapers shows isolated data/UI.

---

## 10. Decisions (all resolved)

1. **yad2 prefix — MIGRATE to `yad2_`.** Every scraper (yad2 included) gets a
   mandatory `table_prefix` derived from its install **slug**. This enables: the same
   scraper installed twice under different slugs (different namespaces), and forks of
   a scraper adapted to different sites — each living independently. (One-time ~5 GB
   yad2 data migration, backup-first — §8.9.)
2. **Repo layout — DECIDED (§4.2):** `manifest.json` + `collector.js` + `schema/` +
   `config/` (init/boilerplate seed data) + `migrations/` + `ui/`; checkoutable for
   dev, pushable back into the DB.
3. **History depth — DECIDED:** store the **full repo** (loose objects) in the DB;
   not space-constrained at this scale.
4. **Migrations — DECIDED: authored only** (`migrations/*.sql`) for v1. No
   auto-derived schema diffs.
5. **Signing — DECIDED: defer.** Provenance + commit-author display in v1; no GPG/key
   verification now. Later (if at all): a **web-of-trust** model for author
   identities rather than a central key authority.
6. **Git impl — DECIDED:** native `git` for the host dev CLI + **isomorphic-git** in
   the extension (adds an isomorphic-git WASM build dependency).

---

## 11. Judgement

- **The risky unknown is resolved:** DB-delivered collector code runs (userScripts,
  no eval), validated end-to-end. The remaining collector work (Phase A) is routing
  its `chrome.*` calls through messaging — mechanical.
- **Scope is smaller than v1** for the engine (no generic UI/effort layer — kept
  yad2-specific; no host-breadth trust fight — `<all_urls>` + dev mode), but the
  **versioning is now a genuine git engine**, not a metadata cache.
- **The substantial new build is the git subsystem (§5):** the DB-as-git-remote
  (loose object store), a host CLI over native git for the dev checkout/push loop,
  isomorphic-git in the extension for compare/apply/unpack, and P2P as
  ref-advertise + opaque-bundle transport. This directly realises the "P2P
  distributed GitHub — git is the blockchain, P2P is the distributed bit" model and
  the "see how versions relate before installing" requirement.
- **Biggest residual risks:** per-scraper resource isolation in one shared DB (we
  have scars); the one-time yad2 data migration; GitHub import ergonomics
  (rate limits/auth); and the in-extension git engine weight (isomorphic-git WASM +
  reconstructing/serving objects from SQLite rows). All manageable, backup-first.
