#!/bin/bash
# NAME THE CAUSE WHEN IT IS UPSTREAM (2026-10-09, shared 2026-12-11). Chrome reaches every site through the proxy in .env
# (--proxy-server, a tinyproxy on another host over tailscale). When that host goes offline every page load fails and capture
# dies, and an alert that only says "CAPTURE DEAD" sends the agent looking at Chrome. Prints one line: "proxy: none",
# "proxy <url> OK", or "*** PROXY DOWN *** ..." with the proxy host's tailscale state. Used by collection-monitor.sh and
# collection-alarm.sh (12-11 00:23Z: caladan went offline and collection-alarm's CAPTURE alarms did not say why).
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
px=$(grep -oE -- "--proxy-server=[^ \"']+" "$DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)
[ -z "$px" ] && { echo "proxy: none"; exit 0; }
code=$(curl -s -m8 -x "$px" -o /dev/null -w '%{http_code}' https://www.yad2.co.il/ 2>/dev/null)
if [ "$code" = "200" ] || [ "$code" = "301" ] || [ "$code" = "302" ]; then echo "proxy $px OK"; exit 0; fi
host=${px#*://}; host=${host%%:*}
line=$(tailscale status 2>/dev/null | awk -v h="$host" '$1==h {print; exit}')
ts=""
[ -n "$line" ] && ts="$(echo "$line" | awk '{print $2}') is $(echo "$line" | grep -qw offline && echo OFFLINE || echo online)"
echo "*** PROXY DOWN *** $px unreachable (http=${code:-none})${ts:+ — tailscale: $ts} → NO site can load; fix the proxy host, not Chrome"
