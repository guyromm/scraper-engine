#!/bin/bash
# COLLECTION MONITOR — a tmux WORKER, not a session-bound agent monitor.
#
# WHY THIS IS A WORKER: this was originally an agent-side monitor that lived only as long as one
# assistant session. When capture died it stayed dead for 16.5 HOURS because (a) the agent had
# stopped the monitor "to reduce noise while debugging" and (b) even had it survived, it would have
# vanished with the session. A watchdog that dies with its watcher is not a watchdog. As a worker it
# runs for the lifetime of the tmux session, independent of any agent, and `start`/`stop` manage it
# like chrome or backup.
#
# WHAT IT WATCHES (the OUTCOME, never the plumbing):
#   - capture age      — MAX(r.ts). Nothing captured => collection is DOWN, full stop.
#   - NEW reactors/hr  — brand-new (feedback_target_id, id) pairs. THE #1 METRIC. Re-collecting
#                        reactors we already hold is waste and must never read as progress.
#   - IG NEW likers/hr — brand-new (shortcode, liker_pk) pairs, the IG counterpart of NEW reactors.
#                        Liker PARSING works (op PolarisPostLikedByListDialogQuery); as of 2026-07-28
#                        this reads 0 because POST DISCOVERY is stuck at one timeline page per profile
#                        (~12 posts), so the liker queue drains and has nothing left to claim.
#   - snapshot age     — capture can be healthy while the snapshot tick is stalled, which makes every
#                        yield query read zero and look like a collection failure.
#
# Writes a heartbeat so the meta-monitor can prove it is alive; ALWAYS beats, even when the DB probe
# fails, so "alive but DB down" is distinguishable from "monitor dead".
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Enabled FB targets with collect_reactions=1. Retried with a 60 s budget: a bare 30 s probe timed out under a
# long restore's write load (2026-10-28), came back EMPTY, and the posts-only config was misreported as SUPPLY-LIMITED.
rx_targets() {
  local n i
  for i in 1 2; do
    n="$(timeout 60 node "$DIR/tools/db.mjs" -tA "SELECT COUNT(*) FROM fb_collection_target WHERE enabled=1 AND collect_reactions=1" 2>/dev/null | head -1)"
    [ -n "$n" ] && { echo "$n"; return; }
  done
}
cd "$DIR"
# PIN DB probes to the MAIN instance (2026-07-30). `./psql` and tools/db.mjs DISCOVER the extension by
# scanning ALL running Chromes and taking the first that answers. With chrome-wa (port 9224) also up,
# an unpinned probe can read the WRONG database — the WA instance has its own EMPTY OPFS DB, so a
# monitor reading it would see 0 captures and report a total collection outage that is not happening
# (and ext-health, unpinned, actually RESTARTED the main browser on a false verdict).
export CDP_PORT="${CfT_PORT:-9223}"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
mkdir -p "$HB_DIR"
INTERVAL="${INTERVAL:-600}"
NEW_MIN="${NEW_MIN:-100}"      # NEW reactors/hr below this = LOW-YIELD
CAP_MAX_MIN="${CAP_MAX_MIN:-20}"  # capture age above this = DEAD
# SNAPSHOT-STALLED threshold MUST be ABOVE the snapshot alarm's tick PERIOD + margin, or it false-fires
# every single cycle in the normal pre-tick gap. The snapshot chrome.alarm runs every 30 min (not 10),
# so snap_age reaches ~28-30 right before each tick — a `>25` threshold cried wolf before EVERY tick
# (2026-10-04). 45 = 30-min period + 15 margin: only a genuinely SKIPPED tick trips it. If the snapshot
# alarm period changes, raise this above it.
SNAP_MAX_MIN="${SNAP_MAX_MIN:-45}"

