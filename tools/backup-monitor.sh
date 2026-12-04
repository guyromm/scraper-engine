#!/usr/bin/env bash
# BACKUP MONITOR — "BACKUPS ARE HOLY" (user, 2026-10-08). DB wipes are EXPECTED periodically; a backup
# that silently stopped is how data was permanently lost before (raw r, IG targets). So EVERY class of
# backup is checked every cycle, and while ANY is missing/stale/incomplete the agent is told LOUDLY and
# REPEATEDLY via notify-agent.sh (send-keys into the Claude pane) — never just this pane's echo.
#
# Classes (see docs/DEV-INSTANCE-DATA-INTEGRITY.md):
#   snapshots  daily dump in .backups/<date>/ — STATUS OK and fresh; table set not shrunken vs recent best
#   config     config-backup.json in the newest backup dir, fresh
#   r          raw-capture segments in ~/Downloads/scraper-engine-r-backups — newest segment fresh, watermark lag
#   app code   apps/<slug>: no uncommitted work; local HEAD == DB-store installed head (pushed / synced)
#   engine     no uncommitted engine source; HEAD pushed to origin and to the DB engine store
#   disk       free space on the volume holding OPFS + backups (a full disk evicts OPFS = the wipe)
#
# Start: source ./tmux.sh && start backup-monitor     Heartbeat: .monitor-heartbeats/backup-monitor
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"
BACKUP_DIR="${BACKUP_DIR:-$DIR/.backups}"
RB_DIR="${RB_DIR:-${R_BACKUP_DIR:-$HOME/Downloads/scraper-engine-r-backups}}"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
INTERVAL="${INTERVAL:-600}"
SNAP_MAX_H="${SNAP_MAX_H:-30}"         # a daily backup older than this = missed a day
SNAP_STILL_MIN="${SNAP_STILL_MIN:-60}"   # a running dump whose output has not grown for this long = hung
RB_MAX_MIN="${RB_MAX_MIN:-180}"        # newest r segment older than this = r backup stalled
RB_MAX_LAG="${RB_MAX_LAG:-40000}"      # r ids captured but not yet backed up
DISK_MIN_PCT="${DISK_MIN_PCT:-10}"     # free % floor
mkdir -p "$HB_DIR"
say() { echo "[backup-monitor $(date +%H:%M:%S)] $*"; }
escalate() { bash "$DIR/tools/notify-agent.sh" "$*" >/dev/null 2>&1 || true; say "ESCALATED: $*"; }
q() { timeout 60 node "$DIR/tools/db.mjs" -tA "$1" 2>/dev/null | head -1 | tr -d '[:space:]'; }
age_h() { echo $(( ( $(date +%s) - $(stat -c %Y "$1" 2>/dev/null || echo 0) ) / 3600 )); }

