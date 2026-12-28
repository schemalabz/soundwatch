import { describe, expect, it } from "vitest";
import { FLEET, phaseOffsetS } from "./fleet";
import { generateReading, targetLevelDb, localTime, calibrationOffsetDb, clockLagS, HIST_GRID } from "./model";
import { buildPayload } from "./payload";
import { payloadToRow } from "./rowBuilder";
import { parseSensorPayload } from "../mqtt-ingester/parser";
import { correctTime, UptimeClock } from "../mqtt-ingester/clock";
import { decodeHist, HIST_BIN_DB } from "../mqtt-ingester/flavor2";
import { isOnline } from "./outages";

// A fixed reference instant: Tuesday 2026-06-16 (UTC). All tests derive times
// from this so they never depend on wall-clock now.
const TUESDAY_UTC = Date.UTC(2026, 5, 16, 0, 0, 0) / 1000;
const DAY = 86400;

const exarchia = FLEET.find((s) => s.deviceId === "sim-exarchia")!;
const kifisia = FLEET.find((s) => s.deviceId === "sim-kifisia")!;
const melissia = FLEET.find((s) => s.deviceId === "sim-melissia")!;

/** Local Athens hour h on the day that starts at dayStartUtc (UTC+3 fixed). */
function atLocalHour(dayStartUtc: number, hour: number): number {
  return dayStartUtc + hour * 3600 - 3 * 3600;
}

describe("fleet", () => {
  it("has 50 sensors with unique device ids and coordinates", () => {
    expect(FLEET).toHaveLength(50);
    const ids = new Set(FLEET.map((s) => s.deviceId));
    expect(ids.size).toBe(50);
    for (const s of FLEET) {
      expect(s.latitude).toBeGreaterThan(37.7);
      expect(s.latitude).toBeLessThan(38.2);
      expect(s.longitude).toBeGreaterThan(23.5);
      expect(s.longitude).toBeLessThan(23.9);
    }
  });

  it("spreads publish phases across the interval", () => {
    const phases = new Set(FLEET.map((s) => phaseOffsetS(s.deviceId, 60)));
    expect(phases.size).toBeGreaterThan(20); // not all in lockstep
    for (const p of phases) {
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThan(60);
    }
  });
});

describe("model determinism and continuity", () => {
  it("is deterministic: same inputs, same reading", () => {
    const a = generateReading(exarchia, TUESDAY_UTC + 1234, 60);
    const b = generateReading(exarchia, TUESDAY_UTC + 1234, 60);
    expect(buildPayload(a)).toBe(buildPayload(b));
  });

  it("wanders smoothly: adjacent 60s readings move < 4 dB", () => {
    for (let k = 0; k < 200; k++) {
      const t = TUESDAY_UTC + k * 60;
      const d = Math.abs(targetLevelDb(exarchia, t + 60) - targetLevelDb(exarchia, t));
      expect(d).toBeLessThan(4);
    }
  });

  it("is continuous across an arbitrary backfill/live boundary", () => {
    // Backfill at 60s cadence up to the boundary, live at 5s after it: the
    // model is a pure function of t, so the seam must not jump.
    const boundary = TUESDAY_UTC + 5 * DAY + 7231;
    const before = targetLevelDb(kifisia, boundary - 60);
    const after = targetLevelDb(kifisia, boundary + 5);
    expect(Math.abs(after - before)).toBeLessThan(5);
  });
});

