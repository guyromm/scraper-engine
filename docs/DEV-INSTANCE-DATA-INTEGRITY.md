# Dev Extension Instance — Backup & Catastrophic-Recovery Playbook

Audience: an autonomous agent (Claude) running a **dev** extension instance on top of the engine repo
(e.g. `user-b@dev-b`). You have the engine code and your own memory, but NOT the originating
session's context — so this doc is self-contained.

Two jobs: **(1) continuously back up EVERYTHING off-OPFS, incrementally; (2) when the DB is wiped,
recover EVERYTHING fast from those backups without waiting for a human.** The DB wipe is a RECURRING
event on this project, not a once-off. A 55-hour unreported outage (full disk → OPFS eviction) is the
reason this doc exists. Companion docs: `docs/DISASTER-RECOVERY.md` (the detailed restore runbook),
`docs/r-backup-design.md`.

---

## 0. STORAGE MODEL — why this matters

The database is **SQLite-WASM on OPFS** inside the extension origin. OPFS is **volatile relative to the
host disk**: it is wiped by a full host disk (Chrome quota-evicts the origin's buckets), by clearing
site data, by uninstalling the extension, or by deleting the Chrome profile. A wipe leaves a FRESH EMPTY
DB that the extension re-initialises on boot. **The only durable copies live OFF OPFS** — on the host
filesystem (`.backups/`) or in the browser's Downloads (`~/Downloads/scraper-engine-r-backups/`). A backup that
lives in OPFS is not a backup; it dies with the thing it was meant to protect.

---

## PART 1 — ONGOING BACKUP (back up EVERYTHING, incrementally, off-OPFS)

There are FIVE classes of state. All five must be backed up, or recovery is incomplete. Audit each one
daily — a backup you are not VERIFYING is a backup you do not have.

### 1a. CODE (the engine + apps) — via git, already durable
- The engine repo and each `apps/<slug>/` repo are git repos. Code is safe as long as git history is
  intact and pushed to a remote (p2p and/or origin). This is the one class that is NOT in the DB.
- The app PACKAGES are ALSO stored inside the DB as a git object store (`scraper_git_object` /
  `scraper_git_ref`) — but that is a cache, re-pushable from the on-disk `apps/<slug>/` repos with
  `./app <slug> push`. So: keep the on-disk repos committed and pushed; the DB copy is recoverable.
- **Action:** ensure every app repo is committed and pushed (p2p and origin where allowed). The code is
  then wipe-proof.

### 1b. RAW `r` (captured HTTP traffic — the SOURCE OF TRUTH) — incremental, off-OPFS
- `r` is the irreplaceable raw capture table (multi-GB). Everything else (views, snapshots) is DERIVED
  from it, so losing `r` loses the ability to re-derive.
- It is backed up INCREMENTALLY by an in-extension job that, each tick, reads new rows since a watermark
  (`_meta.r_backup_last_id`), serialises them to NDJSON+zstd, and DOWNLOADS the segment to
  `~/Downloads/scraper-engine-r-backups/r-backup-<date>-from<lo>-to<hi>.jsonl.zst`, then advances the watermark.
  Download is the correct off-OPFS sink for a shipped extension (no shell/CDP needed).
- **This job MUST have RETENTION.** Left uncapped it grows without bound (it reached ~200G and FILLED
  THE HOST DISK, which is what evicted the OPFS DB — the backup destroyed the thing it protected). Cap it
  by age or total size (e.g. keep 14 days, or cap at a GB ceiling) and prune oldest-first. A dev instance
  that cannot cap it in-extension should at minimum prune the download dir on a schedule.
- **Verify:** newest `*.jsonl.zst` is < ~48h old and the id ranges are contiguous (no gap = no silent
  stop). Alarm if the newest segment is stale — a silent backup gap is how raw `r` was lost before.

### 1c. SNAPSHOTS (derived per-app data) — daily full dump, off-OPFS
- Each app's `*_snapshot` tables (reactions, likers, posts, comments, listings, …) are dumped daily to
  `.backups/<YYYY-MM-DD>/<table>.data.jsonl.zst` (+ a `.ids.jsonl.zst`), with a `.OK` marker on success.
- **Verify COMPLETENESS, not just recency.** A `.OK` dir with 2 of ~14 tables is WORSE than none — it is
  the half-empty "restore point" you'll trust in a crisis. Alarm if the newest OK set has far fewer
  tables than the best recent set. (Partial backups silently happen when the dump runs while some tables
  are empty/mid-rebuild.)
- Re-derivable from `r` if `r` is backed up — but a direct snapshot backup makes recovery far faster.

### 1d. CONFIG — WHAT and HOW to collect (the easy-to-forget class)
Two sub-kinds, BOTH must be backed up because losing them silently stops collection even with a healthy DB:
- **Target/effort tables** — `*_collection_target`, `*_collection_effort`, any `*_target` table: the list
  of profiles/pages/categories to collect. App-SEEDED ones (e.g. yad2's effort list via
  `apps/yad2/config/collection_effort.sql`) self-restore on `scraper:enable`. Dashboard-ADDED targets and
  any list with no seed file (e.g. the IG target list) are DB-only — back them up or they are LOST.
- **Engine `_meta` config keys** — autocollect flags (`*_autocollect`), queue priority
  (`fb_queue_priority`), collect flags (`fb_collect_reactions`/`_comments`, `fb_marketplace_enabled`),
  sync-remote config, etc. Without these the collectors idle (tabs open, nothing collected).
  CAUTION: `_meta` also holds RUNTIME cursors (snapshot/materialize/rollup watermarks, `mat_wm:`,
  `rollup_wm:`, r_backup watermark) and SECRETS — back up config keys by an ALLOWLIST (deny-by-default),
  and do NOT restore stale watermarks (they would skip live data — see Part 2).
- The `scraper` REGISTRY rows (which apps installed/enabled, `installed_sha`, `user_disabled`) and
  `sync_remote` (export-to-API config + push watermarks) are tiny — back them up too.

### 1e. THE BACKUP JOB ITSELF must be monitored
- The daily backup, the incremental r-backup, and every monitor are **tmux workers** (a `WORKERS[...]`
  entry), restartable and idempotent, each writing a heartbeat file so a meta-monitor can prove it alive.
- **Alarm on: stale snapshot backup (>48h), stale/absent r-backup, INCOMPLETE snapshot set, and LOW
  DISK.** The disk check is non-negotiable — a full disk is the predictable cause of the whole wipe; `df`
  the profile's volume every cycle and alarm while there's still headroom (<10% free / <15G).

**EVERY alarm from EVERY monitor must reach the running Claude via send-keys** (`tools/notify-agent.sh`),
NOT an echo to the monitor's own tmux pane (which nobody reads), NOT the user's status bar. The 55-hour
outage happened because the capture monitor printed `CAPTURE DEAD` to a dead pane for 55 hours. Audit:
`grep -c notify-agent.sh tools/*monitor*.sh tools/*alarm*.sh tools/*watchdog*.sh` — a `0` is a mute
monitor; fix it before trusting it. `say()`/echo is for the periodic `ok:` heartbeat only.

---

## PART 2 — CATASTROPHIC DATA LOSS: DETECT & RECOVER EVERYTHING

### 2a. Detect a wipe INSTANTLY (don't spelunk)
Any ONE of these = WIPED (not slow, not throttled):
- `SELECT COUNT(*) FROM r` ~0 when it was hundreds of thousands.
- App tables gone (`fb_*`/`ig_*`/`yad2_*` absent from `sqlite_master`), `_meta` down to a few boot rows,
  or `scraper` has no app rows.
- `p2p_display_name` CHANGED (a reset mints a new random name) — on its own means "fresh init"; confirm
  with the row counts above.
Confirm on disk: no multi-GB SAHPool file under the profile's `File System/` = the OPFS bucket was
evicted. The signature is cheap — do not re-diagnose for 30 minutes.

### 2b. RECOVER NOW — no approval needed
**An empty DB has NOTHING to lose; recovery is the DEFAULT and needs no human sign-off.** The "stop,
preserve, ask before touching the DB" rule is for a DB that still HOLDS data (corruption → preserve
evidence). Applying it to an EMPTY DB blocks recovery and bleeds collection every minute. Hesitating is
the error. **Open `docs/DISASTER-RECOVERY.md` and execute it.** Order that works:

