// When did the sound happen? The one place a firmware version changes the
// answer. Everything after the ingester reads `recorded_at` and never asks
// which firmware sent the row.
//
//   payload 5+  (firmware 1.2 on)  the device clock: crystal, resynced hourly
//   payload 4   (firmware 1.1)     boot time + uptime. Its clock drifts up to
//                                  ~36 min a day; its uptime counter ~3 s
//   payload <=3 (bench only)       the device clock
//
// A version with a new clock fault gets a row here and a branch in
// `usesUptimeClock`, not a condition in the queries.
import type { PrismaClient } from "@prisma/client";
import type { ReadingRow } from "./row";

type TimedRow = Pick<ReadingRow, "recordedAt" | "receivedAt" | "payloadVersion" | "deviceUptimeS">;

export function usesUptimeClock(row: Pick<TimedRow, "payloadVersion" | "deviceUptimeS">): boolean {
  return row.payloadVersion === 4 && row.deviceUptimeS != null;
}

/** Two arrivals in a row implying boot times this close are live, not backlog. */
const LIVE_AGREE_MS = 10_000;
/** Backlog is uploaded in bursts: arrivals closer than this never prove "live". */
const LIVE_MIN_GAP_MS = 5_000;
/** An implied boot time further than this from the anchor is another boot, or
 *  the one-off ~70 s stall some units' uptime counters show. */
const SAME_ANCHOR_MS = 30_000;
/** How far a replayed row's clock error may be from the error last seen in the
 *  boot it is matched to. */
const JOIN_TOLERANCE_MS = 90_000;
/** Clock error unchanged to within this: the same boot arriving late, not a new
 *  one. An uptime stall changes the error by the length of the stall. */
const SAME_ERROR_MS = 15_000;
/** A device stamp this close to its own arrival has just been synced. */
const SYNCED_MS = 60_000;
/** Boots remembered per unit: about a week of daily restarts. */
const MAX_BOOTS = 6;

interface Boot {
  /** Earliest implied boot time: the arrival with the least network delay. */
  at: number;
  /** Device clock minus true time, at the newest live row of this boot. */
  clockError: number;
}

/**
 * One 1.1 unit's clock. Feed it every reading in arrival order.
 *
 * Arrival minus uptime is the boot time a row implies. For live rows it is the
 * same row after row; during a backlog upload it moves with every row, because
 * uptime advances 30 s while the arrivals are milliseconds apart.
 */
export class UptimeClock {
  private boots: Boot[] = [];
  private previous: { impliedBoot: number; receivedAt: number } | null = null;

  /** True time of the row (epoch ms), or null when nothing is known yet. */
  place(deviceMs: number, receivedMs: number, uptimeS: number): number | null {
    const uptimeMs = uptimeS * 1000;
    const impliedBoot = receivedMs - uptimeMs;
    const prev = this.previous;
    this.previous = { impliedBoot, receivedAt: receivedMs };

    const live =
      prev != null &&
      Math.abs(impliedBoot - prev.impliedBoot) <= LIVE_AGREE_MS &&
      receivedMs - prev.receivedAt >= LIVE_MIN_GAP_MS;
    if (live) {
      let boot = this.boots.at(-1);
      if (boot && Math.abs(impliedBoot - boot.at) <= SAME_ANCHOR_MS) {
        boot.at = Math.min(boot.at, impliedBoot);
      } else if (boot && impliedBoot > boot.at && Math.abs(deviceMs - boot.at - uptimeMs - boot.clockError) <= SAME_ERROR_MS) {
        // A unit running one reading behind: steady arrivals, all of them late.
      } else {
        boot = { at: impliedBoot, clockError: 0 };
        this.boots = [...this.boots, boot].slice(-MAX_BOOTS);
      }
      const t = boot.at + uptimeMs;
      boot.clockError = deviceMs - t;
      return t;
    }

    // Replayed, or the first row after a gap: the boot whose clock error fits.
    let best: { miss: number; t: number } | null = null;
    for (const boot of this.boots) {
      const t = boot.at + uptimeMs;
      const miss = Math.abs(deviceMs - t - boot.clockError);
      if (t <= receivedMs + LIVE_MIN_GAP_MS && miss <= JOIN_TOLERANCE_MS && (!best || miss < best.miss)) {
        best = { miss, t };
      }
    }
    if (best) return best.t;

    // The first row after a restart: no boot fits yet, but the clock was synced
    // to come online, so the last boot's error no longer applies.
    if (Math.abs(deviceMs - receivedMs) <= SYNCED_MS) return deviceMs;

    // No boot fits: a best guess, the device clock less its last known error.
    const last = this.boots.at(-1);
    return last ? deviceMs - last.clockError : null;
  }
}

