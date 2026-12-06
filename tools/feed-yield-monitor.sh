#!/usr/bin/env bash
# FEED YIELD MONITOR — every collection feed must keep producing NEW items; a silent feed is an outage.
# Written 2026-10-08 after three feeds died with NO alarm: yad2 cars (no new items since 2026-07-10),
# yad2 realestate listings (since 2026-10-04, site format change), FB marketplace (never collected after
# the 2026-10-05 restore). Capture/liveness monitors stayed green throughout — liveness is not yield.
# While ANY feed has produced no new items within its window, the agent is told on EVERY cycle via
# notify-agent.sh. Queries are cheap: yad2 reads the small incremental yad2_effort_daily summary; the
# others use indexed MAX(seen_at) or a bounded first-seen check. FB reactions / IG likers yield is owned
# by reactions-monitor.
# Start: source ./tmux.sh && start feed-yield-monitor     Heartbeat: .monitor-heartbeats/feed-yield-monitor
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
INTERVAL="${INTERVAL:-900}"
WIN_H="${WIN_H:-24}"                   # a feed with zero NEW items in this many hours is dead
mkdir -p "$HB_DIR"
say() { echo "[feed-yield-monitor $(date +%H:%M:%S)] $*"; }
escalate() { bash "$DIR/tools/notify-agent.sh" "$*" >/dev/null 2>&1 || true; say "ESCALATED: $*"; }
q() { timeout 90 node "$DIR/tools/db.mjs" -tA "$1" 2>/dev/null | head -1 | tr -d '[:space:]'; }

