#!/usr/bin/env bash
# DAILY SNAPSHOT BACKUP (dev extension).
#
# WHY snapshot-tables-only and not a whole-DB dump: the live DB is a SINGLE ~33GB SQLite file.
# The extension's `db:dump` buffers the ENTIRE file into one in-memory Uint8Array plus a second
# compressed copy — that OOMs at this size (a previous OOM here took down Xorg). `snap:dump`
# (snapshotDump) streams per table in batches and releases the DB mutex between them, so it is safe
# to run alongside live collection. Raw `r` is NOT included (it is not in snapshotMap) — this backs
# up the DERIVED source-of-truth tables.
#
# Output: $BACKUP_DIR/<YYYY-MM-DD>/<table>.{ids,data}.jsonl.zst  (+ MANIFEST.txt, + .OK on success)
# Retention: keeps the last $KEEP daily folders.
# Exit code is NON-ZERO on failure so the monitor watching this can alarm.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$DIR/.backups}"
KEEP="${KEEP:-3}"   # 7→3 2026-10-08 (user): each folder is a FULL dump; ~29G/day filled the disk to 91%
CDP_PORT="${CfT_PORT:-9223}"
STAMP="$(date +%F)"
DEST="$BACKUP_DIR/$STAMP"
LOG="$BACKUP_DIR/backup.log"

mkdir -p "$DEST" || { echo "FATAL: cannot create $DEST"; exit 2; }
say() { echo "[$(date +%H:%M:%S)] $*" | tee -a "$LOG"; }

# ONE RUN AT A TIME. backup-daemon retries every 10 min until today's .OK exists, and a dump can take
# hours; a second run's snap:dump is refused by the extension ("a seed dump is already in progress") and
# marked the whole day FAIL (2026-10-09). Wait for any run in progress (lock, or a manual run's dumper
# that predates the lock), then skip if it already produced today's set.
exec 9>"$BACKUP_DIR/.daily-backup.lock"
flock 9
while pgrep -f '(^|/)node [^ ]*tools/backup-snapshots\.mjs' >/dev/null; do sleep 30; done
# Nor during a DB restore: both push GBs through the single connection, the restore's CDP calls time out
# (10-29: 13 r segments failed while the backup dumped the yad2 tables), and a backup of a half-restored DB
# is worth little. The backup-monitor keeps alarming on the backup's age meanwhile.
# Two looks 10 s apart: a restore driver runs one node process per file, with a short gap between them.
restoring() { local re='(^|/)node [^ ]*tools/(snap-restore|restore-config|restore-r-offline)\.mjs'
  pgrep -f "$re" >/dev/null || { sleep 10; pgrep -f "$re" >/dev/null; }; }
while restoring; do sleep 60; done
if [ -e "$DEST/.OK" ]; then say "today's backup already completed by another run — nothing to do"; exit 0; fi

# START/END markers in STATUS. A backup pushes GBs through the extension's SINGLE SQLite connection,
# so it can degrade collection while it runs — when something looks broken, the FIRST question is
# "was a backup running?". The monitor surfaces these as notifications so that context is never missing
# again (2026-07-26: a collector freeze was mis-blamed on a code change for 20min because nothing
# reported that a 1.6GB backup had just run).
printf 'RUNNING %s %s\n' "$STAMP" "$(date +%H:%M:%S)" > "$BACKUP_DIR/STATUS"
say "=== daily snapshot backup → $DEST ==="

# 1+2. Discover snapshot tables at runtime and dump them via the extension's STREAMING snap:dump.
# (tools/snap_dump.mjs is NOT used: it hardcodes the pre-prefix yad2 table names, which no longer
# exist, so it would back up nothing. backup-snapshots.mjs discovers from sqlite_master instead.)
FAILED=""
TABLES=$(CDP_PORT="$CDP_PORT" node "$DIR/tools/db.mjs" --json \
  "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%_snapshot' ORDER BY name" 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).map(r=>r.name).join(" "))}catch{}})')
