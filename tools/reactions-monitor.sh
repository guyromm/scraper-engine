#!/bin/bash
# reactions-monitor.sh — THE #1 METRIC, PER PLATFORM, ESCALATED TO THE AGENT.
#
# WHY THIS EXISTS (2026-07-29): the user asked "do we have tmux worker alerts for new reactions for
# BOTH platforms?" The answer was NO. collection-monitor watched capture-age and a combined yield
# number; nothing alarmed on "FB produced zero new reactors this hour" or "IG produced zero", which is
# the ONLY number that matters. Capture-age can look perfectly healthy while reaction yield is zero
# (see the liveness-is-not-progress rule) — and during a 3.5h outage the alarms went to the USER's
# status bar instead of to the AGENT, so nothing acted.
#
# It measures NEW reactors — first-ever sightings of an identity pair — never row counts:
#   FB: (feedback_target_id, id)   id = THE REACTOR (reaction_id is the emoji type — only 6 values)
#   IG: (shortcode, liker_pk)      liker_pk = THE LIKER (usernames change, pks do not)
# and escalates via tools/notify-agent.sh, which types the alert into the CLAUDE pane so the agent
# is interrupted and must act.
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

# CHROME-ALIVE VIA CDP — the DB-INDEPENDENT liveness check (2026-09-25). The DB-unreachable escalation
# below re-probes with `SELECT 1`, but that goes through the SAME single SQLite connection the heavy
# probe just lost the race to — so when the connection is merely BUSY (a train of 15-16s snapshot/
# materialize reads), all three `SELECT 1` re-probes time out too and the monitor cries "Chrome down"
# when Chrome is perfectly up and CAPTURE IS STILL FLOWING. Two of three DB-unreachable pages on
# 2026-09-25 were this false positive (the third was a real crash). The fix: before escalating, ask CDP
# whether the extension's service-worker target EXISTS — that answer does NOT touch the DB. A genuinely
# crashed/down Chrome has no CDP target list (or no SW target); a busy-DB Chrome still shows its SW.
# Returns 0 (true) if the SW target is present, 1 otherwise.
chrome_alive_via_cdp() {
  curl -s --max-time 8 "http://127.0.0.1:${CDP_PORT}/json" 2>/dev/null \
    | grep -q '"type": *"service_worker"'
}
INTERVAL="${INTERVAL:-900}"          # 15 min: long enough that a slow hour is not noise
FB_MIN="${FB_MIN:-1}"                # NEW FB reactors in the window below this = ALARM
IG_MIN="${IG_MIN:-1}"                # NEW IG likers  in the window below this = ALARM
WINDOW_MIN="${WINDOW_MIN:-60}"
# A SECOND, SHORT window. The 60-min window is deliberately forgiving, but it also HIDES a
# collection that died minutes ago behind an hour of earlier success: IG banked 12k likers, then got
# HTTP 429'd and sat dead on an error page for 40min while the hourly figure still read healthy.
# Capture-age cannot catch it either — FB keeps capturing, so cap_age stays 0. So we also alarm when
# a platform that was producing STOPS: >0 in the last hour but 0 in the last STALL_MIN.
STALL_MIN="${STALL_MIN:-20}"
# IG NEEDS ITS OWN, LONGER STALL WINDOW (2026-08-03). FB collects continuously, so 20 min of silence
# is genuinely wrong there. IG's liker path is DELIBERATELY PACED to one REST fetch per 15 minutes
# (see the collector's REST_MIN_GAP_MS — that pacing is what stopped Instagram throttling the
# endpoint). A 20-minute window is SHORTER than the collection interval it is watching, so a
# perfectly healthy IG collector reports "STALLED — restore NOW" on most ticks. An alarm that fires
# during correct operation trains you to ignore it, which is how a real outage gets missed.
# 50 min = 3+ expected fetches, so silence that long is a genuine fault.
IG_STALL_MIN="${IG_STALL_MIN:-50}"
# PROFILE ROTATION. The reaction/capture alarms above are blind to a collector that is ALIVE and
# BUSY but stuck on a handful of profiles: capture keeps flowing, marks keep advancing, yield decays
# slowly — and nothing says "you have 23 targets and it has touched 3". That is exactly what
# happened: newly-added profiles (scoring 1000, top of the yield ranking) were never visited because
# the post-level claim loop never exhausted the current profile, so claimProfile() was never called.
# Zero alerts fired for hours. A target list that is not being walked is a silent outage.
IG_PROFILE_WINDOW_H="${IG_PROFILE_WINDOW_H:-6}"
IG_PROFILE_MIN="${IG_PROFILE_MIN:-10}"
# IG YIELD-DEAD — the blind spot that motivated the whole 2026-09-23 fix batch. The checks above ask
# "is the liker op FIRING" (raw captures); none asked "did the op produce a NEW liker". IG spent a full
# DAY firing the liker op ~66 times against dead/blocked/re-collected posts and banking ZERO new likers,
# while the DEAD check treated every raw capture as "snapshot lag, will ingest" and never escalated.
# Snapshot ingests on a 30-min tick and the liker path is paced to ~4 fetches/hour, so the honest signal
# is over a LONG window: >= IG_YIELD_CAP_MIN liker captures across the last 6h (column ad2 / IGRXCAP6H)
# with ZERO new likers ALL DAY (IGD=0) is NOT lag — it is the collector firing the liker op and banking
# nothing new. 12 = ~2 caps/hour sustained (well above the paced floor's noise, below a healthy ~24/6h).
# See docs/APP-COLLECTOR-RULES.md rule 1 & 4.
IG_YIELD_CAP_MIN="${IG_YIELD_CAP_MIN:-12}"

# CANDIDATE-FIRST (2026-08-12): the fb/ig CTEs used to compute MIN(seen_at) over the ENTIRE history
# (2.23M reaction rows / 378k liker rows) and were then reused SIX times for different windows —
# measured 12.0s for the fb CTE alone, and THIS MONITOR IS ONE OF THE BIGGEST SINGLE CONSUMERS OF
# THE DB IT IS WATCHING (three monitors run variants of it on 5/10/15-min loops). A watchdog that
# causes the outage it reports is worse than no watchdog.
#
# The fix restricts the expensive MIN() to reactors/likers actually SEEN TODAY, then computes each
# one's TRUE global first-seen with an indexed point lookup (covering index (feedback_target_id,id)).
# 12.0s -> 7.5s, identical answer.
#
# WHY NOT JUST BOUND THE CTE BY seen_at: a windowed MIN(seen_at) would report a reactor as NEW
# merely because its FIRST sighting fell outside the window — inflating the #1 metric. The global
# MIN must stay global; only the CANDIDATE SET is narrowed. Bound to since-midnight because the
# widest consumer below is `f>=date('now')`.
# CANDIDATES ARE OUR OWN CAPTURES ONLY (req_id > 0, 2026-10-19). P2P-ingested rows carry req_id <= 0; once
# peer data syncs within the hour, a peer's NEW reactors would land here with recent seen_at and read as THIS
# host's yield, keeping the alarm green while our collector is dead. The MIN(seen_at) "first seen" stays
# global, so a reactor a peer saw first is still not counted as new.
# CANDIDATES REACH BACK TO THE EARLIER OF MIDNIGHT AND THE WIDEST WINDOW (2026-10-08). Bounded to
# date('now') alone, the set was EMPTY just after 00:00 UTC, so every hourly "new" count read 0 and
# LOW-YIELD fired at 00:01 while 94 reaction + 5 liker captures had landed in the last 20 min.
# MATERIALIZED (12-12, #65): the per-reactor 'first seen' CTEs are counted several times below; without it SQLite
# re-ran every correlated MIN(seen_at) lookup per count (query plan), 5.8-13.7 s per pass by the afternoon.
SQL="WITH fb_cand AS (SELECT DISTINCT feedback_target_id AS ft, id AS rid
                        FROM fb_reactions_snapshot INDEXED BY fb_reactions_snapshot_page_hist_idx
                       WHERE seen_at >= MIN(date('now'), datetime('now','-$(( WINDOW_MIN > IG_STALL_MIN ? WINDOW_MIN : IG_STALL_MIN )) minutes')) AND id IS NOT NULL AND req_id > 0),
          fb AS MATERIALIZED (SELECT c.ft||'|'||c.rid AS k,
                        (SELECT MIN(s.seen_at) FROM fb_reactions_snapshot s
                          WHERE s.feedback_target_id = c.ft AND s.id = c.rid) AS f
                   FROM fb_cand c),
          ig_cand AS (SELECT DISTINCT shortcode AS sc, liker_pk AS lp
                        FROM ig_post_likers_snapshot INDEXED BY ig_post_likers_snapshot_seen_idx
                       WHERE seen_at >= MIN(date('now'), datetime('now','-$(( WINDOW_MIN > IG_STALL_MIN ? WINDOW_MIN : IG_STALL_MIN )) minutes')) AND req_id > 0),
          ig AS MATERIALIZED (SELECT c.sc||'|'||c.lp AS k,
                        (SELECT MIN(s.seen_at) FROM ig_post_likers_snapshot s
                          WHERE s.shortcode = c.sc AND s.liker_pk = c.lp) AS f
                   FROM ig_cand c)
