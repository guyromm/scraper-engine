#!/bin/bash
# offsite-backup.sh — COPY everything this instance needs for a rebuild, other than r (rbackup-offload moves r), to
# the instance's own offsite remote, and verify it there. Worker: WORKERS[offsite-backup] in tmux.sh.
#
# WHY (2026-11-08, board #185, the maintainer: "whatever's not in the public repo must be backed up"): the daily snapshot +
# config backups (.backups/<date>/) sat only on the same disk as the OPFS DB, and the app repos' history existed
# only in apps/*/.git, the DB's git store (also OPFS) and a trusted peer's copy. One disk loss took them all.
#
# What goes, every INTERVAL (default 6 h), copied and never deleted on this host. On the box the only deletion is 1b:
# snapshot-backup day folders older than the last 2 FULL chains (the maintainer 12-06, #490/2). Nothing else is ever
# deleted there: not r (rbackup-offload's segments are kept forever), not git bundles, secrets or pg dumps.
#   1. .backups/  → <remote>/backups/       rclone copy + MD5 check (one-way). Hashes must really be compared:
#                                             a size-only "match" is reported, not trusted (same rule as rbackup-offload).
#   2. git history of the engine and every apps/<slug> repo, ALL refs → <remote>/git/<repo>/<repo>-<UTC stamp>.bundle,
#      written only when the repo's refs changed since the last verified bundle TO THIS REMOTE (the upload state is kept
#      per destination, so a new remote gets everything). Old bundles stay (never pruned).
#   3. instance secrets (.env, .dev-instance.json, .board/, scraper-web's env + PostgREST config, ~/.ssh, rclone.conf,
#      the signing key) → <remote>/secrets/secrets-<UTC stamp>.tar.age, encrypted with age to this instance's OWN
#      public key (the maintainer #185, 11-09: one key per instance, the maintainer keeps the private key written down) AND to the one
#      recovery key for all projects (the maintainer 11-16, #276/1), so a restore never depends on a single key. Only PUBLIC keys
#      are needed here; a plaintext copy never leaves the host. Written only when a file's size/mtime or the recipient
#      set changed since the last verified upload. No recipient file → reported as NOT backed up.
#   3b. local Postgres databases (OFFSITE_PG_DBS / "offsitePgDbs", comma-separated; default: `scraper` when it exists, the
#      scraper-web chat DB, which holds users, chat history and its JWT secret) → <remote>/pg/<db>/<db>-<UTC stamp>.sql.zst.age:
#      pg_dump (plain SQL) | zstd | age to the SAME recipients as the secrets, because the dump contains secrets too.
#      Written only when the dump's content changed since the last verified upload (infra-map v4, board #2609, #276).
#      Files kept out of a public engine repo (e.g. scraper-web/, CLAUDE.md) live in an optional private OVERLAY git dir,
#      <repo>/.overlay.git (its work tree is the repo itself); step 2 bundles it as "overlay" like any other repo.
#   4. ~/.backup-status: one line "ok <ISO UTC> <remote:path> <bytes>" (mode 644) after a run where 1-3b verified.
#
# Config (env > .dev-instance.json key > default):
#   OFFSITE_REMOTE  / "offsiteRemote"     e.g. mybox:scraper-engine-offsite   (default: rbackupRemote's remote + :scraper-engine-offsite)
#   OFFSITE_BWLIMIT / "offsiteBwlimit"    rclone --bwlimit, default 300k (the first run uploads all of .backups/)
#   OFFSITE_SECRETS_RECIPIENT / "offsiteSecretsRecipient"  age public-key file, default ~/.config/scraper-engine-offsite/secrets-age.pub
#   OFFSITE_RECOVERY_RECIPIENT / "offsiteRecoveryRecipient"  the recovery age public key (doc:infra-map), default below
#   INTERVAL                               seconds between runs, default 21600
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"
cfg() { node -e 'try{const v=require(process.argv[1])[process.argv[2]];if(v!=null)console.log(v)}catch{}' "$DIR/.dev-instance.json" "$1" 2>/dev/null; }
REMOTE="${OFFSITE_REMOTE:-$(cfg offsiteRemote)}"
if [ -z "$REMOTE" ]; then rb="$(cfg rbackupRemote)"; [ -n "$rb" ] && REMOTE="${rb%%:*}:scraper-engine-offsite"; fi
BWLIMIT="${OFFSITE_BWLIMIT:-$(cfg offsiteBwlimit)}"; BWLIMIT="${BWLIMIT:-300k}"
INTERVAL="${INTERVAL:-21600}"
RECIPIENT="${OFFSITE_SECRETS_RECIPIENT:-$(cfg offsiteSecretsRecipient)}"; RECIPIENT="${RECIPIENT:-$HOME/.config/scraper-engine-offsite/secrets-age.pub}"
# The one recovery key for all projects (the maintainer 11-16, #276/1; public key, also in doc:infra-map). Always an EXTRA recipient.
RECOVERY="${OFFSITE_RECOVERY_RECIPIENT:-$(cfg offsiteRecoveryRecipient)}"; RECOVERY="${RECOVERY:-age1rgv7klzpwpr8tfxt0ejza5rk6uhwhmg5q2y85eclz7kfscejlqaspg8xqu}"
# Recipients: a change re-encrypts (it is part of the signatures below), so adding a key rewrites the bundle once.
recipients() { cat "$RECIPIENT"; echo "$RECOVERY"; }
SECRETS=(.env .dev-instance.json .board scraper-web/.env scraper-web/web/.env scraper-web/postgrest.conf scraper-web/jwks.json)
# Instance secrets OUTSIDE the repo (absolute paths, comma-separated): OFFSITE_EXTRA_SECRETS / .dev-instance.json
# "offsiteExtraSecrets". Default: the instance's own SSH commit-signing key dir (#185 plan 13.6 c, 2026-11-13: each
# instance signs its agent's commits with its own key, backed up like the age key). Missing paths are skipped.
EXTRA_SECRETS="${OFFSITE_EXTRA_SECRETS:-$(cfg offsiteExtraSecrets)}"; EXTRA_SECRETS="${EXTRA_SECRETS:-$HOME/.config/scraper-engine-signing}"
# Always also the host's SSH keys and the Storage Box login (#276/1), whatever the configured extras are.
EXTRA_SECRETS="$EXTRA_SECRETS,$HOME/.ssh,$HOME/.config/rclone/rclone.conf"
PG_DBS="${OFFSITE_PG_DBS:-$(cfg offsitePgDbs)}"
if [ -z "$PG_DBS" ] && command -v psql >/dev/null && psql -d scraper -Atqc 'SELECT 1' >/dev/null 2>&1; then PG_DBS=scraper; fi
ID="$(whoami)@$(hostname)"
HB="$DIR/.monitor-heartbeats/offsite-backup"
STATE="$DIR/.monitor-heartbeats/.offsite-backup-state"; mkdir -p "$STATE" "$(dirname "$HB")"
STATUS_FILE="${BACKUP_STATUS_FILE:-$HOME/.backup-status}"
say() { echo "[offsite-backup $(date -u +%H:%M:%S)] $*"; }
# Run a command in the background and keep the heartbeat fresh while it runs (the first .backups upload takes hours on
# a slow uplink; a heartbeat touched only between steps made the meta-monitor report this worker dead).
hb_run() { "$@" & local pid=$!; while kill -0 "$pid" 2>/dev/null; do touch "$HB"; sleep 30; done; wait "$pid"; }
escalate() { bash "$DIR/tools/notify-agent.sh" "OFFSITE BACKUP: $*" >/dev/null 2>&1 || true; say "ESCALATED: $*"; }
source "$DIR/tools/lib-rclone-auth.sh"   # auth_gate: one login per cycle, a growing pause on a refusal

