// correct-history-time.ts — re-time stored firmware 1.1 readings.
//
// The ingester times firmware 1.1 by uptime as readings arrive (see
// mqtt-ingester/clock.ts). Rows stored before that shipped still carry the
// device's drifting clock. This replays each unit's rows, in arrival order,
// through the same code, and moves the ones whose time was wrong: recorded_at
// becomes the true time, device_recorded_at keeps the device's stamp.
//
//   npx tsx scripts/correct-history-time.ts                  dry run
//   npx tsx scripts/correct-history-time.ts --apply
//   ... --sensor <id>                                        one unit only
//   ... --undo --received-before <ISO time> [--apply]        put the stamps back
//
// Safe to stop and re-run: one transaction per unit, and corrected rows are
// skipped. --undo needs the cut-off because rows the ingester corrected on
// arrival look the same; pass the time the ingester was deployed.
//
// Run it only once the ingester that corrects on arrival is live. It rewrites
// rows, so the table grows until vacuum reuses the space: check free disk and
// take a backup first. docs/infrastructure.md has the numbers.
import { parseArgs } from "node:util";
import { PrismaClient } from "@prisma/client";
import { UptimeClock } from "../mqtt-ingester/clock";
import { refreshAggregates } from "./timescale-objects";

const HOUR = 3600_000;
/** Vacuum after this many moved rows, so later units reuse the space. */
const VACUUM_EVERY = 200_000;

export interface StoredRow {
  /** The device's own stamp. */
  device: number;
  /** recorded_at as stored now. */
  stored: number;
  received: number;
  up: number;
}
export interface Move {
  from: number;
  to: number;
}
export interface Plan {
  moves: Move[];
  hourChanged: number;
  /** Rows left alone because no boot is known yet. */
  unknown: number;
  /** Live rows, whose arrival time says when they were taken. */
  live: number;
  wrongHourBefore: number;
  wrongHourAfter: number;
}

/**
 * What to change for one unit. `rows` are all its firmware 1.1 rows in arrival
 * order, including those already corrected: they carry the boot history.
 * `occupied` holds the recorded_at of its other rows.
 */
export function planUnit(rows: StoredRow[], occupied: Iterable<number> = []): Plan {
  const clock = new UptimeClock();
  const taken = new Set(occupied);
  const plan: Plan = { moves: [], hourChanged: 0, unknown: 0, live: 0, wrongHourBefore: 0, wrongHourAfter: 0 };
  const hour = (t: number) => Math.floor(t / HOUR);
  let previous: number | null = null;

  for (const r of rows) {
    const placed = clock.place(r.device, r.received, r.up);
    const corrected = r.stored !== r.device;
    const to = corrected ? r.stored : (placed ?? r.device);
    if (placed == null && !corrected) plan.unknown++;
    if (to === r.stored) taken.add(r.stored);
    else {
      plan.moves.push({ from: r.stored, to });
      if (hour(to) !== hour(r.stored)) plan.hourChanged++;
    }
    // Not part of a backlog burst, and no further off than a day's drift.
    if (previous != null && r.received - previous >= 20_000 && Math.abs(r.device - r.received) <= 35 * 60_000) {
      plan.live++;
      if (hour(r.stored) !== hour(r.received)) plan.wrongHourBefore++;
      if (hour(to) !== hour(r.received)) plan.wrongHourAfter++;
    }
    previous = r.received;
  }

  // (sensor, recorded_at) is the primary key. Two rows on one millisecond is
  // rare; a millisecond's shift is far below what the correction can resolve.
  for (const m of plan.moves) {
    while (taken.has(m.to)) m.to++;
    taken.add(m.to);
  }
  return plan;
}

async function loadUnit(prisma: PrismaClient, sensorId: string): Promise<Plan> {
  const rows = await prisma.$queryRaw<{ device: Date; stored: Date; received: Date; up: number }[]>`
    SELECT coalesce(device_recorded_at, recorded_at) AS device, recorded_at AS stored,
           received_at AS received, device_uptime_s AS up
    FROM readings
    WHERE sensor_id = ${sensorId} AND payload_version = 4 AND device_uptime_s IS NOT NULL
    ORDER BY received_at, 1`;
  const others = await prisma.$queryRaw<{ at: Date }[]>`
    SELECT recorded_at AS at FROM readings
    WHERE sensor_id = ${sensorId} AND NOT (payload_version IS NOT DISTINCT FROM 4 AND device_uptime_s IS NOT NULL)`;
  return planUnit(
    rows.map((r) => ({ device: +r.device, stored: +r.stored, received: +r.received, up: r.up })),
    others.map((o) => +o.at)
  );
}

async function loadUndo(prisma: PrismaClient, sensorId: string, before: Date): Promise<Move[]> {
  const rows = await prisma.$queryRaw<{ stored: Date; device: Date }[]>`
    SELECT recorded_at AS stored, device_recorded_at AS device FROM readings
    WHERE sensor_id = ${sensorId} AND device_recorded_at IS NOT NULL AND received_at < ${before}`;
  return rows.map((r) => ({ from: +r.stored, to: +r.device }));
}

/**
 * Move one unit's rows, all or nothing. Delete and insert rather than UPDATE:
 * recorded_at is the partition column, and an UPDATE cannot carry a row into
 * another chunk, nor onto a stamp whose own row has not moved yet.
 */
