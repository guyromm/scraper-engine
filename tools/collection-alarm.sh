#!/bin/bash
# COLLECTION ALARM — the durable replacement for the session-bound "Monitor event" bridge.
#
# WHY THIS EXISTS: the agent had been surfacing collection health via an AGENT-SIDE monitor that
# lived and died with one assistant session. It looked like a watchdog in the transcript, but it was
# decoration: when the session ended, the alarms stopped while the real workers kept running silently.
# The user's standing rule is EVERY PERSISTENT PROCESS IS A TMUX WORKER — monitors included. This is
# that worker. It owes nothing to any agent session.
#
# WHAT IT DOES that collection-monitor does not: collection-monitor PRINTS to its own pane, which
# nobody is looking at. This one ESCALATES — it writes a visible alarm into the user's active tmux
# window (display-message + a bell) so a dead pipeline is impossible to miss without reading logs.
#
# IT ALARMS ON:
#   - capture age  > CAP_MAX_MIN        => collection is DOWN (the #1 emergency)
#   - FB NEW reactors/hr < NEW_MIN      => running but producing nothing new (yield, not liveness —
#                                          re-collecting known reactors is waste, never progress)
#   - any monitor heartbeat missing/stale, incl. the meta-monitor's own
#   - DB unreachable (probe timeout)    => presumed down, never assumed fine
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
INTERVAL="${INTERVAL:-300}"
CAP_MAX_MIN="${CAP_MAX_MIN:-20}"
NEW_MIN="${NEW_MIN:-100}"
STALE_S="${STALE_S:-2400}"
# Heartbeats that must be fresh. watchdog is included so the WATCHMAN'S OWN DEATH is detectable.
WATCH_HB="${WATCH_HB:-capture watchdog}"

say() { echo "[collection-alarm $(date +%H:%M:%S)] $*"; }

# Escalate: type the alarm straight into the Claude pane (the agent is who ACTS on it), plus the
# status-bar flash + bell as a human-facing extra. RULE: a monitor MUST reach the running Claude via
# notify-agent.sh (send-keys to the Claude window) — display-message alone vanishes and nobody acts.
shout() {
  say "$*"
  # Monitors are FOR CLAUDE AND CLAUDE ALONE: escalate ONLY into the running Claude window via
  # notify-agent.sh (send-keys). NO display-message/status-bar flash — that targets the user, who is
  # not who fixes a dead collector. Claude is. The user-facing flash is removed deliberately.
  bash "$DIR/tools/notify-agent.sh" "COLLECTION ALARM: $*" >/dev/null 2>&1 || true
}

# CANDIDATE-FIRST (2026-08-12) — see the same rewrite + rationale in tools/reactions-monitor.sh.
# This monitor runs every 5 MINUTES, and the old unbounded form (MIN(seen_at) over all 2.23M
# reaction rows) measured 12.0s — the single most frequent heavy query on the DB, from the very
# script whose job is to notice the DB being busy. 12.0s -> 7.5s, identical counts.
# The global MIN stays GLOBAL (only the candidate set is narrowed to today) so a reactor is never
# called "new" just because its first sighting fell outside the window.
# CANDIDATES REACH BACK TO THE EARLIER OF MIDNIGHT AND THE WIDEST WINDOW (2026-10-08). Bounded to
# date('now') alone, the set was EMPTY just after 00:00 UTC, so every hourly "new" count read 0 and
# LOW-YIELD fired at 00:01 while 94 reaction + 5 liker captures had landed in the last 20 min.
# MATERIALIZED (12-12, #65): the per-reactor 'first seen' CTEs are counted several times below; without it SQLite
# re-ran every correlated MIN(seen_at) lookup per count (query plan), 5.8-13.7 s per pass by the afternoon.
SQL="WITH fb_cand AS (SELECT DISTINCT feedback_target_id AS ft, id AS rid
                        FROM fb_reactions_snapshot INDEXED BY fb_reactions_snapshot_page_hist_idx
                       WHERE seen_at >= MIN(date('now'), datetime('now','-60 minutes')) AND id IS NOT NULL),
          fb AS MATERIALIZED (SELECT c.ft||'|'||c.rid AS k,
                        (SELECT MIN(s.seen_at) FROM fb_reactions_snapshot s
                          WHERE s.feedback_target_id = c.ft AND s.id = c.rid) AS f
                   FROM fb_cand c)