# Snapshot + config checks for one backup folder ($1), messages prefixed with $2.
snapcheck() {
  local BD="$1" LBL="$2" st sday stime ssize bk_alive rh last still sage newest n_new best c d running cfg first
  # A FIRST run that is alive (holds the folder's lock) but has no STATUS yet is waiting for another dump to finish
  # or is dumping: no completed set exists, so the only thing to judge is how long it has been at it.
  if [ ! -f "$BD/STATUS" ] && [ -e "$BD/.daily-backup.lock" ] && ! flock -n "$BD/.daily-backup.lock" true 2>/dev/null; then
    first=$(ls -d "$BD"/20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]/ 2>/dev/null | sort | head -1)
    [ -n "$first" ] && [ "$(age_h "$first")" -gt "$SNAP_MAX_H" ] && P+=("${LBL}snapshot backup: FIRST run still not done after $(age_h "$first")h")
    return
  elif [ ! -f "$BD/STATUS" ]; then
    first=$(ls -d "$BD"/20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]/ 2>/dev/null | sort | head -1)
    if [ -z "$first" ]; then P+=("${LBL}snapshot backup: no STATUS file — daily backup has never completed (no run alive)")
    else P+=("${LBL}snapshot backup: FIRST run ended without a STATUS ($(basename "$first"), no run alive)"); fi
    return
  fi
  if [ ! -f "$BD/STATUS" ]; then P+=("${LBL}snapshot backup: no STATUS file — daily backup has never completed")
  else
    read -r st sday stime ssize < "$BD/STATUS" || true
    # STATUS stays "RUNNING" for the whole multi-hour dump; it is a FAILURE only once no daily-backup.sh is alive
    # (a crashed run leaves RUNNING behind) or its output has stopped growing for $SNAP_STILL_MIN minutes.
    # PROGRESS, NOT AGE (2026-11-20): a daily incremental takes minutes but the weekly full dump grows with the
    # tables (11-13: 4h51m; 11-20: >6h, one 8 GB file alone took 2.5h), so a wall-clock cap fired "HUNG" on a run
    # that was writing every second. The newest mtime in the run's folder moves while the dump works and freezes when
    # it is stuck: a table's files land there when it finishes, and while one dumps (into OPFS first, 2.5 h for the
    # 8 GB one) backup-snapshots.mjs touches .progress each minute its staged bytes grew (2026-11-27).
    bk_alive=$(flock -n "$BD/.daily-backup.lock" true 2>/dev/null && echo 0 || echo 1)
    # Also when STATUS says FAIL: the daemon retries every 10 min, so a live run IS the retry under way.
    if [ "$st" != "OK" ] && [ "$bk_alive" = 1 ]; then
      rh=$(( ( $(date +%s) - $(date -d "$sday $stime" +%s 2>/dev/null || echo 0) ) / 3600 ))
      last=$(find "$BD/$sday" -maxdepth 1 -printf '%T@\n' 2>/dev/null | sort -n | tail -1)   # folder + its files
      last=${last%.*}; [ -n "$last" ] || last=$(date -d "$sday $stime" +%s 2>/dev/null || echo 0)   # no folder yet: run start
      still=$(( ( $(date +%s) - last ) / 60 ))
      [ "$still" -ge "$SNAP_STILL_MIN" ] && P+=("${LBL}snapshot backup HUNG: no output for ${still}m (running ${rh}h since $sday $stime)")
    elif [ "$st" != "OK" ]; then P+=("${LBL}snapshot backup LAST RUN FAILED ($(cat "$BD/STATUS"))"); fi
    sage=$(( ( $(date +%s) - $(date -d "$sday $stime" +%s 2>/dev/null || echo 0) ) / 3600 ))
    [ "$sage" -gt "$SNAP_MAX_H" ] && P+=("${LBL}snapshot backup STALE: last OK ${sage}h ago ($sday $stime) — the daily backup is not running")
  fi
  newest=$(ls -d "$BD"/20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]/ 2>/dev/null | sort | tail -1)
  # The in-progress run's folder has no config yet — judge the newest COMPLETED set instead.
  # (With only the in-progress folder there is no completed set to judge yet.)
  if [ "${bk_alive:-0}" = 1 ]; then
    [ "$(ls -d "$BD"/20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]/ 2>/dev/null | wc -l)" -lt 2 ] && return
    newest=$(ls -d "$BD"/20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]/ 2>/dev/null | sort | tail -2 | head -1)
  fi
  if [ -n "$newest" ]; then
    # TABLES, NOT FILES (2026-10-19). An incremental-chain set writes files only for tables that GREW (a table
    # with no new rows is recorded in RANGES.json with rows=0 and no file), and a set can hold a killed run's
    # files next to the retry's. So count tables from RANGES.json when the set has one; fall back to data files
    # for pre-chain sets. (Fired 'INCOMPLETE: 15 tables vs 28' on the first incremental night, 2026-10-19.)
    ntab() { if [ -f "$1/RANGES.json" ]; then python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print(len(d.get('ranges', d)))" "$1/RANGES.json" 2>/dev/null || echo 0
             else ls "$1" | grep -c '\.data\.jsonl\.zst$'; fi; }
    n_new=$(ntab "$newest")
    best=0; for d in $(ls -d "$BD"/20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]/ | sort | tail -6); do c=$(ntab "$d"); [ "$c" -gt "$best" ] && best=$c; done
    running=$(pgrep -f "backup-snapshots.mjs $BD/" >/dev/null && echo 1 || echo 0)
    if [ "$running" = 0 ] && [ "$best" -gt 0 ] && [ $(( n_new * 100 / best )) -lt 80 ]; then
      P+=("${LBL}snapshot backup INCOMPLETE: $(basename "$newest") has $n_new tables vs $best in a recent set")
    fi
    # --- config ---
    cfg="$newest/config-backup.json"
    if [ ! -s "$cfg" ]; then P+=("${LBL}config backup MISSING in $(basename "$newest")")
    elif [ "$(age_h "$cfg")" -gt "$SNAP_MAX_H" ]; then P+=("${LBL}config backup STALE ($(age_h "$cfg")h)"); fi
  else P+=("${LBL}snapshot backup: NO backup directories at all in $BD"); fi
}

