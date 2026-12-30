# Backend infrastructure

What runs where, what is exposed, and how a sound measurement gets from a sensor
to the database. Current as of 2026-08-02, after the prod cutover.

Companion docs: `architecture-current.md` (system overview),
firmware repo `docs/soundwatch/provisioning-and-identity.md` (how devices are
provisioned and identified).

## Deployment topology

Everything runs on one DigitalOcean droplet (`188.166.164.198`, 4 vCPU / 8 GB),
managed by **Coolify**, which deploys `schemalabz/soundwatch` via docker-compose:
branch `main` to staging, branch `production` to soundwatch.gr.

```mermaid
flowchart LR
  subgraph net["the internet"]
    S1["sensor<br/>token = bench2"]
    S2["sensor<br/>token = bench3"]
    U["browser"]
  end

  subgraph droplet["droplet — Coolify-managed compose network"]
    MQ["<b>mosquitto</b><br/>:1883 public, ACL<br/>:1884 internal, no ACL"]
    IN["<b>mqtt-ingester</b><br/>parses payload,<br/>computes LAeq/percentiles"]
    PG[("<b>postgres</b><br/>timescaledb pg17")]
    APP["<b>Next.js app</b><br/>:3000"]
  end

  S1 -->|"publish :1883"| MQ
  S2 -->|"publish :1883"| MQ
  MQ -->|"subscribe :1884"| IN
  IN -->|"write"| PG
  APP -->|"read"| PG
  U -->|"https"| APP
```

**The stack publishes one port to the host: `1883` (devices).** Browsers reach the
app through Coolify's proxy; the app, Postgres and listener 1884 are reachable
only over the Docker network. The proxy routes to the app once `/api/health`
answers (`HEALTHCHECK` in the `Dockerfile`).

## Zero-downtime deploys

Coolify stops every container of a compose app before it starts the new ones,
database included (28 to 45 s of downtime per deploy, December 2026). So each
environment is three Coolify resources, split by how each part can be replaced:

| Resource | What | On a push |
|---|---|---|
| `…-web` | `Dockerfile` | Rolling: the new container starts, passes its `HEALTHCHECK`, takes the traffic, then the old one stops |
| `…-ingester` | `Dockerfile.ingester` | Stops, then starts. The broker keeps the readings meanwhile |
| the stack | compose file: broker, database (and the simulator on staging) | Only when its Watch Paths match. Everything in it stops for about 20 s |

Staging's are `staging-soundwatch-web`, `staging-soundwatch-ingester` and
`staging-soundwatch-app` (the stack); production's are `soundwatch-web`,
`soundwatch-ingester` and `soundwatch` (the stack). Environment variables live
on the resource that uses them.

**How the website switches over.** Asked to stop, the old container fails
`/api/health` but serves for 5 more seconds (`scripts/start.sh`). The proxy asks
`/api/health` every second, so it stops sending requests there before the server
goes. Without this, a few requests fail on every deploy: the proxy needs about 3
seconds to notice that a container is gone. The proxy's check is three container
labels on the `…-web` app (Coolify → the app → Container Labels, with
"Readonly labels" off):

```
traefik.http.services.https-0-<app uuid>.loadbalancer.healthcheck.path=/api/health
traefik.http.services.https-0-<app uuid>.loadbalancer.healthcheck.interval=1s
traefik.http.services.https-0-<app uuid>.loadbalancer.healthcheck.timeout=5s
```

With readonly labels off, a domain change in Coolify does not reach the proxy
until the labels are edited or reset too. Changing labels costs a few seconds of
503 on the next deploy, because the proxy drops a site that two containers
describe differently.

Rules that keep this working:

- **The two apps use the stack's own network** as their Coolify destination, so
  `postgres` and `mosquitto` resolve to their own environment's containers. On a
  shared network, both environments would answer to those names.
- **A migration must also work with the previous version of the site**, which
  still runs while the new container migrates. Add first; remove or rename in a
  later release.
- **The web app publishes no host port and keeps its default container name.**
  Either one makes Coolify stop the old container first, without a warning in
  the dashboard.
- **The ingester has "Consistent container name" on**, so two never run at once:
  they would share an id and keep disconnecting each other.

`scripts/deploy-probe.sh <url>` requests a page twice a second during a deploy
and reports every failure.

## The two MQTT listeners — and why

This is the security model, so it is worth understanding rather than copying.

| | 1883 | 1884 |
|---|---|---|
| Exposed to internet | **yes** | **no** — not in any `ports:` |
| Anonymous | yes | yes |
| ACL | **`pattern readwrite device/sck/%c/#`** | none |
| Who uses it | sensors | ingester and any backend service |

