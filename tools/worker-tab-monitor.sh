#!/bin/bash
# WORKER-TAB MONITOR — alarms when an enabled app has NO WORKER TAB.
#
# WHY THIS EXISTS (2026-08-12): the FB worker tab disappeared and NOTHING reported it. Every existing
# monitor measures OUTPUT — capture age, NEW reactors/hour, capture counts — so all three sat at "ok"
# (fb_NEW/hr=856, cap_age=0min) while Facebook had no tab at all. Output metrics cannot see a missing
# tab until yield decays, which takes an HOUR, and even then it reads as "LOW YIELD" rather than
# "the collector has nowhere to run".
#
# This watches the MECHANISM, not the yield: does each enabled self-drive app actually have a tab
# carrying its worker marker (#_w= / #_fbw= / #_igw=)? That is a structural fact, true or false in
# seconds, with no averaging window to hide behind.
#
# It escalates through notify_claude (the SAME path as every other monitor), which send-keys the
# alert into the running CLAUDE pane so the agent is interrupted and must act.
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"
export CDP_PORT="${CfT_PORT:-9223}"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
mkdir -p "$HB_DIR"
INTERVAL="${INTERVAL:-180}"        # 3 min — a missing tab is total loss for that app; find it fast
GRACE_TICKS="${GRACE_TICKS:-2}"    # tolerate one tick of churn (a restart/relaunch in flight)

say() { echo "[worker-tab-monitor $(date +%H:%M:%S)] $*"; }
shout() {
  say "$*"
  # Monitors are FOR CLAUDE: escalate straight into the running Claude window via notify-agent.sh
  # (send-keys). NOT the user — no display-message/status-bar flash (it vanishes and the user is not
  # who fixes a collector; Claude is). See the collection-monitor hole that cost 55h (Oct 2-4 2026).
  bash "$DIR/tools/notify-agent.sh" "WORKER TAB ALARM: $*" >/dev/null 2>&1 || true
}

declare -A MISSING_STREAK
declare -A CHECKPOINT_STREAK
CHECKPOINT_REPEAT="${CHECKPOINT_REPEAT:-10}"   # re-escalate a standing account checkpoint every N ticks (~30 min)

# ACCOUNT CHECKPOINT (2026-10-25): FB redirected dev-a's worker tab to facebook.com/checkpoint/<id>/ after a Chrome
# restart. The tab loses its marker, so this monitor shouted "WORKER TAB MISSING ... Relaunch the worker tab" every
# 3 min — the WRONG action: the account itself is blocked, only a human can clear it, and relaunching drives more
# automated traffic into a checkpointed account. Name the real condition and its action instead (still escalated).
checkpoint_url() {   # prints the first tab url that is an account checkpoint for this app, if any
  case "$1" in
    facebook)
      local f; f=$(echo "$TABS" | grep -m1 -E '^https://(www|web|m)\.facebook\.com/checkpoint/')
      # LOGGED OUT (2026-12-09, #543): FB had only the checkpoint check, so a logged-out FB would read as "ok" while
      # posts, reactions and DMs stop (Marketplace still works logged out). No `c_user` cookie = logged out, the same
      # presence-only check as IG's sessionid below (the value is never read).
      if [ -z "$f" ] && echo "$TABS" | grep -q '^https://www\.facebook\.com/' \
         && [ "$(node "$DIR/tools/cdp-has-cookie.mjs" facebook.com c_user 2>/dev/null)" = no ]; then
        f="LOGGED OUT (no FB c_user cookie): $(echo "$TABS" | grep -m1 '^https://www\.facebook\.com/')"
      fi
      echo "$f" ;;
    instagram)
      local u; u=$(echo "$TABS" | grep -m1 -E '^https://www\.instagram\.com/(challenge|accounts/suspended|auth_platform)/')
      # LOGGED OUT (2026-11-11, #212): after the lock-recovery page expired, IG dropped the session and the tab sat on
      # instagram.com/ (the login profile picker), the same url as a logged-in home, so it paged "WORKER TAB MISSING ...
      # Relaunch" every 3 min. No `sessionid` cookie = logged out: a human must log in (presence check, value never read).
      if [ -z "$u" ] && echo "$TABS" | grep -q '^https://www\.instagram\.com/' \
         && [ "$(node "$DIR/tools/cdp-has-cookie.mjs" instagram.com sessionid 2>/dev/null)" = no ]; then
        u="LOGGED OUT (no IG session cookie): $(echo "$TABS" | grep -m1 '^https://www\.instagram\.com/')"
      fi
      echo "$u" ;;
  esac
}

