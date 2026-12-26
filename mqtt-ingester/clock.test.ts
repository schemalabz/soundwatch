import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { correctTime, DeviceClocks, UptimeClock } from "./clock";
import type { ReadingRow } from "./row";

const BOOT = Date.parse("2026-10-20T04:00:00Z");
const S = 1000;
/** A 1.1 unit whose clock runs `driftPerS` fast; rows arrive `delayMs` late. */
const unit = (boot = BOOT, driftPerS = 0.02) => (up: number, delayMs = S) => {
  const t = boot + up * S;
  return { t, device: Math.round((t + up * S * driftPerS) / S) * S, received: t + delayMs, up };
};
const feed = (c: UptimeClock, r: { device: number; received: number; up: number }) => c.place(r.device, r.received, r.up);
const live = (c: UptimeClock, at: ReturnType<typeof unit>, from: number, to: number) => {
  for (let up = from; up <= to; up += 30) feed(c, at(up));
};

describe("UptimeClock", () => {
  it("places a live row at boot + uptime, however far the device clock drifted", () => {
    const c = new UptimeClock(), at = unit();
    live(c, at, 60, 40_000);
    const r = at(40_050);
    expect(r.device - r.t).toBeGreaterThan(13 * 60 * S);
    expect(Math.abs(feed(c, r)! - r.t)).toBeLessThanOrEqual(S);
  });

  it("knows nothing before the first pair of agreeing arrivals", () => {
    const at = unit();
    expect(feed(new UptimeClock(), at(20_000))).toBeNull();
  });

  it("places a backlog burst when it happened, not when it arrived", () => {
    const c = new UptimeClock(), at = unit();
    live(c, at, 60, 20_000);
    const back = at(22_000).t;
    for (let i = 0; i < 60; i++) {
      const r = at(20_040 + i * 30);
      expect(Math.abs(c.place(r.device, back + i * 200, r.up)! - r.t)).toBeLessThanOrEqual(S);
    }
  });

  it("moves to the new boot after a restart, and trusts the just-synced first row", () => {
    const c = new UptimeClock();
    live(c, unit(), 60, 80_000); // clock now ~27 min fast
    const next = unit(BOOT + 86_400 * S);
    const first = next(45);
    expect(feed(c, first)).toBe(first.device);
    live(c, next, 75, 600);
    const r = next(630);
    expect(Math.abs(feed(c, r)! - r.t)).toBeLessThanOrEqual(S);
  });

  it("still places a previous boot's replay after the restart", () => {
    const c = new UptimeClock(), before = unit();
    live(c, before, 60, 80_000);
    const next = unit(BOOT + 86_400 * S);
    live(c, next, 45, 600);
    const old = before(80_020);
    expect(Math.abs(c.place(old.device, next(615).received, old.up)! - old.t)).toBeLessThanOrEqual(S);
  });

  it("a unit running one reading behind is not a new boot", () => {
    const c = new UptimeClock(), at = unit();
    live(c, at, 60, 20_000);
    for (let up = 20_040; up < 21_000; up += 30) {
      const r = at(up, 46 * S);
      expect(Math.abs(feed(c, r)! - r.t)).toBeLessThanOrEqual(S);
    }
  });

  it("re-anchors when the uptime counter stalls for 70 s", () => {
    const c = new UptimeClock(), at = unit(BOOT, 0), stalled = unit(BOOT + 70 * S, 0);
    live(c, at, 60, 20_000);
    live(c, stalled, 20_040, 20_200);
    const r = stalled(20_220);
    expect(Math.abs(feed(c, r)! - r.t)).toBeLessThanOrEqual(S);
  });
});

const row = (over: Partial<ReadingRow>): ReadingRow =>
  ({ payloadVersion: 4, deviceUptimeS: 90, deviceRecordedAt: null, ...over }) as ReadingRow;

describe("correctTime", () => {
  it("leaves every version but 1.1 alone, and 1.1 without an uptime", () => {
    for (const r of [row({ payloadVersion: 5 }), row({ payloadVersion: 3 }), row({ payloadVersion: 6 }), row({ deviceUptimeS: null })]) {
      const stamped = { ...r, recordedAt: new Date(BOOT + 999 * S), receivedAt: new Date(BOOT) };
      expect(correctTime(new UptimeClock(), stamped)).toBe(stamped);
    }
  });
});

describe("DeviceClocks", () => {
  const at = unit();
  const asRow = (r: ReturnType<typeof at>) =>
    row({ recordedAt: new Date(r.device), receivedAt: new Date(r.received), deviceUptimeS: r.up });

  it("rebuilds the clock from stored rows, so a restart of the ingester loses nothing", async () => {
    const stored = Array.from({ length: 50 }, (_, i) => at(30_000 - i * 30)) // newest first, as queried
      .map((r) => ({ device_at: new Date(r.device), received_at: new Date(r.received), up: r.up }));
    const $queryRaw = vi.fn().mockResolvedValueOnce(stored).mockResolvedValue([]);
    const r = at(30_030);
    const out = await new DeviceClocks({ $queryRaw } as unknown as PrismaClient).resolve("s1", asRow(r));
    expect(Math.abs(out!.recordedAt.getTime() - r.t)).toBeLessThanOrEqual(S);
    expect(out!.deviceRecordedAt).toEqual(new Date(r.device));
  });

  it("drops a reading already stored, and never queries for firmware 1.2", async () => {
    const $queryRaw = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{}]);
    const clocks = new DeviceClocks({ $queryRaw } as unknown as PrismaClient);
    expect(await clocks.resolve("s1", asRow(at(100)))).toBeNull();
    $queryRaw.mockClear();
    const v5 = { ...asRow(at(100)), payloadVersion: 5 };
    expect(await clocks.resolve("s1", v5)).toBe(v5);
    expect($queryRaw).not.toHaveBeenCalled();
  });
});
