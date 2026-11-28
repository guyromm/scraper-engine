#!/bin/bash
# EXPORT MONITOR — a tmux dev worker that WATCHES the export and screams when it falls behind.
#
# IT DOES NOT PUSH ANYTHING. That distinction is the whole point.
# Export is a CONSUMER EXTENSION FEATURE: a real user installs the extension and gets no shell, no
# tmux, no CDP (see the "USER-FACING FEATURES LIVE IN THE EXTENSION, NEVER IN THE DEV ENV" HARD RULE
# in CLAUDE.md). The push itself therefore runs entirely in-extension, on the `sync-push` alarm.
#
# The predecessor of this file, tools/export-drain.sh, DID the pushing from the dev env — exactly the
# crutch that rule forbids. It failed in every way the rule predicts:
#   * it pushed a HARDCODED REMOTE_ID=3, so remote 5 (ig_post_likers) was NEVER pushed at all;
#   * it died silently at 19:16 (`Terminated` in its pane) and nothing noticed;
#   * the IG export sat 19 HOURS behind with 53,612 rows unpushed;
#   * and for any real user it never existed, so export could never drain in the first place.
# It has been deleted. This monitor exists so the SHIPPED path is observed, not replaced.
#
# WHAT IT WATCHES — per ENABLED remote, discovered from the DB (never a hardcoded id):
#   * unpushed backlog (rows newer than the remote's watermark)
#   * watermark AGE — is the extension's alarm actually advancing it?
#   * last_error on the remote's state row
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"
# PIN DB probes to the MAIN instance (2026-07-30). `./psql` and tools/db.mjs DISCOVER the extension by
# scanning ALL running Chromes and taking the first that answers. With chrome-wa (port 9224) also up,
# an unpinned probe can read the WRONG database — the WA instance has its own EMPTY OPFS DB, so a
# monitor reading it would see 0 captures and report a total collection outage that is not happening
# (and ext-health, unpinned, actually RESTARTED the main browser on a false verdict).
export CDP_PORT="${CfT_PORT:-9223}"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
mkdir -p "$HB_DIR"
INTERVAL="${INTERVAL:-900}"           # 15 min — the alarm runs every 10, so this sees every cycle
STALE_MIN="${STALE_MIN:-45}"          # the oldest unpushed row has waited this long while a backlog exists
BACKLOG_WARN="${BACKLOG_WARN:-5000}"  # rows behind before we care
BACKLOG_CAP="${BACKLOG_CAP:-$((BACKLOG_WARN + 1))}"   # the count stops here: it only has to answer "over BACKLOG_WARN?" (a capped number means "at least")

say() { echo "[export-monitor $(date +%H:%M:%S)] $*"; }
escalate() { bash "$DIR/tools/notify-agent.sh" "$*" >/dev/null 2>&1 || true; say "ESCALATED: $*"; }

# One row per ENABLED remote: id, name, snapshot table, watermark age, unpushed count, error.
# The backlog count is built per-remote because each remote names its own snapshot table.
SQL_REMOTES="SELECT r.id, r.name, r.snapshot_table,
       COALESCE(ROUND((julianday('now')-julianday(s.last_pushed_at))*1440,1), -1) AS wm_age_min,
       COALESCE(s.last_pushed_ts,'') AS wm,
       -- ONE LINE, NO '|' (2026-11-21): a 521 from client-d's Cloudflare put a multi-line HTML body in last_error, and the
       -- line-based parse below took its lines as remotes (two UI ERRORS: a syntax error from WHERE id=<html> and an empty table name).
       replace(replace(replace(substr(COALESCE(s.last_error,'-'),1,200), char(10),' '), char(13),' '), '|','/') AS err
  FROM sync_remote r LEFT JOIN sync_remote_state s ON s.remote_id = r.id
 WHERE r.enabled = 1 ORDER BY r.id"