if [ -z "${TABLES// }" ]; then
  say "FATAL: could not discover snapshot tables (is Chrome up on CDP $CDP_PORT?)"
  exit 3
fi
say "tables: $TABLES"

say "-- streaming dump of all snapshot tables"
# Exit 0 ALONE IS NOT PROOF (2026-10-08): Chrome died mid-dump, node exited 0 with a call still pending,
# and this certified 3 of 15 tables as "BACKUP OK". Also require the script's own final "OK:" summary line.
# DISK GUARD (2026-10-16). The live OPFS DB shares this disk, and a FULL disk WIPES it (2026-10-04). A full
# snapshot set is now ~25-30 GB (complete IG likers / yad2 since the NULL-key fix) and the disk sat at ~35 GB
# free — so the backup itself could have filled it. Never let the backup be what destroys the DB:
#   preflight — refuse unless free >= previous set's size + BACKUP_DISK_MARGIN_GB;
#   during    — stop the dump if free drops below BACKUP_DISK_MARGIN_GB.
# Either is a FAILED backup (STATUS FAIL → backup-monitor escalates), never a silent skip.
MARGIN_GB="${BACKUP_DISK_MARGIN_GB:-20}"
free_gb() { df -BG --output=avail "$BACKUP_DIR" | tail -1 | tr -dc '0-9'; }
# Size from the newest SUCCESSFUL set (has .OK) — a failed run's folder holds only a config file (~100K), and
# sizing from it would wave a full ~25-30 GB dump through on a nearly full disk (2026-10-18). No successful set
# known (all pruned/deleted) → assume BACKUP_EST_GB (30).
PREV=$(for d in $(ls -d "$BACKUP_DIR"/20??-??-?? 2>/dev/null | grep -v "$DEST" | sort -r); do [ -e "$d/.OK" ] && { echo "$d"; break; }; done)
PREV_GB=$( [ -n "$PREV" ] && du -s -BG "$PREV" 2>/dev/null | cut -f1 | tr -dc '0-9' || echo "${BACKUP_EST_GB:-30}" )
[ "${PREV_GB:-0}" -lt "${BACKUP_EST_GB:-30}" ] && [ -z "$PREV" ] && PREV_GB="${BACKUP_EST_GB:-30}"
NEED_GB=$(( ${PREV_GB:-0} + MARGIN_GB ))
if [ "$(free_gb)" -lt "$NEED_GB" ]; then
  say "   DISK GUARD: only $(free_gb) GB free, need ~${NEED_GB} GB (previous set ${PREV_GB:-0} GB + ${MARGIN_GB} GB margin) — NOT dumping (a full disk wipes the OPFS DB)"
  DUMP_OUT="DISK GUARD: skipped, $(free_gb) GB free < ${NEED_GB} GB"; DUMP_RC=9
else
  CDP_PORT="$CDP_PORT" node "$DIR/tools/backup-snapshots.mjs" "$DEST" > "$BACKUP_DIR/.dump-out" 2>&1 &
  DUMP_PID=$!
  while kill -0 "$DUMP_PID" 2>/dev/null; do
    if [ "$(free_gb)" -lt "$MARGIN_GB" ]; then
      say "   DISK GUARD: free fell to $(free_gb) GB (< ${MARGIN_GB} GB) — STOPPING the dump to protect the OPFS DB"
      kill "$DUMP_PID" 2>/dev/null; echo "DISK GUARD: stopped at $(free_gb) GB free" >> "$BACKUP_DIR/.dump-out"
      break
    fi
    sleep 20
  done
  wait "$DUMP_PID"; DUMP_RC=$?
  DUMP_OUT=$(cat "$BACKUP_DIR/.dump-out"); rm -f "$BACKUP_DIR/.dump-out"
  # A dead reader does NOT stop the extension's dump (2026-10-26: it kept writing a 3.5 GB staging file into OPFS
  # after the guard fired at 19 GB free). On any failed dump, cancel it and free its staging files.
  if [ $DUMP_RC -ne 0 ]; then
    say "   dump did not finish — stopping the extension's dump and freeing its OPFS staging files"
    CDP_PORT="$CDP_PORT" node "$DIR/tools/snap-dump-stop.mjs" >>"$LOG" 2>&1 \
      || say "   snap-dump-stop FAILED (see $LOG) — staging files may still fill the disk"
  fi