SELECT (SELECT ROUND((julianday('now')-julianday(MAX(ts)))*1440,1) FROM r WHERE ts IS NOT NULL),
       (SELECT COUNT(*) FROM r WHERE ts>=datetime('now','-15 minutes')),
       (SELECT COUNT(*) FROM fb WHERE f>=datetime('now','-60 minutes')),
       (SELECT COUNT(*) FROM fb WHERE f>=date('now')),
       -- BOT WALL. The engine sets _meta.bot_wall_state when worker tabs hit a captcha
       -- (validate.perfdrive.com) and DELETES it once a retry gets through; while it is set the app
       -- is backing off (tabs closed, doubling cooldown), i.e. NOT collecting.
       (SELECT COALESCE((SELECT value FROM _meta WHERE key='bot_wall_state'),'')) AS bw,
       -- FB SESSION WALL. The FB collector sets _meta.fb_session_block while its tab sits on a /checkpoint/
       -- or login page (it then claims and stamps nothing) and deletes it on the first normal page.
       (SELECT COALESCE((SELECT value FROM _meta WHERE key='fb_session_block'),'')) AS sw,
       -- APP WALLS (2026-12-01). An app collector that stops at a wall (captcha / checkpoint / restriction) records it
       -- as _meta.<prefix>_wall (JSON with \"at\") and the human clears the key. The LinkedIn collector's captcha stop
       -- sat 11 h unseen because nothing read li_wall.
       (SELECT COALESCE(group_concat(key || '=' || value, ' ; '),'') FROM _meta WHERE key LIKE '%!_wall' ESCAPE '!') AS aw"

while true; do
  touch "$HB_DIR/alarm"    # heartbeat FIRST, always — even if every probe below fails

  PROBLEMS=""
  for n in $WATCH_HB; do
    f="$HB_DIR/$n"
    if [ ! -f "$f" ]; then
      PROBLEMS="$PROBLEMS ${n}(NO-HEARTBEAT)"
    else
      age=$(( $(date +%s) - $(stat -c %Y "$f") ))
      [ "$age" -gt "$STALE_S" ] && PROBLEMS="$PROBLEMS ${n}(STALE-${age}s)"
    fi
  done
  [ -n "$PROBLEMS" ] && shout "MONITOR DOWN:$PROBLEMS — a watchdog is not running; collection may be dead and UNREPORTED."

  RAW=$(timeout 115 node "$DIR/tools/db.mjs" "$SQL" 2>&1) || true
  OUT=$(echo "$RAW" | sed -n '3p')
  # A QUERY THAT ERRORS IS NOT AN UNREACHABLE DB (2026-10-19). With fb_reactions_snapshot corrupt, this probe
  # (it reads that table) failed with SQLITE_CORRUPT in ~1 s and was reported every cycle as "DB unreachable
  # >115s ... COLLECTION PRESUMED DOWN" while SELECT 1 answered in 200 ms and capture was live. Name the SQL
  # error, check reachability separately, and escalate a given error once per hour instead of every loop.
  SQLERR=$(echo "$RAW" | grep -oE 'SQLITE_[A-Z_]+[^|]{0,80}' | head -1)
  if [ -n "$SQLERR" ]; then
    PING=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT 1" 2>/dev/null | tail -1)
    ERR_SEEN="$DIR/.probe-sqlerr-alerted"; key="$SQLERR|$PING"
    if [ "$key" != "$(head -1 "$ERR_SEEN" 2>/dev/null)" ] \
       || [ $(( $(date +%s) - $(stat -c %Y "$ERR_SEEN" 2>/dev/null || echo 0) )) -ge 3600 ]; then
      echo "$key" > "$ERR_SEEN"
      if [ "$PING" = 1 ]; then
        shout "PROBE QUERY ERROR — the yield probe fails with: $SQLERR. DB itself answers (SELECT 1 ok) — yield NOT measured this cycle; fix the failing table. (repeats hourly while unchanged)"
      else
        shout "PROBE-FAIL — probe errored ($SQLERR) AND SELECT 1 failed — DB unreachable/wedged. COLLECTION PRESUMED DOWN."
      fi
    else
      say "probe query error unchanged (alerted <1h ago): $SQLERR"
    fi
    sleep "$INTERVAL"; continue
  fi
  if [ -z "$OUT" ]; then
    shout "PROBE-FAIL — DB unreachable >115s. Chrome down or DB wedged. COLLECTION PRESUMED DOWN."
  else
    AGE=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$1);print $1}')
    C15=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$2);print $2}')
    NEW=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$3);print $3}')
    TOD=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$4);print $4}')
    BW=$(echo "$OUT" | awk -F'|' '{print $5}' | tr -d ' ')
    SW=$(echo "$OUT" | awk -F'|' '{print $6}' | tr -d ' ')
    AW=$(echo "$OUT" | awk -F'|' '{print $7}' | sed 's/^ *//; s/ *$//')
    # A NON-NUMERIC READ IS A PROBE FAILURE, NOT ZERO YIELD (2026-10-13). When db.mjs returned something
    # other than the result row (an error/timeout line on line 3), the fields parsed EMPTY and the checks
    # below defaulted them with ${NEW:-0} — reporting "only 0 NEW reactors" while FB was producing
    # 3,000-9,000 first-seen reactors an hour (snapshot verified; the same query re-run gave 4,444).
    if ! [[ "$AGE" =~ ^[0-9.]+$ && "$C15" =~ ^[0-9]+$ && "$NEW" =~ ^[0-9]+$ ]]; then
      shout "PROBE-FAIL — unexpected DB result (age='${AGE}' c15='${C15}' new='${NEW}'): $(echo "$OUT" | cut -c1-120). Not judging yield this cycle."
      sleep "$INTERVAL"; continue
    fi
    # A bot wall stops that app's collection. Since 2026-09-24 the extension handles it UNATTENDED
    # (closes the walled tabs, backs off 10min doubling per consecutive wall up to 2h, retries from a
    # fresh tab) — the old "relaunch suspended, a human must clear it" text was stale (fixed 2026-10-09).
    # Report it before the capture checks below: other apps keep capture looking fine meanwhile.
    # Shout on each NEW wall (state "at" changes) and re-remind hourly while it persists — the same
    # unchanged state every cycle was pure repetition (2026-10-09).
    BW_AT=$(echo "${BW:-}" | grep -o '"at":"[^"]*"')
    BW_SEEN="$DIR/.bot-wall-alerted"
    if [ -n "${BW:-}" ] && { [ "$BW_AT" != "$(head -1 "$BW_SEEN" 2>/dev/null)" ] \
         || [ $(( $(date +%s) - $(stat -c %Y "$BW_SEEN" 2>/dev/null || echo 0) )) -ge 3600 ]; }; then
      echo "$BW_AT" > "$BW_SEEN"
      shout "*** BOT WALL / CAPTCHA *** yad2 worker tabs hit validate.perfdrive.com — the extension closed them and retries at retry_at (back-off doubles per consecutive wall, cap 2h). yad2 collection is DOWN until a retry gets through; if streak keeps rising, a human can clear the challenge in a retry tab. state=${BW}"
    fi
    # FB checkpoint / login wall (2026-10-29): the session needs a human; nothing FB collects until then. Shout on a
    # new wall and re-remind hourly, like the bot wall. (10-28: 7.5 h of checkpoint loads went unreported.)
    SW_AT=$(echo "${SW:-}" | grep -o '"at":"[^"]*"')
    SW_SEEN="$DIR/.fb-session-wall-alerted"
    if [ -n "${SW:-}" ] && { [ "$SW_AT" != "$(head -1 "$SW_SEEN" 2>/dev/null)" ] \
         || [ $(( $(date +%s) - $(stat -c %Y "$SW_SEEN" 2>/dev/null || echo 0) )) -ge 3600 ]; }; then
      echo "$SW_AT" > "$SW_SEEN"
      shout "*** FB SESSION WALL *** the FB worker tab is on a checkpoint/login page — FB collection is STOPPED (no claims, no stamps; home retried every 30 min). A human must clear it in the collector's browser. state=${SW}"
    fi
    # Any app wall: shout on a new one (its "at" changes) and re-remind hourly while it stands, like the two above.
    AW_AT=$(echo "${AW:-}" | grep -o '"at":"[^"]*"' | tr '\n' ' ')
    AW_SEEN="$DIR/.app-wall-alerted"
    if [ -n "${AW:-}" ] && { [ "$AW_AT" != "$(head -1 "$AW_SEEN" 2>/dev/null)" ] \
         || [ $(( $(date +%s) - $(stat -c %Y "$AW_SEEN" 2>/dev/null || echo 0) )) -ge 3600 ]; }; then
      echo "$AW_AT" > "$AW_SEEN"
      shout "*** APP WALL *** an app collector stopped at a wall and needs a human (clear the _meta key after looking): $(echo "$AW" | cut -c1-300)"
    fi
    AGEI=${AGE%.*}
    if [ "${AGEI:-9999}" -gt "$CAP_MAX_MIN" ] 2>/dev/null; then
      shout "*** CAPTURE DEAD *** nothing captured for ${AGE}min — COLLECTION IS DOWN. | $(bash "$DIR/tools/proxy-cause.sh")"
    elif [ "${C15:-0}" -eq 0 ] 2>/dev/null; then
      # stall-diag: snapshot debugger/offscreen state now; a restart destroys it (2026-10-19 21:07 stall)
      shout "*** CAPTURE STALLED *** 0 captures in 15m (cap_age=${AGE}min). | $(bash "$DIR/tools/proxy-cause.sh") | $(cd "$DIR" && timeout 20 node tools/stall-diag.mjs "${CfT_PORT:-9223}" --line 2>&1 | tail -1)"
    elif [ "${NEW:-0}" -lt "$NEW_MIN" ] 2>/dev/null && [ "$(rx_targets)" = "0" ]; then
      # FB REACTIONS OFF BY CONFIG (2026-10-20, the maintainer: every FB target posts-only). No target collects reactions, so 0 new
      # reactors is the intended state, not low yield: log it, never escalate. Any target with collect_reactions=1
      # brings the yield alarms back unchanged.
      say "FB reactions intentionally off (no enabled target has collect_reactions=1) — FB yield alarm skipped (IG liker yield: see collection-monitor)"
    elif [ "${NEW:-0}" -lt "$NEW_MIN" ] 2>/dev/null; then
      # SUPPLY-LIMITED vs NOT PRODUCING (2026-10-14). Low yield with NO claimable reaction work and NO FB post
      # page due is not a fault — the reaction backlog is drained and new reactors wait for new posts (the next
      # posts pass). That repeated 'Running but not producing' every 5 min for hours. In that state, report
      # SUPPLY-LIMITED at most hourly; if work EXISTS (claimable jobs or a due page) the alarm fires every cycle.
      # The claimable predicate mirrors apps/facebook reactionClaimableSql (min-score floor 0.001 default).
      SUP=$(timeout 60 node "$DIR/tools/db.mjs" -tA "SELECT (SELECT COUNT(*) FROM fb_reaction_queue_score sc LEFT JOIN fb_reaction_dialog_state d ON d.feedback_target_id = sc.feedback_id WHERE COALESCE(d.dialog_ended,0)=0 AND COALESCE(sc.captured,0) < CASE WHEN COALESCE(sc.expected_reactions,0) <= 1 THEN 1 ELSE CAST(sc.expected_reactions*0.9 AS INTEGER) END AND (sc.last_collected_at IS NULL OR (julianday('now')-julianday(sc.last_collected_at))*24.0 >= sc.revisit_hours) AND (sc.last_collected_at IS NULL OR sc.score >= COALESCE((SELECT CAST(value AS REAL) FROM _meta WHERE key='fb_reaction_min_score'),0.001)) AND sc.target_url IN (SELECT url FROM fb_collection_target WHERE enabled=1 AND collect_reactions=1)) || '|' || (SELECT COUNT(*) FROM fb_collection_target WHERE enabled=1 AND collect_posts=1 AND (last_visited_at IS NULL OR (julianday('now')-julianday(last_visited_at))*24.0 >= revisit_hours))" 2>/dev/null | head -1)
      CLAIMABLE=${SUP%%|*}; DUEPAGES=${SUP#*|}
      if [ "${CLAIMABLE:-1}" = "0" ] && [ "${DUEPAGES:-1}" = "0" ]; then
        SL="$DIR/.supply-limited-alerted"
        if [ $(( $(date +%s) - $(stat -c %Y "$SL" 2>/dev/null || echo 0) )) -ge 3600 ]; then
          touch "$SL"
          shout "FB SUPPLY-LIMITED — ${NEW} new reactors/hr: no claimable reaction work and no FB post page due; new reactors resume after the next posts pass. (Not a fault; repeats hourly while it lasts.)"
        else
          say "low yield ${NEW}/hr but supply-limited (0 claimable, 0 pages due) — hourly notice already sent"
        fi
      else
        shout "LOW YIELD — only ${NEW} NEW reactors in the last hour (threshold ${NEW_MIN}). Running but not producing. (claimable reaction jobs=${CLAIMABLE:-?}, FB post pages due=${DUEPAGES:-?})"
      fi
    else
      say "ok: fb_NEW/hr=$NEW fb_today=$TOD caps15=$C15 cap_age=${AGE}min"
    fi
  fi
  sleep "$INTERVAL"
done