if [ -z "$REMOTE" ]; then
  while true; do touch "$HB"; escalate "no offsite remote configured (OFFSITE_REMOTE / .dev-instance.json offsiteRemote) — nothing but r leaves this host"; hb_run sleep "$INTERVAL"; done
fi
DEST="$REMOTE/$ID"
# Upload state is per DESTINATION: a new remote starts with none, so its first run puts every repo bundle, the secrets
# and the pg dumps there. (11-23, the move to the own Storage Box sub-account: the state said "uploaded" for the app
# repos whose refs had not changed, so their bundles were never written to the new remote.)
STATE="$STATE/$(printf %s "$DEST" | sha1sum | cut -c1-12)"; mkdir -p "$STATE"

# 1b. SNAPSHOT-BACKUP RETENTION ON THE BOX (the maintainer 12-06, #490/2: "yes, keep last 2 chains offsite"; board #7746).
# The box keeps the same chains as local .backups (tools/daily-backup.sh retention 4): every day folder from the
# SECOND-newest FULL on; older day folders go. Snapshots only grow, so the newest FULL holds every row the older ones had:
# the removed folders are older copies of the same rows, never collected data that exists nowhere else (r is kept
# forever, and is not touched here). Runs only for a folder set whose copy + MD5 check passed in THIS run, and only when
# the newest FULL on the box is also in the local folder (so that check covered it). Each removal is logged with its
# size to .monitor-heartbeats/offsite-retention.log. OFFSITE_PRUNE_DRYRUN=1 logs what it would remove and removes nothing.
RETENTION_LOG="$DIR/.monitor-heartbeats/offsite-retention.log"
prune_chains() {   # $1 local folder, $2 remote folder
  local fulls keep newest d bytes
  fulls=$(rclone lsf -R --files-only --include '/20??-??-??/.FULL' "$2" 2>/dev/null | cut -d/ -f1 | sort -u)
  if [ "$(echo "$fulls" | grep -c .)" -lt 2 ]; then say "retention $2: fewer than 2 FULL chains on the box, nothing removed"; return; fi
  keep=$(echo "$fulls" | tail -2 | head -1); newest=$(echo "$fulls" | tail -1)
  if [ ! -d "$1/$newest" ]; then say "retention $2: newest FULL $newest is not in $1 (not verified this run), nothing removed"; return; fi
  for d in $(rclone lsf --dirs-only "$2" 2>/dev/null | tr -d / | grep -E '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' | sort); do
    [[ "$d" < "$keep" ]] || continue
    bytes=$(rclone size --json "$2/$d" 2>/dev/null | sed -n 's/.*"bytes":\([0-9]*\).*/\1/p')
    if [ -n "$OFFSITE_PRUNE_DRYRUN" ]; then
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) DRY-RUN would remove $2/$d (${bytes:-?} bytes; kept from FULL $keep)" >> "$RETENTION_LOG"; continue
    fi
    if hb_run rclone purge "$2/$d" >/dev/null 2>&1; then
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) removed $2/$d (${bytes:-?} bytes; kept from FULL $keep)" >> "$RETENTION_LOG"
    else
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) FAILED to remove $2/$d" >> "$RETENTION_LOG"; escalate "retention: rclone purge $2/$d failed"
    fi
  done
}

