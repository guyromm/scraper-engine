#!/bin/bash
# Extension health monitor + auto-recovery (the ext-health tmux worker).
# Every 30s: probe the DB (SELECT 1). Classify failures, NOTIFY Claude on state change,
# and AUTO-RECOVER the "extension disabled (Developer Mode off)" case — Chrome 137+/149
# periodically flips dev mode off, disabling the unpacked extension
# (disable_reasons=[16777216]); the extension then vanishes from CDP (no service worker,
# no offscreen/dashboard) while Chrome itself stays up.
#
# Recovery = stop chrome → start chrome. The chrome worker's launch runs
# tools/fix-devmode.sh (now sets the CORRECT pref key extensions.ui.developer_mode in
# both Preferences + Secure Preferences and clears disable_reasons), so the restart
# brings dev mode back on and the extension re-enables. OPFS data persists across this.
set -u
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"
BACKUP_DIR="${BACKUP_DIR:-$DIR/.backups}"   # where the r-backup drops .r-backup-running during its pause
CfT_PROFILE="${CfT_PROFILE:-$DIR/.cft-profile}"   # fallback so set -u never crashes the recovery paths
cd "$DIR"
PORT="${CfT_PORT:-9223}"
# PIN every DB probe to THIS instance's port (2026-07-30). `./psql` and tools/db.mjs DISCOVER the
# extension by scanning ALL running Chromes and taking the first that answers. With a second instance
# up (chrome-wa, port 9224) that discovery is ambiguous: the SELECT 1 below could land on the OTHER
# browser while chrome_up/ext_targets probe THIS one — a false "disabled" verdict whose recovery is
# `stop chrome && start chrome`. That is exactly what killed the MAIN instance seconds after chrome-wa
# started (15:40): collection went down and the crash had NO `Invalid node channel` line, because
# WhatsApp did not cause it — this watchdog did. CDP_PORT is psql's highest-priority selector.
export CDP_PORT="$PORT"
last=ok
recover_count=0
last_recover=0
last_disabled_recover=0
# db-hung debounce: a SELECT-1 timeout that self-clears is the benign class — the SINGLE SQLite
# connection is shared by ALL apps (FB+IG+yad2 capture, collector status queries, snapshot ingest
# windows, exports). Under concurrent load those SATURATE the connection so the SELECT-1 health probe
# can't get a turn within its timeout — but the DB is BUSY, not DOWN: capture keeps landing, the SW
# is alive, and it clears in seconds-to-tens-of-seconds. A snapshot TICK can keep it hung across a
# whole minute while it drains its (bounded, ~2.7s) windows, then recovers. VERIFIED (2026-09-30, via
# a clean 40s worker-console watch across a "DB slow" alarm): NO single query was stuck — it was pure
# cumulative saturation, no wedge. The old streak>=2 (~60s) still fired on those minute-long ticks.
# So require db-hung to PERSIST across FOUR consecutive 30s probes (~2 min) before notifying: a
# snapshot tick / load burst finishes well inside 2 min and stays silent, while a GENUINE wedge (which
# does NOT recover — observed >115s and climbing) still crosses the threshold and fires. This tunes a
# false-positive threshold; it is NOT hiding a wedge (there is none — the probe just competes for a
# busy connection). down/db-dead/disabled still notify IMMEDIATELY — only benign db-hung is debounced.
hung_streak=0
last_backup_check=0     # throttle the once-an-hour backup-freshness check
backup_stale_alarmed=0  # so we notify on the EDGE (stale->fresh clears it), not every hour

