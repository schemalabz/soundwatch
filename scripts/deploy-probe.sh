#!/usr/bin/env bash
# deploy-probe.sh — does the site stay up during a deploy?
#
#   scripts/deploy-probe.sh https://staging.soundwatch.gr/api/sensors [minutes]
#
# One new connection every half second, for N minutes (default 8) or until
# Ctrl-C. Start it before the deploy. Prints every status change, then the
# totals; exits 1 if any request failed.
set -uo pipefail
URL="${1:?url}"; MIN="${2:-8}"
END=$((SECONDS + MIN * 60)); OK=0; BAD=0; LAST=
summary() { echo "$(date -u +%T) total: $OK ok, $BAD failed"; [ "$BAD" -eq 0 ]; exit; }
trap summary INT TERM
while [ $SECONDS -lt $END ]; do
  CODE="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$URL")"
  case "$CODE" in 2??|3??) OK=$((OK + 1)) ;; *) BAD=$((BAD + 1)) ;; esac
  [ "$CODE" = "$LAST" ] || echo "$(date -u +%T) $CODE"
  LAST="$CODE"; sleep 0.5
done
summary