while true; do
  touch "$HB_DIR/export"          # heartbeat FIRST — always, even if the probe below fails
  RAW=$(timeout 115 node "$DIR/tools/db.mjs" "$SQL_REMOTES" 2>/dev/null) || RAW=""
  # db.mjs always ends a successful query with "(N rows)": its absence means the probe failed.
  if ! printf '%s\n' "$RAW" | grep -q '^([0-9]* rows\?)$'; then
    say "DB unreachable — export state unverifiable this cycle"
    sleep "$INTERVAL"; continue
  fi
  OUT=$(printf '%s\n' "$RAW" | tail -n +3 | sed '/^(/d')
  if [ -z "$OUT" ]; then
    say "ok: no enabled export remotes — nothing to watch"
    sleep "$INTERVAL"; continue
  fi

  ANY=0
  while IFS='|' read -r id name tbl wm_age wm err; do
    id=$(echo "$id" | tr -d ' '); [[ "$id" =~ ^[0-9]+$ ]] || continue
    name=$(echo "$name" | sed 's/^ *//;s/ *$//')
    tbl=$(echo "$tbl" | tr -d ' ')
    wm=$(echo "$wm" | sed 's/^ *//;s/ *$//')
    err=$(echo "$err" | sed 's/^ *//;s/ *$//')
    wm_age_i=$(echo "$wm_age" | tr -d ' '); wm_age_i=${wm_age_i%.*}
    ANY=1

    # Backlog for THIS remote's own snapshot table + observedAt watermark.
    # + the age of the OLDEST unpushed row (2026-10-22): the watermark's own age is not 'stuck' — a remote fed once a
    # day (IG search topics) has a day-old watermark until its daily batch lands, and that batch then tripped this alarm
    # 20 min after arriving, while the push alarm (every ~30 min) had simply not run yet. Stuck = rows waiting too long.
    # The remote's own row_filter (alias t) applies here too (2026-10-28): the client-d remote sends only bike searches
    # from fb_marketplace_listings_snapshot, so counting the whole table reported 17,440 rows "behind" that the push
    # correctly skips — EXPORT STUCK on a remote that was caught up.
    RF=$(timeout 60 node "$DIR/tools/db.mjs" -tA "SELECT COALESCE(row_filter,'') FROM sync_remote WHERE id=$id" 2>/dev/null | head -1)
    RFP=""; [ -n "$RF" ] && RFP=" AND ($RF)"
    # A row has waited since it reached THIS DB, not since it was collected (2026-11-02): 23,882 marketplace rows peer-c
    # collected 10-31 23:38..11-02 01:01 were P2P-imported at 06:32Z and pushed by 06:36Z, but 'oldest waited 2949 min' by
    # seen_at (and a 46h-old last_pushed_at, since nothing new had arrived to push) fired EXPORT STUCK on a healthy push.
    AVAIL="julianday(t.seen_at)"
    HAS_IMP=$(timeout 60 node "$DIR/tools/db.mjs" -tA "SELECT COUNT(*) FROM pragma_table_info('$tbl') WHERE name='imported_at'" 2>/dev/null | head -1 | tr -d ' ')
    [ "$HAS_IMP" = "1" ] && AVAIL="MAX(julianday(t.seen_at), COALESCE(julianday(t.imported_at), 0))"
    # BOUNDED (2026-11-08): the count walks at most BACKLOG_CAP rows, oldest first by the seen_at index. Unbounded, a new
    # remote over fb_reactions_snapshot (2.37M rows, no watermark yet, row_filter on import_source) held the single DB
    # connection 34.8 s every cycle. The oldest rows come first, so "oldest waited" stays right; BACK caps at BACKLOG_CAP (50k rows still took 17 s there, 6k ~2 s).
    BQ=$(timeout 100 node "$DIR/tools/db.mjs" \
      "SELECT COUNT(*) || '|' || COALESCE(CAST((julianday('now') - MIN(a)) * 1440 AS INTEGER), 0) FROM (SELECT $AVAIL AS a FROM \"$tbl\" t WHERE t.seen_at > '$wm'$RFP ORDER BY t.seen_at LIMIT $BACKLOG_CAP)" 2>/dev/null | sed -n '3p' | tr -d ' ')
    BACK=${BQ%%|*}; BACK=${BACK:-0}
    OLDEST=${BQ#*|}; OLDEST=${OLDEST:-0}
    [ "$BACK" = "$BACKLOG_CAP" ] && BACK=">=$BACKLOG_WARN"

    if [ "$err" != "-" ] && [ -n "$err" ]; then
      escalate "EXPORT: remote '${name}' (id ${id}) has last_error: ${err} — backlog ${BACK} rows."
    # STUCK = an old unpushed row AND no push for STALE_MIN (2026-10-27). Rows a snapshot backlog drain inserts late carry
    # an old seen_at, so 'oldest waited N min' alone fired EXPORT STUCK every cycle while the export pushed every few
    # minutes (posts -> classifier, wm_age 2-8 min). A push within STALE_MIN means it IS draining.
    elif { [ "${BACK#>=}" != "$BACK" ] || [ "${BACK:-0}" -gt "$BACKLOG_WARN" ]; } 2>/dev/null && [ "${OLDEST:-0}" -gt "$STALE_MIN" ] 2>/dev/null \
         && { [ "${wm_age_i:--1}" -lt 0 ] || [ "${wm_age_i:-0}" -gt "$STALE_MIN" ]; } 2>/dev/null; then
      # Backlog AND the extension's alarm has not advanced the watermark => the shipped push is stuck.
      escalate "EXPORT STUCK: remote '${name}' (id ${id}) is ${BACK} rows behind; the oldest has waited ${OLDEST} min (watermark ${wm_age} min old). The in-extension sync-push alarm is not draining — check the offscreen doc / sync_remote_state."
    else
      say "ok: ${name}(id ${id}) backlog=${BACK} oldest=${OLDEST}min wm_age=${wm_age}min"
    fi
  done <<< "$OUT"

  [ "$ANY" = "0" ] && say "no enabled remotes — export is off"
  sleep "$INTERVAL"
done