**Why devices are confined.** The firmware sends no username/password — the MQTT
**client-id is the token**. `%c` expands to that client-id, so a device can only
read and write its own subtree. A leaked token exposes exactly one device: it
cannot read another unit's data, forge readings in its name, or reach another
unit's `cmd` topic (which triggers remote config and OTA).

**Why a second listener exists.** The ingester must subscribe to
`device/sck/+/readings/raw` — a wildcard across every device — which the device
ACL correctly forbids. Rather than issue and rotate broker credentials for
backend services, they get a listener with no route from outside. **The
protection is network-level, not auth-level** — exactly how postgres is already
protected.

> ⚠️ **Never add 1884 to a `ports:` section.** One line would grant the internet
> unrestricted read/write across every device topic, including OTA commands.
> Nothing in the config prevents this; it is a convention you have to keep.

**This was observed working.** During the cutover an ingester on 1883 and one on
1884 ran simultaneously for ~90 s: the 1883 one stored **0** readings (wildcard
denied), the 1884 one stored **2**. No duplicates, no gap.

TLS (8883) was removed. The ESP8266 firmware uses a plain `WiFiClient`, so no
device could ever use it — it was theatre while 1883 sat open. Reinstate it when
the firmware can speak TLS. **Traffic today is unencrypted: this is containment,
not confidentiality.**

## How a reading becomes a row

```mermaid
sequenceDiagram
    participant D as device
    participant M as mosquitto :1883
    participant I as ingester :1884
    participant P as postgres

    D->>M: device/sck/<token>/readings/raw<br/>{t, 236:energy_sum, 237:frames, 241:hist, 242:bands, 243:health…}
    M->>I: delivered (wildcard subscribe)
    Note over I: deviceId comes from the TOPIC
    Note over I: LAeq = 10·log10(energy_sum/frames)<br/>percentiles from histogram<br/>bands → dB<br/>health telemetry unpacked
    I->>P: upsert sensor, insert reading
```

The device sends **raw integer accumulators**; every logarithm and statistic is
computed server-side. That is deliberate: energies are additive, so intervals can
be merged losslessly, and any new metric can be re-derived from stored rows
without touching firmware.

## What is stored per reading

| group | columns |
|---|---|
| identity / time | `sensor_id`, `recorded_at` (when the sound happened: the device clock, or boot time + uptime for firmware 1.1), `device_recorded_at` (1.1's own stamp, NULL otherwise), `received_at` (server clock — distinguishes replayed backlog from live data) |
| raw accumulators | `energy_sum`, `frame_count`, `interval_s`, `max_energy`, `min_energy`, `payload_version` |
| computed levels | `laeq`, `realized_duty`, `lmax_est`, `lmin_est` |
| spectrum | `hist_raw`, `bands_raw` (verbatim, for reprocessing) · `l10`, `l50`, `l90` · `bands_db` (21 values) |
| **device health** | `device_uptime_s`, `free_heap_bytes`, `reset_cause`, `wifi_connects`, `publish_fails`, `capture_fails` |
| environment | temperature, humidity, pressure, light, UV, PM, battery, RSSI, SD |

**On `reset_cause`:** 32 = watchdog. 64 = "SYST", which covers **both** a software
reset and a power cycle, because the UF2 bootloader resets before the app runs.
64 cannot distinguish "lost power" from "reset itself".

## Identity

```mermaid
flowchart TD
  HW["<b>hardware id</b><br/>618E7DEC5030…<br/>burned into the SAMD21<br/><i>immutable</i>"]
  TOK["<b>token</b><br/>6 chars<br/>= MQTT client-id<br/>= the only credential"]
  ROW[("<b>sensors row</b><br/>device_id = token<br/>hardware_id<br/>lat/long, name")]
  TOK -->|"topic + auth"| ROW
  HW -.->|"self-reported on<br/>device/sck/&lt;token&gt;/info"| ROW
```

The token is **simultaneously the name, the address and the password**. The
hardware id is reported by the device and stored so you can answer "which
physical box is this?" and detect units swapped during installation.

**Note:** `device/inventory` carries the hardware id but **no token**, so it is
unattributable. Only `device/sck/<token>/info` — where the topic carries the
token — can link the two.

### Known limitations at scale

- **Sensors are auto-created.** Any token that publishes gets a row, so a typo at
  provisioning silently creates a phantom sensor.
- **Rotating a token orphans history**, because `device_id` *is* the identity.
- **6-character tokens** (`char token[7]`) are the sole credential.
- **No installation history** — a unit moved between locations leaves no record.

Direction of travel: physical device (hardware id) / credential (token, rotatable)
/ installation (device at location over a date range) as three separate things.

## Operational notes

- **Migrations run automatically** — the ingester applies `prisma migrate deploy`
  before starting, so a deploy converges the schema and a fresh volume rebuilds
  from zero.
- **Merging to `main` deploys staging; `/release` deploys production.** One
  GitHub webhook serves both Coolify apps: each app deploys pushes to its own
  branch, and each must hold the webhook's secret. (Staging had a different one
  from August to December 2026, so every push was refused and it stayed on old
  code.) `/release` checks CI, staging, disk and backup, then fast-forwards
  `production`; `scripts/release-check.sh` runs those checks on their own.
