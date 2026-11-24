#!/usr/bin/env bash
# UI ERROR MONITOR — every error the dashboard SHOWS reaches the agent as it happens (user, 2026-10-08:
# "lots of errors at …?eview=snapshots … create a worker that sends these here via send-keys as they
# arrive"). The dashboard host records each displayed error into the DB `log` table (source 'ui', see
# src/dashboard-host/main.js); this tails new rows by id (PK — a cheap indexed seek, never a scan) and
# forwards them via notify-agent.sh, identical texts collapsed with a count.
# Start: source ./tmux.sh && start ui-error-monitor     Heartbeat: .monitor-heartbeats/ui-error-monitor
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
STATE="${STATE:-$DIR/.ui-error-wm}"
INTERVAL="${INTERVAL:-20}"
MAX_LINES="${MAX_LINES:-8}"            # distinct errors per alert; the rest summarised as "+N more"
REPEAT_S="${REPEAT_S:-3600}"            # the same distinct error escalates at most once per hour
SEEN="$DIR/.ui-error-seen"               # key epoch — last escalation per distinct error text
mkdir -p "$HB_DIR"
say() { echo "[ui-error-monitor $(date +%H:%M:%S)] $*"; }
escalate() { bash "$DIR/tools/notify-agent.sh" "$*" >/dev/null 2>&1 || true; say "ESCALATED: $*"; }
q() { timeout 60 node "$DIR/tools/db.mjs" -tA "$1" 2>/dev/null; }

# First start: begin at the current end of the log (alert on NEW errors, not history).
if [ ! -s "$STATE" ]; then
  top=$(q "SELECT COALESCE(MAX(id),0) FROM log" | head -1 | tr -d '[:space:]')
  [ -n "$top" ] && echo "$top" > "$STATE"
fi
say "started (interval ${INTERVAL}s, from log id $(cat "$STATE" 2>/dev/null || echo ?))"
while true; do
  touch "$HB_DIR/ui-error-monitor"
  wm=$(cat "$STATE" 2>/dev/null || echo 0); wm=${wm:-0}
  rows=$(q "SELECT id, replace(replace(msg, char(10), ' '), char(9), ' ') FROM log WHERE id > $wm AND source = 'ui' ORDER BY id LIMIT 500" | tr '|' '\t')
  if [ -n "$rows" ]; then
    last=$(echo "$rows" | tail -1 | cut -f1)
    summary=$(echo "$rows" | cut -f2- | sort | uniq -c | sort -rn)
    # REPEAT SUPPRESSION (2026-10-17): one stale dashboard tab produced the SAME error every few minutes for a
    # day. A distinct error text (digits stripped) is escalated at most once per REPEAT_S; repeats inside that
    # window are only logged here. A NEW kind of error always escalates at once.
    now_s=$(date +%s); kept=""; skipped=0
    while read -r cnt text; do
      [ -z "$text" ] && continue
      key=$(printf '%s' "$text" | sed 's/[0-9]//g' | md5sum | cut -c1-12)
      lastat=$(grep -m1 "^$key " "$SEEN" 2>/dev/null | cut -d' ' -f2)
      if [ -n "$lastat" ] && [ $(( now_s - lastat )) -lt "$REPEAT_S" ]; then skipped=$((skipped + cnt)); continue; fi
      kept+="$cnt"$'\t'"$text"$'\n'
      { grep -v "^$key " "$SEEN" 2>/dev/null; echo "$key $now_s"; } > "$SEEN.tmp" && mv "$SEEN.tmp" "$SEEN"
    done <<< "$summary"
    if [ -n "$kept" ]; then
      n=$(printf '%s' "$kept" | grep -c .); total=$(echo "$rows" | wc -l)
      msg="*** UI ERRORS ($total new, $n distinct) *** "
      while IFS=$'\t' read -r cnt text; do [ -n "$text" ] && msg+="• ${cnt}× ${text:0:300} "; done <<< "$(printf '%s' "$kept" | head -"$MAX_LINES")"
      [ "$n" -gt "$MAX_LINES" ] && msg+="• +$((n - MAX_LINES)) more distinct (SELECT msg FROM log WHERE source='ui' AND id > $wm) "
      [ "$skipped" -gt 0 ] && msg+="(+${skipped} repeat(s) of already-reported errors suppressed) "
      escalate "$msg"
    else
      say "suppressed ${skipped} repeat(s) of errors already reported within $((REPEAT_S / 60)) min"
    fi
    [ -n "$last" ] && echo "$last" > "$STATE"
  fi
  sleep "$INTERVAL"
done