SELECT (SELECT COUNT(*) FROM fb WHERE f>=datetime('now','-${WINDOW_MIN} minutes')) AS a,
       (SELECT COUNT(*) FROM ig WHERE f>=datetime('now','-${WINDOW_MIN} minutes')) AS b,
       (SELECT ROUND((julianday('now')-julianday(MAX(ts)))*1440,1) FROM r WHERE ts IS NOT NULL) AS c,
       (SELECT COUNT(*) FROM fb WHERE f>=date('now')) AS d,
       (SELECT COUNT(*) FROM ig WHERE f>=date('now')) AS e,
       (SELECT COUNT(*) FROM fb WHERE f>=datetime('now','-${STALL_MIN} minutes')) AS f2,
       (SELECT COUNT(*) FROM ig WHERE f>=datetime('now','-${IG_STALL_MIN} minutes')) AS g,
       (SELECT COUNT(*) FROM r WHERE app='instagram' AND id > (SELECT MAX(id)-20000 FROM r)
                                  AND ts>=datetime('now','-${STALL_MIN} minutes')) AS h,
       (SELECT COALESCE(ROUND((CAST(value AS INTEGER) - strftime('%s','now')*1000)/60000.0,1),0)
          FROM _meta WHERE key='ig_throttled_until_ms') AS i,
       (SELECT ROUND((julianday('now')-julianday(MAX(seen_at)))*1440,1) FROM fb_reactions_snapshot) AS j,
       (SELECT COUNT(*) FROM r WHERE op LIKE '%Reaction%' AND ts>=datetime('now','-${STALL_MIN} minutes')) AS k,
       (SELECT COUNT(*) FROM r WHERE op IN ('PolarisPostLikedByListDialogQuery','IGRestMediaLikers') AND ts>=datetime('now','-${WINDOW_MIN} minutes')) AS l,
       (SELECT COUNT(*) FROM r WHERE op LIKE '%Reaction%' AND ts>=datetime('now','-${WINDOW_MIN} minutes')) AS m,
       (SELECT COUNT(*) FROM r WHERE op IN ('PolarisPostLikedByListDialogQuery','IGRestMediaLikers') AND ts>=datetime('now','-${IG_STALL_MIN} minutes')) AS n,
       (SELECT COUNT(*) FROM r WHERE op='PolarisProfilePostsTabContentQuery_connection' AND ts>=datetime('now','-${WINDOW_MIN} minutes')) AS o,
       (SELECT COUNT(*) FROM r WHERE op LIKE 'Polaris%' AND ts>=datetime('now','-${WINDOW_MIN} minutes')) AS p,
       (SELECT COUNT(DISTINCT url) FROM ig_collection_target
         WHERE last_visited_at >= datetime('now','-${IG_PROFILE_WINDOW_H} hours')) AS q,
       (SELECT COUNT(*) FROM ig_collection_target WHERE enabled=1) AS t,
       -- FB POSTS WORK. Zero reaction captures is NOT a stall when the collector is deliberately
       -- doing POSTS instead (the starvation-yield guard added 2026-08-12 makes reactions decline a
       -- claim while a posts target is overdue). Without this the monitor is blind to the working
       -- path and manufactures a 'STALLED — restore NOW' during a healthy, productive posts pass —
       -- exactly the failure mode CLAUDE.md warns about. Measured: 5 pages / 407 timeline captures
       -- in 18 min while fb_reaction_caps sat at 0.
       (SELECT COUNT(*) FROM r WHERE op LIKE '%Timeline%' AND app='facebook'
                                  AND id > (SELECT MAX(id)-20000 FROM r)
                                  AND ts>=datetime('now','-${STALL_MIN} minutes')) AS u,
       -- FB COMMENT captures. The collector's third queue (posts→reactions→COMMENTS) legitimately
       -- produces ZERO reaction AND zero timeline captures for a full 20-min window while it deep-
       -- scrolls a post's comment threads — Depth1/Depth2CommentsListPaginationQuery flowing the
       -- whole time. Without counting these the stall cross-check is blind to the comment path and
       -- manufactures a 'STALLED — restore NOW' during healthy, productive comment collection (the
       -- exact failure CLAUDE.md warns about; measured: fb=3779 captured, 41 comment caps/20min,
       -- fb_reaction_caps=0 fb_timeline_caps=0 → false alarm). Indexed via r_op_id_idx(op,id).
       (SELECT COUNT(*) FROM r WHERE op IN ('Depth1CommentsListPaginationQuery','Depth2CommentsListPaginationQuery')
                                  AND id > (SELECT MAX(id)-20000 FROM r)
                                  AND ts>=datetime('now','-${STALL_MIN} minutes')) AS v,
       -- APP ENABLED-STATE. A DISABLED app (enabled=0 or user_disabled=1) produces ZERO reactions BY
       -- DESIGN — it is not running. Without this the monitor screams 'NEW REACTIONS DEAD' and even
       -- 'IG PLATFORM-BLOCKED' for the entire time an app is intentionally off (measured 2026-09-01:
       -- FB+IG disabled during recovery → a false PLATFORM-BLOCKED every cycle, blaming Instagram for
       -- our own disable). The worker-tab-monitor already gates on this exact condition; the DEAD/
       -- STALL checks below now do too. 1 = should be collecting, 0 = intentionally off (skip alarms).
       -- <prefix>autocollect='0' counts as off too (2026-10-27): no worker tab is opened then (the #55 disk-emergency
       -- IG/FB pause fired a false 'IG PLATFORM-BLOCKED').
       (SELECT COALESCE((SELECT CASE WHEN enabled=1 AND COALESCE(user_disabled,0)=0
                                      AND COALESCE((SELECT value FROM _meta WHERE key='fb_autocollect'),'1')<>'0' THEN 1 ELSE 0 END
                           FROM scraper WHERE id='facebook'),0)) AS w,
       (SELECT COALESCE((SELECT CASE WHEN enabled=1 AND COALESCE(user_disabled,0)=0
                                      AND COALESCE((SELECT value FROM _meta WHERE key='ig_autocollect'),'1')<>'0' THEN 1 ELSE 0 END
                           FROM scraper WHERE id='instagram'),0)) AS x,
       -- FB REACTION WORK AVAILABLE (2026-09-10). FB=0 reactors is NOT an outage when there is simply
       -- NO WORTH-COLLECTING reaction job to run: the collector's yield-ROI claim declines any post
       -- scoring below the floor (fully drained — we already hold every reactor FB claims) AND honours
       -- each post's 24h revisit cooldown. So after the recently-active posts are collected, the queue
       -- is CORRECTLY idle until the 24h cooldowns expire (the next tranche) or posts refresh (~6h) —
       -- capture healthy, collector healthy, just nothing due worth a visit. Without this the monitor
       -- pages 'REACTIONS DEAD' every trough between cooldown cycles (measured 2026-09-10: four pages in
       -- an evening while 0/440 due posts were above the floor and 517 good posts sat in 24h cooldown,
       -- next due in 11 min). Count DUE jobs above the collection floor; 0 here + FB=0 = healthy idle,
       -- reported as info, not escalated. (Score view is ~0.13s — negligible next to the 7.5s CTE.)
       -- SAME PREDICATE AS THE COLLECTOR'S CLAIM (2026-10-16): score floor + cooldown alone also counted posts
       -- marked fully served (dialog_ended) or already >= 90% captured, which claimReactionJob refuses —
       -- phantom work that made the STALL check page while FB was correctly idle on comments.
       (SELECT COUNT(*) FROM fb_reaction_queue_score sc
          LEFT JOIN fb_reaction_dialog_state d ON d.feedback_target_id = sc.feedback_id
         WHERE COALESCE(d.dialog_ended, 0) = 0
           AND COALESCE(sc.captured, 0) < CASE WHEN COALESCE(sc.expected_reactions, 0) <= 1 THEN 1
                                               ELSE CAST(sc.expected_reactions * 0.9 AS INTEGER) END
           AND (sc.last_collected_at IS NULL
                OR (julianday('now') - julianday(sc.last_collected_at)) * 24.0 >= sc.revisit_hours)
           AND (sc.last_collected_at IS NULL
                OR sc.score >= COALESCE((SELECT CAST(value AS REAL) FROM _meta WHERE key='fb_reaction_min_score'), 0.001))
           -- the target's collect_reactions flag, checked at claim time since FB app eeae1c0 (2026-10-20)
           AND sc.target_url IN (SELECT url FROM fb_collection_target WHERE enabled=1 AND collect_reactions=1)) AS y2,
       -- FB POST-DISCOVERY targets DUE. Posts are the other kind of FB work — a due target means the
       -- collector has something legitimate to do even when the reaction queue is drained. Used with
       -- FBWORK to decide 'healthy idle' (both 0) vs 'real stall' (either > 0).
       (SELECT COUNT(*) FROM fb_collection_target
         WHERE enabled = 1 AND collect_posts = 1
           AND (last_visited_at IS NULL
                OR (julianday('now') - julianday(last_visited_at)) * 24.0 >= revisit_hours)) AS z2,
       -- FB COLLECTOR LIVENESS. Diag marks written in the stall window = the collector content-script
       -- is alive and DRIVING (navigating/scrolling/collecting) right now, whatever queue it is on.
       -- This is the direct 'is the collector working' signal — far better than inferring it from a
       -- narrow op-filtered capture proxy (fb_timeline_caps misses discovery marks like collecting:/
       -- visited:/scroll). Cheap (~0.18s; fb_collector_diag is small and at-indexed). When FBWORK=0
       -- (no reaction work) AND the collector is alive, FB reactor yield of 0 is HEALTHY, not dead.
       (SELECT COUNT(*) FROM fb_collector_diag
         WHERE at >= datetime('now','-${STALL_MIN} minutes')) AS aa2,
       -- FB MARKETPLACE captures (2026-09-14). Marketplace is the FOURTH FB capture path
       -- (posts→reactions→comments→marketplace); it sits LAST in fb_queue_priority and legitimately
       -- fills the collector's IDLE time when the other three queues have nothing due. A rich query
       -- paginates deeply — measured 341 CometMarketplaceSearchContentPaginationQuery captures in a
       -- 20-min window with ZERO reaction/timeline/comment caps — which read as a total FB STALL to
       -- the cross-check below (RXCAPS=FBPOSTS=FBCMT=0) even though FB captured 341 real listings the
       -- whole time. A watchdog blind to the working path manufactures outages (CLAUDE.md); count it.
       -- Indexed via r_op_id_idx(op,id).
       (SELECT COUNT(*) FROM r WHERE op='CometMarketplaceSearchContentPaginationQuery'
                                  AND id > (SELECT MAX(id)-20000 FROM r)
                                  AND ts>=datetime('now','-${STALL_MIN} minutes')) AS ab2,
       -- FB QUEUE-EMPTY marks (2026-09-16). The DEFINITIVE FB-is-legitimately-idle signal (NEVER put a double quote in this SQL: it closes the shell string): the
       -- collector's claimNextJob() marks queue-empty / mp-queue-empty every cycle it walks ALL queues
       -- (posts→reactions→comments→marketplace) and finds NOTHING due. When these dominate the window
       -- there is genuinely no FB work to do, so ZERO captures is correct, not a stall — even if a single
       -- reaction job momentarily comes due at the instant the monitor samples FBWORK (which then reads
       -- >0 for one tick and re-armed the STALL alarm THREE times running on 2026-09-15/16, each a false
       -- alarm: collector healthy, marketplace on its empty-streak backoff, reactions/posts drained,
       -- 23 queue-empty marks in the window). A momentary due-job the collector picks up within a cycle
       -- is not an outage. So: suppress the FB STALL when the collector is predominantly idle-cycling.
       -- Cheap: fb_collector_diag is small + at-indexed.
       (SELECT COUNT(*) FROM fb_collector_diag
         WHERE at >= datetime('now','-${STALL_MIN} minutes')
           AND (phase LIKE 'queue-empty%' OR phase LIKE '%queue-empty%')) AS ac2,
       -- IG LIKER CAPS over a LONG (6h) window (2026-09-23). The 60-min IGRX window is too short to be a
       -- reliable YIELD-DEAD signal: the IG liker path is DELIBERATELY PACED to ~4 REST fetches/hour
       -- (REST_MIN_GAP_MS, the pacing that stopped IG throttling the endpoint), so a healthy hour has
       -- only ~4 liker caps and an unhealthy one is indistinguishable at that window. Over 6 HOURS the
       -- signal is unambiguous: ~24 caps if collecting. YIELD-DEAD = many liker caps over 6h AND zero
       -- NEW likers today (IGD) = the op is firing and banking nothing new (dead/blocked/re-collected
       -- posts). Indexed via r_op_id_idx(op,id); id-bounded so it never scans r.
       (SELECT COUNT(*) FROM r WHERE op IN ('PolarisPostLikedByListDialogQuery','IGRestMediaLikers')
                                  AND id > (SELECT MAX(id)-60000 FROM r)
                                  AND ts>=datetime('now','-6 hours')) AS ad2,
       -- IG DISTINCT liker pairs SEEN in the LAST 6h (rolling), NOT since-midnight (2026-09-24). The
       -- yield-dead decision compares raw liker caps over a rolling 6h window against liker yield;
       -- using since-midnight (IGD, column e) as the yield denominator FALSE-POSITIVES every night just
       -- after 00:00, when the 6h capture window still spans yesterday's captures but the 'today' yield
       -- count has reset to 0 (measured 2026-09-24: 1017+ pairs in the last 6h, 0 'since midnight',
       -- alarm fired). Windows MUST match. NOT the ig CTE (its candidate set is bounded seen_at>=today,
       -- so a CTE-based 6h count inherits the same midnight limit); a direct DISTINCT-seen count is both
       -- correct across midnight AND the right yield-dead signal (is the collector banking ANY pair?).
       (SELECT COUNT(DISTINCT shortcode||'|'||liker_pk) FROM ig_post_likers_snapshot
         WHERE seen_at>=datetime('now','-6 hours')) AS ae2"