# Is this app's collector actually RUNNING somewhere? Diag marks are written by the collector itself
# from inside the page, so a fresh mark proves it has a live tab — regardless of whether that tab
# still carries the worker marker.
#
# NOTE this is the one place where liveness marks ARE the right signal: the question here is
# literally "does the collector have a tab to run in", not "is it producing data". Yield is answered
# by the other monitors; conflating the two is what made them blind to a missing tab in the first
# place.
collector_alive() {
  local app="$1" mins="${ALIVE_MIN:-3}"
  # USE THE SOURCE OF TRUTH: captured traffic in `r`, keyed by r.app — the same signal every other
  # monitor trusts. Diag marks were the first implementation and they are a trap: they are written
  # by the collector, are app-specific, and (measured) I misread their timestamps twice because the
  # DB stores UTC while the shell shows IDT (~3h offset — the exact trap in CLAUDE.md). Capture age
  # cannot be faked by a stale mark and needs no per-app table.
  #
  # THE WINDOW MUST BE SHORTER THAN THE OUTAGE WE ARE TRYING TO CATCH. At 10 minutes this returned
  # TRUE for a collector that had been dead 6 minutes — captures from before the death were still
  # inside the window — so the monitor reported "ok" during the exact outage it exists to catch.
  # A FALSE NEGATIVE is worse than the false positive it replaced: it is silence during a real
  # failure. 3 minutes is shorter than the 3-minute tick, so any tick that sees no capture at all
  # is genuine evidence, and GRACE_TICKS still absorbs a single unlucky sample.
  local n
  n=$(timeout 60 node "$DIR/tools/db.mjs" \
        "SELECT COUNT(*) FROM r WHERE app='${app}' AND id > (SELECT MAX(id)-20000 FROM r) \
           AND ts >= datetime('now','-${mins} minutes')" 2>/dev/null \
        | sed -n '3p' | tr -dc '0-9')
  [ -n "$n" ] && [ "$n" -gt 0 ] 2>/dev/null
}

# True if the engine has an ACTIVE bot-wall cooldown for this tab marker (e.g. _w); sets WALL_UNTIL_MS.
wall_cooling() {
  WALL_UNTIL_MS=$(timeout 30 node "$DIR/tools/db.mjs" \
      "SELECT value FROM _meta WHERE key='bot_wall_cooldown:$1'" 2>/dev/null | sed -n '3p' | tr -dc '0-9')
  [ -n "$WALL_UNTIL_MS" ] && [ "$WALL_UNTIL_MS" -gt "$(( $(date +%s) * 1000 ))" ] 2>/dev/null
}

