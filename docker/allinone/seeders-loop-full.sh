#!/bin/sh
# Periodic seeder pass for the optional full-data runtime refresh service
# (ENABLE_SEEDERS=1). The image already ships with a baked seed snapshot, so
# this is opt-in for hosts with enough CPU/memory to refresh live data.
set -u

interval="${SEED_INTERVAL_SECONDS:-21600}"
case "$interval" in
  ''|*[!0-9]*)
    echo "SEED_INTERVAL_SECONDS must be a whole number of seconds, got '$interval'" >&2
    exit 1
    ;;
esac
interval="${interval#"${interval%%[!0]*}"}"
interval="${interval:-0}"

while :; do
  started="$(date +%s)"
  (cd /opt/seeders && sh scripts/run-seeders.sh) || true
  elapsed=$(( $(date +%s) - started ))
  if [ "$elapsed" -lt "$interval" ]; then
    sleep $(( interval - elapsed ))
  fi
done
