#!/usr/bin/env bash
# release-check.sh — is this commit safe to release, and did the release land?
#
#   scripts/release-check.sh before <commit>   CI, staging, disk and backup
#   scripts/release-check.sh after  <commit>   production runs it and still receives readings
#
# Used by the /release skill; safe to run any time. Reads only, changes nothing.
# Prints one line per check and exits 1 if any of them failed.
set -euo pipefail

HOST="${SOUNDWATCH_PROD_HOST:-188.166.164.198}"
KEY="${SOUNDWATCH_PROD_KEY:-$HOME/.ssh/personal_digitalocean}"
REPO="${SOUNDWATCH_REPO:-schemalabz/soundwatch}"
MIN_FREE_GB="${MIN_FREE_GB:-20}"

MODE="${1:-}"
case "$MODE" in
  before) RESOURCE=staging-soundwatch-app; APPS=staging-soundwatch; SITE=https://staging.soundwatch.gr ;;
  after)  RESOURCE=soundwatch; APPS=soundwatch; SITE=https://soundwatch.gr ;;
  *) sed -n '2,8p' "$0"; exit 2 ;;
esac
SHA="$(git rev-parse --verify "${2:?which commit?}^{commit}")"

FAILED=0
ok()   { echo "ok    $*"; }
fail() { echo "FAIL  $*"; FAILED=1; }

if [ "$MODE" = before ]; then
  # Every run on this exact commit. None at all is a failure, not a pass.
  RUNS="$(gh api "repos/$REPO/commits/$SHA/check-runs?per_page=100" \
    -q '.check_runs[] | "\(.conclusion // .status)\t\(.name)"')"
  BAD="$(grep -v -E '^(success|skipped|neutral)' <<<"$RUNS" || true)"
  if [ -z "$RUNS" ]; then fail "CI: no checks ran on ${SHA:0:7}"
  elif [ -n "$BAD" ]; then fail "CI: $(tr '\t\n' ' ;' <<<"$BAD")"
  else ok "CI: $(wc -l <<<"$RUNS") checks passed on ${SHA:0:7}"; fi
fi

CODE="$(curl -s -o /dev/null -m 20 -w '%{http_code}' "$SITE/api/sensors" || true)"
if [ "$CODE" = 200 ]; then ok "$SITE/api/sensors answers 200"; else fail "$SITE/api/sensors answers $CODE"; fi

# Facts come back as key=value lines; the verdicts are made here.
FACTS="$(ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=15 "root@$HOST" bash -s -- "$RESOURCE" "$APPS" <<'REMOTE'
set -uo pipefail
# By Coolify resource label, never by name: both stacks run a "postgres-*".
ps_of() { docker ps --filter "label=coolify.resourceName=$1" --format "$2"; }
# The website and ingester are apps of their own ($2-web, $2-ingester), or, on
# a stack not split yet, containers of the stack.
image_of() {
  local own; own="$(ps_of "$1" '{{.Image}}')"
  [ -n "$own" ] || own="$(ps_of "$2" '{{.Names}} {{.Image}}' | grep "^$3-")"
  sed 's/.*://' <<<"$own" | sort -u | paste -sd, -
}
echo "image_web=$(image_of "$2-web" "$1" app)"
echo "image_ingester=$(image_of "$2-ingester" "$1" mqtt-ingester)"
PG="$(ps_of "$1" '{{.Names}}' | grep '^postgres-')"
q() { docker exec "$PG" psql -U soundwatch -d soundwatch -tAc "$1" 2>/dev/null; }
echo "recent=$(q "select count(*) || ' readings from ' || count(distinct sensor_id) || ' sensors' from readings where received_at > now() - interval '5 minutes' and recorded_at > now() - interval '1 day'")"
echo "migrations_unfinished=$(q "select count(*) from _prisma_migrations where finished_at is null and rolled_back_at is null")"
echo "free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)"
echo "backup=$(grep "^$(date -u +%F)T.* OK " /root/db-backups/verify.log | tail -1)"
echo "last_verify=$(tail -1 /root/db-backups/verify.log)"
REMOTE
)"
fact() { sed -n "s/^$1=//p" <<<"$FACTS"; }

for s in web ingester; do
  V="$(fact "image_$s")"
  if [ "$V" = "$SHA" ]; then ok "$APPS $s runs ${SHA:0:7}"
  else fail "$APPS $s runs ${V:-nothing}, not $SHA"; fi
done

RECENT="$(fact recent)"
case "$RECENT" in
  ""|"0 "*) fail "$RESOURCE stored no readings in the last 5 minutes" ;;
  *) ok "$RESOURCE stored $RECENT in the last 5 minutes" ;;
esac

if [ "$(fact migrations_unfinished)" = 0 ]; then ok "$RESOURCE has no failed migration"
else fail "$RESOURCE has an unfinished migration (or its database did not answer)"; fi

FREE="$(fact free_gb)"
if [ "${FREE:-0}" -ge "$MIN_FREE_GB" ]; then ok "$FREE GB free on the droplet"
else fail "only ${FREE:-?} GB free on the droplet (want $MIN_FREE_GB)"; fi

if [ "$MODE" = before ]; then
  if [ -n "$(fact backup)" ]; then ok "backup restored cleanly today: $(fact backup)"
  else fail "no verified backup today; last line: $(fact last_verify)"; fi
fi

exit "$FAILED"
