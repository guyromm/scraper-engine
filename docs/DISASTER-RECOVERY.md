# Disaster Recovery — what a full restore requires, and what we must back up

Written during the 2026-09-01 incident (the SAH-pool DB reset to empty). This is the checklist of
**everything that must be backed up so a restore is possible**, learned the hard way by doing the
restore and hitting each gap. The daily backup MUST cover every item marked ⛔ (was NOT backed up).

## What broke (so the requirements make sense)

The 297 GB SQLite/OPFS DB reset itself to empty. The daily backup daemon (`tools/backup-daemon.sh`
→ `daily-backup.sh` → `backup-snapshots.mjs`, a **dev/tmux CDP script — NOT in the shipped extension**)
only dumped **snapshot tables** via `snap:dump`. `snap:dump` REFUSES any table not in an app's
`snapshotMap`. So everything else was silently skipped and lost.

## What a full restore needs — the complete inventory

For each item: is it backed up today, and where does it come from on restore?

1. **Snapshot tables** (`fb_reactions_snapshot`, `ig_post_likers_snapshot`, `yad2_*_snapshot`, …)
   - ✅ BACKED UP (daily, `.backups/<date>/*.data.jsonl.zst`) — but only when the DB was healthy at
     04:xx; most days produced a BROKEN 2-table backup. Only 2026-08-31 was complete (18 tables).
   - Restore: `snap:ingest-batch` (row stream) or `snap:ingest` (OPFS files). Columns match; tables
     carry `import_source` so ON CONFLICT dedupe works.
   - ⚠️ REQUIREMENT: verify the backup is COMPLETE every day (row counts vs live), alarm if a table
     is missing — a silent 2-table backup is worse than none.

2. **Raw `r` table** (the captured HTTP responses — the source of truth)
   - ⛔ NEVER BACKED UP. `r` is not in any snapshotMap, so `snap:dump` refuses it. The ~2.2M raw
     captures (~297 GB) were PERMANENTLY LOST in this incident. This is the biggest gap.
   - Restore: `rExportRun` streams `r` windowed by id (5000-row batches, yields the connection);
     `rImportRun` restores it. Mechanism exists; it was just never wired into the daily backup.
   - REQUIREMENT: daily `r` backup (full or incremental-by-id since last backup). Large but
     compresses well (JSON bodies). Its own retention (separate from the small snapshot backups).

3. **App CONFIG / target tables** — WHAT to collect (user-entered)
   - `ig_collection_target` ⛔ NOT backed up, NOT app-seeded → IG target list LOST with zero fallback.
   - `fb_collection_target` — app-seeded (`apps/facebook/config/collection_target.sql`) so the SEED
     targets self-restore on enable, but any EXTRA targets added via the dashboard are ⛔ lost.
   - `yad2_collection_effort` — ✅ SURVIVED because it is APP-SEEDED
     (`apps/yad2/config/collection_effort.sql` runs on enable). This is why yad2 was fine and IG was not.
   - `wa_group_add_target` ⛔ not backed up.
   - REQUIREMENT: back up every `*_collection_target` / `*_collection_effort` / target table daily.
     These are TINY — no excuse to skip them. Recoverable partial fallback: IG targets can be
     re-derived from `ig_profile_posts_snapshot` (the profiles that were being collected).