say() { echo "[reactions-monitor $(date +%H:%M:%S)] $*"; }
escalate() { bash "$DIR/tools/notify-agent.sh" "$*" >/dev/null 2>&1 || true; say "ESCALATED: $*"; }
# ACCOUNT WALL (2026-11-11, #212): prints the worker-tab urls sitting on an IG/FB account wall (IG challenge / lock
# recovery, FB checkpoint), empty when none. A walled account explains every yield/rotation zero below; the wall itself
# is paged by worker-tab-monitor (IG) and collection-alarm (FB SESSION WALL), so those branches only log while it stands.
account_wall() {
  curl -s --max-time 8 "http://127.0.0.1:${CDP_PORT}/json" 2>/dev/null \
    | grep -oE '"url": *"https://(www\.instagram\.com/(challenge|accounts/suspended|auth_platform)/|(www|web|m)\.facebook\.com/checkpoint/)[^"]{0,40}' \
    | sed -E 's/.*"(https:[^"]*)/\1/' | tr '\n' ' '
  # logged out (no IG sessionid cookie; presence only) counts too: the tab then sits on plain instagram.com/
  [ "$(node "$DIR/tools/cdp-has-cookie.mjs" instagram.com sessionid 2>/dev/null)" = no ] && printf 'instagram LOGGED OUT '
}
# YIELD-DEAD SNOOZE (2026-09-23). While a KNOWN yield-dead cause is actively being FIXED (e.g. the
# post-reset snapshot-watermark wedge), the yield-dead alarm re-fires every loop, which is pure noise —
# the operator already knows and is on it. A snooze DOWNGRADES yield-dead from escalate() to say() until
# _meta.ig_yield_dead_snooze_until_ms passes; it does NOT silence the alarm (it still prints every loop
# and any OTHER alarm still pages) and it self-expires. This is not the "never silence a monitor"
# violation: the state is still reported, only the paging is held, and only for the one alarm whose cause
# is being worked. yield_dead_escalate() routes through here.
yield_snoozed() {
  local until; until=$(timeout 15 node "$DIR/tools/db.mjs" -tA \
    "SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM _meta WHERE key='ig_yield_dead_snooze_until_ms'),0)" 2>/dev/null | sed -n '1p')
  [ -n "$until" ] && [ "$until" -gt "$(( $(date +%s) * 1000 ))" ] 2>/dev/null
}
yield_dead_escalate() {
  if yield_snoozed; then say "YIELD-DEAD (snoozed — known cause being fixed): $*"; else escalate "$*"; fi
}