while true; do
  touch "$HB_DIR/workertabs"     # heartbeat FIRST — provable liveness even when probes fail

  # Which apps SHOULD have a worker tab: enabled, not user-disabled, autocollect on.
  # Read from the DB so this tracks the app set automatically instead of a hardcoded list.
  APPS=$(timeout 60 node "$DIR/tools/db.mjs" \
    "SELECT scraper_id FROM scraper WHERE enabled=1 AND COALESCE(user_disabled,0)=0" 2>/dev/null \
    | sed -n '3,$p' | awk '{print $1}' | grep -vE '^\(|^-|^$' || true)

  if [ -z "$APPS" ]; then
    say "no enabled apps (or DB unreachable) — nothing to check"
    sleep "$INTERVAL"; continue
  fi

  # Live tabs straight from CDP. Deliberately NOT filtered by host pattern: a tab redirected to a
  # captcha (validate.perfdrive.com) KEEPS its marker but LEAVES the app's host, and that is exactly
  # the case a host-filtered query cannot see (it is what made the engine relaunch-loop and multiply
  # stranded tabs).
  TABS=$(curl -s --max-time 15 "http://127.0.0.1:${CDP_PORT}/json" 2>/dev/null \
         | grep -o '"url": "[^"]*"' | sed 's/"url": "//;s/"$//' || true)
  if [ -z "$TABS" ]; then
    shout "CDP unreachable on port ${CDP_PORT} — Chrome down? Worker tabs UNVERIFIABLE."
    sleep "$INTERVAL"; continue
  fi

  PROBLEMS=""
  for app in $APPS; do
    case "$app" in
      facebook)  MARK='_fbw=' ;;
      instagram) MARK='_igw=' ;;
      yad2)      MARK='_w='   ;;
      # WhatsApp deliberately runs in a SEPARATE browser (chrome-wa), which this monitor does not
      # probe — the user asked that it not be launched alongside the collection browser. Alarming
      # on its absence here would be permanent noise about a browser we are not watching.
      whatsapp)  continue ;;
      *)         continue ;;   # app with no self-drive worker hash — nothing to check
    esac
    # NO ENABLED EFFORT WORKER ⇒ NO yad2 TAB IS EXPECTED (2026-11-17). yad2 is an effort-table app: the launcher
    # opens one #_w=<n> tab per enabled worker in yad2_collection_effort and none when all are disabled (dev-a
    # since #214 moved yad2 to dev-b). Only an explicit 0 skips: an unreadable DB still checks the tab.
    if [ "$app" = yad2 ]; then
      NW=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT COUNT(DISTINCT worker) FROM yad2_collection_effort WHERE enabled = 1 AND worker > 0" 2>/dev/null | head -1)
      if [ "$NW" = "0" ]; then
        MISSING_STREAK[$app]=0; CHECKPOINT_STREAK[$app]=0
        say "yad2: no enabled effort worker — no worker tab expected"
        continue
      fi
    fi
    # AUTOCOLLECT OFF ⇒ NO TAB IS EXPECTED (2026-10-27). The extension opens a self-drive worker tab only
    # when <prefix>autocollect='1' (offscreen autoLaunchWorkerTabs), so with the flag at 0 a missing tab is
    # the configured state, not a fault — e.g. the #55 disk-emergency pause of IG/FB raw capture fired
    # "WORKER TAB MISSING" every tick. Logged (not escalated) so the pause stays visible in this pane.
    case "$app" in facebook) AC_KEY=fb_autocollect ;; instagram) AC_KEY=ig_autocollect ;; *) AC_KEY="${app}_autocollect" ;; esac
    AC=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT value FROM _meta WHERE key='$AC_KEY'" 2>/dev/null | head -1)
    if [ "$AC" = "0" ]; then
      MISSING_STREAK[$app]=0; CHECKPOINT_STREAK[$app]=0
      say "$app: $AC_KEY=0 (autocollection paused) — no worker tab expected"
      continue
    fi
    # A MARKER-LESS TAB IS NOT NECESSARILY A MISSING WORKER (2026-08-12).
    # A self-drive collector navigates ITS OWN worker tab to permalinks (FB reaction/comment jobs),
    # and the marker fragment is STRIPPED by that navigation. The collector keeps running — verified:
    # react-goto/react-open/rp:click cycling every few seconds, fb_NEW/hr=856 — so alarming purely on
    # "no marker tab" is a FALSE POSITIVE, and an alarm that fires during correct operation trains
    # you to ignore it (the same trap documented for IG's stall window).
    #
    # So: marker present ⇒ fine. Marker absent ⇒ only a problem if the collector is ALSO not
    # producing diagnostic marks, i.e. it genuinely has nowhere to run.
    CP=$(checkpoint_url "$app")
    # A LOGGED-OUT session is a checkpoint even when the worker tab KEEPS its marker (11-11: after a Chrome restart the
    # IG worker tab relaunched with #_igw= into a logged-out session; the collector then idles on its own guard).
    if [[ "$CP" == "LOGGED OUT"* ]]; then
      MISSING_STREAK[$app]=0
      CHECKPOINT_STREAK[$app]=$(( ${CHECKPOINT_STREAK[$app]:-0} + 1 ))
      if [ $(( (${CHECKPOINT_STREAK[$app]} - 1) % CHECKPOINT_REPEAT )) -eq 0 ]; then
        shout "*** ${app^^} LOGGED OUT *** ${CP:0:90} (x${CHECKPOINT_STREAK[$app]}, ~$(( ${CHECKPOINT_STREAK[$app]} * INTERVAL / 60 )) min) — ${app} collection is DOWN. A HUMAN must log in in that tab; do NOT relaunch the worker tab. Re-alerts every ~$(( CHECKPOINT_REPEAT * INTERVAL / 60 )) min."
      else
        say "note: ${app} logged out (x${CHECKPOINT_STREAK[$app]}) — escalated, waiting on a human"
      fi
    elif echo "$TABS" | grep -q -- "$MARK"; then
      MISSING_STREAK[$app]=0; CHECKPOINT_STREAK[$app]=0
    elif [ -n "$CP" ] && ! collector_alive "$app"; then
      MISSING_STREAK[$app]=0
      CHECKPOINT_STREAK[$app]=$(( ${CHECKPOINT_STREAK[$app]:-0} + 1 ))
      if [ $(( (${CHECKPOINT_STREAK[$app]} - 1) % CHECKPOINT_REPEAT )) -eq 0 ]; then
        shout "*** ${app^^} ACCOUNT CHECKPOINT *** the ${app} tab is on ${CP:0:90} (x${CHECKPOINT_STREAK[$app]}, ~$(( ${CHECKPOINT_STREAK[$app]} * INTERVAL / 60 )) min) — ${app} collection is DOWN. A HUMAN must clear it in that tab; do NOT relaunch the worker tab into a checkpointed account. Re-alerts every ~$(( CHECKPOINT_REPEAT * INTERVAL / 60 )) min."
      else
        say "note: ${app} account checkpoint still up (x${CHECKPOINT_STREAK[$app]}) — escalated, waiting on a human"
      fi
    elif wall_cooling "${MARK%=}"; then
      # The ENGINE closed this app's tabs on a bot wall and is backing off (bot_wall_cooldown:<marker>);
      # its watchdog relaunches at retry time. Absence during the back-off is designed, not an outage.
      # (2026-10-06: this alarmed "MISSING" 1 min into a 10-min yad2 cooldown.) If the tabs are still
      # missing AFTER the cooldown, the streak resumes from zero and alarms normally.
      MISSING_STREAK[$app]=0
      say "note: ${app} has no ${MARK} tab — engine bot-wall cooldown until $(date -d @$(( WALL_UNTIL_MS / 1000 )) +%H:%M:%S)"
    elif collector_alive "$app"; then
      MISSING_STREAK[$app]=0
      say "note: ${app} has no ${MARK} tab, but its collector IS producing marks (worker tab navigated to a permalink — normal)"
    else
      MISSING_STREAK[$app]=$(( ${MISSING_STREAK[$app]:-0} + 1 ))
      # Only alarm after GRACE_TICKS so a relaunch in flight is not reported as an outage.
      if [ "${MISSING_STREAK[$app]}" -ge "$GRACE_TICKS" ]; then
        PROBLEMS="$PROBLEMS ${app}(no ${MARK} tab x${MISSING_STREAK[$app]})"
      fi
    fi
  done

  if [ -n "$PROBLEMS" ]; then
    shout "*** WORKER TAB MISSING ***$PROBLEMS — that app has NOWHERE to collect. Yield metrics will still look OK for up to an hour, so this is the only signal. Relaunch the worker tab."
  elif [ "$(printf '%s\n' "${CHECKPOINT_STREAK[@]}" | awk '$1>0' | wc -l)" -gt 0 ]; then
    # not "ok" while an account checkpoint / logout stands (11-11: the ok line followed the checkpoint alarm)
    say "no missing tabs; account checkpoint(s) standing:$(for a in "${!CHECKPOINT_STREAK[@]}"; do [ "${CHECKPOINT_STREAK[$a]}" -gt 0 ] && printf ' %s' "$a"; done)"
  else
    say "ok: $(echo $APPS | tr '\n' ' ')— all enabled apps have worker tabs"
  fi

  sleep "$INTERVAL"
done