4. **Engine `_meta` CONFIG keys** — HOW to collect (settings)
   - ⛔ NOT backed up. Lost keys included `ig_autocollect`, `fb_autocollect`, `fb_worker_tabs`,
     per-app worker/throttle settings, sync-remote watermarks, etc. Without them, worker tabs won't
     launch and collectors idle on `skip:autocollect`.
   - CAUTION: `_meta` also holds RUNTIME cursors (mat_watermark, rollup_wm:, snapshot watermarks) and
     SECRETS (log_master_secret) — the backup must include the CONFIG keys but must NOT restore stale
     watermarks blindly (they'd skip live data) and must handle secrets carefully. Use an allowlist of
     config keys, same spirit as `tools/config_dump.mjs`'s deny-by-default.
   - REQUIREMENT: back up the config `_meta` keys (allowlisted) daily.

5. **The scraper REGISTRY + git store** (which apps are installed/enabled, their code)
   - The `scraper` rows + `scraper_git_object`/`scraper_git_ref` — recreated on restore by
     `./app <slug> push` from the on-disk `apps/<slug>/` repos + `scraper:enable`. So this is
     recoverable from the repo checkout, BUT: the ENABLED/user_disabled state and installed_sha are
     DB-only. REQUIREMENT: back up the `scraper` registry rows (tiny).

6. **`sync_remote` + `sync_remote_state`** (Export-to-API config + push watermarks)
   - ⛔ not backed up. The remote definitions (url/role/JWT) and per-remote watermark. Losing the
     watermark = re-push everything (safe but wasteful); losing the remote = export stops.
   - REQUIREMENT: back up `sync_remote` (config) daily; `sync_remote_state` watermarks optionally.

## Restore ORDER (learned this run — order matters)

1. Push app git stores: `./app <slug> push` for each app (writes objects/refs, no registry row).
2. Seed `scraper` registry rows (id, scraper_id, table_prefix, installed_sha, enabled=0).
3. `scraper:enable` each app → instantiates schema (creates the snapshot + config + target tables)
   AND runs the app's `config/*.sql` (re-seeds app-seeded targets like yad2).
4. Restore snapshot data: `snap:ingest-batch` from `.backups/<date>/*.data.jsonl.zst`.
   **dev-b, FROM 2026-10-23 THE DAY FOLDERS MAY BE ON THE STORAGE BOX, NOT LOCAL** (moved for disk space, the maintainer-approved,
   board #735/#36): `rclone copy hetzner-dev-b:snapshot-backups/user-b@dev-b/<date> .backups/<date>` for the
   chain's full and every day after it (`.backups/chain.json` stays local and names them), then restore as below.
   **SINCE 2026-11-23 THOSE FOLDERS ARE ON THE BOX MAIN ACCOUNT, WHICH THIS HOST NO LONGER HAS A LOGIN FOR** (thread #3946:
   each project backs up to its own sub-account, rclone remote `sb-own`). Ask the maintainer for them. Everything backed up after
   11-23 18:11Z (r segments, the offsite copy of `.backups/`) is on `sb-own:` (doc:recovery-agent-b).
   **SINCE 2026-10-16 THE BACKUP IS A CHAIN** (weekly FULL + nightly INCREMENTALS). `.backups/chain.json` names
   the current chain's full folder; a folder with a `.FULL` marker is a full dump, the others hold only rows
   added since the previous night (`<table>.r<from>-<to>.data.jsonl.zst`, ranges in each folder's
   `RANGES.json`). To restore: apply the chain's FULL folder, then EVERY later folder of that chain, oldest
   first (`tools/snap-restore.mjs` is INSERT ... ON CONFLICT DO NOTHING, so overlaps are harmless; for the
   in-extension `snap:ingest-batch` path go oldest-first, since it skips rows older than what a key already
   has). Verified 2026-10-16: full + incrementals of fb_comments_snapshot restored into a fresh DB matched the
   live table exactly (rows, distinct ids, seen_at range). The same incremental export is in the dashboard:
   Snapshots → Dump → "Incremental" (rows after a rowid, prefilled from the last export).
5. Restore `r` (once we back it up): `rImportRun`.
6. Restore config/target tables + `_meta` config keys (from their new daily backup).
7. Re-enable apps (set enabled=1), verify worker tabs launch + capture lands.

## The daily-backup gaps to CLOSE (the actual work)

- [ ] Add `r` to the daily backup (streamed, own retention).
- [ ] Add config/target tables (`*_collection_target`, `*_collection_effort`, `wa_group_add_target`).
- [ ] Add allowlisted `_meta` config keys.
- [ ] Add `scraper` registry rows + `sync_remote` config.
- [ ] VERIFY COMPLETENESS each run (row counts, table presence) and ALARM on a partial backup —
      the silent 2-table backup nearly cost everything.
- [ ] MOVE INTO THE EXTENSION eventually (chrome.alarms job) so a consumer install is protected too;
      the dev tmux daemon protects only this dev box.

## ⚠️ HARD RULE — HOW THE RESTORE MUST BE RUN (learned by killing Xorg TWICE, 2026-09-01)

Restoring the snapshot backups OOM-KILLED Xorg twice because the backup files are HUGE
(fb_reactions_snapshot = 8.2 GB compressed → ~40 GB decompressed; yad2 files 2-3.6 GB each).
NEVER read/decompress these into memory. Specifically:
- NEVER `zstd -dc <file>` with `capture_output=True` / into a variable / into a pipe that can back
  up. That buffers the whole multi-GB stream in RAM → OOM → Xorg dies.
- NEVER do it "just for a 5-row test" — the decompressor still reads the whole 8.2 GB stream.
- To sample: `zstd -dc <file> | head -c 200000` (hard byte cap) ONLY.
- To restore: stream line-by-line with a SMALL bounded batch (≤500 rows ~1 MB), a persistent single
  connection (NOT spawn-per-batch — host pages accumulate and eat RAM), a hard pause + FREE-RAM check
  between batches, and back-pressure so decompression never outruns ingestion.
- Do NOT run this live on the workstation competing with the desktop + Chrome for RAM. Pace it, cap
  memory, and check `free` between chunks; abort if free RAM drops below a safe floor.
- fb_reactions (8.2 GB / 4.1 M rows) is the danger table — do it last, most carefully, possibly
  split by id-range across many small passes.

## ⚠️ CRITICAL: RESET SNAPSHOT WATERMARKS AFTER RESTORE (learned 2026-09-01, cost hours)

Restoring snapshots is NOT enough — you MUST reset each restored table's req_id watermark, or ALL
future ingestion is SILENTLY BLOCKED. Root cause, diagnosed after ~10 turns of misdiagnosing it as
"IG rotation stuck" / "grid reach":

- Every snapshot VIEW (e.g. ig_post_likers) has a progress floor: `WHERE r.id > COALESCE((SELECT
  MAX(req_id) FROM <table>_snapshot), 0)`. It only parses captures NEWER than the highest already
  snapshotted, so a tick doesn't re-json_each all of history.
- The backup carries the OLD req_id values (pre-reset r ids, up to ~2.2M). After a DB reset, r
  restarts its id sequence from 1. So `MAX(req_id)` in the restored snapshot (2,200,759) is FAR
  ABOVE the new r's max id (~50k).
- Result: the view's floor `r.id > 2200759` filters out EVERY new capture (all have id < 50k). The
  likers/reactions/etc. are captured into `r` fine, the view extracts nothing, the snapshot never
  ingests, and the monitor reports "NEW REACTIONS DEAD" forever — while collection is actually
  healthy. The captures pile up in `r`, invisible.
- GOTCHA: `req_id` is stored as TEXT. `req_id > 50000` does a STRING compare and silently fails to
  match. You MUST use `CAST(req_id AS INTEGER)`.

FIX (run for EVERY restored snapshot table with a req_id column, as the last restore step):
  UPDATE <table>_snapshot SET req_id='0' WHERE CAST(req_id AS INTEGER) > (SELECT MAX(id) FROM r);
Then trigger a snap:run. The pre-reset req_ids are meaningless in the new id-space; the real identity
key (e.g. shortcode,liker_pk,seen_at) dedupes via ON CONFLICT, so zeroing the watermark is safe and
loses nothing. Verified: after the fix, 5,813 stuck likers materialized and new-likers/hr went
positive (318/hr). Add this to tools/snap-restore + the restore checklist above (step 4b).

**EXCEPTION — r restored WITH ITS ORIGINAL IDS into a DB that is already capturing again (2026-10-29).**
When r comes back from our own r-backups (ids kept) after new capture has started at a higher id, the
snapshots' cursors already sit in the NEW id range, above the restored captures. Do NOT NULL req_ids
then: the new-range rows still exist in r, so the ingest would re-derive them, conflict, insert nothing
and never advance. Fill the gap instead, leaving existing rows alone:
  node tools/snapshot-gap-fill.mjs --hi <last restored r.id> [--only t1,t2] [--dry]
It runs each app view over (table's last cursor <= hi, hi] in adaptive windows, ON CONFLICT DO NOTHING,
rewriting self-floored views' floors to the window; views it can't rewrite safely are skipped and named.

## r-backup DR DRILL — PASSED (2026-09-02, offline, byte-identical)
Verified end-to-end against a throwaway copy (no live risk):
- `tools/backup-r-offline.mjs` dumped r → NDJSON.zst
- `tools/restore-r-offline.mjs` restored it into a fresh sqlite
- MATCH: rows 297=297, SUM(nbytes) 29419869=29419869, row-150 `v` md5 IDENTICAL.
So raw r is now provably backed up AND restorable. Daily via `r-backup-daily.sh` (id-watermarked,
chrome paused for a clean OPFS read) wired into `daily-backup.sh` after snapshots+config.
Full recovery = restore-config.mjs + snap-restore.mjs + reset-watermarks.mjs + restore-r-offline.mjs.
