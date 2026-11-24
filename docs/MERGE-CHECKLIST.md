# Pre-merge checklist — engine & apps ("bring us up to date")

Development happens on several dev instances at once (dev-b, dev-a, …), each exchanging code
through git origin AND through P2P (DB git store + peers). Divergence and conflicts are expected.
Before anything is merged into OURS, run this checklist. Its automated part is:

```
tools/merge-precheck.sh --build      # ~30s; read-only; ends with "DECISIONS FOR YOU"
```

## Ground rules

- **The precheck is read-only.** Remote objects go ONLY into scratch bare repos in
  `~/.cache/merge-precheck/` (they borrow our objects via `alternates`). NEVER `git fetch` a remote
  into the engine repo just to "look": on 2026-09-29 that put the commit the engine-autoupdater was
  waiting for on disk and it immediately ran `git checkout -f` + rebuild + Chrome restart,
  discarding uncommitted edits.
- **Nothing is merged by the agent.** Merge/checkout/commit on the ENGINE are the user's decision
  (CLAUDE.md git rules). The checklist produces the decision list; the user says what to run.
- Conflicts are computed with `git merge-tree --write-tree` (no index, no worktree).

## What gets compared

| Repo | OURS | THEIRS candidates |
|---|---|---|
| engine | disk `HEAD` (+ uncommitted tracked edits) | git origin branch; DB-store engine branch; `scraper.installed_sha` for `engine`; every peer's advertised engine head |
| each app | the RUNNING version (`scraper.installed_sha`) | every peer's advertised head; the app's own git origin (if `apps/<slug>` is a checkout); the disk checkout itself |

## Checklist (per repo × candidate)

1. **Availability** — are THEIR objects actually here? An advertised head whose objects never
   arrived (truncated bundle, auto-pull stuck) can't be judged; that is its own problem to fix.
2. **Relation** — up-to-date / ours-ahead / fast-forward / diverged (ahead/behind counts,
   merge base, their commit list, our commits they lack).
3. **Textual conflicts** — `merge-tree` on diverged pairs; list the conflicted files.
4. **Uncommitted local edits** — any overlap between our dirty tracked files and files they
   changed. git refuses such a merge, and the autoupdater with `ENGINE_AUTOUPDATE_FORCE=1`
   silently DISCARDS them (`checkout -f`).
5. **Risk scan of THEIR diff (base..theirs)**, even when textually clean:
   - `[SCHEMA]` `sql/schema/`, `apps/*/schema/`, `src/db/migrations.js` — DDL that could destroy data.
   - `[MANIFEST]` especially `"key"` (changes the extension id → OPFS DB orphaned), permissions, version.
   - `[DEV-ENV]` `tmux.sh`, `tools/*.sh`, `build.sh` — launch path; re-verify Chrome boots.
   - `[DEPS]` `package*.json` — needs `npm install`.
   - `[P2P]` p2p-node / scraper-git / git-remote-p2p — compatibility with peers on older versions.
   - `[STORAGE]` sqlite-worker, OPFS, backup, retention.
   - `[COLLECTOR]` `apps/*/content/` — collection behavior; watch yield after merging.
   - `[RULES/DOCS]` CLAUDE.md / docs — agent rules may have changed; read them.
   - `[DESTRUCTIVE]` added (non-comment) lines with DROP / DELETE FROM / TRUNCATE TABLE / rm -rf / removeEntry.
6. **Trial build** (`--build`) — build the merge result (or FF target) in a scratch worktree with
   its own `dist/`. A result that doesn't build is not mergeable.
7. **Live-state hazards** — detached HEAD; autoupdater mode (FORCE); auto-pull whitelist and last
   pull; app auto-merge conflicts/errors recorded in `p2p_code_history` (last 7 days); app disk
   checkout ahead of the running app (unpublished local work) vs merely stale.

## Human judgment the script cannot do

- Read the flagged diffs (`git --git-dir ~/.cache/merge-precheck/engine.git diff <base> <theirs> -- <file>`)
  and decide whether schema/destructive/manifest changes are intended.
- For each conflict: ours / theirs / hand-merge, and why.
- Sequencing when several instances diverged: merge the one that everyone else already has first.

## After the user approves a merge

1. User runs (or explicitly instructs) the merge.
2. `./build.sh` (never bare `npm run build`), with `npm install` first if `[DEPS]` was flagged.
3. Verify: Chrome stays up past 2 minutes, the extension is loaded, collectors are registered,
   and `r` gets fresh captures.
4. Re-run `tools/merge-precheck.sh` — it should report the merged candidate as UP-TO-DATE.