# CANDIDATE-FIRST (2026-08-12) — see tools/reactions-monitor.sh for the full rationale. The old
# form computed MIN(seen_at) over ALL history (2.23M reaction rows + 378k liker rows) every 10 min
# just to answer a 60-MINUTE question. Narrow the CANDIDATE set to today, then take each one's TRUE
# global first-seen via an indexed point lookup — so a reactor is still only "new" if it was never
# seen before, not merely unseen within the window.
# CANDIDATES REACH BACK TO THE EARLIER OF MIDNIGHT AND THE WIDEST WINDOW (2026-10-08). Bounded to
# date('now') alone, the set was EMPTY just after 00:00 UTC, so every hourly "new" count read 0 and
# LOW-YIELD fired at 00:01 while 94 reaction + 5 liker captures had landed in the last 20 min.
# ONLY THE LAST 60 MIN (2026-12-08, #65): both counts below are 'first seen in the last 60 min', and a pair first seen in
# that hour has a row from that hour, so candidates from the last 60 min give the same answer. The midnight reach-back
# (kept in reactions-monitor/collection-alarm, which also count 'new today') made this query grow all day: 10.8 s at
# 16:28Z 12-08 once IG likers were back, holding the single DB connection every 10 min.
# MATERIALIZED (12-12, #65): the per-reactor 'first seen' CTEs are counted several times below; without it SQLite
# re-ran every correlated MIN(seen_at) lookup per count (query plan), 5.8-13.7 s per pass by the afternoon.
SQL="WITH fb_cand AS (SELECT DISTINCT feedback_target_id AS ft, id AS rid
                        FROM fb_reactions_snapshot INDEXED BY fb_reactions_snapshot_page_hist_idx
                       WHERE seen_at >= datetime('now','-60 minutes') AND id IS NOT NULL),
     firsts AS MATERIALIZED (SELECT c.ft||'|'||c.rid AS k,
                       (SELECT MIN(s.seen_at) FROM fb_reactions_snapshot s
                         WHERE s.feedback_target_id = c.ft AND s.id = c.rid) AS f
                  FROM fb_cand c),
     ig_cand AS (SELECT DISTINCT shortcode AS sc, liker_pk AS lp
                   FROM ig_post_likers_snapshot INDEXED BY ig_post_likers_snapshot_seen_idx WHERE seen_at >= datetime('now','-60 minutes')),
     ig_likers_new AS MATERIALIZED (SELECT c.sc||'|'||c.lp AS k,
                              (SELECT MIN(s.seen_at) FROM ig_post_likers_snapshot s
                                WHERE s.shortcode = c.sc AND s.liker_pk = c.lp) AS f
                         FROM ig_cand c)
SELECT (SELECT ROUND((julianday('now')-julianday(MAX(ts)))*1440,1) FROM r WHERE ts IS NOT NULL),
       (SELECT COUNT(*) FROM r WHERE ts>=datetime('now','-15 minutes')),
       (SELECT COUNT(*) FROM firsts WHERE f>=datetime('now','-60 minutes')),
       (SELECT COUNT(*) FROM ig_likers_new WHERE f>=datetime('now','-60 minutes')),
       (SELECT ROUND((julianday('now')-julianday(MAX(finished_at)))*1440,1) FROM snapshot_run_history WHERE status='ok')"

say() { echo "[collection-monitor $(date +%H:%M:%S)] $*"; }
# escalate() TYPES THE ALERT INTO THE CLAUDE PANE via notify-agent.sh — the SAME delivery the
# export-monitor and reactions-monitor already use. WITHOUT THIS, say() only echoes to this worker's
# own tmux pane, which NOBODY READS. That hole let "CAPTURE DEAD" print unseen for ~55h (Oct 2-4 2026)
# while collection was down — the single most important alarm in the system was mute by construction.
# NEVER let a capture/yield alarm go through say() alone again: a monitor that cannot reach a human or
# agent is not a monitor.
escalate() { bash "$DIR/tools/notify-agent.sh" "$*" >/dev/null 2>&1 || true; say "ESCALATED: $*"; }
# NAME THE CAUSE WHEN IT IS UPSTREAM: tools/proxy-cause.sh probes the proxy the way Chrome uses it (shared with
# collection-alarm.sh since 2026-12-11).
proxy_cause() { bash "$DIR/tools/proxy-cause.sh"; }