# chrome_up: is Chrome's CDP HTTP endpoint reachable? RETRY before concluding "down" (2026-09-29).
# Under a heavy DB wedge the SAME contention that slows SELECT 1 can make a single 3s curl to
# /json/version time out even though Chrome is perfectly alive (SW + tabs present). A single-probe
# false negative here was the real trigger for the restart→Chrome-149-crash-loop cascade: the DB-busy
# classifier (rc=1/124) falls to `state=down` and restarts Chrome ONLY when chrome_up is false, so a
# flaky 3s curl caused needless restarts. Require 3 consecutive failures (with a short pause) before we
# call Chrome down — a genuinely crashed Chrome fails all three; a busy-but-alive one answers one of them.
chrome_up()      { for _t in 1 2 3; do curl -s --max-time 4 "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }
ext_targets()    { curl -s --max-time 3 "http://127.0.0.1:$PORT/json" 2>/dev/null | grep -c "chrome-extension://"; }

notify() { source "$DIR/tmux.sh" && notify_claude "$1"; }

# BACKUP-FRESHNESS WATCHDOG (2026-09-19). This exists because a SILENT backup gap turned a recoverable
# Chrome restart into permanent RAW-r DATA LOSS: the r-backup was disabled 2026-09-04 in favour of an
# in-extension rExportRun that was NEVER wired up, so `.backups/r/` stopped dead — and NOTHING alarmed
# for two weeks. When the live OPFS DB later reset, the raw `r` since 09-04 was unrecoverable (only the
# derived snapshots had backups). A backup you are not verifying is a backup you do not have. So: alarm
# LOUDLY the moment any backup class goes stale, on the EDGE (once, until it recovers), hourly-checked.
#   - DAILY SNAPSHOT backup: newest .backups/YYYY-MM-DD/ with a .OK marker must be < ~2 days old.
#   - RAW r backup: newest .backups/r/*.ndjson.zst must be < ~2 days old (0 = the r-backup is DEAD).
# Thresholds are generous (a daily job legitimately runs once/day) but a multi-day gap is a real fault.
check_backups() {
  local now; now=$(date +%s)
  [ $(( now - last_backup_check )) -lt 3600 ] && return    # at most once/hour
  last_backup_check=$now
  local problems=""
  # daily snapshot backup: most recent dated dir that actually COMPLETED (.OK present)
  local latest_ok=""
  latest_ok=$(ls -d "$BACKUP_DIR"/20??-??-??/ 2>/dev/null | sort | while read -r d; do [ -e "$d/.OK" ] && echo "$d"; done | tail -1)
  if [ -z "$latest_ok" ]; then
    problems="${problems}no completed daily snapshot backup found; "
  else
    local age_h=$(( ( now - $(stat -c %Y "$latest_ok/.OK" 2>/dev/null || echo 0) ) / 3600 ))
    [ "$age_h" -gt 48 ] && problems="${problems}daily snapshot backup ${age_h}h stale (last OK $(basename "$latest_ok")); "
    # COMPLETENESS, not just recency (2026-10-04). A `.OK` dir with only 2 tables is NOT a usable
    # backup — the Oct-02/03/04 sets were silent 2-table partials while the complete set had 12, and
    # this watchdog called them "fresh". A silent PARTIAL backup is as dangerous as a stale one: it's
    # the "restore point" you'll reach for and find half-empty. Alarm if the newest OK set has far
    # fewer tables than the best recent set (the expected full count).
    local tbls best
    # TABLES, NOT FILES (2026-11-06; backup-monitor fixed the same on 10-19). An incremental-chain set writes files only for
    # tables that grew (the rest are in RANGES.json with rows=0), and a full set held extra files (a killed run's next
    # to its retry, and P2P staging files the dump picked up), so a file count read 21 vs 40 on a complete night.
    # Count RANGES.json tables when present; data files otherwise (pre-chain sets).
    ntab() { if [ -f "$1/RANGES.json" ]; then python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print(len(d.get('ranges', d)))" "$1/RANGES.json" 2>/dev/null || echo 0
             else ls "$1" 2>/dev/null | sed -n 's/\.r[0-9]*-[0-9]*\.data\.jsonl\.zst$//p' | sort -u | wc -l; fi; }
    tbls=$(ntab "$latest_ok")
    # Only FINISHED sets (.OK) set the expectation: a set still being written has no RANGES.json yet, and a killed run's
    # files sit next to its retry's, so counting it read 48 "tables" vs 31 real ones (2026-12-03).
    best=$(for d in $(ls -d "$BACKUP_DIR"/20??-??-??/ 2>/dev/null | tail -14); do [ -e "$d/.OK" ] && ntab "$d"; done | sort -rn | head -1)
    [ -z "$best" ] && best=0
    if [ "${tbls:-0}" -lt "$(( best * 3 / 4 ))" ] 2>/dev/null; then
      problems="${problems}daily snapshot backup INCOMPLETE — newest OK set has only ${tbls} tables vs ${best} expected (a silent partial backup is not a usable restore point); "
    fi
  fi
  # raw r backup. THE SINK MOVED (2026-09-26 fix): the shipped r-backup is now an in-extension SW hourly
  # alarm that DOWNLOADS segments (*.jsonl.zst) to the host's Downloads via chrome.downloads — the correct
  # off-OPFS sink for a consumer extension (see the OPFS-red-line rule). The old dev-script path
  # ($BACKUP_DIR/r/*.ndjson.zst) died 2026-09-04 and never came back, so checking ONLY it made this
  # watchdog fire "527h stale" every hour while the REAL backup was writing fresh 65MB segments to
  # ~/Downloads/scraper-engine-r-backups/ the whole time — a false alarm on the exact class of gap it exists to
  # catch, which is how you learn to ignore it. Check the DOWNLOAD dir (primary) AND the legacy path,
  # and take whichever is NEWEST. R_BACKUP_DIR overridable for a non-default Downloads location.
  local R_DL_DIR="${R_BACKUP_DIR:-$HOME/Downloads/scraper-engine-r-backups}"
  local latest_r
  # + the newest segment rbackup-offload moved off this host verified (a marker file carrying that segment's mtime):
  # with a short keep-local window the Downloads dir is empty most of the time and the backup is still current.
  latest_r=$( { ls -t "$R_DL_DIR"/*.jsonl.zst 2>/dev/null; ls -t "$BACKUP_DIR"/r/*.ndjson.zst 2>/dev/null; ls "$DIR/.monitor-heartbeats/.rbackup-newest-offloaded" 2>/dev/null; } \
                | while read -r f; do [ -e "$f" ] && echo "$(stat -c %Y "$f" 2>/dev/null) $f"; done \
                | sort -rn | head -1 | cut -d' ' -f2- )
  if [ -z "$latest_r" ]; then
    problems="${problems}NO raw-r backup at all (r-backup disabled/dead — raw captures are UNPROTECTED); "
  else
    local r_age_h=$(( ( now - $(stat -c %Y "$latest_r" 2>/dev/null || echo 0) ) / 3600 ))
    [ "$r_age_h" -gt 48 ] && problems="${problems}raw-r backup ${r_age_h}h stale (last $(basename "$latest_r")$( [ "$(basename "$latest_r")" = .rbackup-newest-offloaded ] && echo ": $(cat "$latest_r")")); "
  fi
  # DISK SPACE — THE ROOT CAUSE OF THE 55-HOUR WIPE (2026-10-04). The live OPFS SQLite DB shares the
  # host filesystem with the r-backups (~200G), dev .backups, Trash, etc. When `/` hit 100% full, Chrome
  # QUOTA-EVICTED the extension's entire OPFS — the 30GB r + all app tables — and collection was dead 55h
  # UNREPORTED because NOTHING watched disk. A filling disk is a predictable, preventable wipe. Alarm
  # LOUD while there's still headroom to act (<10% free, or <15G), on the edge like the backup check.
  local disk_pct disk_free_g
  disk_pct=$(df --output=pcent / 2>/dev/null | tr -dc '0-9')
  disk_free_g=$(df -BG --output=avail / 2>/dev/null | tr -dc '0-9')
  # HYSTERESIS (2026-10-15): dev-b sits at 89-90% (~350-365G free, the 90% line on a 3.5T disk), so the alarm
  # flipped PROBLEM / "OK again" on every few-GB swing — three pairs in one morning, zero information. Once
  # armed, the disk alarm stays armed (silently: notify fires only on transitions) until usage is <= 88%.
  # Real worsening is still escalated by backup-monitor's re-alert on every further 10G drop.
  local disk_hit=0
  if [ -n "$disk_pct" ] && { [ "$disk_pct" -ge 90 ] 2>/dev/null || [ "${disk_free_g:-999}" -lt 15 ] 2>/dev/null; }; then disk_hit=1
  elif [ "${disk_alarmed:-0}" -eq 1 ] && [ -n "$disk_pct" ] && [ "$disk_pct" -gt 88 ] 2>/dev/null; then disk_hit=1; fi
  disk_alarmed=$disk_hit
  if [ "$disk_hit" -eq 1 ]; then
    problems="${problems}DISK ${disk_pct}% full (${disk_free_g}G free) — a FULL disk EVICTS the OPFS DB (the 55h wipe, 2026-10-04). Free space NOW: Trash, other host consumers, or MOVE r backups to another volume — r backups are NEVER deleted or pruned (CLAUDE.md hard rule 2026-10-09; ask the user); "
  fi
  if [ -n "$problems" ]; then
    if [ "$backup_stale_alarmed" -eq 0 ]; then
      notify "BACKUP/DISK PROBLEM — ${problems}A silent backup gap lost raw r on 2026-09-18; a full disk wiped the whole OPFS DB on 2026-10-04. Fix NOW."
      backup_stale_alarmed=1
    fi
  else
    [ "$backup_stale_alarmed" -eq 1 ] && notify "Backups + disk OK again — daily snapshot complete & <48h, raw-r <48h, disk has headroom."
    backup_stale_alarmed=0
  fi
}

recover_disabled() {
  # SEPARATE guard from recover_down (2026-09-26). A dev-mode flap frequently happens RIGHT AFTER a
  # cache-clear crash-recovery (clearing shared_proto_db makes Chrome re-sign dev mode off), so sharing
  # last_recover meant recover_down's timestamp blocked the flap fix → "still DISABLED, needs a human".
  # A flap is cheap and distinct from a crash-loop: give it its own debounce so it always gets ONE fix
  # even moments after a down-recovery, but still won't thrash on a persistent disable.
  local now; now=$(date +%s)
  if [ $(( now - last_disabled_recover )) -lt 300 ]; then
    notify "Extension still DISABLED after a recent dev-mode auto-recover — NOT restarting again (loop guard). Dev mode may need manual attention."
    return
  fi
  last_disabled_recover=$now
  recover_count=$(( recover_count + 1 ))
  notify "Extension DISABLED (Developer Mode off, disable_reasons). Auto-recovering: re-asserting dev mode + restarting Chrome…"
  source "$DIR/tmux.sh"
  stop chrome  >/dev/null 2>&1
  sleep 2
  # Re-assert dev mode explicitly before the relaunch (the launch runs it too, but do it here so the
  # patch is applied to a fully-stopped profile).
  [ -x "$DIR/tools/fix-devmode.sh" ] && bash "$DIR/tools/fix-devmode.sh" "$CfT_PROFILE" >/dev/null 2>&1
  start chrome >/dev/null 2>&1
}

# AUTO-RECOVER A REAL 'down' (2026-09-04). Previously only `disabled` auto-recovered; a genuine crash
# (Chrome process gone / DB unreachable) only alarmed and sat down until a human noticed — a 15-min
# planned backup pause was misread as this for hours once. A `down` extension must self-heal exactly
# like `disabled`: same 5-min loop guard so a persistently-failing restart doesn't thrash. NEVER runs
# while a backup pause is in progress (that path never reaches here — it's classified as ok above).
# CLEAR CORRUPT REGENERABLE CACHES (2026-09-25). A recurring Chrome crash-loop (crashpad "tag not
# found" + broker_posix ~30-60s after boot) is caused by a corrupt REGENERABLE profile cache —
# shared_proto_db regrows to several GB and re-corrupts every few hours. A plain restart relaunches
# straight into it and crashes again, so ext-health's plain restart can't fix it. Clearing these dirs
# does (verified: fresh-profile survives ⇒ it's the cache, not the build). NEVER touches Default/File
# System (the OPFS DB) or IndexedDB/Extension State/Local* (real state). Chrome MUST be down first.
clear_regenerable_caches() {
  # Safety: never clear while chrome is alive (corrupts the LevelDBs mid-write — the exact hazard).
  if ps -eo args 2>/dev/null | grep -q "[c]hrome-linux64/chrome --user-data-dir=$CfT_PROFILE"; then
    return 1
  fi
  local d
  for d in "Default/shared_proto_db" "Default/Cache" "Default/Code Cache" "Default/GPUCache" \
           "Default/Service Worker/ScriptCache" "Default/GraphiteDawnCache" "GraphiteDawnCache" \
           "ShaderCache" "GrShaderCache"; do
    [ -e "$CfT_PROFILE/$d" ] && rm -rf "$CfT_PROFILE/$d" 2>/dev/null
  done
  return 0
}

recover_down() {
  local now; now=$(date +%s)
  source "$DIR/tmux.sh"
  # ESCALATING RECOVERY: a plain restart handles a one-off crash cheaply; a crash that recurs within the
  # guard window is the corrupt-cache crash-loop → clear the regenerable caches before restarting so it
  # actually self-heals instead of thrashing (and instead of paging a human every few hours).
  if [ $(( now - last_recover )) -lt 300 ]; then
    # Second down inside the window = the previous restart did NOT hold. Clear caches, then restart ONCE.
    if [ -z "${cache_cleared_this_loop:-}" ]; then
      cache_cleared_this_loop=1
      notify "Extension DOWN again within 5min of a restart — crash-loop suspected. Clearing corrupt regenerable caches (shared_proto_db/Code Cache/…; OPFS DB untouched) and restarting."
      stop chrome >/dev/null 2>&1; sleep 3
      # wait for full exit before touching profile files
      for _i in 1 2 3 4 5 6 7 8; do ps -eo args 2>/dev/null | grep -q "[c]hrome-linux64/chrome --user-data-dir=$CfT_PROFILE" || break; sleep 2; done
      clear_regenerable_caches
      # CLEARING shared_proto_db TRIGGERS THE DEV-MODE FLAP (2026-09-26). Observed repeatedly: after the
      # cache clear Chrome stops crashing but comes up with the unpacked extension DISABLED (Developer
      # Mode re-signed off) — no SW, no capture — and the loop-guard then blocks recovery, needing a
      # human. So re-assert dev mode BEFORE restarting: fix-devmode.sh patches Preferences + Secure
      # Preferences (dev_mode on, clears disable_reasons). Without this the self-heal fixes the crash but
      # creates the flap it cannot then recover.
      [ -x "$DIR/tools/fix-devmode.sh" ] && bash "$DIR/tools/fix-devmode.sh" "$CfT_PROFILE" >/dev/null 2>&1
      last_recover=$now
      start chrome >/dev/null 2>&1
      return
    fi
    notify "Extension still DOWN after a cache-clear restart — NOT restarting again (loop guard). Needs manual attention (possible deeper corruption)."
    return
  fi
  # First down (or first after the window elapsed): plain restart, and reset the cache-clear latch.
  cache_cleared_this_loop=""
  last_recover=$now
  recover_count=$(( recover_count + 1 ))
  stop chrome  >/dev/null 2>&1
  sleep 2
  start chrome >/dev/null 2>&1
}

while true; do
  sleep 30
  check_backups   # hourly-throttled backup-freshness watchdog (see check_backups above)
  out=$(timeout 40 ./psql "SELECT 1" 2>&1); rc=$?

  # PLANNED BUILD RESTART, NOT AN OUTAGE (2026-09-30). ./build.sh stops Chrome, builds, relaunches; the
  # extension then needs ~30-60s to load. A probe landing in that window used to be treated as a crash:
  # ext-health restarted Chrome ON TOP of the build's own restart, then read the second "down" as a
  # crash-LOOP → cleared the profile caches → Developer Mode flipped off → a third restart. build.sh
  # stamps .build-running (epoch) at start and again right before relaunching Chrome; while that stamp is
  # < 180s old a failed probe is benign. Stale stamps simply expire — no cleanup needed.
  if [ $rc -ne 0 ] && [ -f "$DIR/.build-running" ] && \
     [ "$(( $(date +%s) - $(cat "$DIR/.build-running" 2>/dev/null || echo 0) ))" -lt 180 ]; then
    state=ok
  elif echo "$out" | grep -qiE "aborted\(\)|database system|stack_size|wal|corrupt|panic"; then
    state=db-dead; msg="Extension DB error: $(echo "$out" | grep -iE "aborted|panic|stack_size|corrupt" | head -1)"
  elif [ $rc -eq 124 ] || echo "$out" | grep -qiE "WebSocket timeout|Execution context was destroyed|cdp timeout|Runtime\.evaluate.*timeout"; then
    # DB-BUSY, NOT A CRASH (2026-09-29). db.mjs self-rejects at a 5s WebSocket/Runtime.evaluate timeout
    # (rc=1, msg "WebSocket timeout") when the SINGLE SQLite connection is held by a heavy ingest/read —
    # the SAME benign condition as the outer `timeout 40` firing (rc=124). It is NOT a down Chrome. The
    # old code let the rc=1 "WebSocket timeout" fall through to `state=down` and RESTART CHROME
    # immediately (no debounce) — and Chrome-149 flakily fails to restart the SW after a cache-clear, so
    # each such restart risked a crash-loop. That made the watchdog's cure worse than the disease: a
    # self-recovering ~15-30s ingest wedge triggered a Chrome restart. VERIFY it's really busy-not-dead:
    # if Chrome's CDP still answers /json/version, this is db-hung (debounced, self-recovers); only a
    # genuinely unreachable Chrome is `down`. "Execution context was destroyed" during a restart is also
    # transient, not a fresh crash.
    if chrome_up; then
      state=db-hung; msg="Extension DB slow — SELECT 1 timed out (likely a snapshot/ingest holding the DB; usually self-recovers)"
    else
      state=down; msg="Extension health check FAILED (rc=$rc): $(echo "$out" | head -1) — auto-recovering (restarting Chrome)"
    fi
  elif [ -f "$BACKUP_DIR/.r-backup-running" ]; then
    # PLANNED PAUSE, NOT AN OUTAGE (2026-09-04). The daily r-backup stops Chrome for a few seconds to
    # copy the OPFS file. That looks identical to a crash (Chrome down, SELECT 1 fails), and used to
    # fire a false "health check FAILED" alarm every backup. The r-backup writes .r-backup-running for
    # the duration of its pause; while it exists, treat a down probe as OK (benign) — no alarm, no
    # auto-recover (the backup restarts chrome itself). Stale-guard: ignore the flag if older than 5min.
    if [ "$(( $(date +%s) - $(cat "$BACKUP_DIR/.r-backup-running" 2>/dev/null | awk '{print $2}' || echo 0) ))" -lt 300 ]; then
      state=ok
    else
      rm -f "$BACKUP_DIR/.r-backup-running" 2>/dev/null   # stale flag — real down
      state=down; msg="Extension health check FAILED (rc=$rc): $(echo "$out" | head -1)"
    fi
  elif echo "$out" | grep -qiE "SQLITE_ERROR|no such (column|table|function)|syntax error|Uncaught|malformed( JSON)?|near \"|ambiguous column|too many|datatype mismatch|1st \\\$|no such"; then
    # A QUERY/SQL ERROR IS NOT AN OUTAGE (2026-09-29). If the probe reached the worker and the worker
    # answered with a SQL/JS error (bad column, syntax error, an "Uncaught" from a malformed statement),
    # the DB and the extension are HEALTHY — they just rejected a bad query. Classifying that as `down`
    # and RESTARTING CHROME is exactly backwards: a DB that returns an error is answering. This actually
    # fired a needless Chrome restart when a diagnostic query was malformed. Treat it as OK for liveness
    # (the extension is up and responsive); the caller that sent the bad query owns fixing the query.
    # Guard: only take this branch when Chrome is up AND has extension targets, so a coincidental error
    # substring in a genuine down-message can't mask a real outage.
    if chrome_up && [ "$(ext_targets)" != "0" ]; then
      state=ok
    else
      state=down; msg="Extension health check FAILED (rc=$rc): $(echo "$out" | head -1) — auto-recovering (restarting Chrome)"
    fi
  elif [ $rc -ne 0 ]; then
    # Failed — distinguish "extension disabled" (Chrome up but 0 extension targets) from
    # other down states. BOTH are now auto-recoverable (a real crash must self-heal, not just alert).
    if chrome_up && [ "$(ext_targets)" = "0" ]; then
      state=disabled; msg="Extension DISABLED (no service worker / extension pages while Chrome is up — Developer Mode off)"
    else
      state=down; msg="Extension health check FAILED (rc=$rc): $(echo "$out" | head -1) — auto-recovering (restarting Chrome)"
    fi
  else
    state=ok
  fi

  # Track the db-hung streak so we can debounce the benign single-probe timeout (see hung_streak note).
  if [ "$state" = db-hung ]; then hung_streak=$(( hung_streak + 1 )); else hung_streak=0; fi

  if [ "$state" != ok ]; then
    # DIAGNOSTIC TRAIL (2026-10-09): every non-ok probe, timestamped, with what it saw. After builds this
    # worker reported "Developer Mode off" and restarted Chrome while Preferences showed developer_mode=true
    # and no disable_reasons — a misdiagnosis; this line is what lets the next one be explained.
    bstamp=$(cat "$DIR/.build-running" 2>/dev/null || echo 0)
    # the BROWSER process: the first match was often a renderer (or the tmux worker's bash wrapper), whose start
    # time then read as a Chrome restart that never happened (16:03Z on 10-29 while Chrome ran since 14:31Z).
    cpid=$(ps -u "$(id -u)" -o pid=,args= | awk -v port="--remote-debugging-port=$PORT" \
      '$2 ~ /\/chrome$/ && index($0, port) && !index($0, "--type=") {print $1; exit}')
    # Profile state AS FOUND — before any recovery rewrites it (recovery forces developer_mode=true, so reading
    # Preferences afterwards proves nothing about why the extension did not load).
    prefs=$(python3 -c 'import json,sys
for f in ("Preferences","Secure Preferences"):
    try:
        d=json.load(open(sys.argv[1]+"/Default/"+f)); e=d.get("extensions") or {}
        dr={k[:8]:v.get("disable_reasons") for k,v in (e.get("settings") or {}).items() if v.get("disable_reasons")}
        print(f.split()[0][:6]+":dev="+str((e.get("ui") or {}).get("developer_mode"))+",disabled="+str(dr or "{}"), end=" ")
    except Exception as x: print(f[:6]+":ERR", end=" ")' "$CfT_PROFILE" 2>/dev/null)
    echo "[ext-health $(date -u +%FT%TZ)] state=$state rc=$rc ext_targets=$(ext_targets) prefs[$prefs] build_stamp_age=$(( $(date +%s) - bstamp ))s chrome_pid=${cpid:-none} chrome_started=$( [ -n "$cpid" ] && ps -o lstart= -p "$cpid" | xargs -I{} date -u -d "{}" +%TZ ) out=$(echo "$out" | head -1 | cut -c1-120)" | tee -a "$DIR/.ext-health.log"
    # db-hung: notify only once it has PERSISTED across FOUR consecutive probes (streak>=4, ~2 min) AND
    # is a new alarm (last not already hung). A snapshot tick / load-burst saturation that self-clears
    # within ~2 min never fires; a genuine non-recovering wedge still crosses it and escalates.
    if [ "$state" = db-hung ]; then
      if [ "$hung_streak" -ge 4 ] && [ "$last" != db-hung ]; then notify "$msg"; fi
    elif [ "$state" = down ]; then
      # RATE-LIMIT the self-recovering 'down' blip (2026-09-28). On a memory-contended box the heavy
      # probe intermittently times out (rc=124/1) and ext-health restarts Chrome, which self-heals in
      # ~2-3min — but each edge into 'down' paged a "FAILED — auto-recovering" + "recovered" pair, and
      # they were firing every few minutes. That noise trains you to ignore the alarm. So: page the FIRST
      # down, then SUPPRESS repeats within DOWN_NOTIFY_GAP (still recover, still log to the pane). The
      # loop-guard's "still DOWN after a cache-clear restart — needs manual attention" (in recover_down)
      # is UNaffected — a genuinely-stuck state still escalates loudly. recover_down runs regardless below.
      # Purely TIME-BASED suppression, persisted to a FILE (2026-09-28 fix). The earlier in-shell var +
      # "$last != down" coupling didn't hold: sourcing tmux.sh (set -u) in notify()/recover_down and the
      # down→ok→down cycling reset the effective gate, so it re-paged every few minutes anyway. A file
      # timestamp is immune to shell scope/source/restart. Page only if >GAP since the last down-page.
      DOWN_NOTIFY_GAP="${DOWN_NOTIFY_GAP:-1800}"   # 30 min between down pages while it keeps self-healing
      _now=$(date +%s)
      _ldn=$(cat "$DIR/.ext-health-last-down" 2>/dev/null || echo 0)
      if [ $(( _now - ${_ldn:-0} )) -ge "$DOWN_NOTIFY_GAP" ] 2>/dev/null; then
        notify "$msg (further self-recovered blips suppressed for $((DOWN_NOTIFY_GAP/60))min; a stuck state still escalates)"
        echo "$_now" > "$DIR/.ext-health-last-down"
        last_down_notify=$_now
      else
        echo "[ext-health $(date +%H:%M:%S)] down (self-recovering; page suppressed, $(( (_now-_ldn)/60 ))min into ${DOWN_NOTIFY_GAP}s window): $msg"
      fi
    elif [ "$state" != "$last" ]; then
      notify "$msg"
    fi
    if [ "$state" = disabled ]; then recover_disabled; fi
    if [ "$state" = down ]; then recover_down; fi
    # Only latch `last` to db-hung once it has actually ALARMED (streak>=4, matching the notify gate
    # above) — otherwise a 2-3 probe hung that never paged would set last=db-hung and then emit a
    # spurious "recovered" ping (a recovery with no preceding "slow"). Below the alarm threshold we
    # leave `last` unchanged so the pair stays balanced.
    if [ "$state" = db-hung ] && [ "$hung_streak" -lt 4 ]; then :; else last=$state; fi
    sleep 60
  else
    # Only announce recovery if we were in a state that actually alarmed. A benign single-probe hung
    # never set last=db-hung, so it produces no spurious "recovered" ping either. And a self-recovering
    # 'down' whose page we SUPPRESSED (rate-limit above) must not emit a "recovered" ping either, or the
    # noise returns via the back door — only announce recovery from a down we actually paged.
    if [ "$last" = down ]; then
      # Only ping "recovered" if the matching down was actually PAGED (file timestamp within ~2min) — a
      # suppressed down must not emit a recovered ping (that reintroduces the noise).
      _ldn=$(cat "$DIR/.ext-health-last-down" 2>/dev/null || echo 0)
      if [ $(( $(date +%s) - ${_ldn:-0} )) -lt 120 ] 2>/dev/null; then notify "Extension DB recovered — SELECT 1 OK"; fi
    elif [ "$last" != ok ]; then
      notify "Extension DB recovered — SELECT 1 OK"
    fi
    last=ok
  fi
done