say "started (interval ${INTERVAL}s)"
while true; do
  touch "$HB_DIR/backup-monitor"
  P=(); bk_alive=0
  dbup=$( [ "$(q "SELECT 1")" = "1" ] && echo 1 || echo 0 )   # DB-dependent checks only when it answers

  # --- snapshots + config, per backup folder: the main one, and a side instance's own (.backups-tiktok/,
  # WORKERS[backup-tiktok]) when this host runs one. Liveness per folder: its daily-backup.sh holds that folder's lock.
  snapcheck "$BACKUP_DIR" ""
  { [ "${TIKTOK_INSTANCE:-0}" = 1 ] || [ -d "$DIR/.backups-tiktok" ]; } && snapcheck "$DIR/.backups-tiktok" "tiktok "

  # --- raw r ---
  # Local segments OR the newest one rbackup-offload moved off verified (.rbackup-newest-offloaded carries its mtime):
  # with a short rbackupKeepLocalH the local dir is often empty while the backup is current on the box.
  seg=$(ls -t "$RB_DIR"/r-backup-*.jsonl.zst "$HB_DIR/.rbackup-newest-offloaded" 2>/dev/null | head -1)
  if [ -z "$seg" ]; then P+=("r backup: NO segments in $RB_DIR (and none offloaded)")
  else
    smin=$(( ( $(date +%s) - $(stat -c %Y "$seg") ) / 60 ))
    [ "$smin" -gt "$RB_MAX_MIN" ] && P+=("r backup STALLED: newest segment ${smin}min old ($(basename "$seg"))")
  fi
  # OFFLOAD LAG (2026-12-01): the newest segment being fresh says the backup is WRITTEN, not that it LEFT the host. A
  # segment still local more than a day past rbackupKeepLocalH means rbackup-offload is not moving them (it ran 7 days
  # finding nothing while 1,235 segments waited, and nothing alarmed). Only when an offload remote is configured.
  if [ -n "$(node -e 'try{const c=require(process.argv[1]);if(c.rbackupRemote)console.log(1)}catch{}' "$DIR/.dev-instance.json" 2>/dev/null)" ]; then
    keep_h=$(node -e 'try{console.log(require(process.argv[1]).rbackupKeepLocalH||48)}catch{console.log(48)}' "$DIR/.dev-instance.json" 2>/dev/null)
    rb_old=$(find -H "$RB_DIR" -maxdepth 1 -type f -name 'r-backup-*.jsonl.zst' -mmin +$(( (${keep_h:-48} + 24) * 60 )) 2>/dev/null | wc -l)
    [ "$rb_old" -gt 0 ] && P+=("r backup OFFLOAD STALLED: $rb_old segment(s) still local more than $(( ${keep_h:-48} + 24 ))h after writing (rbackup-offload should have moved them to the box)")
  fi
  [ "$dbup" = 1 ] && rmax=$(q "SELECT MAX(id) FROM r") || rmax=""; rwm=$(q "SELECT value FROM _meta WHERE key='r_backup_last_id'")
  if [ -n "$rmax" ] && [ -n "$rwm" ] && [ $(( rmax - rwm )) -gt "$RB_MAX_LAG" ] 2>/dev/null; then
    P+=("r backup LAGGING: watermark $rwm vs r max $rmax ($(( rmax - rwm )) captures not backed up)")
  fi

  # --- app code ---
  for repo in "$DIR"/apps/*/; do
    [ -d "$repo/.git" ] || continue; slug=$(basename "$repo")
    url=$(git -C "$repo" remote get-url origin 2>/dev/null || true)
    case "$url" in p2p://local/*) ;; *) continue ;; esac          # only repos that publish to the DB store
    dbslug=${url#p2p://local/}
    dirty=$(git -C "$repo" status --porcelain --untracked-files=no 2>/dev/null | grep -v ' content/collector.bundle.js$\| dashboard/bundle.js$' | wc -l)
    [ "$dirty" -gt 0 ] && P+=("app $slug: $dirty UNCOMMITTED file(s) — not backed up anywhere")
    head=$(git -C "$repo" rev-parse HEAD 2>/dev/null)
    inst=""; [ "$dbup" = 1 ] && inst=$(q "SELECT installed_sha FROM scraper WHERE id='$dbslug'")
    [ -n "$inst" ] && [ "$head" != "$inst" ] && P+=("app $slug: local HEAD ${head:0:8} != installed ${inst:0:8} in the DB store — push it, or sync the local repo if the store is ahead")
  done

  # --- engine ---
  edirty=$(git status --porcelain --untracked-files=no -- src tools sql vite.config.js manifest.json tmux.sh 2>/dev/null | wc -l)
  [ "$edirty" -gt 0 ] && P+=("engine: $edirty UNCOMMITTED source file(s) — deployed but not in any repo (commit it — standing permission, CLAUDE.md)")
  # Since the second cutover (#185/2, 2026-12-01) the engine's off-machine copy is the public repo: a 'github' remote's
  # master. The old private origin cannot take the public line without a force-push, so it is checked only where no
  # 'github' remote exists (an instance that has not switched).
  ehead=$(git rev-parse HEAD)
  if git remote get-url github >/dev/null 2>&1; then oref=github/master; else oref=origin/ext-sqlite; fi
  oh=$(git rev-parse -q --verify "$oref" 2>/dev/null || echo)
  [ -n "$oh" ] && ! git merge-base --is-ancestor "$ehead" "$oh" 2>/dev/null && P+=("engine: HEAD ${ehead:0:8} not on $oref (unpushed commits — push it: git push ${oref%%/*} ext-sqlite:${oref#*/}, where this instance may push there)")
  esh=$(q "SELECT sha FROM scraper_git_ref WHERE scraper_id='engine' AND ref='refs/heads/ext-sqlite'")
  [ -n "$esh" ] && [ "$esh" != "$ehead" ] && P+=("engine: DB engine store at ${esh:0:8} != HEAD ${ehead:0:8} — git push p2p://local/engine ext-sqlite")
  # EMPTY only on a POSITIVE zero (2026-10-08): `dbup` is sampled at the top of the cycle, so a query that
  # fails mid-cycle (Chrome restarting) returned "" and was reported as an EMPTY store — a false wipe alarm.
  if [ "$dbup" = 1 ] && [ -z "$esh" ]; then
    ecount=$(q "SELECT COUNT(*) FROM scraper_git_ref WHERE scraper_id='engine'")
    [ "$ecount" = "0" ] && P+=("engine: DB engine store EMPTY — git push p2p://local/engine ext-sqlite")
  fi

  # --- disk ---
  freep=$(df --output=pcent "$DIR" | tail -1 | tr -dc '0-9'); freep=$(( 100 - freep ))
  # RE-ALERT ON WORSENING, NOT EVERY CYCLE (2026-10-13). Sitting just under the floor (dev-b: 330-360G free
  # = 9-10%, slowly sliding, waiting on a human decision about where r backups go) re-sent the identical
  # line every 10 min for a day — noise that buries a real change. Escalate on the first crossing, then
  # again only when free space has dropped another DISK_REALERT_GB since the last alert, or every
  # DISK_REALERT_H hours. Never silenced: each cycle still logs it here, and recovery resets the state.
  if [ "$freep" -lt "$DISK_MIN_PCT" ]; then
    freegb=$(df -BG --output=avail "$DIR" | tail -1 | tr -dc '0-9'); now_s=$(date +%s)
    if [ -z "${DISK_ALERT_GB:-}" ] || [ "$freegb" -le $(( DISK_ALERT_GB - ${DISK_REALERT_GB:-10} )) ] \
       || [ $(( now_s - ${DISK_ALERT_AT:-0} )) -ge $(( ${DISK_REALERT_H:-6} * 3600 )) ]; then
      P+=("DISK only ${freep}% free (${freegb}G) — a full disk evicts OPFS (= DB WIPE)")
      DISK_ALERT_GB=$freegb; DISK_ALERT_AT=$now_s
    else
      say "disk ${freep}% free (${freegb}G) — unchanged since alert at ${DISK_ALERT_GB}G; re-alert at <=$(( DISK_ALERT_GB - ${DISK_REALERT_GB:-10} ))G"
    fi
  else
    DISK_ALERT_GB=; DISK_ALERT_AT=
  fi

  if [ "${#P[@]}" -gt 0 ]; then
    msg="*** BACKUP PROBLEM (${#P[@]}) *** "; for p in "${P[@]}"; do msg+="• $p "; done
    # ALERT ON CHANGE (2026-10-17): an unchanged problem set (e.g. a failed backup that only tonight's run can
    # fix) was re-sent every cycle — every few minutes, all afternoon. Escalate when the set CHANGES (a new or
    # worsened problem, compared without digits so a ticking age/size does not count), else remind every 6 h.
    sig=$(printf '%s\n' "${P[@]}" | sed 's/[0-9]//g' | md5sum | cut -c1-12); now_s=$(date +%s)
    if [ "$sig" != "${LAST_SIG:-}" ] || [ $(( now_s - ${LAST_SIG_AT:-0} )) -ge 21600 ]; then
      escalate "$msg"; LAST_SIG=$sig; LAST_SIG_AT=$now_s
    else
      say "unchanged since last alert: $msg"
    fi
  else
    LAST_SIG=""; LAST_SIG_AT=0
    say "ok: snapshots, config, r, app code, engine, disk"
  fi
  sleep "$INTERVAL"
done