describe("round-trip through the real ingester code", () => {
  it("recovers laeq ≈ target on event-free intervals", () => {
    let checked = 0;
    for (let k = 0; k < 300; k++) {
      const r = generateReading(exarchia, TUESDAY_UTC + k * 60, 60);
      if (r.event) continue;
      const row = payloadToRow(buildPayload(r), r.recordedAt);
      expect(row).not.toBeNull();
      expect(row!.laeq).not.toBeNull();
      expect(Math.abs(row!.laeq! - r.targetLaeq)).toBeLessThan(0.7);
      checked++;
    }
    expect(checked).toBeGreaterThan(200);
  });

  it("produces internally consistent percentiles and extremes", () => {
    for (let k = 0; k < 100; k++) {
      const r = generateReading(kifisia, TUESDAY_UTC + k * 60, 60);
      const row = payloadToRow(buildPayload(r), r.recordedAt)!;
      expect(row.l10).not.toBeNull();
      expect(row.l10!).toBeGreaterThanOrEqual(row.l50!);
      expect(row.l50!).toBeGreaterThanOrEqual(row.l90!);
      expect(row.lmaxEst!).toBeGreaterThanOrEqual(row.laeq!);
      expect(row.lminEst!).toBeLessThanOrEqual(row.laeq! + 0.01);
      const histSum = decodeHist(row.histRaw!, row.payloadVersion)!.counts.reduce((a, b) => a + b, 0);
      expect(histSum).toBe(row.frameCount);
      // ~33% is the device's compute ceiling (a frame costs ~27.8 ms to cover
      // 11.6 ms of sound), and release 1.1 sustains p50 ~31%.
      expect(row.realizedDuty!).toBeGreaterThan(0.05);
      expect(row.realizedDuty!).toBeLessThanOrEqual(0.34);
    }
  });

  it("sends bands and diagnostics every interval, both decodable", () => {
    // The fleet sends both every time: on the production dump 242 is present
    // on 574,449/574,449 payload-v4 readings and 243 on 574,448/574,449.
    for (let k = 0; k < 4; k++) for (const [sensor, hash] of [[exarchia, "ef1ba3e"], [kifisia, "a37b4c0"]] as const) {
      const r = generateReading(sensor, TUESDAY_UTC + k * 60, 60);
      expect(r.bandsDb10).toHaveLength(21);
      expect(r.diagString).not.toBeNull();
      const row = payloadToRow(buildPayload(r), r.recordedAt)!;
      expect(row.bandsDb).toHaveLength(21);
      expect(row.deviceUptimeS).not.toBeNull();
      expect(row.samGitHash).toBe(hash);
      expect(row.soundwatchRelease).toBe(sensor.firmware);
      expect(row.energySaturations).toBe(0); // healthy unit
    }
  });

  it("events fatten the tail: lmaxEst well above laeq", () => {
    let found = false;
    for (let k = 0; k < 2000 && !found; k++) {
      const r = generateReading(exarchia, TUESDAY_UTC + k * 60, 60);
      if (!r.event) continue;
      found = true;
      const row = payloadToRow(buildPayload(r), r.recordedAt)!;
      expect(row.lmaxEst!).toBeGreaterThan(row.laeq! + 5);
    }
    expect(found).toBe(true);
  });
});

describe("realism contrasts (what the future filter UI must show)", () => {
  /** Energy-domain mean over sampled intervals, like the rollups will do. */
  function meanLevel(sensor: (typeof FLEET)[number], times: number[]): number {
    const energies = times.map((t) => Math.pow(10, targetLevelDb(sensor, t) / 10));
    return 10 * Math.log10(energies.reduce((a, b) => a + b, 0) / energies.length);
  }

  it("nightlife at 22h is much louder than residential at 04h", () => {
    const nights = Array.from({ length: 14 }, (_, d) => atLocalHour(TUESDAY_UTC + d * DAY, 22));
    const smallHours = Array.from({ length: 14 }, (_, d) => atLocalHour(TUESDAY_UTC + d * DAY, 4));
    expect(meanLevel(exarchia, nights)).toBeGreaterThan(meanLevel(melissia, smallHours) + 10);
  });

  it("Saturday night is louder than Tuesday night at a nightlife spot", () => {
    // TUESDAY_UTC is a Tuesday; +4 days = Saturday.
    const tuesdays = Array.from({ length: 8 }, (_, w) => atLocalHour(TUESDAY_UTC + w * 7 * DAY, 23));
    const saturdays = Array.from({ length: 8 }, (_, w) => atLocalHour(TUESDAY_UTC + (4 + w * 7) * DAY, 23));
    expect(meanLevel(exarchia, saturdays)).toBeGreaterThan(meanLevel(exarchia, tuesdays) + 1.5);
  });

  it("commercial Sunday daytime is quieter than weekday daytime", () => {
    const mondays = Array.from({ length: 8 }, (_, w) => atLocalHour(TUESDAY_UTC + (6 + w * 7) * DAY, 12));
    const sundays = Array.from({ length: 8 }, (_, w) => atLocalHour(TUESDAY_UTC + (5 + w * 7) * DAY, 12));
    expect(meanLevel(kifisia, mondays)).toBeGreaterThan(meanLevel(kifisia, sundays) + 3);
  });

  it("localTime maps UTC to Athens hours and weekdays", () => {
    const lt = localTime(TUESDAY_UTC); // midnight UTC Tuesday = 03:00 Athens
    expect(lt.hour).toBe(3);
    expect(lt.dow).toBe(2);
  });
});

