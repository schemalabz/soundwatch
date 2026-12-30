#!/bin/sh
set -e

# A restart (a server reboot, for one) keeps the container's files. Left here
# from the last stop, this would keep the site out of the proxy for good.
rm -f /tmp/draining

echo "Running database migrations..."
node node_modules/prisma/build/index.js migrate deploy

# Continuous aggregates cannot live in a Prisma migration (no transactions).
# Idempotent, and safe to lose the race with the ingester.
echo "Ensuring TimescaleDB objects..."
node timescale-objects.cjs

echo "Starting application..."
node server.js &
APP=$!

# Asked to stop: fail /api/health but keep serving, so the proxy sends new
# requests elsewhere before the server goes. It checks every second, see
# docs/infrastructure.md, "Zero-downtime deploys".
drain() {
  echo "Draining..."
  touch /tmp/draining
  sleep 5
  kill -TERM "$APP"
}
trap drain TERM INT

set +e
wait "$APP"; CODE=$?
[ -e /tmp/draining ] && { wait "$APP"; CODE=$?; }
exit "$CODE"