1. **Free the disk first** if the wipe was disk-caused (prune r-backups, empty Trash, clear old
   `.backups/`), else the rebuild refills and re-wipes. Confirm `df /` has real headroom.
2. **Reinstall each app** into the empty DB: `./app <slug> push` (writes the git store) → seed the
   `scraper` row with the REAL `git rev-parse HEAD` as `installed_sha` → `scraper:checkout` to verify →
   `scraper:enable` (instantiates schema + runs the app's `config/*.sql`, re-seeding app-seeded targets).
3. **Restore CONFIG the apps need to collect** (from the 1d backup, or set sane defaults):
   `*_autocollect=1`, `fb_queue_priority` (e.g. `["posts","reactions","comments"]`),
   `fb_collect_reactions`/`_comments`/`fb_marketplace_enabled=1`. Without these the collectors idle.
   Restore target/effort tables that were NOT app-seeded (from the 1d backup).
4. **Clean Chrome restart** (pre-authorised) — a mid-flight `scraper:enable` does NOT attach the capture
   debugger; only an engine boot does. Capture lands in `r` AFTER the restart, not before. Verify the DB
   PERSISTS across the restart (row count holds) — it does, once stable; an earlier "restart wipes it"
   was restart-before-flush, not a persistence bug.
5. **Restore snapshots** from the newest COMPLETE `.backups/<date>/` set (check table count — skip silent
   partials) via `tools/snap-restore.mjs`. MEMORY-SAFE: stream line-by-line, small batches, reduced batch
   for the widest tables; NEVER decompress a multi-GB `.zst` into memory (it OOM-kills the desktop).
6. **RESET SNAPSHOT WATERMARKS (mandatory — or ALL future ingestion is silently blocked).** Restored rows
   carry OLD `req_id`/`r_id` far above the new `r`'s `MAX(id)`; each view's progress floor
   (`r.id > MAX(req_id)`) then filters out every new capture. For each restored snapshot table:
   `UPDATE <t>_snapshot SET req_id='0' WHERE CAST(req_id AS INTEGER) > (SELECT MAX(id) FROM r)`.
   (`req_id` is TEXT → CAST it; some tables use `r_id` instead of `req_id`.) Then `snap:run` and confirm
   fresh rows ingest.
7. **Reset QUEUE-REFILL watermarks** (`fb_rqueue_refill_wm`/`fb_cqueue_refill_wm` and equivalents). Step 6
   zeroed the posts' req_ids, so set these to `-1` so `req_id > -1` re-seeds the reaction/comment queue
   from the restored posts. A queue starved of jobs yields ZERO while everything else looks healthy.
   Watch for a priority deadlock: if the refill only runs inside the reactions branch and posts are
   always-due, reactions never get a turn — temporarily set priority to reactions-first to seed the
   queue, then restore the designed order.
8. **Restore raw `r`** from `~/Downloads/scraper-engine-r-backups/*.zst` (`tools/restore-r-offline.mjs`),
   oldest id first. Mind the id-space: the new `r` restarts at 1, so old ids (up to hundreds of
   thousands) collide — import as a separate origin (autoincrement) if preserving both live and archive.
9. **Verify end-to-end:** capture landing (`r` COUNT rising across two reads), snapshots ingesting fresh,
   YIELD (new reactors/likers) climbing. Re-enable any paused queues.

### 2c. What is PERMANENTLY lost — report it honestly
- **Captures after the last r-backup** (and the whole dead window until recovery): existed only in OPFS,
  gone. State the exact lost window.
- **DB-only config/targets never backed up**: dashboard-added targets, the IG target list, etc. You MAY
  reconstruct targets from restored snapshot activity, but LABEL it "reconstructed, not the original
  list" — never claim a byte-for-byte restore. Ask the human for the real list.
- **Reconstructed ≠ restored; partial ≠ complete.** Under-claim and show the evidence. A gap is visible
  and re-runnable; a false "restored" poisons everything built on it.

---

## PART 3 — WHAT NOT TO DO (each cost real data or real time)

- **Never destroy data to fix a symptom** — no `rm` of OPFS/profile dirs, no wiping to clear a wedge, no
  trimming `r` to fix slowness. Corruption → STOP, preserve, recover from backups. (An agent once wiped
  OPFS to "clear corruption" and destroyed ~77k irreplaceable captures.)
- **Never let a backup's sink be OPFS.** Backups go to the host FS / Downloads / a remote. OPFS-into-OPFS
  is a second copy on the doomed medium.
- **Measure YIELD, not liveness.** "Capture is running" ≠ "producing NEW data". Re-collecting data you
  already hold looks 100% healthy and is 0% useful. Verify `MAX(ts)` freshness vs the real clock
  (`date -u` vs DB UTC) every cycle; don't trust a cached-looking count from a reset DB.
- **Don't blame the platform before disproving your own code.** A "throttle" needs POSITIVE proof (the
  collector's own ratelimit/giveup marks, in-body errors, exact block codes) — not a count of page
  furniture. Group by context first.
- **A routine self-recovering restart is not a disaster.** Chrome drops dev-mode / crash-loops; the health
  worker clears regenerable caches and re-asserts dev mode; OPFS SURVIVES (verify row count holds across
  it). Let it settle; only dig in if it fails to settle.
- **A CAPTCHA/bot-wall is a HUMAN action.** Suspend relaunch so tabs don't multiply, escalate to the
  human, and NEVER drive the page with CDP input-injection to "solve" it (forbidden, and absent on a real
  user's machine).
- **Don't run heavy ad-hoc queries on the live single-connection DB while diagnosing** — an unindexed
  `LIKE '%…%'` scan or repeated GROUP-BY probes over multi-GB `r` starve capture and cause the very "DB
  unreachable" alarm you're chasing. Bound by id/time, use indexes; if `SELECT 1` is slow, PAUSE and
  re-read, don't hammer.