fi
printf '%s\n' "$DUMP_OUT" >>"$LOG"
if [ $DUMP_RC -eq 0 ] && printf '%s\n' "$DUMP_OUT" | grep -q '^OK: '; then
  say "   dump ok ($(printf '%s\n' "$DUMP_OUT" | grep '^OK: ' | cut -c5-80))"
else
  say "   DUMP FAILED (see $LOG)"
  FAILED="dump"
fi

# 2b. CONFIG BACKUP — the target/config tables + config _meta keys that snap:dump does NOT cover.
# Their loss (ig_collection_target, the IG approval history, autocollect settings) turned the
# 2026-09-01 DB reset into a config catastrophe with no fallback. These are tiny; back them up WHOLE
# every day. See docs/DISASTER-RECOVERY.md. Writes $DEST/config-backup.json.
say "-- config backup (target tables + config _meta)"
if CDP_PORT="$CDP_PORT" node "$DIR/tools/backup-config.mjs" "$DEST" >>"$LOG" 2>&1; then
  say "   config ok"
else
  say "   CONFIG BACKUP FAILED (see $LOG)"
  FAILED="${FAILED:+$FAILED,}config"
fi

# 3. Manifest + row counts so a restore can be sanity-checked without opening the files.
{
  echo "backup: $STAMP"
  echo "host: $(hostname)  db: ext-pg (.cft-profile)"
  echo "tables (BACKED UP = a .data.jsonl.zst exists here; SKIPPED = not in any app's snapshotMap,"
  echo "        so the extension's snap:dump refuses it — its rows are NOT in this backup):"
  for T in $TABLES; do
    # MAX(rowid), not COUNT(*): one b-tree lookup instead of a full scan on the single DB connection (12-06: COUNT(*)
    # held it 7-8 s on each of the two big yad2 realestate snapshots, every night). Snapshots are append-only, so the
    # highest rowid is the size a restore should reach; 0 = empty table.
    N=$(CDP_PORT="$CDP_PORT" node "$DIR/tools/db.mjs" --json "SELECT COALESCE(MAX(rowid), 0) c FROM \"$T\"" 2>/dev/null \
        | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)[0].c)}catch{console.log("?")}})')
    # Full dumps write <T>.data.jsonl.zst; incrementals <T>.r<from>-<to>.data.jsonl.zst. An incremental
    # with no new rows writes no file — RANGES.json then records it as rows 0 (NO NEW ROWS, not skipped).
    RNG=$(node -e 'try{const r=require(process.argv[1]).ranges[process.argv[2]];if(r)console.log((r.incremental?"incr ":"full ")+r.fromRowid+".."+r.toRowid+" ("+r.rows+" rows)")}catch{}' "$DEST/RANGES.json" "$T" 2>/dev/null)
    if compgen -G "$DEST/$T.*data.jsonl.zst" >/dev/null; then STATE="BACKED UP";
    elif echo "$RNG" | grep -q '(0 rows)'; then STATE="NO NEW ROWS"; elif [ "$N" = "0" ]; then STATE="EMPTY    "; else STATE="SKIPPED  "; fi
    printf '  [%s] %-55s max rowid %s  %s\n' "$STATE" "$T" "$N" "$RNG"
  done
} > "$DEST/MANIFEST.txt" 2>/dev/null

SIZE=$(du -sh "$DEST" 2>/dev/null | cut -f1)

if [ -n "${FAILED// }" ]; then
  say "BACKUP FAILED for:$FAILED (size so far $SIZE)"
  exit 1
fi