/** The row with its true time, keeping the device's own stamp when they differ. */
export function correctTime(clock: UptimeClock, row: ReadingRow): ReadingRow {
  if (!usesUptimeClock(row)) return row;
  const deviceMs = row.recordedAt.getTime();
  const t = clock.place(deviceMs, row.receivedAt.getTime(), row.deviceUptimeS!);
  if (t == null || t === deviceMs) return row;
  return { ...row, recordedAt: new Date(t), deviceRecordedAt: row.recordedAt };
}

/** Rows replayed to rebuild a unit's clock after an ingester restart: about a
 *  day at one per 30 s, so the current boot and the one before it. */
const SEED_ROWS = 3000;
/** Around the row's time, how far to look for an earlier copy of it. The two
 *  copies can be corrected differently, by at most the drift of one boot. */
const DUPLICATE_WINDOW_MS = 3600_000;

/** The fleet's 1.1 clocks. Calls for one sensor must not overlap (see index.ts). */
export class DeviceClocks {
  private clocks = new Map<string, UptimeClock>();
  constructor(private prisma: PrismaClient) {}

  /** The row to store, or null when this reading is stored already. */
  async resolve(sensorId: string, row: ReadingRow): Promise<ReadingRow | null> {
    if (!usesUptimeClock(row)) return row;
    const corrected = correctTime(await this.clockFor(sensorId), row);
    return (await this.isStored(sensorId, row, corrected)) ? null : corrected;
  }

  private async clockFor(sensorId: string): Promise<UptimeClock> {
    const known = this.clocks.get(sensorId);
    if (known) return known;
    const recent = await this.prisma.$queryRaw<{ device_at: Date; received_at: Date; up: number }[]>`
      SELECT coalesce(device_recorded_at, recorded_at) AS device_at, received_at, device_uptime_s AS up
      FROM readings
      WHERE sensor_id = ${sensorId} AND payload_version = 4 AND device_uptime_s IS NOT NULL
      ORDER BY received_at DESC LIMIT ${SEED_ROWS}`;
    const clock = new UptimeClock();
    for (const r of recent.reverse()) clock.place(r.device_at.getTime(), r.received_at.getTime(), r.up);
    this.clocks.set(sensorId, clock);
    return clock;
  }

  /**
   * Units re-send readings they never got an acknowledgement for. The primary
   * key (sensor, recorded_at) catches that only while recorded_at is the
   * device's own stamp: a corrected time can move between the two copies. The
   * device stamp and the uptime do not.
   */
  private async isStored(sensorId: string, row: ReadingRow, corrected: ReadingRow): Promise<boolean> {
    const times = [row.recordedAt.getTime(), corrected.recordedAt.getTime()];
    const from = new Date(Math.min(...times) - DUPLICATE_WINDOW_MS);
    const to = new Date(Math.max(...times) + DUPLICATE_WINDOW_MS);
    const found = await this.prisma.$queryRaw<unknown[]>`
      SELECT 1 FROM readings
      WHERE sensor_id = ${sensorId} AND recorded_at BETWEEN ${from} AND ${to}
        AND coalesce(device_recorded_at, recorded_at) = ${row.recordedAt}
        AND device_uptime_s = ${row.deviceUptimeS}
      LIMIT 1`;
    return found.length > 0;
  }
}
