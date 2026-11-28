#!/usr/bin/env bash
# HEAP WATCH (2026-11-08): samples the extension's JS heaps every INTERVAL s into .heap-watch/heap.log (read-only CDP
# Runtime.getHeapUsage, no injection). Why: the extension renderer died of V8 OOM 5 times in 3 days (11-06 11:24Z,
# 15:03Z, 19:34Z, 22:14Z; 11-08 00:45Z, 09:06Z). The 11-06 22:14Z and 11-08 09:06Z ones grew for hours (2.9 GB / 1.5 GB
# live in the offscreen main thread). Escalates to Claude when offscreen-main passes HEAP_ALERT_MB so it can be
# profiled BEFORE the crash. A dev observation tool, not a shipped feature. Worker: WORKERS[heap-watch].
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; cd "$DIR"
INTERVAL="${INTERVAL:-600}"; HEAP_ALERT_MB="${HEAP_ALERT_MB:-1000}"
# #320: the OOMs are sudden (no trend in 30 s samples), so a spike past HEAP_SPIKE_MB starts a 60 s sampling heap profile
# in the background (tools/heap-spike-profile.mjs -> .heap-watch/spike-*.txt), at most once per HEAP_SPIKE_COOLDOWN s.
HEAP_SPIKE_MB="${HEAP_SPIKE_MB:-450}"; HEAP_SPIKE_COOLDOWN="${HEAP_SPIKE_COOLDOWN:-1800}"; last_spike=0
HB="$DIR/.monitor-heartbeats/heap-watch"; LOG="$DIR/.heap-watch/heap.log"
mkdir -p "$(dirname "$HB")" "$(dirname "$LOG")"
say() { echo "[heap-watch $(date -u +%T)] $*"; }
alerted=0
say "started (interval ${INTERVAL}s, alert at ${HEAP_ALERT_MB} MB offscreen-main)"
while true; do
  touch "$HB"
  out=$(CDP_PORT="${CfT_PORT:-9223}" timeout 60 node "$DIR/tools/heap-sample.mjs" 2>&1)
  echo "$out" >> "$LOG"
  mb=$(echo "$out" | awk '$2=="offscreen-main"{print $3}')
  say "offscreen-main=${mb:-?} MB | $(echo "$out" | awk '$2!="offscreen-main"{printf "%s=%s ", $2, $3}')"
  if [[ "${mb:-0}" =~ ^[0-9]+$ ]] && [ "$mb" -ge "$HEAP_SPIKE_MB" ] && [ $(( $(date +%s) - last_spike )) -ge "$HEAP_SPIKE_COOLDOWN" ]; then
    last_spike=$(date +%s); say "offscreen-main ${mb} MB >= ${HEAP_SPIKE_MB}: starting a spike heap profile"
    ( CDP_PORT="${CfT_PORT:-9223}" timeout 180 node "$DIR/tools/heap-spike-profile.mjs" 2>&1 | sed 's/^/[heap-spike] /' ) &
  fi
  if [[ "${mb:-0}" =~ ^[0-9]+$ ]] && [ "$mb" -ge "$HEAP_ALERT_MB" ]; then
    if [ "$alerted" = 0 ]; then bash "$DIR/tools/notify-agent.sh" "HEAP WATCH: offscreen main heap ${mb} MB (>= ${HEAP_ALERT_MB}) — growing toward OOM; profile it now (see .heap-watch/heap.log)" >/dev/null 2>&1; alerted=1; fi
  else alerted=0; fi
  sleep "$INTERVAL"
done
