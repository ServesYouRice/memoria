#!/bin/sh
# Health check for the processes without an HTTP endpoint (scheduler, outbox
# worker, capture worker): fails when the process has made no progress for
# longer than the given number of seconds (default 120). A shell script,
# because a second Node process would not fit the scheduler's memory limit.
#
#   sh scripts/check-heartbeat.sh [max-age-seconds]
set -eu

file=${HEARTBEAT_FILE:-/tmp/memoria-heartbeat}
max_age=${1:-120}

if ! beat=$(stat -c %Y "$file" 2>/dev/null); then
  echo "No heartbeat yet: $file does not exist" >&2
  exit 1
fi
age=$(($(date +%s) - beat))
if [ "$age" -gt "$max_age" ]; then
  echo "No progress for $age seconds (limit $max_age)" >&2
  exit 1
fi