# CAPTURE-GAP MARK (2026-10-25): the profile-rotation check counts visits over a 6 h window, so any capture
# outage inside that window (DNS 10-24 09:20-15:08Z, oomd killing the tmux service 10-24 20:30Z) made it page
# "ROTATION STUCK" for hours after recovery while the collector walked ~1 profile/2 min. Record when capture was
# last down — including while this monitor itself was dead (stale heartbeat at start) — and judge rotation only
# once the whole window is gap-free.
GAPMARK="$HB_DIR/.capture-gap-at"
if [ ! -e "$HB_DIR/reactions" ] || [ $(( $(date +%s) - $(stat -c %Y "$HB_DIR/reactions") )) -gt 1200 ]; then
  date +%s > "$GAPMARK"
fi
while true; do
  touch "$HB_DIR/reactions"          # heartbeat FIRST — always, even if the probe fails
  OUT=$(timeout 115 node "$DIR/tools/db.mjs" "$SQL" 2>/dev/null | sed -n '3p') || true
  if [ -z "$OUT" ]; then
    # CONFIRM BEFORE ESCALATING (2026-09-16). A SINGLE timed-out probe is NOT proof the DB is down —
    # the single SQLite connection is briefly held by legitimate work (a snapshot ingest chunk, a
    # materialization WRITE — neither logs to slow_op_log), so this heavy 27-column probe can wait out
    # its 115s budget while CAPTURE KEEPS FLOWING and a direct `SELECT 1` moments later is instant.
    # Firing "collection UNVERIFIABLE" on one blocked probe cried wolf twice in 15min with capture
    # perfectly healthy (r growing 57→643/5min through both alarms). So: before escalating, RE-PROBE
    # cheaply — a bare `SELECT 1` (no CTEs) a few times over ~30s. If ANY succeeds, the DB is up and the
    # heavy probe just lost a race; log it and move on. Only escalate when the DB is PERSISTENTLY
    # unreachable — the genuine wedge/Chrome-down case this alarm exists for. (Capture death is caught
    # separately by the capture-age monitor; this probe only gates the reaction/stall analytics.)
    reprobe_ok=""
    for i in 1 2 3; do
      sleep 10
      if [ "$(timeout 20 node "$DIR/tools/db.mjs" -tA 'SELECT 1' 2>/dev/null | sed -n '1p')" = "1" ]; then reprobe_ok=1; break; fi
    done
    if [ -n "$reprobe_ok" ]; then
      say "heavy probe timed out but SELECT 1 OK on re-probe — DB up, connection was briefly held; not escalating"
      # DO NOT skip ALL analysis for a full interval just because the 28-column probe lost the
      # connection race (2026-09-23). The heavy probe is the biggest DB consumer here and, under a train
      # of 5-13s snapshot/materialize ops, reliably times out — which was silently skipping the IG
      # YIELD-DEAD check (the very check this batch added) for 15 minutes at a time. The DB is UP (we
      # just proved it), so run a CHEAP, TARGETED yield-dead probe: three tiny indexed counts, no CTE.
      # This is the one alarm that MUST survive a contended heavy probe — collection breakage has to
      # escalate even when the analytics probe can't run. (per docs/APP-COLLECTOR-RULES.md rule 4.)
      # NULL-SAFE: each scalar subquery is wrapped in an OUTER COALESCE — a subquery that returns ZERO
      # rows (e.g. no ig_throttled_until_ms in _meta) is NULL, and `X||NULL||Y` is NULL in SQLite, which
      # would blank the whole line. COALESCE(<subquery>, default) turns a no-row result into the default.
      LITE=$(timeout 40 node "$DIR/tools/db.mjs" -tA "
        SELECT
          COALESCE((SELECT CASE WHEN enabled=1 AND COALESCE(user_disabled,0)=0 AND COALESCE((SELECT value FROM _meta WHERE key='ig_autocollect'),'1')<>'0' THEN 1 ELSE 0 END FROM scraper WHERE id='instagram'),0)
          ||'|'||
          COALESCE((SELECT ROUND((CAST(value AS INTEGER)-strftime('%s','now')*1000)/60000.0,1) FROM _meta WHERE key='ig_throttled_until_ms'),0)
          ||'|'||
          COALESCE((SELECT COUNT(*) FROM r WHERE op IN ('PolarisPostLikedByListDialogQuery','IGRestMediaLikers') AND id>(SELECT MAX(id)-60000 FROM r) AND ts>=datetime('now','-6 hours')),0)
          ||'|'||
          COALESCE((SELECT COUNT(DISTINCT shortcode||'|'||liker_pk) FROM ig_post_likers_snapshot INDEXED BY ig_post_likers_snapshot_seen_idx WHERE seen_at>=datetime('now','-6 hours')),0)
      " 2>/dev/null | sed -n '1p')
      if [ -n "$LITE" ]; then
        L_IGEN=$(echo "$LITE" | cut -d'|' -f1); L_HOLD=$(echo "$LITE" | cut -d'|' -f2); L_HOLD_I=${L_HOLD%.*}
        L_CAP6H=$(echo "$LITE" | cut -d'|' -f3); L_IGD=$(echo "$LITE" | cut -d'|' -f4)
        if [ "${L_IGEN:-0}" -eq 1 ] 2>/dev/null && [ "${L_HOLD_I:-0}" -le 0 ] 2>/dev/null \
           && [ "${L_CAP6H:-0}" -ge "$IG_YIELD_CAP_MIN" ] 2>/dev/null && [ "${L_IGD:-0}" -eq 0 ] 2>/dev/null; then
          yield_dead_escalate "MONITOR: IG YIELD-DEAD (lite probe) — ${L_CAP6H} raw liker captures in the last 6h but ZERO NEW likers in that same 6h. The liker op is FIRING and banking nothing new (dead/blocked/re-collected posts). Not lag, not a throttle. The full analytics probe is losing the DB-connection race to snapshot/materialize ops, so this fired via the cheap fallback. Check ig_collector_diag (blocked-page:/profile-fail: marks) and ig_profile_fail_state; verify claimProfile rotates to profiles with real unvisited-post backlog. Do NOT probe /p/."
        fi
      fi
      sleep "$INTERVAL"; continue
    fi
    # Before escalating "Chrome down", ask CDP (DB-independent) whether the extension SW is alive. If it
    # IS, Chrome is up and this is a BUSY single connection (all 3 SELECT 1 re-probes lost the race), not
    # an outage — report it, don't cry wolf. Only escalate when CDP ALSO shows no SW (genuinely down).
    if chrome_alive_via_cdp; then
      say "heavy probe + 3x SELECT 1 all timed out, BUT the extension SW is alive via CDP — the single SQLite connection is wedged/busy (likely a long snapshot/materialize read), Chrome is UP. NOT escalating as down. If this persists, the connection holder needs attention (read slow_op_log)."
      sleep "$INTERVAL"; continue
    fi
    escalate "MONITOR: DB unreachable >115s AND 3x SELECT 1 re-probe over 30s ALSO failed AND the extension service-worker is GONE from CDP — genuinely wedged or Chrome down/crashed. Check chrome/DB now."
  else
    FB=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$1);print $1}')
    IG=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$2);print $2}')
    AGE=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$3);print $3}')
    awk -v a="${AGE:-0}" 'BEGIN{exit !(a+0 > 20)}' && date +%s > "$GAPMARK"
    FBD=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$4);print $4}')
    IGD=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$5);print $5}')
    FBS=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$6);print $6}')
    IGS=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$7);print $7}')
    IGCAP=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$8);print $8}')
    # Is IG in a DELIBERATE throttle hold? A rate-limit backoff and a real breakage look identical
    # from yield alone, and an alarm that says "restore NOW" when the correct action is to WAIT
    # teaches you to ignore it. Report the hold instead of demanding a fix.
    IGHOLD=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$9);print $9}')
    IGHOLD_I=${IGHOLD%.*}
    # SNAPSHOT LAG vs COLLECTION DEATH. The NEW-reactor figures are read from the SNAPSHOT, which
    # only ingests on a 30-min tick — longer than STALL_MIN. So a perfectly healthy collector shows
    # "0 new in the last 20min" for a third of every hour. Cross-check the RAW CAPTURES: if reaction
    # captures are still landing in r, collection is alive and only the measurement is stale.
    SNAPAGE=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$10);print $10}')
    RXCAPS=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$11);print $11}')
    SNAPAGE_I=${SNAPAGE%.*}
    # RAW captures over the SAME window as the DEAD check. The DEAD path reads NEW-reactor counts from
    # the SNAPSHOT, which only ingests on a 30-min tick — so a perfectly healthy collector reports ZERO
    # whenever the tick is late. That produced FOUR false "NEW REACTIONS DEAD" alarms in one evening
    # (measured: ig snapshot 15min stale while 5 real liker captures sat in r; fb 21.9min stale while
    # today's true total was 90,439). An alarm that fires on healthy collection trains you to ignore it.
    IGRX=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$12);print $12}')
    FBRX=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$13);print $13}')
    # IG's OWN raw liker captures over the stall window. The stall check previously cross-referenced
    # only FB reaction captures, so an IG stall was declared "real — raw captures are ZERO too" while
    # never having looked at a single IG capture. It fired with ig_reqs=963 in the same message, which
    # is self-contradictory: 6 liker captures had landed in that very window.
    # COUNT BOTH LIKER OPS (2026-08-02). IG likers now arrive mostly via IGRestMediaLikers — a plain
    # REST GET on /api/v1/media/<pk>/likers/ issued from the PROFILE page, which needs no post tile
    # and is what restored IG collection at all. Counting only the dialog op made this monitor blind
    # to the primary producer: it reported ig_liker_caps=0 and "STALLED — restore NOW" while 20 REST
    # captures had landed in the SAME 20-minute window. A monitor that cannot see the working path
    # manufactures false outages; both ops are the metric now.
    IGRXS=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$14);print $14}')
    # GRID PAGINATION = the tell for a PLATFORM block. Instagram serves ~10 tiles and stops
    # paginating when the account is soft-limited; healthy is 100+/hour, blocked is <5.
    IGPAG=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$15);print $15}')
    # ALL Instagram ops served over the window — the DIRECT evidence of whether the platform is
    # answering us. Pagination (IGPAG) is a DERIVED signal: it only fires when the grid is actually
    # scrolled, so it reads 0 whenever profiles rotate before paginating — with IG perfectly healthy.
    IGOPS=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$16);print $16}')
    # Distinct IG profiles VISITED in the rotation window, and how many targets exist.
    IGPROF=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$17);print $17}')
    IGTGT=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$18);print $18}')
    FBPOSTS=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$19);print $19}')
    # FB COMMENT captures over the stall window — the collector's third queue. Counting these keeps
    # the stall cross-check from firing while the collector is deep in comment collection (reaction &
    # timeline caps both legitimately 0 then). See column v in the SQL.
    FBCMT=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$20);print $20}')
    # App enabled-state (1=collecting, 0=intentionally disabled). A disabled app is skipped in every
    # DEAD/STALL check below — it produces zero BY DESIGN, so alarming on it is a false outage.
    FBEN=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$21);print $21}')
    # FB REACTIONS OFF BY CONFIG (2026-10-20, the maintainer: every FB target posts-only). With no enabled target collecting
    # reactions, 0 new FB reactors is intended: treat FB reactions like a disabled app (skipped, never escalated).
    # IG is unaffected; any target with collect_reactions=1 brings the FB checks back unchanged.
    if [ "${FBEN:-1}" = "1" ] && [ "$(rx_targets)" = "0" ]; then
      FBEN=0; FBOFF_NOTE=" (FB reactions off: all targets posts-only)"
    else FBOFF_NOTE=""; fi
    IGEN=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$22);print $22}')
    # FB reaction jobs DUE AND above the collection floor. 0 = the queue is legitimately drained /
    # cooling down (all worth-collecting posts in their 24h revisit cooldown) — FB=0 reactors is then
    # HEALTHY IDLE, not an outage. Gates the FB=0 alarm below.
    FBWORK=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$23);print $23}')
    # FB post-discovery targets due (the other kind of FB work). FBWORK=0 AND FBPDUE=0 = nothing to do.
    FBPDUE=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$24);print $24}')
    # FB collector diag marks in the stall window — >0 means the collector is ALIVE and driving (any
    # queue). The direct liveness signal for 'is FB collection working at all'.
    FBALIVE=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$25);print $25}')
    # FB marketplace captures in the stall window — the FOURTH FB capture path (see column ab2).
    FBMKT=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$26);print $26}')
    # FB queue-empty marks in the window — the collector explicitly finding NOTHING due (see column ac2).
    FBIDLE=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$27);print $27}')
    # IG liker captures over the LAST 6h (column ad2). The YIELD-DEAD denominator: many caps here + zero
    # new likers today (IGD) = the liker op is firing and banking nothing new. 6h (not 60min) because the
    # liker path is paced to ~4 fetches/hour, so a 60-min count can't tell healthy from dead.
    IGRXCAP6H=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$28);print $28}')
    # IG NEW likers first-seen in the last 6h (rolling) — the yield-dead denominator, window-matched to
    # IGRXCAP6H. NOT IGD (since-midnight), which false-positives right after 00:00. (column ae2)
    IGY6H=$(echo "$OUT" | awk -F'|' '{gsub(/ /,"",$29);print $29}')
    # STALL: was producing this hour but has produced NOTHING for STALL_MIN — the case the
    # forgiving hourly window hides. Report IG capture volume too: zero IG requests at all means
    # the tab is wedged/blocked (429 error page cannot run the collector), not merely low yield.
    STALL=""
    IGYIELDDEAD=""   # reset each loop; set in the DEAD-IG block when liker caps flow but yield is 0
    # Only call FB stalled if raw reaction CAPTURES have also stopped — otherwise it is snapshot lag.
    # ...AND no POSTS work either. The collector legitimately produces zero reaction captures while
    # it scrolls profile timelines (posts SEED reactions), so timeline captures count as ACTIVITY.
    # Count ALL THREE capture paths as FB liveness: reactions (RXCAPS), timeline/posts (FBPOSTS) AND
    # comments (FBCMT). The collector rotates posts→reactions→comments; any one producing captures
    # means FB is alive. Omitting comments made this fire falsely during every comment-collection
    # window (fb capturing 3000+/window, all comment ops). See column v.
    # HEALTHY-IDLE GUARD (2026-09-10) — same as the DEAD check. The STALL path fires when FB produced
    # this hour but nothing in the last STALL_MIN with no raw captures. But that is EXACTLY what a
    # reaction queue draining mid-hour looks like: it collected early in the window, then every
    # remaining post fell below the collection floor / into its 24h cooldown, so the collector correctly
    # went idle (queue-empty) — capture healthy, nothing to do. Only flag a STALL when reaction work is
    # actually AVAILABLE (FBWORK>0) OR a posts target is due (FBPDUE>0). FBWORK=0 + no posts due = the
    # collector is right to be idle; do not page. (Without this the STALL check re-pages the exact
    # trough the DEAD guard already suppresses — measured 2026-09-10: fb=189 this hour, 0 in 20min,
    # FBWORK=0, posts due=0, collector cycling queue-empty = healthy.)
    # FBMKT (marketplace) is the fourth capture path — count it too, or a healthy deep-pagination
    # marketplace window (RX=posts=cmt=0 but 341 marketplace caps) is falsely flagged as a STALL.
    # FBIDLE gate (2026-09-16): if the collector is predominantly marking queue-empty (walked every
    # queue, found nothing due), FB is legitimately IDLE and zero captures is correct — do NOT fire even
    # if FBWORK momentarily reads >0 (a single reaction job coming due mid-lull, picked up next cycle).
    # This killed a THREE-in-a-row false FB STALL streak where the collector was healthy, marketplace on
    # its empty-streak backoff, and 23 queue-empty marks filled the window. Threshold >3 so a stray
    # queue-empty during a real stall doesn't mask it.
    if [ "${FB:-0}" -gt 0 ] 2>/dev/null && [ "${FBS:-0}" -eq 0 ] 2>/dev/null \
       && [ "${RXCAPS:-0}" -eq 0 ] 2>/dev/null && [ "${FBPOSTS:-0}" -eq 0 ] 2>/dev/null \
       && [ "${FBCMT:-0}" -eq 0 ] 2>/dev/null && [ "${FBMKT:-0}" -eq 0 ] 2>/dev/null \
       && [ "${FBIDLE:-0}" -le 3 ] 2>/dev/null \
       && { [ "${FBWORK:-0}" -gt 0 ] 2>/dev/null || [ "${FBPDUE:-0}" -gt 0 ] 2>/dev/null; }; then STALL="${STALL}FB "; fi
    # IG stalled only if ITS OWN raw liker captures also stopped — and never while a throttle hold
    # is armed (backing off is deliberate, not a fault).
    if [ "${IG:-0}" -gt 0 ] 2>/dev/null && [ "${IGS:-0}" -eq 0 ] 2>/dev/null \
       && [ "${IGRXS:-0}" -eq 0 ] 2>/dev/null && [ "${IGHOLD_I:-0}" -le 0 ] 2>/dev/null; then STALL="${STALL}IG "; fi
    # PROFILE ROTATION STALL — fires INDEPENDENTLY of the reaction alarms above, because it is the
    # exact failure they cannot see: capture healthy, marks advancing, reactions trickling, while the
    # collector grinds on 3 of 23 targets and never reaches the newly-added ones. Measured when this
    # was written: 3 profiles in 6h with 23 enabled, newly-added profiles scoring 1000 (top of the
    # yield ranking) never claimed at all, and NOT ONE alert fired for hours.
    GAP_S=$(( $(date +%s) - $(cat "$GAPMARK" 2>/dev/null || echo 0) ))
    if [ "${IGPROF:-0}" -lt "$IG_PROFILE_MIN" ] 2>/dev/null && [ "${IGTGT:-0}" -gt "${IGPROF:-0}" ] 2>/dev/null \
       && [ "$GAP_S" -ge $(( IG_PROFILE_WINDOW_H * 3600 )) ]; then
      WALLR=$(account_wall)
      if [ -n "$WALLR" ]; then say "IG profile rotation ${IGPROF}/${IGTGT} in ${IG_PROFILE_WINDOW_H}h: worker tab(s) on an ACCOUNT WALL — ${WALLR}— not a rotation bug; paged by worker-tab-monitor."
      else
      escalate "MONITOR: IG PROFILE ROTATION STUCK — only ${IGPROF} of ${IGTGT} enabled profiles visited in the last ${IG_PROFILE_WINDOW_H}h (expected >= ${IG_PROFILE_MIN}). Collection LOOKS healthy (capture + marks fine) but the target list is not being walked, so newly-added profiles are never collected and yield decays. Check claimProfile()/goto-yield-profile marks: if claim-reached fires but claim:score does not, the post-level loop never exhausts and profile rotation never runs."
      fi
    fi
    if [ -n "$STALL" ]; then
    # Report the window that ACTUALLY applied. FB uses STALL_MIN, IG the longer IG_STALL_MIN;
    # printing one fixed number would misstate the evidence for the other platform.
    STALL_WIN="$STALL_MIN"
    case "$STALL" in *IG*) [ -z "${STALL##*FB*}" ] || STALL_WIN="$IG_STALL_MIN" ;; esac
      escalate "MONITOR: [${STALL}] STALLED — produced this hour but ZERO in the last ${STALL_WIN}min (fb=${FB} ig=${IG}, ig_reqs=${IGCAP}, fb_reaction_caps=${RXCAPS}, fb_timeline_caps=${FBPOSTS}, fb_comment_caps=${FBCMT}, fb_marketplace_caps=${FBMKT}, ig_liker_caps=${IGRXS}, snap_age=${SNAPAGE}min). The platform's OWN raw captures are ZERO too, so this is real. Restore NOW."
    fi
    DEAD=""
    # Only DEAD if the snapshot shows nothing AND no raw captures arrived either — AND the app is
    # actually ENABLED. A disabled app (FBEN/IGEN=0) is intentionally off; skip it entirely.
    if [ "${FBEN:-1}" -eq 1 ] 2>/dev/null && [ "${FB:-0}" -lt "$FB_MIN" ] 2>/dev/null && [ "${FBRX:-0}" -eq 0 ] 2>/dev/null; then
      # HEALTHY-IDLE GUARD (2026-09-10): FB=0 with zero raw reaction captures is only an OUTAGE if there
      # is reaction WORK to do. When no due post scores above the collection floor (FBWORK=0), every
      # collectable post is either fully drained or in its 24h revisit cooldown — the collector is
      # CORRECTLY idle and will resume when the next cooldown expires. Report it, do not page the agent.
      # (Posts also refresh every ~6h to seed new reaction work; the posts-work path is unaffected.)
      #
      # THE REAL TEST is "is there REACTION work to do?" (FBWORK>0). FB reactor yield of 0 is NOT an
      # outage when FBWORK=0, because then every collectable post is drained or in its 24h cooldown —
      # regardless of whether a POSTS-discovery target is due. Two healthy sub-cases when FBWORK=0:
      #   • nothing else due either (FBPDUE=0)                    → collector correctly idle.
      #   • a posts target IS due (FBPDUE>0) AND the collector is ACTIVELY doing it (FBPOSTS>0 timeline
      #     captures in the stall window)                         → collector productively seeding future
      #     reactions; 0 reactors this hour is expected, not dead.
      # Only escalate FB=0 when reaction work is actually AVAILABLE (FBWORK>0 — a collectable post the
      # scheduler should be picking but isn't), OR a posts target is due yet the collector is NOT
      # capturing posts either (FBPDUE>0 AND FBPOSTS=0 → genuinely stuck, not working anything).
      # (Measured 2026-09-10: FBWORK=0, FBPDUE=1, FBPOSTS=190 timeline caps/20min = collector doing the
      # only available FB work; the old FBPDUE-only guard paged 'REACTIONS DEAD' on that healthy state.)
      if [ "${FBWORK:-1}" -eq 0 ] 2>/dev/null \
         && { [ "${FBPDUE:-0}" -eq 0 ] 2>/dev/null || [ "${FBALIVE:-0}" -gt 0 ] 2>/dev/null; }; then
        say "FB reactions idle, NOT dead — 0 reaction jobs above the collection floor (FBWORK=0; all drained or in 24h cooldown). Posts-due=${FBPDUE}, collector diag marks/${STALL_MIN}min=${FBALIVE} (>0 = alive & driving). No action; reactions resume when a cooldown expires / new posts land."
      else
        # FB=0 reactors AND (reaction work exists that isn't being collected, OR a post is due but the
        # collector is NOT alive/driving) → a genuine problem worth paging.
        DEAD="${DEAD}FB=0 "
      fi
    fi
    # IG below threshold is only an ALARM when we are NOT deliberately backing off AND IG is enabled.
    if [ "${IGEN:-1}" -eq 1 ] 2>/dev/null && [ "${IG:-0}" -lt "$IG_MIN" ] 2>/dev/null; then
      if [ "${IGHOLD_I:-0}" -gt 0 ] 2>/dev/null; then
        say "IG in throttle backoff — ${IGHOLD}min remaining (HTTP 429 on /p/ permalinks). No action needed; it resumes itself."
      elif [ "${IGRXCAP6H:-0}" -ge "$IG_YIELD_CAP_MIN" ] 2>/dev/null && [ "${IGY6H:-0}" -eq 0 ] 2>/dev/null; then
        # YIELD-DEAD (2026-09-23): sustained liker captures over 6h but ZERO new likers in that SAME 6h.
        # This is NOT snapshot lag — 6h is a dozen ingest ticks, so real captures-of-new-likers would
        # have surfaced long ago. The liker op is FIRING and producing nothing new: dead/blocked posts,
        # or re-collecting likers we already hold. Page it — the exact zero-yield-while-alive state every
        # liveness/lag excuse hides. (Window-matched 6h/6h, NOT since-midnight IGD which false-positives
        # right after 00:00; NOT the 60-min IGRX because the path is paced ~4/hr.)
        IGYIELDDEAD=1
      elif [ "${IGRX:-0}" -gt 0 ] 2>/dev/null; then
        # Genuine snapshot lag: recent liker captures not yet ingested, and it is NOT yield-dead (either
        # too few caps over 6h to judge, or SOME new likers landed in the last 6h). Next tick surfaces them.
        say "IG snapshot lag, NOT dead — ${IGRX} raw liker captures in the last ${WINDOW_MIN}min (6h caps=${IGRXCAP6H}, new-6h=${IGY6H}, today=${IGD}, snap_age=${SNAPAGE}min). The tick will ingest them."
      else
        DEAD="${DEAD}IG=0 "
      fi
    fi
    # IG YIELD-DEAD escalation — separate from the DEAD/BLOCKED path (IG is answering; the collector is
    # busy; the fault is that busy-work yields nothing). Distinct message so the fix is aimed right: look
    # at WHICH posts/profiles are being hit and whether they are dead/re-collected, not at plumbing.
    if [ "${IGYIELDDEAD:-}" = 1 ] 2>/dev/null; then
      yield_dead_escalate "MONITOR: IG YIELD-DEAD — ${IGRXCAP6H} raw liker captures in the last 6h but ZERO NEW likers in that same 6h (since-midnight ig=${IGD}, snap_age=${SNAPAGE}min). The liker op is FIRING and banking nothing new: the collector is hitting dead/blocked/already-drained posts, or re-collecting likers we already hold. NOT snapshot lag (6h is ~12 ingest ticks) and NOT a throttle (no hold armed). Check ig_collector_diag for blocked-page:/profile-fail: marks and ig_profile_fail_state for which handles are backing off; verify claimProfile is rotating to profiles with real unvisited-post backlog. Do NOT probe /p/."
    fi
    if [ -n "$DEAD" ]; then
      # DISTINGUISH "BLOCKED BY THE PLATFORM" FROM "OUR CODE IS BROKEN" (2026-07-31).
      # The old text always ordered a code fix ("check collector diag marks, worker tabs,
      # userScripts injection"). When Instagram soft-limits the ACCOUNT that advice is not just
      # useless, it is HARMFUL: every retry against a 429 extends the block. Observed for hours —
      # collector healthy, tabs present, scripts injected, and still IG=0, because cold /p/ loads
      # returned HTTP 429 and profile grids rendered ~10 tiles and refused to paginate (proven on a
      # NEVER-VISITED profile too, so it is account-wide, not per-profile wear).
      # Grid pagination is the tell: it ran 281/day before the limit and 23-24/day after.
      # LOW PAGINATION ALONE IS NOT A BLOCK (2026-08-02). This fired PLATFORM-BLOCKED for hours
      # while Instagram was serving 1,188 Polaris ops, 198 page-1 queries and 2,256 new posts in the
      # SAME hour — it just had not scrolled a grid, because profiles rotate before paginating.
      # Acting on that verdict cost multi-hour self-inflicted cooldowns TWICE. A real block silences
      # the platform: IG stops answering. So require BOTH — no pagination AND no ops at all.
      # NEVER widen this back to a pagination-only test, and never let the message order a cold /p/
      # probe when ops are flowing: the permalink is the ONE request IG rate-limits, so that probe
      # MANUFACTURES the block it claims to detect.
      IGBLOCKED=""
      if echo "$DEAD" | grep -q 'IG=0' && [ "${IGPAG:-0}" -lt 5 ] 2>/dev/null \
         && [ "${IGOPS:-0}" -lt 20 ] 2>/dev/null; then IGBLOCKED=1; fi
      # NOTHING CAPTURED AT ALL IS NOT A PLATFORM BLOCK (2026-10-24): with capture dead for every site (09:32Z, the egress
      # proxy on dev-a stopped tunnelling) IG naturally served 0 ops too, and this branch told the agent "IG looks
      # PLATFORM-BLOCKED ... back off" for an outage that was nowhere near Instagram. Zero IG ops only says something about
      # IG while other captures are still landing; when cap_age says nothing at all is landing, report capture-dead.
      # AN ACCOUNT WALL IS NOT A PLATFORM BLOCK (2026-11-10 21:50Z, #212): Meta locked the account, the IG tab sat on
      # /auth_platform/challengepicker/ and the FB tab on /checkpoint/, and this branch paged "IG PLATFORM-BLOCKED ...
      # FB is unaffected" every cycle — wrong on both counts. When a worker tab is on an account wall, name that;
      # worker-tab-monitor (IG) and collection-alarm (FB SESSION WALL) already page it every ~30 min, so log here only.
      WALL=$(account_wall)
      if [ -n "$WALL" ]; then
        say "NEW REACTIONS DEAD [${DEAD}] (fb=${FB} ig=${IG}): worker tab(s) on an ACCOUNT WALL — ${WALL}— a human must clear it; not a platform block. Paged by worker-tab-monitor / collection-alarm."
      elif [ -n "$IGBLOCKED" ] && awk -v a="${AGE:-0}" 'BEGIN{exit !(a+0 > 20)}'; then
        escalate "MONITOR: NEW REACTIONS DEAD [${DEAD}] in last ${WINDOW_MIN}min (fb=${FB} ig=${IG}): NOTHING has been captured from ANY site for ${AGE}min, so this is not an IG block. Check capture itself (egress proxy, Chrome, the DB) — see collection-monitor's CAPTURE DEAD diagnosis."
      elif [ -n "$IGBLOCKED" ]; then
        escalate "MONITOR: NEW REACTIONS DEAD [${DEAD}] in last ${WINDOW_MIN}min (fb=${FB} ig=${IG}, cap_age=${AGE}min). IG looks PLATFORM-BLOCKED: only ${IGPAG} grid-pagination AND ${IGOPS} Instagram ops served this hour — the platform has gone SILENT. Do NOT hammer it; back off. FB is unaffected."
      elif echo "$DEAD" | grep -q 'IG=0' && [ "${IGOPS:-0}" -ge 20 ] 2>/dev/null; then
        # IG is answering us — so this is REACH, not a block. Point at the real constraint.
        escalate "MONITOR: NEW REACTIONS DEAD [${DEAD}] in last ${WINDOW_MIN}min (fb=${FB} ig=${IG}, cap_age=${AGE}min). IG is NOT blocked — it served ${IGOPS} ops this hour (pagination=${IGPAG}). This is REACH: the collector can only claim posts whose tiles are rendered. Do NOT probe /p/ (that is the rate-limited request). Check the unvisited backlog and how posts are claimed."
      else
        # FB SUPPLY-LIMITED (2026-10-15), same rule as collection-alarm / collection-monitor: when ONLY FB is at
        # zero and FB has no claimable reaction job (the collector's own predicate) and no target page due, the
        # backlog is drained and new reactors wait for the next posts pass — not a dead collector. Notify at
        # most hourly; if work exists, the restore-NOW alarm below fires every cycle as before.
        SUPP=""
        if echo "$DEAD" | grep -q 'FB=0' && ! echo "$DEAD" | grep -q 'IG=0'; then
          SUP=$(timeout 60 node "$DIR/tools/db.mjs" -tA "SELECT (SELECT COUNT(*) FROM fb_reaction_queue_score sc LEFT JOIN fb_reaction_dialog_state d ON d.feedback_target_id = sc.feedback_id WHERE COALESCE(d.dialog_ended,0)=0 AND COALESCE(sc.captured,0) < CASE WHEN COALESCE(sc.expected_reactions,0) <= 1 THEN 1 ELSE CAST(sc.expected_reactions*0.9 AS INTEGER) END AND (sc.last_collected_at IS NULL OR (julianday('now')-julianday(sc.last_collected_at))*24.0 >= sc.revisit_hours) AND (sc.last_collected_at IS NULL OR sc.score >= COALESCE((SELECT CAST(value AS REAL) FROM _meta WHERE key='fb_reaction_min_score'),0.001)) AND sc.target_url IN (SELECT url FROM fb_collection_target WHERE enabled=1 AND collect_reactions=1)) || '|' || (SELECT COUNT(*) FROM fb_collection_target WHERE enabled=1 AND collect_posts=1 AND (last_visited_at IS NULL OR (julianday('now')-julianday(last_visited_at))*24.0 >= revisit_hours)) || '|' || COALESCE((SELECT strftime('%H:%M', MIN(datetime(last_visited_at, '+' || revisit_hours || ' hours'))) FROM fb_collection_target WHERE enabled=1 AND collect_posts=1),'?')" 2>/dev/null | head -1)
          [ "${SUP%%|*}" = "0" ] && [ "$(echo "$SUP" | cut -d'|' -f2)" = "0" ] && SUPP=1
        fi
        if [ -n "$SUPP" ]; then
          SL="$DIR/.supply-limited-reactions"
          if [ $(( $(date +%s) - $(stat -c %Y "$SL" 2>/dev/null || echo 0) )) -ge 3600 ]; then
            touch "$SL"
            escalate "MONITOR: FB SUPPLY-LIMITED — 0 new FB reactors in ${WINDOW_MIN}min (ig=${IG}): no claimable reaction job and no FB target page due; next page due $(echo "$SUP" | cut -d'|' -f3) UTC. Not a fault (repeats hourly while it lasts)."
          else
            say "FB supply-limited (0 claimable, 0 pages due; next due $(echo "$SUP" | cut -d'|' -f3) UTC) — hourly notice already sent"
          fi
        else
          escalate "MONITOR: NEW REACTIONS DEAD [${DEAD}] in last ${WINDOW_MIN}min (fb=${FB} ig=${IG}, cap_age=${AGE}min). Diagnose and restore collection NOW: check collector diag marks, worker tabs, userScripts injection.${SUP:+ (claimable=${SUP%%|*} pages_due=$(echo "$SUP" | cut -d'|' -f2))}"
        fi
      fi
    else
      say "ok: NEW/${WINDOW_MIN}min fb=$FB ig=$IG | today fb=$FBD ig=$IGD | cap_age=${AGE}min${FBOFF_NOTE}"
    fi
  fi
  sleep "$INTERVAL"
done