touch "$DEST/.OK"
say "BACKUP OK — $SIZE at $DEST"

# 4. Retention BY CHAIN (2026-10-16): a folder is either a FULL (.FULL marker) or an INCREMENTAL that is
#    only restorable together with the full before it and every folder between. Keep everything from the
#    SECOND-latest full onward (= the current chain + the previous complete chain); remove only older folders.
#    With fewer than 2 fulls (the transition from the old all-full scheme, whose folders have no .FULL), fall
#    back to keeping the newest pre-chain folder as the "previous chain" (or the last $KEEP before any chain
#    exists). Only ever removes YYYY-MM-DD dirs we created here.
FULLS=$(for d in $(ls -1d "$BACKUP_DIR"/20??-??-?? 2>/dev/null | sort); do [ -e "$d/.FULL" ] && echo "$d"; done)
if [ "$(echo "$FULLS" | grep -c .)" -ge 2 ]; then
  KEEP_FROM=$(echo "$FULLS" | tail -2 | head -1)
  ls -1d "$BACKUP_DIR"/20??-??-?? 2>/dev/null | sort | while read -r old; do
    [[ "$old" < "$KEEP_FROM" ]] || continue
    say "retention: removing $old (older than the previous full chain from $(basename "$KEEP_FROM"))"
    rm -rf "$old"
  done
else
  # Transition: pre-chain folders are all full dumps; keep the last $KEEP of the NON-chain ones, never touch a
  # folder that belongs to the current chain.
  CHAIN_FULL=$(node -e 'try{console.log(require(process.argv[1]).full)}catch{}' "$BACKUP_DIR/chain.json" 2>/dev/null)
  ls -1d "$BACKUP_DIR"/20??-??-?? 2>/dev/null | sort | while read -r d; do [ -n "$CHAIN_FULL" ] && [[ ! "$(basename "$d")" < "$CHAIN_FULL" ]] && continue; echo "$d"; done \
    | head -n -"$([ -n "$CHAIN_FULL" ] && echo 1 || echo "$KEEP")" | while read -r old; do
    say "retention: removing $old (pre-chain full dump; the chain's own full supersedes it)"
    rm -rf "$old"
  done
fi

# 5. RAW `r` INCREMENTAL BACKUP — DISABLED 2026-09-05 (default off; set R_BACKUP_OFFLINE=1 to force).
# WHY DISABLED: the offline-OPFS approach copies the WHOLE DB file with Chrome stopped, and the DB has
# grown to ~52GB. On ext4 (no reflink) that `cp` is a full byte copy at ~7MB/s that ran for 30+ min,
# and the script restarted Chrome MID-COPY — so live capture I/O and the giant copy fought for disk
# (load 13+), starved the single SQLite connection, tripped every monitor, AND produced a TORN, unusable
# image (Chrome was writing the file while cp read it). It self-inflicted a collection outage every night
# and never yielded a valid backup. This is exactly the "no offline OPFS voodoo" the user forbade.
# THE REPLACEMENT is the in-extension rExportRun (rbackup:start) — an incremental, in-Chrome dump of
# only NEW `r` rows, with NO Chrome stop and NO whole-file copy. Snapshot + config backups above are
# unaffected and keep running (they are cheap in-extension reads). Re-enable ONLY once rExportRun is
# fixed and proven not to wedge the connection.
if [ "${R_BACKUP_OFFLINE:-0}" = "1" ]; then
  say "-- raw r incremental backup (offline; pauses collection briefly) [FORCED via R_BACKUP_OFFLINE=1]"
  if BACKUP_DIR="$BACKUP_DIR" bash "$DIR/tools/r-backup-daily.sh" >>"$LOG" 2>&1; then
    say "   r backup ok"
  else
    say "   R BACKUP FAILED (see $LOG) — snapshots+config still OK"
  fi
else
  say "-- raw r backup SKIPPED (offline OPFS copy disabled; use in-extension rExportRun instead)"
fi

exit 0