- **Hotfix:** branch from `production`, open the PR against `production`. The
  next `/release` stops, rebases `main` onto `production` (keeping its merge
  commits) and force pushes `main` after asking, so `production` always moves by
  fast-forward (the same as OpenCouncil).
- **The database version is pinned** (`2.29.0-pg17`, in all four compose files).
  With `latest-pg17`, a staging deploy on 2026-12-28 pulled 2.32.3 onto this
  droplet: the next backup test failed, and the next production deploy would
  have changed the database version unannounced. Upgrade as a change of its own:
  staging first, then production right after a verified backup, with
  `ALTER EXTENSION timescaledb UPDATE` as the first command of a new session. A
  volume cannot go back to an older version.
- **Staging data is disposable.** 50 simulated sensors, one reading a minute, 30
  days of history (`SIM_*` in Coolify), about 75 MB a day. To reset it, delete
  the `…_pgdata-staging` volume and redeploy the staging app.
- **The broker keeps readings until they are stored.** The ingester confirms a
  reading only once it is in the database, so a deploy, a crash or a database
  outage delays readings instead of losing them (`mqtt-ingester/delivery.ts`,
  `mosquitto/mosquitto.conf`). The broker knows the ingester by a client id
  derived from the database password: changing the password starts a new, empty
  session, so stop the ingester only after its queue is empty. Run one ingester
  per broker; a second one with the same id disconnects the first.
- **Devices buffer and replay.** If the broker is unreachable a device stores
  readings to flash and replays on reconnect — so `received_at` can be far later
  than `recorded_at`.
- **Two stacks share this droplet.** Production is the Coolify resource
  `soundwatch`; staging is `staging-soundwatch-app`. Both run a container named
  `postgres-*`, so **anything that selects "the postgres container" by name is
  wrong**. Select on the `coolify.resourceName` label. `scripts/prod-sql.sh
  --containers` lists what is there.
- **Disk: 154 GB, ~30 % used** (checked 2026-12-28). The backup directory is the
  largest part, at about 20 GB.
- **Nightly DB backups** — 03:15 UTC via `/etc/cron.d/soundwatch-db-backup`,
  which runs `/root/db-backup.sh` (installed by `scripts/prod-backup.sh
  install`; editing the repo script changes nothing until you re-run `install`).
  `-Fc` dumps into `/root/db-backups`, 14-day rotation, one line per run in
  `backup.log`. That line now records the resource and its row counts —
  `OK 261M … [soundwatch: 24 sensors / 634254 readings]` — so a dump of the
  wrong database is visible as wrong numbers, not just an odd file size. The
  script refuses to run unless exactly one container carries the expected label.
  Dumps stay on the droplet: run `scripts/prod-backup.sh fetch` periodically.
- **Tokens are minted server-side** in the admin provisioning flow (16-char);
  `onboard.sh` registers every unit with the backend before flashing.

### Verifying a backup

`scripts/verify-backup.sh` restores the newest dump into a **disposable**
postgres container and compares it against the live database — sensors,
readings, hypertables, chunks and continuous aggregates. It runs nightly at
04:15 via `/etc/cron.d/soundwatch-verify-backup`, an hour after the backup, and
appends to `/root/db-backups/verify.log`:

```
OK soundwatch-2026-09-16.dump sensors=24 readings=634254 hypertables=1 chunks=14 continuous_aggregates=1
```

It exits non-zero and logs `FAIL` when a dump does not restore — proven against
a deliberately truncated dump, which reports `sensors=0/live=24`. Nothing it
does touches production beyond two read-only counts.

One trap worth knowing if you change it: the postgres image runs a temporary
server during `initdb` that listens on the unix socket only. Polling
`pg_isready` without `-h 127.0.0.1` returns ready against that temporary server,
and the connection then dies mid-restore when init tears it down.

