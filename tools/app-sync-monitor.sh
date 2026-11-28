#!/usr/bin/env bash
# APP SYNC MONITOR — on a DEV instance, an app upgrade that does not flow automatically is the agent's
# job (user, 2026-10-08: "whenever we detect a merge conflict/divergence, this must be escalated to you
# ... step in and merge and fix"). Auto-pull fast-forwards / clean-merges peer app heads by itself; it
# HALTS on conflicts and cannot proceed if auto-pull is off, so a peer's newer app can sit unabsorbed
# forever (that is exactly how instagram diverged unnoticed). Rule: if a trusted peer advertises an app
# head that differs from ours, and that SAME pair (peer head, our head) persists for STUCK_MIN, escalate
# every cycle until it changes — the agent then pulls the peer branch and merges by hand.
# Also alarms when no peer-wide trusted auto-pull row exists (upgrades would never flow).
# Start: source ./tmux.sh && start app-sync-monitor     Heartbeat: .monitor-heartbeats/app-sync-monitor
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
STATE="${STATE:-$DIR/.app-sync-state}"
INTERVAL="${INTERVAL:-600}"
STUCK_MIN="${STUCK_MIN:-45}"
mkdir -p "$HB_DIR"; touch "$STATE"
say() { echo "[app-sync-monitor $(date +%H:%M:%S)] $*"; }
escalate() { bash "$DIR/tools/notify-agent.sh" "$*" >/dev/null 2>&1 || true; say "ESCALATED: $*"; }
q() { timeout 60 node "$DIR/tools/db.mjs" -tA "$1" 2>/dev/null | head -1 | tr -d '[:space:]'; }

say "started (interval ${INTERVAL}s, stuck after ${STUCK_MIN}min)"
while true; do
  touch "$HB_DIR/app-sync-monitor"
  P=()
  heads=$(CfT_PORT="${CfT_PORT:-9224}" timeout 90 node "$DIR/tools/peer-heads.mjs" 2>/dev/null || true)
  if [ -z "$heads" ]; then say "peer-heads unavailable (Chrome/DB down?) — skipping"; sleep "$INTERVAL"; continue; fi
  [ "$(q "SELECT COUNT(*) FROM p2p_auto_pull WHERE slug='*' AND enabled=1")" = "0" ] && \
    P+=("NO trusted peer-wide auto-pull row — peer app upgrades will never flow (p2p:set-auto-pull peerId slug='*')")
  # TRUSTED PEERS ONLY (2026-11-26). Since the public code room, peer-heads also lists strangers (any install that
  # joins it). We only ever absorb app revs from peers with an enabled p2p_auto_pull row, so only those can need a
  # merge here; a stranger's head is not ours to merge (pale-rook, an untrusted public peer, alarmed hourly on tiktok).
  trusted=$(timeout 60 node "$DIR/tools/db.mjs" -tA "SELECT peer_label FROM p2p_auto_pull WHERE enabled=1 AND peer_label IS NOT NULL" 2>/dev/null | tr -d '\r')
  now=$(date +%s); newstate=""
  while IFS=$'\t' read -r who peer slug phead; do
    [ "$who" = "peer" ] || continue
    printf '%s\n' "$trusted" | grep -qxF "$peer" || continue   # not a trusted peer (see above)
    lhead=$(echo "$heads" | awk -F'\t' -v s="$slug" '$1=="local" && $3==s {print $4; exit}')
    [ -z "$lhead" ] && continue                  # app not installed here — not ours to absorb
    [ "$phead" = "$lhead" ] && continue
    # PEER BEHIND US is the PEER's job, not ours: its head is already in our history (we just committed
    # past it). Only a peer head we do NOT contain needs absorbing. (2026-10-18: alarmed hourly on engine
    # "peer at fbea2e1, ours 8035283" — fbea2e1 was our own parent.)
    repo="$DIR/apps/$slug"; [ "$slug" = "engine" ] && repo="$DIR"
    git -C "$repo" merge-base --is-ancestor "$phead" "$lhead" 2>/dev/null && continue
    # ACROSS THE GRAFT (#185 cutover): our public root replaced the private tip recorded in p2p_code_graft.extra_parent.
    # A peer still at (or behind) that old tip is already absorbed, though native git can't see it (no replace refs).
    ep=$(q "SELECT extra_parent FROM p2p_code_graft WHERE app='$slug'")
    [ -n "$ep" ] && git -C "$repo" merge-base --is-ancestor "$phead" "$ep" 2>/dev/null && continue
    key="$peer|$slug|$phead|$lhead"
    since=$(awk -F'\t' -v k="$key" '$1==k {print $2; exit}' "$STATE"); since=${since:-$now}
    newstate+="$key"$'\t'"$since"$'\n'
    mins=$(( (now - since) / 60 ))
    [ "$mins" -ge "$STUCK_MIN" ] && P+=("app $slug: peer $peer at ${phead:0:8}, ours ${lhead:0:8} — unchanged ${mins}min (diverged/conflict or not pulled). Pull the peer branch (p2p:pull-peer-branch), merge in apps/$slug, push, re-enable")
  done <<< "$heads"
  printf '%s' "$newstate" > "$STATE"
  if [ "${#P[@]}" -gt 0 ]; then
    msg="*** APP SYNC NEEDS MERGE (${#P[@]}) *** "; for p in "${P[@]}"; do msg+="• $p "; done
    escalate "$msg"
  else
    say "ok: all installed apps match their peers (or are converging)"
  fi
  sleep "$INTERVAL"
done