while true; do
  touch "$HB_DIR/capture"     # heartbeat FIRST — always, even if the probe below fails
  RAW=$(timeout 115 node "$DIR/tools/db.mjs" "$SQL" 2>&1) || true
  OUT=$(echo "$RAW" | sed -n '3p')
  # SQL ERROR != UNREACHABLE (2026-10-19): see collection-alarm.sh. A probe that fails with SQLITE_* (e.g. the
  # corrupt fb_reactions_snapshot) is reported as that error, with a SELECT 1 reachability check, once an hour.
  SQLERR=$(echo "$RAW" | grep -oE 'SQLITE_[A-Z_]+[^|]{0,80}' | head -1)
  if [ -n "$SQLERR" ]; then
    PING=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT 1" 2>/dev/null | tail -1)
    ERR_SEEN="$DIR/.probe-sqlerr-monitor"; key="$SQLERR|$PING"
    if [ "$key" != "$(head -1 "$ERR_SEEN" 2>/dev/null)" ] \
       || [ $(( $(date +%s) - $(stat -c %Y "$ERR_SEEN" 2>/dev/null || echo 0) )) -ge 3600 ]; then
      echo "$key" > "$ERR_SEEN"
      if [ "$PING" = 1 ]; then escalate "*** PROBE QUERY ERROR *** collection probe fails with: $SQLERR — DB answers SELECT 1; yield NOT measured. Fix the failing table. (repeats hourly while unchanged)"
      else escalate "*** PROBE-FAIL *** probe errored ($SQLERR) AND SELECT 1 failed — DB unreachable/wedged. COLLECTION PRESUMED DOWN."; fi
    else say "probe query error unchanged (alerted <1h ago): $SQLERR"; fi
    OUT=""; SKIP_FAIL=1
  else SKIP_FAIL=0; fi
  if [ -n "$OUT" ]; then
    AGE=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$1);print $1}')
    C15=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$2);print $2}')
    NEW=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$3);print $3}')
    IG=$(echo  "$OUT" | awk -F'|' '{gsub(/ /,"",$4);print $4}')
    SNAP=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$5);print $5}')
    AGEI=${AGE%.*}; SNAPI=${SNAP%.*}
    if [ "${AGEI:-9999}" -gt "$CAP_MAX_MIN" ] 2>/dev/null; then
      escalate "*** CAPTURE DEAD *** nothing captured for ${AGE}min — COLLECTION IS DOWN. NEW reactors/hr=$NEW ig_NEW_likers/hr=$IG | $(proxy_cause)"
    elif [ "${C15:-0}" -eq 0 ] 2>/dev/null; then
      # stall-diag: snapshot debugger/offscreen state now; a restart destroys it (2026-10-19 21:07 stall)
      escalate "*** CAPTURE STALLED *** 0 captures in 15m (cap_age=${AGE}min) | $(proxy_cause) | $(cd "$DIR" && timeout 20 node tools/stall-diag.mjs "${CfT_PORT:-9223}" --line 2>&1 | tail -1)"
    elif [ "${SNAPI:-0}" -gt "$SNAP_MAX_MIN" ] 2>/dev/null; then
      escalate "*** SNAPSHOT STALLED *** snap_age=${SNAP}min while capture is fine (cap_age=${AGE}min) — yield numbers are BLIND until the tick runs"
    elif [ "${NEW:-0}" -lt "$NEW_MIN" ] 2>/dev/null && [ "$(rx_targets)" = "0" ]; then
      # FB REACTIONS OFF BY CONFIG (2026-10-20, the maintainer: every FB target posts-only). No target collects reactions, so 0 new
      # reactors is the intended state, not low yield: log it, never escalate. Any target with collect_reactions=1
      # brings the yield alarms back unchanged.
      say "FB reactions intentionally off (no enabled target has collect_reactions=1) — FB yield alarm skipped; ig_NEW_likers/hr=${IG:-?}"
    elif [ "${NEW:-0}" -lt "$NEW_MIN" ] 2>/dev/null; then
      # SUPPLY-LIMITED (2026-10-14), same rule as collection-alarm: with 0 claimable reaction jobs and no FB post
      # page due, low FB yield is a drained backlog waiting for the next posts pass — escalate it at most hourly.
      # Work available (claimable jobs or a due page) => LOW-YIELD escalates every cycle, as before.
      SUP=$(timeout 60 node "$DIR/tools/db.mjs" -tA "SELECT (SELECT COUNT(*) FROM fb_reaction_queue_score sc LEFT JOIN fb_reaction_dialog_state d ON d.feedback_target_id = sc.feedback_id WHERE COALESCE(d.dialog_ended,0)=0 AND COALESCE(sc.captured,0) < CASE WHEN COALESCE(sc.expected_reactions,0) <= 1 THEN 1 ELSE CAST(sc.expected_reactions*0.9 AS INTEGER) END AND (sc.last_collected_at IS NULL OR (julianday('now')-julianday(sc.last_collected_at))*24.0 >= sc.revisit_hours) AND (sc.last_collected_at IS NULL OR sc.score >= COALESCE((SELECT CAST(value AS REAL) FROM _meta WHERE key='fb_reaction_min_score'),0.001)) AND sc.target_url IN (SELECT url FROM fb_collection_target WHERE enabled=1 AND collect_reactions=1)) || '|' || (SELECT COUNT(*) FROM fb_collection_target WHERE enabled=1 AND collect_posts=1 AND (last_visited_at IS NULL OR (julianday('now')-julianday(last_visited_at))*24.0 >= revisit_hours))" 2>/dev/null | head -1)
      CLAIMABLE=${SUP%%|*}; DUEPAGES=${SUP#*|}
      if [ "${CLAIMABLE:-1}" = "0" ] && [ "${DUEPAGES:-1}" = "0" ]; then
        SL="$DIR/.supply-limited-monitor"
        if [ $(( $(date +%s) - $(stat -c %Y "$SL" 2>/dev/null || echo 0) )) -ge 3600 ]; then
          touch "$SL"
          escalate "FB SUPPLY-LIMITED: NEW reactors/hr=$NEW (no claimable reaction work, no FB post page due — waits for the next posts pass) ig_NEW_likers/hr=$IG caps15=$C15 cap_age=${AGE}min"
        else
          say "supply-limited: NEW reactors/hr=$NEW ig_NEW_likers/hr=$IG caps15=$C15 cap_age=${AGE}min (hourly notice already sent)"
        fi
      else
        escalate "LOW-YIELD: NEW reactors/hr=$NEW (threshold $NEW_MIN) ig_NEW_likers/hr=$IG caps15=$C15 cap_age=${AGE}min claimable=${CLAIMABLE:-?} pages_due=${DUEPAGES:-?}"
      fi
    else
      say "ok: NEW reactors/hr=$NEW ig_NEW_likers/hr=$IG caps15=$C15 cap_age=${AGE}min snap_age=${SNAP}min"
    fi
    # EXTERNAL PRIORITY LISTS (2026-10-16): a configured list whose last fetch FAILED, or that has not refreshed in
    # >70 min (two missed 30-min runs), means collection is silently back on the plain yield order. Escalate once
    # per distinct problem (signature file), and once when it recovers.
    PL=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT group_concat(substr(c.key,19) || ':' || CASE WHEN s.value IS NULL THEN 'never-fetched' WHEN json_extract(s.value,'$.ok') = 0 THEN 'FAILED ' || COALESCE(json_extract(s.value,'$.error'),'?') WHEN (julianday('now') - julianday(replace(substr(json_extract(s.value,'$.at'),1,19),'T',' '))) * 1440 > 70 THEN 'stale since ' || json_extract(s.value,'$.at') ELSE 'ok' END, ' | ') FROM _meta c LEFT JOIN _meta s ON s.key = 'priority_list_status:' || substr(c.key,19) WHERE c.key LIKE 'priority_list_url:%' AND c.value <> ''" 2>/dev/null | head -1)
    PLSIG="$DIR/.priority-list-alert"
    if echo "$PL" | grep -qE 'FAILED|stale|never-fetched'; then
      if [ "$(cat "$PLSIG" 2>/dev/null)" != "$PL" ]; then echo "$PL" > "$PLSIG"
        escalate "PRIORITY LIST PROBLEM: $PL — liker/reactor priority is falling back to plain yield order. Check _meta priority_list_status:<app> and the list URL."
      fi
    elif [ -s "$PLSIG" ]; then : > "$PLSIG"; escalate "PRIORITY LIST OK again: $PL"
    fi
  elif [ "$SKIP_FAIL" != 1 ]; then
    escalate "*** PROBE-FAIL *** DB unreachable >115s — Chrome down or DB wedged. COLLECTION PRESUMED DOWN."
  fi
  # IG REST LIKER HOLD WATCH (2026-10-14). The liker fetch pace was raised 4/h -> 5/h as a watched trial;
  # Instagram refusing it (checkpoint/HTML instead of JSON) arms likers:rest:hold:<why>. Alert ONCE per new
  # hold mark — that is the signal to go back to the 15-min gap (apps/instagram REST_MIN_GAP_MS).
  HOLD=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT MAX(id) || '|' || COUNT(*) || '|' || COALESCE(MAX(phase),'') FROM ig_collector_diag WHERE id > (SELECT MAX(id) - 20000 FROM ig_collector_diag) AND at >= datetime('now','-60 minutes') AND phase LIKE 'likers:rest:hold%'" 2>/dev/null | head -1)
  # THE OUTCOME, NOT THE HOLD (12-12, #65). REST has answered 404 every day since 12-08: the endpoint is gone, likers
  # come through the in-page dialog query, and the collector re-probes REST once a day, so a hold mark is now the
  # expected daily result and alarmed every morning for nothing. Escalate a new hold only when NO liker capture (REST or
  # dialog) landed in the last hour; otherwise log it in this pane.
  HOLD_ID=${HOLD%%|*}
  if [ -n "$HOLD_ID" ] && [ "$HOLD_ID" != "${LAST_HOLD_ID:-}" ]; then
    LAST_HOLD_ID=$HOLD_ID
    LIKCAPS=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT COUNT(*) FROM r WHERE id > (SELECT MAX(id) - 30000 FROM r) AND op IN ('IGRestMediaLikers','PolarisPostLikedByListDialogQuery') AND ts >= datetime('now','-60 minutes')" 2>/dev/null | head -1)
    if [ "${LIKCAPS:-0}" -gt 0 ] 2>/dev/null; then
      say "ok: IG REST hold (${HOLD#*|}) while $LIKCAPS liker captures landed in the last hour (dialog path) — no alarm"
    else
      escalate "IG LIKERS STALLED — REST hold (${HOLD#*|}) and ZERO liker captures (REST or dialog) in the last hour (probe: '${LIKCAPS:-no answer}'). The dialog path is the main route since REST went 404 (12-08); check the IG worker and ig_collector_diag likers:* marks."
    fi
  fi
  # IG FOLLOW JOB (2026-10-20, board #34): an action block / challenge on the follow account stops follows for the
  # day (follow:BLOCKED mark) and risks the same session's liker collection — alert ONCE per new block mark.
  FB_=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT MAX(id) || '|' || COALESCE(MAX(phase),'') FROM ig_collector_diag WHERE id > (SELECT MAX(id) - 20000 FROM ig_collector_diag) AND at >= datetime('now','-60 minutes') AND phase LIKE 'follow:BLOCKED%'" 2>/dev/null | head -1)
  FB_ID=${FB_%%|*}
  if [ -n "$FB_ID" ] && [ "$FB_ID" != "${LAST_FOLLOW_BLOCK_ID:-}" ]; then
    LAST_FOLLOW_BLOCK_ID=$FB_ID
    escalate "IG FOLLOW BLOCKED — ${FB_#*|} — follows stopped until tomorrow 09:00 IL (_meta ig_follow_block_reason). Check the IG liker collector on the same session, note it on board #34."
  fi
  # IMPORT LISTS (import_remote): a failed poll keeps the last good rows, so a broken source is silent — alert
  # once per distinct failure signature, and once on recovery.
  IMP=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT group_concat(COALESCE(json_extract(s.value,'$.name'),i.name) || ':' || CASE WHEN s.value IS NULL THEN 'never-fetched' WHEN json_extract(s.value,'$.ok') = 0 THEN 'FAILED ' || COALESCE(json_extract(s.value,'$.error'),'?') ELSE 'ok' END, ' | ') FROM import_remote i LEFT JOIN _meta s ON s.key = 'import_remote_status:' || i.id WHERE i.enabled = 1" 2>/dev/null | head -1)
  IMPSIG="$DIR/.import-list-alert"
  if echo "$IMP" | grep -q 'FAILED'; then
    if [ "$(cat "$IMPSIG" 2>/dev/null)" != "$IMP" ]; then echo "$IMP" > "$IMPSIG"
      escalate "IMPORT LIST PROBLEM: $IMP — the app keeps working from the last good list. Check _meta import_remote_status:<id>."
    fi
  elif [ -s "$IMPSIG" ]; then : > "$IMPSIG"; escalate "IMPORT LIST OK again: $IMP"
  fi
  # STALE SERVICE WORKER (2026-11-28): Chrome can keep running a cached OLD extension service worker across builds
  # and restarts while the DB worker is current, so running_build_sha looks right and every merged SW change silently
  # does nothing (44 h on one host: a capture filter and an alarm never ran). build.sh checks only right after its own
  # start, so check every cycle here. Two stale cycles in a row escalate, then hourly while it lasts (one stale cycle
  # can be a build in progress); a build stamped <180 s ago (.build-running) is skipped. Alert only: the fix (stamp +1 ms, the SW's own safe reload) is
  # the agent's call, never done silently here.
  BR_AGE=$(( $(date +%s) - $(cat "$DIR/.build-running" 2>/dev/null || echo 0) ))
  if [ "$BR_AGE" -ge 180 ]; then
    BC=$(timeout 60 bash "$DIR/tools/build-check.sh" 2>&1); BC_RC=$?
    if [ "$BC_RC" -eq 2 ]; then
      SW_STALE_N=$(( ${SW_STALE_N:-0} + 1 ))
      [ $(( SW_STALE_N % 6 )) -eq 2 ] && escalate "*** SW STALE *** the extension service worker is on OLD code: $BC — merged SW changes are NOT running. Fix: bump dist/build-stamp.txt by 1 ms (the SW's own safe reload), then re-run tools/build-check.sh."
    else
      [ "${SW_STALE_N:-0}" -ge 2 ] && escalate "SW STALE cleared: $BC"
      SW_STALE_N=0
    fi
  fi
  sleep "$INTERVAL"
done