describe("firmware realism", () => {
  it("gives each unit a calibration offset, spanning ~1.8 dB across the fleet", () => {
    const offsets = FLEET.map((s) => calibrationOffsetDb(s.deviceId));
    for (const o of offsets) expect(Math.abs(o)).toBeLessThanOrEqual(0.9);
    // Two co-located bench units measured a mean difference of +1.82 dB; the
    // fleet spread should reach that, since it is the floor on any honest
    // between-unit comparison the leaderboard renders.
    expect(Math.max(...offsets) - Math.min(...offsets)).toBeGreaterThan(1.4);
    // Deterministic.
    expect(calibrationOffsetDb(FLEET[0].deviceId)).toBe(offsets[0]);
  });

  it("falls behind on 1.1 until the daily restart, and stays put on 1.2", () => {
    const lags = (firmware: string) =>
      FLEET.filter((s) => s.firmware === firmware).map((s) =>
        Array.from({ length: 24 * 14 }, (_, k) => clockLagS(s, TUESDAY_UTC + k * 3600))
      );
    for (const unit of lags("1.1")) {
      expect(Math.min(...unit)).toBeGreaterThanOrEqual(10); // never ahead
      expect(Math.max(...unit)).toBeGreaterThan(13 * 60);
      expect(Math.max(...unit)).toBeLessThan(34 * 60);
      // The restart resets it: stamps jump, so ordering must use received_at.
      expect(unit.filter((lag, i) => i > 0 && lag < unit[i - 1]).length).toBeGreaterThanOrEqual(13);
    }
    for (const unit of lags("1.2")) expect(new Set(unit)).toEqual(new Set([3]));
  });

  it("runs the real fleet's mix, in every kind of neighborhood", () => {
    const old = FLEET.filter((s) => s.firmware === "1.1");
    expect(old).toHaveLength(11); // 9 of 40 in production
    expect(new Set(old.map((s) => s.archetype)).size).toBe(4);
  });

  it("the ingester corrects 1.1 and leaves 1.2 alone", () => {
    const worst: Record<string, number> = { "1.1": 0, "1.2": 0 };
    for (const sensor of [exarchia, kifisia]) {
      const clock = new UptimeClock();
      let seen = 0;
      for (let t = TUESDAY_UTC; t < TUESDAY_UTC + 2 * DAY; t += 60) {
        if (!isOnline(sensor.deviceId, t)) continue;
        const row = payloadToRow(buildPayload(generateReading(sensor, t, 60)), new Date(t * 1000))!;
        const fixed = correctTime(clock, row);
        if (sensor.firmware === "1.2") expect(fixed).toBe(row);
        if (seen++ > 1) worst[sensor.firmware] = Math.max(worst[sensor.firmware], Math.abs(fixed.recordedAt.getTime() / 1000 - t));
      }
      expect(seen).toBeGreaterThan(1000);
    }
    expect(worst["1.2"]).toBe(3);
    expect(worst["1.1"]).toBeLessThanOrEqual(20); // the first row after a restart keeps its fresh stamp
  });

  it("stamps the device clock on the wire and the true instant as received", () => {
    const r = generateReading(FLEET[0], TUESDAY_UTC + 40 * 3600, 60);
    expect(r.recordedAt.getTime()).toBeLessThan(r.receivedAt.getTime());
    // The payload carries the DEVICE's claim, not the server's.
    const parsed = parseSensorPayload(buildPayload(r))!;
    expect(parsed.recordedAt.getTime()).toBe(r.recordedAt.getTime());
  });

  it("reaches the levels only 1.1 can report", () => {
    // Pre-fix firmware clamped at ~68 device-dB and the fleet never passed
    // 65.8; post-fix the observed range is 33.8 - 97.7.
    let max = -Infinity;
    for (const s of FLEET) {
      for (let k = 0; k < 400; k++) max = Math.max(max, targetLevelDb(s, TUESDAY_UTC + k * 1800));
    }
    expect(max).toBeGreaterThan(80);
    expect(max).toBeLessThanOrEqual(100);
  });
});

describe("frame histogram agrees with the interval laeq", () => {
  // The device publishes both, computed from the same frames, so they must
  // describe the same sound. The mu compensation is what keeps them together:
  // the energy mean of a normal dB distribution sits ln(10)/20 * sigma^2 above
  // the arithmetic mean, so mu has to be pushed down by exactly that.
  //
  // The constant was 0.057565 — ln(10)/40, half the right value, and half of
  // what the comment on the same line claimed. The histogram then carried
  // 2.08 dB more energy than the laeq beside it, for the archetype with the
  // widest sigma. A simulator whose two channels disagree teaches us to trust
  // numbers the fleet would never produce.
  const midpointLaeq = (counts: number[], minDb: number): number | null => {
    let energy = 0;
    let n = 0;
    counts.forEach((c, i) => {
      energy += c * Math.pow(10, (minDb + i * HIST_BIN_DB + HIST_BIN_DB / 2) / 10);
      n += c;
    });
    return n > 0 ? 10 * Math.log10(energy / n) : null;
  };

  for (const archetype of ["arterial", "residential"] as const) {
    it(`stays within 0.5 dB for the ${archetype} archetype`, () => {
      const sensor = FLEET.find((s) => s.archetype === archetype)!;
      let sum = 0;
      let n = 0;
      for (let k = 0; k < 500; k++) {
        const r = generateReading(sensor, 1_786_000_000 + k * 60, 60);
        if (r.energySum <= 0 || r.frameCount <= 0) continue;
        const fromHist = midpointLaeq(r.histCounts, HIST_GRID[r.firmware].minDb);
        if (fromHist === null) continue;
        sum += fromHist - 10 * Math.log10(r.energySum / r.frameCount);
        n++;
      }
      expect(n).toBeGreaterThan(400);
      // Signed, not absolute: the old bug was a systematic +2.08 dB, and a
      // one-sided bound would have let it through in the other direction.
      expect(Math.abs(sum / n)).toBeLessThan(0.5);
    });
  }
});
