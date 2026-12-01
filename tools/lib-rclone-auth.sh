# lib-rclone-auth.sh: sourced by the backup workers that log in to a remote (rbackup-offload, offsite-backup).
#
# NO RETRY LOOPS AGAINST A REMOTE THAT REFUSES US (#65 daily self-inspection, 12-01). A Storage Box blocks a whole host
# after repeated failed logins (gma8, board #6214), and a worker that retries every cycle (each rclone run itself
# retries several times) turns one bad credential into a host-wide block. So, once per cycle, before any transfer:
# one cheap login (rclone lsf, no retries). On an auth refusal or a refused connection (a block already in force),
# stop: pause for a growing interval (1 h, doubling to 24 h), escalate once per pause, and log in again only after it.
# A network error that isn't a refusal is left to the normal next cycle. The pause survives a worker restart (state
# file); a successful login clears it.
#   usage: auth_gate <remote> <name>   -> 0 = go ahead; 1 = paused or refused (skip this cycle)
#   needs: escalate() and say() from the caller.
auth_gate() {
  local remote="$1" name="$2" now until=0 wait=0 out
  local state="${XDG_CACHE_HOME:-$HOME/.cache}/scraper-engine/${name}.auth-pause"
  mkdir -p "$(dirname "$state")"
  now=$(date +%s)
  [ -f "$state" ] && read -r until wait < "$state"
  if [ "${until:-0}" -gt "$now" ]; then
    say "auth pause: no login to $remote until $(date -u -d "@$until" +%H:%MZ) (a refusal earlier; see the escalation)"
    return 1
  fi
  out=$(rclone lsf "$remote" --max-depth 1 --retries 1 --low-level-retries 1 2>&1 >/dev/null)
  if echo "$out" | grep -qiE 'unable to authenticate|permission denied|authentication fail|auth fail|connection refused|too many authentication'; then
    wait=$(( ${wait:-0} > 0 ? wait * 2 : 3600 )); [ "$wait" -gt 86400 ] && wait=86400
    echo "$(( now + wait )) $wait" > "$state"
    escalate "$remote REFUSED the login: $(echo "$out" | grep -iE 'authenticat|denied|refused' | tail -1 | cut -c1-160). No further logins for $(( wait / 3600 )) h (doubling up to 24 h) so the remote doesn't block this host; fix the credential or the block, then delete $state to retry now."
    return 1
  fi
  rm -f "$state"
  return 0
}
