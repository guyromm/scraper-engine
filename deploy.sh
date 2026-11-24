#!/bin/bash
# Deploy ext-pg to one or more remote hosts (in parallel).
# Usage: ./deploy.sh <host1> [host2] [host3] ...
# Examples:
#   ./deploy.sh user@host-a
#   ./deploy.sh user@host-a 192.0.2.10
#   ./deploy.sh host-a host-b          (ssh config aliases)

set -euo pipefail
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"

if [ $# -eq 0 ]; then
  echo "Usage: deploy.sh <host1> [host2] ..." >&2
  exit 1
fi

pids=()
for HOST in "$@"; do
  (
    echo "[$HOST] deploying..."
    rsync -avz --delete \
      --exclude='node_modules/' \
      --exclude='dist.old/' \
      --exclude='.env' \
      "$DIR/" "${HOST}:~/ext-pg/" 2>&1 | tail -3
    echo "[$HOST] done"
  ) &
  pids+=($!)
done

failed=0
for pid in "${pids[@]}"; do
  if ! wait "$pid"; then
    failed=1
  fi
done

exit $failed
