#!/usr/bin/env bash
# P2P HEAL — dev-instance worker (2026-10-08). When a TRUSTED peer (.dev-instance.json) has not been
# connected for STALL_MIN, run the steps that actually restored connectivity on 2026-10-08, and tell the
# agent via notify-agent.sh (send-keys) about every action and its result:
#   1. TURN probe (turnutils_uclient, UDP + TCP, the creds the engine ships). A "437 Allocation Mismatch"
#      (stale allocations for a peer's NAT 5-tuple — today's root cause: dev-a's UDP allocations failed
#      for ~13s, past the WebRTC handshake timeout) or a failed allocation → if the TURN server is THIS
#      machine, `sudo -n systemctl restart coturn` (needs a NOPASSWD sudoers rule — printed if missing),
#      then re-probe.
#   2. WebTorrent tracker probe from the host + check Chrome's proxy bypass covers the trackers (Chrome
#      runs behind a dev proxy that broke the tracker WebSockets; snapshot data rides on those torrents).
#   3. Restart Chrome (pre-authorized; at most once per CHROME_GAP_MIN) so every room re-joins fresh.
#   4. Re-check after the restart and report whether the peer came back.
# Dev-env only (a consumer install has no coturn/tmux); the shipped extension's own retry is unchanged.
# Start: source ./tmux.sh && start p2p-heal     Heartbeat: .monitor-heartbeats/p2p-heal
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
STATE="${STATE:-$DIR/.p2p-heal-state}"
INTERVAL="${INTERVAL:-300}"           # absent-peer fallback check cadence
EVENT_S="${EVENT_S:-30}"               # handshake-failure (DB log) poll cadence
FAST_GAP_MIN="${FAST_GAP_MIN:-10}"     # min gap between event-triggered heals
COTURN_GAP_MIN="${COTURN_GAP_MIN:-15}" # min gap between coturn restarts
STALL_MIN="${STALL_MIN:-20}"           # trusted peer absent this long → heal
HEAL_GAP_MIN="${HEAL_GAP_MIN:-30}"     # min gap between heal runs
CHROME_GAP_MIN="${CHROME_GAP_MIN:-60}" # min gap between heal-initiated Chrome restarts
# This instance's TURN relay comes from the gitignored .dev-instance.json (iceServers), never from the repo (board #43).
_turn() { node -e 'try{const j=require(process.argv[1]);const t=(j.iceServers||[]).find(e=>/^turns?:/.test([].concat(e.urls)[0]));if(t){const h=[].concat(t.urls)[0].replace(/^turns?:/,"").split(/[:?]/)[0];console.log(h+" "+(t.username||"")+" "+(t.credential||""))}}catch{}' "$DIR/.dev-instance.json"; }
read -r _TH _TU _TP <<<"$(_turn)"
TURN_HOST="${TURN_HOST:-$_TH}"; TURN_USER="${TURN_USER:-$_TU}"; TURN_PASS="${TURN_PASS:-$_TP}"
TRACKERS="${TRACKERS:-tracker.openwebtorrent.com tracker.webtorrent.dev}"
mkdir -p "$HB_DIR"; touch "$STATE"
say() { echo "[p2p-heal $(date +%H:%M:%S)] $*"; }
notify() { bash "$DIR/tools/notify-agent.sh" "P2P HEAL: $*" >/dev/null 2>&1 || true; say "NOTIFIED: $*"; }
st_get() { grep "^$1=" "$STATE" | tail -1 | cut -d= -f2-; }   # values may contain '=' (probe summaries)
st_set() { grep -v "^$1=" "$STATE" > "$STATE.tmp" 2>/dev/null; echo "$1=$2" >> "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; }
trusted() { node -e 'try{const j=require(process.argv[1]);for(const p of j.trustedPeers||[])console.log(p.displayName)}catch{}' "$DIR/.dev-instance.json" 2>/dev/null; }
# PRESENT = seen in discovery (peer-heads) OR live in any DATA room within 3 min (p2p-present, 2026-10-22). Discovery can
# flap while data rooms stay connected (a relay spam-filtered our announces); judging by discovery alone made both
# hosts restart their Chrome for a peer that was still exchanging data.
connected_peers() {
  { CfT_PORT="${CfT_PORT:-9224}" timeout 90 node "$DIR/tools/peer-heads.mjs" 2>/dev/null | awk -F'\t' '$1=="peer"{print $2}'
    CfT_PORT="${CfT_PORT:-9224}" timeout 90 node "$DIR/tools/p2p-present.mjs" 2>/dev/null; } | sort -u; }
turn_probe() {   # $1 = "" (udp) | "-t" (tcp) → prints ok | 437 | fail
  local out; out=$(timeout 40 turnutils_uclient $1 -u "$TURN_USER" -w "$TURN_PASS" -y -n 1 -m 1 "$TURN_HOST" 2>&1)
  if echo "$out" | grep -q "error 437"; then echo 437
  elif echo "$out" | grep -q "Total lost packets 0 "; then echo ok
  else echo fail; fi
}
# No TURN configured (the maintainer, 2026-10-22: no relay, coturn switched off) => nothing local to restart. Without this guard an
# empty TURN_HOST made the grep match any "inet " line and coturn restarts carried on.
turn_is_local() { [ -n "$TURN_HOST" ] && ip -4 addr 2>/dev/null | grep -qw "inet $TURN_HOST"; }

q() { timeout 30 node "$DIR/tools/db.mjs" -tA "$1" 2>/dev/null; }
trusted_absent() { local have; have=$(connected_peers); for p in $(trusted); do echo "$have" | grep -qx "$p" || echo "$p"; done; }
restart_coturn() {   # → "restarted" | "skipped(<why>)"
  turn_is_local || { echo "skipped(TURN not local)"; return; }
  local lc; lc=$(st_get last_coturn); lc=${lc:-0}
  [ $(( ($(date +%s) - lc) / 60 )) -lt "$COTURN_GAP_MIN" ] && { echo "skipped(restarted <${COTURN_GAP_MIN}min ago)"; return; }
  if sudo -n systemctl restart coturn 2>/dev/null; then st_set last_coturn "$(date +%s)"; echo restarted
  else echo "skipped(no sudoers rule: $(whoami) ALL=(root) NOPASSWD: /usr/bin/systemctl restart coturn)"; fi
}
# EVENT PATH (2026-10-08): the engine writes every room-join failure to the DB log (source='p2p',
# 'joinError <room> peer=<id> name=<displayName>: ...'). A failure against a TRUSTED peer → act at once:
# clear the stale TURN allocations (the 437 root cause) + re-announce in every room, instead of waiting for
# the 20-min absent-peer fallback below.
fast_heal_check() {
  local last; last=$(st_get last_log_id); last=${last:-}
  if [ -z "$last" ]; then st_set last_log_id "$(q "SELECT COALESCE(MAX(id),0) FROM log")"; return; fi
  local rows; rows=$(q "SELECT id||'|'||msg FROM log WHERE id > $last AND source='p2p' AND msg LIKE 'joinError%' ORDER BY id LIMIT 50")
  local maxid; maxid=$(q "SELECT COALESCE(MAX(id),$last) FROM log WHERE id > $last")
  # SHORT DATA FILE (2026-12-09, #393/3): the engine logs a closed range whose data file held clearly fewer rows than
  # its ids pair listed (a short seed on the peer). Those rows never come over until the peer re-cuts the range, so
  # every one is escalated, same window as the join errors.
  local short; short=$(q "SELECT msg FROM log WHERE id > $last AND id <= ${maxid:-$last} AND source='p2p' AND msg LIKE 'SHORT DATA FILE%' ORDER BY id LIMIT 5")
  [ -n "$short" ] && notify "P2P SHORT DATA FILE (#393/3), the peer must re-cut: $(echo "$short" | tr '\n' ' ' | cut -c1-600)"
  [ -n "$maxid" ] && st_set last_log_id "$maxid"
  [ -z "$rows" ] && return
  local names ids hit="" hitpid=""
  names=$(trusted | tr 'A-Z' 'a-z')
  ids=$(q "SELECT group_concat(peer_id,' ') FROM p2p_auto_pull WHERE enabled=1")
  while IFS='|' read -r rid msg; do
    pid=$(echo "$msg" | sed -n 's/.*peer=\([^ :]*\).*/\1/p'); nm=$(echo "$msg" | sed -n 's/.* name=\([^ :]*\).*/\1/p' | tr 'A-Z' 'a-z')
    # A peer's id rotates on every restart and its display name is only learnt over a SUCCESSFUL connection,
    # so a failing trusted peer usually shows up as an unknown id with name=<id prefix>. Count such an UNNAMED
    # peer as trusted ALWAYS (2026-10-19). It used to count only while a trusted peer was already absent, but the
    # failures come first: at 10:41 dev-a (as coBgMvWM) failed ICE in every room while presence still listed it,
    # the verdict was 'none with a trusted peer', and both sides stayed disconnected until a manual restart at
    # 10:56. The fast heal (coturn restart + re-announce) is cheap, so a false positive costs nothing.
    unnamed=0; [ -n "$pid" ] && [ "$nm" = "$(echo "${pid:0:8}" | tr 'A-Z' 'a-z')" ] && unnamed=1
    if { [ -n "$nm" ] && echo "$names" | grep -qx "$nm"; } || { [ -n "$pid" ] && echo " $ids " | grep -q " $pid "; } \
       || [ "$unnamed" = 1 ]; then hit="$msg"; hitpid="$pid"; fi
  done <<< "$rows"
  [ -z "$hit" ] && { say "join failures seen, none with a trusted peer"; return; }
  local lf; lf=$(st_get last_fast); lf=${lf:-0}
  if [ $(( ($(date +%s) - lf) / 60 )) -lt "$FAST_GAP_MIN" ]; then say "trusted-peer handshake failure again (fast heal ran <${FAST_GAP_MIN}min ago): ${hit:0:120}"; return; fi
  st_set last_fast "$(date +%s)"
  local c r; c=$(restart_coturn); sleep 2
  r=$(CfT_PORT="${CfT_PORT:-9224}" timeout 40 node "$DIR/tools/p2p-msg.mjs" '{"type":"p2p:reannounce","why":"p2p-heal: trusted-peer handshake failure"}' 2>&1 | tail -1)
  # A peer that rotated its id (every restart) fails its first room joins and connects a moment later: on 11-25 dev-a
  # came back 3 times as a new id, each time verified in its trust group and joined to discovery in the same second
  # as the joinErrors, and each time this escalated a dead link. The heal still runs above; it escalates only when
  # that peer id has not joined since. A peer that stays away is the absent-peer check's alarm (below).
  local p8 joined=""; p8=${hitpid:0:8}
  [ -n "$p8" ] && sleep 10 && joined=$(q "SELECT 1 FROM log WHERE id > (SELECT MAX(id)-3000 FROM log) AND ts >= datetime('now','-3 minutes') AND source='p2p' AND (msg LIKE 'discovery: peer % ($p8) joined' OR msg LIKE 'trust group % ($p8) verified') LIMIT 1")
  if [ "$joined" = 1 ]; then say "trusted-peer handshake failure, but $p8 joined right after (healed: coturn $c, re-announce ${r:-no reply}): ${hit:0:120}"; return; fi
  notify "handshake with a TRUSTED peer failed — ${hit:0:200} → coturn: $c; re-announce: ${r:-no reply}"
}

say "started (interval ${INTERVAL}s, stall ${STALL_MIN}min, TURN $TURN_HOST)"
while true; do
  touch "$HB_DIR/p2p-heal"
  fast_heal_check
  lp=$(st_get last_presence); lp=${lp:-0}
  if [ $(( $(date +%s) - lp )) -lt "$INTERVAL" ]; then sleep "$EVENT_S"; continue; fi
  st_set last_presence "$(date +%s)"
  now=$(date +%s)
  want=$(trusted)
  if [ -z "$want" ]; then say "no trustedPeers in .dev-instance.json — nothing to watch"; sleep "$EVENT_S"; continue; fi
  have=$(connected_peers)
  if [ -z "$have" ] && ! timeout 20 node "$DIR/tools/db.mjs" -tA "SELECT 1" >/dev/null 2>&1; then
    say "DB/Chrome unreachable — not judging P2P this cycle"; sleep "$EVENT_S"; continue
  fi
  missing=""
  for p in $want; do
    if echo "$have" | grep -qx "$p"; then st_set "seen_$p" "$now"; else missing+="$p "; fi
  done
  if [ -z "$missing" ]; then say "ok: trusted peers connected ($(echo $want))"; sleep "$EVENT_S"; continue; fi

  stalled=""
  for p in $missing; do
    seen=$(st_get "seen_$p"); seen=${seen:-0}
    [ "$seen" = 0 ] && { st_set "seen_$p" "$now"; seen=$now; }   # first time absent → start the clock
    [ $(( (now - seen) / 60 )) -ge "$STALL_MIN" ] && stalled+="$p "
  done
  if [ -z "$stalled" ]; then say "peer(s) absent, within grace: $missing"; sleep "$EVENT_S"; continue; fi
  last=$(st_get last_heal); last=${last:-0}
  if [ $(( (now - last) / 60 )) -lt "$HEAL_GAP_MIN" ]; then say "still absent ($stalled), last heal $(( (now-last)/60 ))min ago — waiting"; sleep "$EVENT_S"; continue; fi
  st_set last_heal "$now"

  # --- 1. TURN --- (none configured = no relay by design, the maintainer 2026-10-22: nothing to probe or restart)
  if [ -z "$TURN_HOST" ]; then
    u=none; t=none; actions="TURN: none configured (direct connections only)"
  else
    u=$(turn_probe ""); t=$(turn_probe "-t")
    actions="TURN udp=$u tcp=$t"
  fi
  if [ -n "$TURN_HOST" ] && { [ "$u" != ok ] || [ "$t" != ok ]; }; then
    if turn_is_local; then
      if sudo -n systemctl restart coturn 2>/dev/null; then
        sleep 3; u2=$(turn_probe ""); t2=$(turn_probe "-t"); actions+=" → restarted coturn → udp=$u2 tcp=$t2"
      else
        actions+=" → coturn restart NOT PERMITTED (add sudoers: '$(whoami) ALL=(root) NOPASSWD: /usr/bin/systemctl restart coturn')"
      fi
    else
      actions+=" (TURN host $TURN_HOST is not this machine — its owner must restart coturn there)"
    fi
  fi
  # --- 2. trackers ---
  for tr in $TRACKERS; do
    # Node's BUILT-IN WebSocket (Node >= 22) — no module path. The old probe required
    # scraper-web/server/node_modules/ws, which exists only on dev-b; elsewhere the require threw and was
    # reported as "host=fail", making a healthy side look broken and triggering needless Chrome restarts.
    r=$(timeout 15 node -e 'const w=new WebSocket("wss://"+process.argv[1]);const t=setTimeout(()=>{console.log("fail");process.exit(0)},8000);w.onopen=()=>{clearTimeout(t);console.log("ok");process.exit(0)};w.onerror=()=>{clearTimeout(t);console.log("fail");process.exit(0)}' "$tr" 2>/dev/null || echo fail)
    # The bypass only matters when Chrome is launched BEHIND a proxy (--proxy-server in .env/tmux.sh);
    # with no proxy there is nothing to bypass — report n/a, not NO.
    if grep -qs -- "--proxy-server" "$DIR/.env" "$DIR/tmux.sh"; then
      bypass=$(grep -c "proxy-bypass-list=[^ ]*$tr" "$DIR/.env" 2>/dev/null || echo 0)
      bp=$([ "$bypass" -gt 0 ] && echo yes || echo NO)
    else bp=n/a; fi
    actions+="; tracker $tr host=$r proxy-bypass=$bp"
  done
  absent_msg="trusted peer(s) [$stalled] absent ≥${STALL_MIN}min — $actions"

  # --- 2b. OUR OWN DNS (2026-11-16, #20/2/1) --- 20:37Z 11-15 -> 09:37Z 11-16 this host resolved nothing (Tailscale DNS
  # with no upstream after a reboot). Every probe above failed for that reason, the trackers read host=fail, and this
  # worker restarted Chrome ~6 times "to re-join P2P rooms": no restart can fix the host's resolver, each one only cost
  # capture. When this machine cannot resolve the trackers, say THAT (alert on change) and do not restart Chrome.
  dns_bad=""; for tr in $TRACKERS; do getent hosts "$tr" >/dev/null 2>&1 || dns_bad+="$tr "; done
  if [ -n "$dns_bad" ]; then
    dns_msg="THIS HOST CANNOT RESOLVE [${dns_bad% }] — DNS is down on $(hostname) (check /etc/resolv.conf, 'tailscale dns status'); capture, exports and backups fail with it. A Chrome restart cannot fix the host resolver, so none was done"
    if [ "$(st_get dns_sig)" = "$stalled|$dns_bad" ]; then say "unchanged (alert already sent): $dns_msg"
    else notify "$absent_msg"; notify "$dns_msg"; st_set dns_sig "$stalled|$dns_bad"; fi
    sleep "$EVENT_S"; continue
  fi
  st_set dns_sig ""

  # --- 2c. THE PEER'S MACHINE IS OFF THE TAILNET (2026-12-11, #65) --- 12-11 00:23Z caladan went offline (Tailscale:
  # offline, no ping); this worker restarted our Chrome at 00:39Z "to re-join P2P rooms" and would again after its 6 h
  # hold. No restart on this side can reach a machine that is down. Each trusted peer's .dev-instance.json "label" is
  # its tailnet host name: when EVERY stalled peer's host shows offline in `tailscale status`, say that (alert on
  # change) and do not restart Chrome. A peer whose label is not a tailnet host keeps the normal path.
  host_off=""; host_unk=""
  for p in $stalled; do
    lbl=$(node -e 'try{const j=require(process.argv[1]);const t=(j.trustedPeers||[]).find(x=>x.displayName===process.argv[2]);console.log(t&&t.label||"")}catch{}' "$DIR/.dev-instance.json" "$p" 2>/dev/null)
    line=$([ -n "$lbl" ] && tailscale status 2>/dev/null | awk -v h="$lbl" '$2==h {print; exit}')
    if [ -n "$line" ] && echo "$line" | grep -qw offline; then host_off+="$p($lbl) "; else host_unk+="$p "; fi
  done
  if [ -n "$host_off" ] && [ -z "$host_unk" ]; then
    off_msg="peer host OFFLINE on the tailnet: ${host_off% } — the machine itself is down, so no Chrome restart here can bring it back; none was done (P2P resumes when it is back)"
    if [ "$(st_get hostoff_sig)" = "$host_off" ]; then say "unchanged (alert already sent): $off_msg"
    else notify "$absent_msg"; notify "$off_msg"; st_set hostoff_sig "$host_off"; fi
    sleep "$EVENT_S"; continue
  fi
  st_set hostoff_sig ""

  # --- 3. Chrome restart (fresh room joins) ---
  # DON'T THRASH OUR OWN COLLECTION FOR A PEER-SIDE FAULT (2026-10-08): if the previous heal already
  # restarted Chrome, the peer did NOT come back, and every probe on OUR side is still clean (same
  # summary), another restart only costs capture — the fault is on the peer's side. Say so and wait;
  # retry a restart after PEER_SIDE_RETRY_H or as soon as our probe summary changes.
  lc=$(st_get last_chrome); lc=${lc:-0}
  # A TURN host that is NOT this machine (dev-b's coturn) is the PEER's side: its result flipping ok<->fail must
  # neither make our side "unclean" nor count as "our probe summary changed" (2026-10-17: dev-b half-down all
  # morning, its TURN flipped, and each flip restarted OUR Chrome despite the 6 h hold — capture lost each
  # time, no possible benefit). Compare/judge on our-side probes only when TURN is remote.
  ours="$actions"
  if echo "$actions" | grep -q "is not this machine"; then ours=$(echo "$actions" | sed -E 's/TURN udp=[^;]*;//'); fi
  # Compare probe summaries by their END STATE (2026-10-15): "TURN udp=ok tcp=fail → restarted coturn → udp=ok
  # tcp=ok" is the same healthy path as "TURN udp=ok tcp=ok" — our own repair is not a new condition. Comparing
  # the raw text broke the hold and queued a pointless Chrome restart for a peer whose Chrome is simply down.
  ours=$(echo "$ours" | sed -E 's/TURN [^;]*→ (udp=[a-z]+ tcp=[a-z]+)/TURN \1/')
  # No TURN configured is a clean TURN state (no relay by design), not a fault: without this, every heal judged our side
  # unclean and kept restarting our Chrome for a peer-side absence.
  clean=$( { echo "$actions" | grep -qE "udp=ok tcp=ok" || echo "$actions" | grep -q "is not this machine" || echo "$actions" | grep -q "TURN: none configured"; } \
           && ! echo "$ours" | grep -qE "host=fail|proxy-bypass=NO" && echo 1 || echo 0)
  if [ "$clean" = 1 ] && [ "$(st_get last_outcome)" = still ] && [ "$(st_get last_ours)" = "$ours" ] \
     && [ $(( (now - lc) / 3600 )) -lt "${PEER_SIDE_RETRY_H:-6}" ]; then
    # The hold runs from OUR LAST RESTART, not from now — say the real expiry (the old "for 6h" read as
    # 6h from this message, so a restart 3.5h later looked like a broken promise; 2026-10-08).
    until=$(date -u -d "@$(( lc + ${PEER_SIDE_RETRY_H:-6} * 3600 ))" +%H:%M)
    hold_msg="our TURN/tracker path is healthy and the last restart did not bring [$stalled] back — the fault is NOT on the TURN/tracker path (could be either side's SDP/ICE setup: check the P2P log's 'PC closed before connect' lines); no further Chrome restart until ${until} UTC (${PEER_SIDE_RETRY_H:-6}h after our last one)"
    # ALERT ON CHANGE, NOT ON EVERY LOOP (2026-10-11). While holding for a peer-side fault the same two
    # alerts were send-keyed every ~20 min for 6h with no new information. Alert once per distinct
    # (peers, probe results, hold expiry); repeats go to this pane only. Any change — a probe failing, a
    # different peer set, the hold expiring into a restart — still alerts (the signature differs).
    sig="$stalled|$actions|$until"
    if [ "$(st_get hold_sig)" = "$sig" ]; then
      say "unchanged (alert already sent): $absent_msg — hold until ${until} UTC"
    else
      notify "$absent_msg"; notify "$hold_msg"; st_set hold_sig "$sig"
    fi
    sleep "$EVENT_S"; continue
  fi
  st_set hold_sig ""
  # While a restart is DEFERRED the absence was already alerted with the deferral; repeating it every loop for the
  # hours a restore runs is noise (2026-10-28). Re-alert only when the probe summary changes.
  if [ -n "${DEFER_NOTIFIED:-}" ] && [ "${DEFER_SIG:-}" = "$stalled|$actions" ]; then say "unchanged, restart still deferred: $absent_msg"
  else notify "$absent_msg"; DEFER_SIG="$stalled|$actions"; fi
  st_set last_actions "$actions"
  st_set last_ours "$ours"
  # A snapshot backup streams for hours over CDP; a Chrome restart kills it mid-dump and fails the whole day
  # (2026-10-09 05:27). Data safety outranks a P2P re-join — wait for the dump to finish.
  # Same for a RESTORE (2026-10-28): snap-restore.mjs / restore-config.mjs stream into the DB over CDP; a heal
  # restart at 19:41 local killed a multi-hour yad2 table restore mid-file during the post-wipe recovery.
  if pgrep -f '(^|/)node [^ ]*tools/(backup-snapshots|snap-restore|restore-config|restore-r-offline)\.mjs' >/dev/null; then
    [ -z "${DEFER_NOTIFIED:-}" ] && notify "Chrome restart DEFERRED — a snapshot backup or DB restore is streaming over CDP (restart would kill it); will retry after it ends"
    DEFER_NOTIFIED=1; sleep "$EVENT_S"; continue
  fi
  DEFER_NOTIFIED=
  # NEVER RESTART A CHROME THAT IS STILL RE-JOINING (2026-10-19). The 20-min absence window counted straight across
  # two BUILD restarts (12:12Z, 12:28Z): the fresh Chrome was minutes old and already back in the rooms, and this
  # restarted it a third time at 12:46Z — killing dev-b's in-flight multi-GB downloads again, and every restart risks
  # a torn OPFS write (one corrupted fb_reactions_snapshot at 09:12Z). Wait until Chrome has been up CHROME_MIN_UP_MIN.
  cpid=$(pgrep -of "chrome-linux64/chrome --user-data-dir=$DIR/.cft-profile" 2>/dev/null || true)
  cup=$([ -n "$cpid" ] && ps -o etimes= -p "$cpid" 2>/dev/null | tr -d ' ' || echo 999999)
  if [ "${cup:-999999}" -lt $(( ${CHROME_MIN_UP_MIN:-30} * 60 )) ]; then
    say "Chrome is only $(( cup / 60 ))min old (still re-joining) — not restarting it; re-check later"
    sleep "$EVENT_S"; continue
  fi
  if [ $(( (now - lc) / 60 )) -ge "$CHROME_GAP_MIN" ]; then
    st_set last_chrome "$now"
    date +%s > "$DIR/.build-running"            # planned restart: suppress ext-health alarms
    ( source "$DIR/tmux.sh" >/dev/null 2>&1 && start chrome >/dev/null 2>&1 )
    notify "restarted Chrome to re-join P2P rooms; re-checking in 5 min"
    sleep 300
    have=$(connected_peers); back=""; still=""
    for p in $stalled; do echo "$have" | grep -qx "$p" && back+="$p " || still+="$p "; done
    [ -n "$back" ] && { st_set last_outcome recovered; notify "RECOVERED — peer(s) back: $back"; }
    [ -n "$still" ] && st_set last_outcome still
    [ -n "$still" ] && notify "STILL DISCONNECTED after heal: $still — check the peer's side (its Chrome up? its TURN probe: turnutils_uclient -u $TURN_USER -w $TURN_PASS -y $TURN_HOST)"
  else
    notify "Chrome restart skipped (last heal restart $(( (now-lc)/60 ))min ago)"
  fi
  sleep "$EVENT_S"
done
