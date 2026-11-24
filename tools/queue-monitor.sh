#!/bin/bash
# Auto-collect queue monitor.
#
# Runs continuously. Every $INTERVAL seconds it checks each ENABLED auto-collect queue: if the
# queue has outstanding (due) work but its DONE count has NOT increased since the previous check,
# it is STALLED — and we NOTIFY the Claude pane (same channel ext-health.sh uses) so it can look.
#
# A queue is "enabled" when the master autocollect flag (_meta.fb_autocollect) is on AND that
# queue's own flag is on (fb_collect_<queue>, default on). We only alert on a queue that (a) is
# enabled, (b) has due work, and (c) made zero progress across a full interval — so a naturally
# empty or paused queue never pages.
#
# Usage: bash tools/queue-monitor.sh            # default 300s interval
#        INTERVAL=120 bash tools/queue-monitor.sh
#
# Run it as a tmux worker so it survives and pings Claude unattended:
#   tmux new-window -n qmon "bash tools/queue-monitor.sh 2>&1 | tee /tmp/qmon.log ; bash"

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR" || exit 1
PSQL="$DIR/psql"
INTERVAL="${INTERVAL:-300}"          # seconds between checks
STALL_STRIKES="${STALL_STRIKES:-2}"  # consecutive stalled checks before we notify (avoid one-off blips)

notify() { source "$DIR/tmux.sh" 2>/dev/null && notify_claude "$1"; }

sq() { timeout 20 "$PSQL" -tA "$1" 2>/dev/null; }

# ---- Queue definitions ----
# Each queue: KEY | queue-flag _meta key | SQL for DONE count | SQL for DUE count.
# DONE = units completed; DUE = units still outstanding. Add a line per app/queue here.
declare -A QUEUE_FLAG DONE_SQL DUE_SQL
QUEUE_FLAG[fb_reactions]='fb_collect_reactions'
DONE_SQL[fb_reactions]="SELECT count(*) FROM fb_reaction_queue WHERE reactor_count IS NOT NULL"
# DUE must match the collector's ACTUAL claim predicate (claimReactionJob) — a row is only
# claimable when reactor_count IS NULL AND it's out of its revisit cooldown. Counting bare
# 'reactor_count IS NULL' cried STALL for hours over rows the collector had already tried and
# parked for revisit_hours (24h) — a false alarm: the collector was correctly idle because
# nothing was claimable. Monitor "due" == "claimable NOW", or it pages on non-work.
DUE_SQL[fb_reactions]="SELECT count(*) FROM fb_reaction_queue WHERE reactor_count IS NULL AND (last_collected_at IS NULL OR (julianday('now')-julianday(last_collected_at))*24.0 >= revisit_hours)"

QUEUE_FLAG[fb_posts]='fb_collect_posts'
# posts "done" = timeline-feed responses CAPTURED (in r), NOT rows snapshotted. The snapshot only
# fills on the 10-min snapshot alarm, so counting it made the monitor cry STALL while the collector
# was actively capturing posts (they just hadn't snapshotted yet) — a false alarm. r captures move
# in real time, so a genuinely-progressing collector shows a rising count. (r.ts is indexed but this
# is an unbounded count; monitor runs every few min so it's acceptable dev-only tooling.)
DONE_SQL[fb_posts]="SELECT count(*) FROM r WHERE req_body LIKE '%ProfileCometTimelineFeedRefetchQuery%'"
DUE_SQL[fb_posts]="SELECT count(*) FROM fb_collection_target WHERE enabled=1 AND collect_posts=1 AND (last_visited_at IS NULL OR (julianday('now')-julianday(last_visited_at))*24.0>=revisit_hours)"

# Master autocollect gate (app-level). A queue is only monitored while this is '1'.
MASTER_FLAG='fb_autocollect'

# per-queue state across iterations
declare -A LAST_DONE STRIKES

echo "$(date +%T) queue-monitor started (interval=${INTERVAL}s, strikes=${STALL_STRIKES})"

while true; do
  master=$(sq "SELECT value FROM _meta WHERE key='$MASTER_FLAG'")
  if [ "$master" != "1" ]; then
    # autocollection off → nothing to monitor; clear state so a fresh start re-baselines.
    LAST_DONE=(); STRIKES=()
  else
    for q in "${!QUEUE_FLAG[@]}"; do
      qflag=$(sq "SELECT value FROM _meta WHERE key='${QUEUE_FLAG[$q]}'")
      # queue flag default ON (only explicit '0' disables)
      [ "$qflag" = "0" ] && { LAST_DONE[$q]=''; STRIKES[$q]=0; continue; }
      done_now=$(sq "${DONE_SQL[$q]}")
      due_now=$(sq "${DUE_SQL[$q]}")
      # skip if DB query failed (blank) — don't false-alarm on a transient DB hiccup
      [ -z "$done_now" ] && continue
      [ -z "$due_now" ] && continue

      prev="${LAST_DONE[$q]}"
      if [ -z "$prev" ]; then
        # first observation → just baseline
        LAST_DONE[$q]="$done_now"; STRIKES[$q]=0
        echo "$(date +%T) [$q] baseline done=$done_now due=$due_now"
        continue
      fi

      if [ "$due_now" -gt 0 ] 2>/dev/null && [ "$done_now" = "$prev" ]; then
        STRIKES[$q]=$(( ${STRIKES[$q]:-0} + 1 ))
        echo "$(date +%T) [$q] STALLED done=$done_now (unchanged) due=$due_now strike=${STRIKES[$q]}/$STALL_STRIKES"
        if [ "${STRIKES[$q]}" -ge "$STALL_STRIKES" ]; then
          notify "auto-collect queue '$q' STALLED — done=$done_now unchanged for $(( STRIKES[$q]*INTERVAL ))s while $due_now still due. Collection not progressing; check the collector/driver."
          STRIKES[$q]=0   # reset so we don't spam every interval; re-alert after another full stall
        fi
      else
        # progressed (or nothing due) → reset
        [ "$done_now" != "$prev" ] && echo "$(date +%T) [$q] OK done=$prev→$done_now due=$due_now"
        LAST_DONE[$q]="$done_now"; STRIKES[$q]=0
      fi
    done
  fi
  sleep "$INTERVAL"
done