### Restoring a backup

Verified end-to-end on 2026-09-16: a production dump restored into a scratch
database matched the source exactly — 634,155 readings, 24 sensors, 1 hypertable,
14 chunks, 1 continuous aggregate.

```sh
createdb restored
psql -d restored -c 'CREATE EXTENSION IF NOT EXISTS timescaledb'
psql -d restored -c 'SELECT timescaledb_pre_restore()'
pg_restore -d restored --no-owner <dump>
psql -d restored -c 'SELECT timescaledb_post_restore()'
```

The `pre_restore`/`post_restore` calls are **required**. `pg_dump` warns about
circular foreign keys on TimescaleDB's `continuous_agg` catalog; a plain
`pg_restore` leaves the hypertable and the aggregate broken. Restore into a
scratch database first — never straight over a live one.

## Fleet health and alerts

What the admin's Fleet, Unit and Alerts pages read, and where it comes from:

| Data | Source | Written by |
|---|---|---|
| Hourly health per unit (readings on time vs late, signal, battery, upload delay) | `readings_hour_health` continuous aggregate | Timescale's own refresh jobs (`scripts/timescale-objects.ts`) |
| Restarts (`device_events.kind = 'boot'`) | a reading's uptime going down | the ingester, per reading |
| Connections with public IP (`connect` / `disconnect`) | the broker's log file | the ingester, following `BROKER_LOG_PATH` |
| Who owns an IP (`ip_info`) | reverse DNS + RIPE RDAP, once per IP | the ingester (`IP_LOOKUP=off` disables) |
| Incidents | the evaluator, once a minute | the ingester |

Ingester environment (set on `soundwatch-ingester` in Coolify):

- `BROKER_LOG_PATH=/broker-log/mosquitto.log` — the `mosquitto_log` volume,
  mounted read-only. The file is mode 0600 for the broker's user; the ingester
  image runs as root, so it can read it.
- `DISCORD_WEBHOOK_URL` — unset = dry run: alert messages are logged and the
  incident marked `delivery: dry-run`, so setting the webhook later does not
  replay old alerts.
- `ADMIN_BASE_URL` — base of the links in alert messages (defaults to
  `NEXT_PUBLIC_BASE_URL`).
- `ALERTS=off` disables the evaluator (a second ingester on the same database).

**Installations** are announced too: within a minute of the installer tapping "installed", Echo posts the box, where it went (site, address, or GPS), its first signal and battery, and links to the admin page and a map. Bench units and retired tokens are never announced; units installed before migration 0022 count as already announced.

**After the first deploy of this**, backfill restarts from stored readings
once (idempotent), from inside the ingester container:

    npx tsx scripts/backfill-device-events.ts

Connections need nothing: the ingester reads the whole broker log when it
starts. They go back as far as the log does — 2026-09-24; older history was
lost with the container log before the log file existed.

**After the ingester that times firmware 1.1 by uptime is live** (migration
0024), correct the 1.1 readings stored before it, once, from inside the
ingester container. Take a backup and check free disk first:

    npx tsx scripts/correct-history-time.ts            # dry run
    npx tsx scripts/correct-history-time.ts --apply    # writes, then refreshes both rollups

On a copy of the 2026-11-15 snapshot it moved 1.42 M readings in 7.5 minutes on
a workstation; the database grew by about 1.1 GB (1.4 GB at the peak) and the
script used up to 560 MB of memory. It can be stopped and re-run. Until the
rollups refresh at the end, hourly charts keep their old values. To go back:
`--undo --received-before <time the ingester was deployed> --apply`.

**Reviewing a production snapshot locally:** restore a dump (above), run
`scripts/timescale-objects.ts` and the backfill against it, and set
`ADMIN_NOW=<dump time>` so the admin reads as of the snapshot instead of
calling every unit silent. `scripts/admin-fleet-probe.ts` prints the fleet in
a terminal; `scripts/alerts-once.ts` runs one alert evaluation (`AT=` for a
moment in the past); `scripts/fake-unit.ts <token>` publishes like a device.

## Not yet built

- **Off-droplet backups are manual.** `fetch` is a command someone has to
  remember; before 2026-09-16 the newest local copy was six weeks old. DO droplet
  Backups or an object-store push would remove the human.
- Frame-log retention — nothing expires `frame_log_chunks`
- `laeq` named as `laeq` in the UI (currently surfaced under the legacy
  `noiseDba` key so existing views keep working)