async function moveRows(prisma: PrismaClient, sensorId: string, moves: Move[], undo: boolean): Promise<void> {
  let lo = Infinity, hi = -Infinity;
  for (const m of moves) {
    lo = Math.min(lo, m.from);
    hi = Math.max(hi, m.from);
  }
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`CREATE TEMP TABLE time_moves (old_at timestamptz(3) PRIMARY KEY, new_at timestamptz(3) NOT NULL) ON COMMIT DROP`;
      for (let i = 0; i < moves.length; i += 10_000) {
        const part = moves.slice(i, i + 10_000);
        await tx.$executeRaw`
          INSERT INTO time_moves
          SELECT to_timestamp(a / 1000), to_timestamp(b / 1000)
          FROM unnest(${part.map((m) => m.from)}::float8[], ${part.map((m) => m.to)}::float8[]) AS t(a, b)`;
      }
      await tx.$executeRaw`ANALYZE time_moves`;
      await tx.$executeRaw`
        CREATE TEMP TABLE moving ON COMMIT DROP AS
        SELECT r.* FROM readings r JOIN time_moves m ON m.old_at = r.recorded_at
        WHERE r.sensor_id = ${sensorId} AND r.recorded_at BETWEEN ${new Date(lo)} AND ${new Date(hi)}`;
      const deleted = await tx.$executeRaw`
        DELETE FROM readings r USING time_moves m
        WHERE r.recorded_at = m.old_at AND r.sensor_id = ${sensorId}
          AND r.recorded_at BETWEEN ${new Date(lo)} AND ${new Date(hi)}`;
      if (undo) {
        await tx.$executeRaw`UPDATE moving SET recorded_at = device_recorded_at, device_recorded_at = NULL`;
      } else {
        await tx.$executeRaw`
          UPDATE moving SET device_recorded_at = recorded_at, recorded_at = m.new_at
          FROM time_moves m WHERE m.old_at = moving.recorded_at`;
      }
      const inserted = await tx.$executeRaw`INSERT INTO readings SELECT * FROM moving`;
      if (deleted !== moves.length || inserted !== moves.length) {
        throw new Error(`${sensorId}: planned ${moves.length}, deleted ${deleted}, inserted ${inserted}; rolled back`);
      }
    },
    { timeout: 15 * 60_000, maxWait: 60_000 }
  );
}

/** Still storing 1.1 readings uncorrected? Then the ingester has to ship first. */
async function ingesterIsBehind(prisma: PrismaClient): Promise<boolean> {
  const [r] = await prisma.$queryRaw<{ n: number; corrected: number }[]>`
    SELECT count(*)::int AS n, count(device_recorded_at)::int AS corrected FROM readings
    WHERE received_at > now() - interval '1 hour' AND payload_version = 4 AND device_uptime_s IS NOT NULL`;
  return r.n > 0 && r.corrected === 0;
}

async function main() {
  const { values: opt } = parseArgs({
    options: {
      apply: { type: "boolean", default: false },
      undo: { type: "boolean", default: false },
      "received-before": { type: "string" },
      sensor: { type: "string" },
    },
  });
  const before = new Date(opt["received-before"] ?? NaN);
  if (opt.undo === Number.isNaN(+before)) {
    throw new Error("--undo and --received-before <ISO time> go together");
  }

  const prisma = new PrismaClient();
  try {
    if (opt.apply && !opt.undo && (await ingesterIsBehind(prisma))) {
      throw new Error("1.1 readings from the last hour are stored uncorrected: deploy the ingester first");
    }
    const units = opt.sensor
      ? [{ id: opt.sensor }]
      : await prisma.sensor.findMany({ select: { id: true }, orderBy: { id: "asc" } });
    const pct = (n: number, of: number) => `${of ? ((100 * n) / of).toFixed(2) : "0.00"}%`;
    const total = { moved: 0, hour: 0, unknown: 0, live: 0, before: 0, after: 0 };
    let sinceVacuum = 0;

    for (const { id } of units) {
      const plan = opt.undo ? null : await loadUnit(prisma, id);
      const moves = plan ? plan.moves : await loadUndo(prisma, id, before);
      if (plan) {
        total.hour += plan.hourChanged;
        total.unknown += plan.unknown;
        total.live += plan.live;
        total.before += plan.wrongHourBefore;
        total.after += plan.wrongHourAfter;
      }
      if (moves.length === 0) continue;
      total.moved += moves.length;
      if (opt.apply) {
        await moveRows(prisma, id, moves, opt.undo);
        sinceVacuum += moves.length;
        if (sinceVacuum >= VACUUM_EVERY) {
          await prisma.$executeRaw`VACUUM readings`;
          sinceVacuum = 0;
        }
      }
      console.log(
        `${id}: ${moves.length} ${opt.apply ? "moved" : "to move"}` +
          (plan ? `, ${plan.hourChanged} to another hour; live rows in the wrong hour ${pct(plan.wrongHourBefore, plan.live)} -> ${pct(plan.wrongHourAfter, plan.live)}` : "")
      );
    }

    if (opt.apply) {
      // Also when nothing moved: an earlier run may have stopped before this.
      await prisma.$executeRaw`VACUUM (ANALYZE) readings`;
      await refreshAggregates(prisma);
    }
    console.log(`\n${total.moved} readings ${opt.apply ? "moved" : "would move"}${opt.undo ? " back to the device's stamp" : ""}`);
    if (!opt.undo) {
      console.log(`${total.hour} of them to another hour; ${total.unknown} left as they are (no boot known yet)`);
      console.log(`live rows in the wrong hour: ${pct(total.before, total.live)} -> ${pct(total.after, total.live)} (of ${total.live})`);
    }
    if (!opt.apply) console.log("dry run: nothing written. Add --apply to write.");
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1]?.includes("correct-history-time")) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