md5_check() {   # $1 local dir/file-root, $2 remote path; prints "ok" or a reason
  local rep chk
  rep=$(mktemp); chk=$(rclone check "$1" "$2" --one-way --combined "$rep" 2>&1)
  if echo "$chk" | grep -qiE "no common hash|hashes could not be checked"; then rm -f "$rep"; echo "MD5 not available on $2 (size-only)"; return; fi
  local bad; bad=$(grep -vc '^=' "$rep"); rm -f "$rep"
  [ "$bad" -eq 0 ] && echo ok || echo "$bad file(s) missing or differing on $2"
}

while true; do
  touch "$HB"
  if ! auth_gate "$REMOTE" offsite-backup; then sleep "$INTERVAL"; continue; fi
  fail=""
  # 2. git bundles, one per repo whose refs changed
  tmp=$(mktemp -d)
  for repo in "$DIR" "$DIR"/apps/*/ "$DIR/.overlay.git"; do
    repo="${repo%/}"; gd="$repo/.git"; [ "$repo" = "$DIR/.overlay.git" ] && gd="$repo"; [ -d "$gd" ] || continue
    name=$( [ "$repo" = "$DIR" ] && echo engine || { [ "$gd" = "$repo" ] && echo overlay; } || basename "$repo" )
    refs=$(git --git-dir="$gd" for-each-ref --format='%(objectname) %(refname)' | sha1sum | cut -c1-40)
    [ "$refs" = "$(cat "$STATE/$name.refs" 2>/dev/null)" ] && continue
    b="$tmp/$name/$name-$(date -u +%Y%m%dT%H%M%SZ).bundle"; mkdir -p "$tmp/$name"
    if ! git --git-dir="$gd" bundle create "$b" --all >/dev/null 2>&1; then fail="$fail bundle $name failed;"; continue; fi
    if hb_run rclone copy "$tmp/$name" "$DEST/git/$name" --bwlimit "$BWLIMIT" --retries 3 >/dev/null 2>&1 \
       && [ "$(md5_check "$tmp/$name" "$DEST/git/$name")" = ok ]; then
      echo "$refs" > "$STATE/$name.refs"; say "bundle $name ($(stat -c %s "$b") B) verified"
    else fail="$fail bundle $name not verified;"; fi
    touch "$HB"
  done
  rm -rf "$tmp"
  # 3. instance secrets, age-encrypted to this instance's public key + the recovery key
  sec_note=""
  if [ ! -s "$RECIPIENT" ] || ! command -v age >/dev/null; then
    sec_note=" (instance secrets NOT backed up: no age recipient at $RECIPIENT)"
  else
    present=(); for f in "${SECRETS[@]}"; do [ -e "$DIR/$f" ] && present+=("$f"); done
    extra=(); IFS=',' read -r -a _ex <<< "$EXTRA_SECRETS"; for f in "${_ex[@]}"; do f="${f# }"; [ -e "$f" ] && [[ " ${extra[*]} " != *" ${f#/} "* ]] && extra+=("${f#/}"); done
    sig=$( { recipients; (cd "$DIR" && find "${present[@]}" -type f -printf '%p %s %T@\n' 2>/dev/null); [ "${#extra[@]}" -gt 0 ] && (cd / && find "${extra[@]}" -type f -printf '/%p %s %T@\n' 2>/dev/null); } | sort | sha1sum | cut -c1-40)
    if [ "${#present[@]}" -gt 0 ] && [ "$sig" != "$(cat "$STATE/secrets.sig" 2>/dev/null)" ]; then
      stmp=$(mktemp -d); chmod 700 "$stmp"; out="$stmp/secrets/secrets-$(date -u +%Y%m%dT%H%M%SZ).tar.age"; mkdir -p "$stmp/secrets"
      if { if [ "${#extra[@]}" -gt 0 ]; then tar -cf - -C "$DIR" "${present[@]}" -C / "${extra[@]}"; else tar -cf - -C "$DIR" "${present[@]}"; fi; } 2>/dev/null | age -R <(recipients) -o "$out" \
         && hb_run rclone copy "$stmp/secrets" "$DEST/secrets" --retries 3 >/dev/null 2>&1 \
         && [ "$(md5_check "$stmp/secrets" "$DEST/secrets")" = ok ]; then
        echo "$sig" > "$STATE/secrets.sig"; say "secrets ${present[*]}${extra:+ + ${#extra[@]} outside the repo} encrypted ($(stat -c %s "$out") B) verified"
      else fail="$fail secrets not verified;"; fi
      rm -rf "$stmp"
    fi
  fi
  # 3b. local Postgres DBs, dumped + encrypted like the secrets (the dump holds secrets)
  IFS=',' read -r -a _dbs <<< "$PG_DBS"
  for db in "${_dbs[@]}"; do
    db="${db// /}"; [ -n "$db" ] || continue
    if [ ! -s "$RECIPIENT" ] || ! command -v age >/dev/null; then fail="$fail pg $db NOT backed up (no age recipient);"; continue; fi
    ptmp=$(mktemp -d); chmod 700 "$ptmp"; plain="$ptmp/$db.sql"
    if ! pg_dump -d "$db" --no-owner -f "$plain" 2>"$ptmp/err"; then fail="$fail pg_dump $db failed: $(tail -1 "$ptmp/err" | cut -c1-120);"; rm -rf "$ptmp"; continue; fi
    # pg_dump 17.6+ writes a random \restrict / \unrestrict key into every dump: leave those lines out of the signature.
    psig=$( { recipients; grep -vE '^\\(un)?restrict ' "$plain"; } | sha1sum | cut -c1-40)
    if [ "$psig" != "$(cat "$STATE/pg-$db.sig" 2>/dev/null)" ]; then
      mkdir -p "$ptmp/up"; out="$ptmp/up/$db-$(date -u +%Y%m%dT%H%M%SZ).sql.zst.age"
      if zstd -q -c "$plain" | age -R <(recipients) -o "$out" \
         && hb_run rclone copy "$ptmp/up" "$DEST/pg/$db" --retries 3 >/dev/null 2>&1 \
         && [ "$(md5_check "$ptmp/up" "$DEST/pg/$db")" = ok ]; then
        echo "$psig" > "$STATE/pg-$db.sig"; say "pg $db dump encrypted ($(stat -c %s "$out") B) verified"
      else fail="$fail pg $db not verified;"; fi
    fi
    rm -rf "$ptmp"
  done
  touch "$HB"
  # 1. snapshot + config backups: .backups/ -> backups/, and a side instance's own folder (.backups-tiktok/ ->
  #    backups-tiktok/, WORKERS[backup-tiktok]) when this host runs one.
  for bdir in .backups .backups-tiktok; do
    [ -d "$DIR/$bdir" ] || continue
    rdir="${bdir#.}"
    # Up to 3 copy+check passes: a long upload (the first one took ~22 h) overlaps the daily backup job, so files it
    # writes mid-run are "missing" at the first check (11-09: 48 new files + 3 logs). Only a difference that survives
    # a re-copy is a failure.
    r=""; for pass in 1 2 3; do
      if out=$(hb_run rclone copy "$DIR/$bdir" "$DEST/$rdir" --bwlimit "$BWLIMIT" --transfers 2 --retries 3 2>&1); then
        r=$(hb_run md5_check "$DIR/$bdir" "$DEST/$rdir"); [ "$r" = ok ] && break
      else r="upload: $(echo "$out" | tail -1 | cut -c1-160)"; fi
    done
    [ "$r" = ok ] || fail="$fail $rdir: $r;"
    [ "$r" = ok ] && prune_chains "$DIR/$bdir" "$DEST/$rdir"
    touch "$HB"
  done
  # 3. status line
  if [ -z "$fail" ]; then
    bytes=$(du -sbc "$DIR/.backups" "$DIR/.backups-tiktok" 2>/dev/null | tail -1 | cut -f1)
    printf 'ok %s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$DEST" "${bytes:-0}" > "$STATUS_FILE"; chmod 644 "$STATUS_FILE"
    say "ok: .backups + git bundles + secrets${PG_DBS:+ + pg($PG_DBS)} verified on $DEST$sec_note"
  else
    escalate "run incomplete —$fail"
  fi
  hb_run sleep "$INTERVAL"
done
