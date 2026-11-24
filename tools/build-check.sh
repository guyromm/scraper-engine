#!/bin/bash
# Is the RUNNING extension on the current dist build — BOTH halves? (CDP-free, capture-safe — reads _meta)
#   running_build    — written by the DB worker (offscreen) on boot
#   sw_running_build — written by the SERVICE WORKER on boot. Checked separately because Chrome can keep
#                      running a cached OLD service worker after a restart while the worker is fresh
#                      (2026-10-11: three ./build.sh runs in a row, SW stale every time, FRESH reported).
#                      Tolerance 60 s: the SW bundle is a separate vite pass, its baked stamp is a few s later.
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"; cd "$DIR"
DIST=$(cat dist/build-stamp.txt 2>/dev/null)
RUN=$(node tools/db.mjs -tA "SELECT value FROM _meta WHERE key='running_build'" 2>/dev/null)
SW=$(node tools/db.mjs -tA "SELECT value FROM _meta WHERE key='sw_running_build'" 2>/dev/null)
if [ -z "$RUN" ]; then echo "STALE/UNKNOWN: no running_build marker (worker not booted on a build with the marker)"; exit 1; fi
DIFF=$(( DIST - RUN )); DIFF=${DIFF#-}
if [ "$DIFF" -ge 5000 ]; then echo "STALE: running=$RUN dist=$DIST (Δ$((DIFF/1000))s) — worker is on OLD code; rebuild/reload"; exit 1; fi
if [ -z "$SW" ]; then echo "SW-STALE/UNKNOWN: no sw_running_build marker (service worker not on a build that writes it)"; exit 2; fi
# Only an OLDER SW bundle is stale. The SW pass bakes its stamp after dist's, so a slow build (1m49s on 2026-11-08)
# leaves it more than 60 s NEWER, which the old absolute-difference test reported as SW-STALE.
SDIFF=$(( DIST - SW ))
if [ "$SDIFF" -ge 60000 ]; then echo "SW-STALE: sw=$SW dist=$DIST (Δ$((SDIFF/1000))s) — service worker is on OLD code"; exit 2; fi
echo "FRESH: running=$RUN sw=$SW dist=$DIST — worker AND service worker are on current code"; exit 0