say "started (interval ${INTERVAL}s, window ${WIN_H}h)"
while true; do
  touch "$HB_DIR/feed-yield-monitor"
  P=()
  if [ "$(q "SELECT 1")" != "1" ]; then say "DB unreachable — skipping this cycle (collection-monitor owns DB-down)"; sleep "$INTERVAL"; continue; fi

  # yad2: per stream, NEW items in the window (daily summary: today + enough past days to cover WIN_H).
  days=$(( (WIN_H + 23) / 24 ))
  # A query that FAILS must not read as "0 new items" (q() swallows errors → empty → :-0). The daily
  # summary only exists on a yad2 app rev with the manifest `aggregates` hook; without it, say THAT.
  # The existence check itself can fail (DB busy just after a restart): an empty answer is "query failed", not "missing".
  has=$(q "SELECT COUNT(*) FROM sqlite_master WHERE name='yad2_effort_daily'")
  if [ -z "$has" ]; then
    P+=("yad2: yield UNMEASURED (query failed — DB busy/down?), not zero")
  elif [ "$has" != "1" ]; then
    P+=("yad2: yad2_effort_daily missing — this yad2 app rev has no aggregates hook, so yad2 yield is UNMEASURED (not zero); pull the yad2 rev that adds it")
  else
  # The summary is built INCREMENTALLY from the snapshots (rowid cursors agg_wm:yad2_effort_daily:<src>).
  # Until every source's cursor reaches its table's MAX(rowid), recent days are not summarised yet and
  # every stream reads 0 — a backfill in progress is UNMEASURED, not dead (first install: ~1 day).
  behind=0; total=0; done_rows=0
  for src in $(node -e 'const m=require(process.argv[1]);for(const a of m.aggregates||[])if(a.name==="effort_daily")for(const s of a.sources)console.log(m.tablePrefix&&!s.table.startsWith(m.tablePrefix)?m.tablePrefix+s.table:s.table)' "$DIR/apps/yad2/manifest.json" 2>/dev/null); do
    top=$(q "SELECT COALESCE(MAX(rowid),0) FROM \"$src\"")
    wm=$(q "SELECT COALESCE((SELECT value FROM _meta WHERE key='agg_wm:yad2_effort_daily:$src'),0)")
    [ -z "$top" ] && continue
    total=$(( total + top )); done_rows=$(( done_rows + (wm < top ? wm : top) ))
    [ "${wm%.*}" -lt "$top" ] && behind=1
  done
  if [ "$behind" = 1 ]; then
    # Alarm only when the backfill is NOT ADVANCING (2026-10-09). A P2P data import adds 100k+ rows at once,
    # so the summary is briefly behind after every import and the old "any lag = alarm" fired each cycle
    # while it caught up (91% → 96% → …). Progress = summarised rows grew since the last cycle.
    # The summary only advances on the 30-min snapshot tick, so "no progress since the last (shorter) monitor
    # cycle" fired between ticks (2026-10-16). Alarm only when nothing has advanced for > 45 min (> one tick).
    BF_STATE="$DIR/.monitor-heartbeats/.yad2-backfill-done"
    read -r prev_done prev_t < "$BF_STATE" 2>/dev/null || { prev_done=-1; prev_t=$(date +%s); }
    now_t=$(date +%s)
    if [ "$done_rows" -gt "${prev_done:--1}" ]; then
      echo "$done_rows $now_t" > "$BF_STATE"
      say "yad2: effort summary catching up ($(( total ? done_rows * 100 / total : 0 ))%) — yield unmeasured meanwhile"
    elif [ $(( now_t - ${prev_t:-$now_t} )) -gt 2700 ]; then
      P+=("yad2: effort summary BACKFILL STALLED at $(( total ? done_rows * 100 / total : 0 ))% of $total snapshot rows (no progress for $(( (now_t - prev_t) / 60 )) min, > one 30-min tick) — yad2 yield UNMEASURED (not zero)")
    else
      say "yad2: effort summary waiting for the next snapshot tick ($(( total ? done_rows * 100 / total : 0 ))%)"
    fi
  else
    rm -f "$DIR/.monitor-heartbeats/.yad2-backfill-done"
  # A feed DROPPED by the maintainer's rule is not a dead feed (2026-11-05, #1542: bot-protected sites: real browser at a polite
  # pace only, no captcha solving; a site that answers with a captcha is dropped). yad2 recs (gw.yad2.co.il behind a
  # Radware captcha since 11-03 16:24Z) is listed in _meta feed_dropped:<stream> = '<reason>'. It is logged to the monitor's own pane each
  # cycle as DROPPED (never escalated) instead of alarming; deleting the key re-arms the alarm.
  for stream in cars realestate recs riding computer; do
    dropped=$(q "SELECT value FROM _meta WHERE key='feed_dropped:yad2 $stream'")
    if [ -n "$dropped" ]; then say "yad2 $stream: DROPPED by rule ($dropped), not alarmed"; continue; fi
    n=$(q "SELECT COALESCE(SUM(new_local+new_peer),0) FROM yad2_effort_daily WHERE stream='$stream' AND day >= date('now','-$days day')")
    last=$(q "SELECT COALESCE(MAX(day),'never') FROM yad2_effort_daily WHERE stream='$stream' AND new_local+new_peer > 0")
    [ -z "$n" ] && { P+=("yad2 $stream: yield query FAILED (unmeasured, not zero)"); continue; }
    [ "$n" = "0" ] && P+=("yad2 $stream: 0 new items in ${WIN_H}h (last new: $last)")
  done
  fi
  fi

  # FB marketplace (only when enabled).
  if [ "$(q "SELECT value FROM _meta WHERE key='fb_marketplace_enabled'")" = "1" ]; then
    lm=$(q "SELECT COALESCE(MAX(seen_at),'never') FROM fb_marketplace_listings_snapshot")
    fresh=$(q "SELECT COUNT(*) FROM fb_marketplace_listings_snapshot WHERE seen_at >= datetime('now','-$WIN_H hours')")
    # Failed query = EMPTY = unmeasured, not 0 (2026-10-16: "0 listings (last: 17:03 today)" fired during a DB
    # stall while 2,795 listings were new in 24 h).
    if [ -z "$fresh" ]; then P+=("fb marketplace: yield UNMEASURED (query failed — DB busy/down?), not zero")
    elif [ "$fresh" = "0" ]; then P+=("fb marketplace: 0 listings in ${WIN_H}h (last: $lm)"); fi
  fi

  # FB posts: NEW posts (first seen in window). Table is small (thousands of rows).
  # A deliberately paused app (fb_autocollect=0) discovers nothing by design: report it, don't alarm.
  if [ "$(q "SELECT COALESCE((SELECT value FROM _meta WHERE key='fb_autocollect'),'1')")" = "0" ]; then
    say "fb posts: fb_autocollect=0 (autocollection paused) — yield not expected"; fp=paused
  else
  fp=$(q "SELECT COUNT(*) FROM (SELECT post_id, MIN(seen_at) f FROM fb_profile_timeline_posts_snapshot GROUP BY post_id) WHERE f >= datetime('now','-$WIN_H hours')")
  # A FAILED query (DB down/busy, e.g. during a Chrome restart) returns EMPTY — that is UNMEASURED, not 0
  # (2026-10-09: "0 NEW posts (last: )" fired mid-restart while 26 FB / 205 IG posts were new in 24h).
  if [ -z "$fp" ]; then P+=("fb posts: yield UNMEASURED (query failed — DB busy/down?), not zero")
  elif [ "$fp" = "0" ]; then P+=("fb posts: 0 NEW posts discovered in ${WIN_H}h (last: $(q "SELECT MAX(seen_at) FROM fb_profile_timeline_posts_snapshot"))"); fi
  fi

  # FB GROUP posts (2026-11-08). Group feeds had NO yield check: from 11-08 00:00Z FB refused every group page
  # (error 1357004, a stale client envelope in the collector's replay template) and 0 group posts landed for 8.5 h
  # while every monitor was green (fb posts above counts PAGE timelines, 24 h window). Two checks, both cheap:
  #  (a) REFUSED: in the last 2 h, >= 10 group-feed responses and >= 80% of them tiny error bodies (r op index + id bound);
  #  (b) YIELD: zero NEW group posts (first seen) in GROUP_WIN_H hours (table is ~15k rows; uidx (post_id, seen_at)).
  # Skipped when no enabled group target exists.
  if [ "$(q "SELECT COUNT(*) FROM fb_collection_target WHERE enabled=1 AND url LIKE '%/groups/%'")" != "0" ]; then
    GROUP_WIN_H="${GROUP_WIN_H:-6}"
    gref=$(q "SELECT COUNT(*) || '/' || COALESCE(SUM(length(v) < 400),0) FROM r WHERE op='GroupsCometFeedRegularStoriesPaginationQuery' AND id > (SELECT MAX(id) - 40000 FROM r) AND ts >= datetime('now','-2 hours')")
    gn=${gref%/*}; gbad=${gref#*/}
    if [ -n "$gref" ] && [ "${gn:-0}" -ge 10 ] && [ $(( gbad * 100 )) -ge $(( gn * 80 )) ]; then
      P+=("fb groups: FB REFUSED ${gbad}/${gn} group-feed pages in 2h (tiny error bodies, e.g. 1357004) — check the replay template/envelope")
    fi
    gp=$(q "SELECT COUNT(*) FROM (SELECT post_id, MIN(seen_at) f FROM fb_group_posts_snapshot GROUP BY post_id) WHERE f >= datetime('now','-$GROUP_WIN_H hours')")
    if [ -z "$gp" ]; then P+=("fb groups: yield UNMEASURED (query failed), not zero")
    elif [ "$gp" = "0" ]; then P+=("fb groups: 0 NEW group posts in ${GROUP_WIN_H}h (last: $(q "SELECT MAX(seen_at) FROM fb_group_posts_snapshot"))"); fi
  fi

  # IG posts: NEW shortcodes in window (distinct recent shortcodes with no earlier sighting; code index).
  # Bounded by ROWID (2026-10-09): seen_at has no index, so the unbounded form walked all ~1.5M rows via the
  # shortcode index — 8.2 s holding the ONE connection (slow_op_log 09:59). The table is append-only, so the
  # window's rows sit in the tail: scan only the last IG_TAIL_ROWS rowids (a rowid range = cheap), then the
  # per-shortcode NOT EXISTS is an index seek.
  # Bounded by LOCAL CAPTURE ID, not rowid (2026-10-19): a P2P ingest appends a peer's OLD rows at the top
  # of the rowid range (one batch put 1M+ rows from Jul-Oct there), which pushed every local row out of the
  # rowid tail and reported '0 NEW posts' while 149 had been found. req_id = our r.id (indexed); peer rows
  # carry negative req_ids, so 'req_id > MAX(r.id) - N' is exactly our own recent captures. INDEXED BY:
  # left alone the planner scanned the whole (post_pk, seen_at) index for the DISTINCT (5.9 s); the req_id
  # range + post_pk NOT EXISTS (a uidx range seek) is 0.6 s.
  # INBOX-ONLY (2026-12-06, #355/6): an account that only reads claim codes (ig_inbox_only=1) collects no posts either.
  if [ "$(q "SELECT CASE WHEN COALESCE((SELECT value FROM _meta WHERE key='ig_autocollect'),'1')='0' THEN 'off' WHEN COALESCE((SELECT value FROM _meta WHERE key='ig_inbox_only'),'0')='1' THEN 'inbox' ELSE 'on' END")" != "on" ]; then
    say "ig posts: ig_autocollect=0 or ig_inbox_only=1 (no post collection) — yield not expected"
  else
  # By SEEN_AT INDEX, own captures only (2026-12-03): the req_id tail (IG_TAIL_CAPS=400000 local capture ids) had grown
  # to ~10 days of captures at today's rate, ~482k rows for a 24 h question: 12-18 s every 15 min (slow_op_log), timing
  # out the FB collector's queries. seen_idx exists now, and peer rows carry negative req_ids, so `req_id > 0` keeps
  # our own captures: ~34k rows, 0.27 s, same count. The window is complete by construction, so no coverage check.
  ip=$(q "WITH t AS (SELECT DISTINCT post_pk FROM ig_profile_posts_snapshot INDEXED BY ig_profile_posts_snapshot_seen_idx WHERE seen_at >= datetime('now','-$WIN_H hours') AND req_id > 0) SELECT COUNT(*) FROM t WHERE NOT EXISTS (SELECT 1 FROM ig_profile_posts_snapshot p WHERE p.post_pk=t.post_pk AND p.seen_at < datetime('now','-$WIN_H hours'))")
  if [ -z "$ip" ]; then P+=("ig posts: yield UNMEASURED (query failed — DB busy/down?), not zero")
  elif [ "$ip" = "0" ]; then P+=("ig posts: 0 NEW posts discovered in ${WIN_H}h"); fi
  fi

  # ACCOUNT WALL (2026-11-11, #212): while the FB/IG worker tab sits on an account wall (FB /checkpoint/, IG challenge /
  # lock recovery), that site's zero is explained and already paged every ~30 min by collection-alarm (FB SESSION WALL)
  # and worker-tab-monitor (IG ACCOUNT CHECKPOINT). Log those entries here instead of paging them again every cycle.
  walled=""
  if [ "${#P[@]}" -gt 0 ]; then
    tabs=$(curl -s --max-time 8 "http://127.0.0.1:${CfT_PORT:-9223}/json" 2>/dev/null)
    fbwall=$(echo "$tabs" | grep -cE '"url": *"https://(www|web|m)\.facebook\.com/checkpoint/')
    igwall=$(echo "$tabs" | grep -cE '"url": *"https://www\.instagram\.com/(challenge|accounts/suspended|auth_platform)/')
    # logged out counts too (11-11: both sessions dropped after the lock); login-cookie PRESENCE only, values never read
    [ "$(node "$DIR/tools/cdp-has-cookie.mjs" facebook.com c_user 2>/dev/null)" = no ] && fbwall=1
    [ "$(node "$DIR/tools/cdp-has-cookie.mjs" instagram.com sessionid 2>/dev/null)" = no ] && igwall=1
    keep=(); walled=""
    for p in "${P[@]}"; do
      if { [ "$fbwall" -gt 0 ] && [[ "$p" == fb* ]]; } || { [ "$igwall" -gt 0 ] && [[ "$p" == ig* ]]; }; then
        say "account wall, paged elsewhere: $p"; walled=1
      else keep+=("$p"); fi
    done
    P=("${keep[@]}")
  fi
  if [ "${#P[@]}" -gt 0 ]; then
    msg="*** FEED DEAD (${#P[@]}) *** "; for p in "${P[@]}"; do msg+="• $p "; done
    # UNCHANGED ALARM: page again at most hourly (11-11: the same FB rate-limit text paged every 15 min for hours).
    # The key ignores digits, so a count ticking up is "unchanged"; a new feed, or a different condition, pages at once.
    key=$(echo "$msg" | tr -d '0-9' | md5sum | cut -c1-12); now=$(date +%s)
    if [ "$key" = "${LAST_KEY:-}" ] && [ $(( now - ${LAST_AT:-0} )) -lt 3600 ]; then
      say "unchanged, paged $(( (now - LAST_AT) / 60 )) min ago: $msg"
    else
      escalate "$msg"; LAST_KEY=$key; LAST_AT=$now
    fi
  elif [ -z "${walled:-}" ]; then
    say "ok: all feeds produced new items in ${WIN_H}h"
  fi
  sleep "$INTERVAL"
done
