import { describe, expect, it } from "vitest";
import { planUnit, type Move, type StoredRow } from "./correct-history-time";

// Arrivals carry milliseconds; device stamps are whole seconds.
const BOOT = Date.parse("2026-10-20T04:00:00.137Z");
/** A 1.1 unit whose clock runs 2% fast, one row every 30 s, arriving at once. */
const rows = (n: number): StoredRow[] =>
  Array.from({ length: n }, (_, i) => {
    const up = 60 + i * 30;
    const t = BOOT + up * 1000;
    const device = Math.round((t + up * 20) / 1000) * 1000;
    return { device, stored: device, received: t, up };
  });
const apply = (all: StoredRow[], moves: Move[]) => {
  const to = new Map(moves.map((m) => [m.from, m.to]));
  return all.map((r) => ({ ...r, stored: to.get(r.stored) ?? r.stored }));
};

describe("planUnit", () => {
  it("moves drifted rows to when they were taken", () => {
    const all = rows(2000); // ~17 h, ending ~20 min fast
    const plan = planUnit(all);
    const after = apply(all, plan.moves);
    expect(after.slice(1).every((r) => r.stored === r.received)).toBe(true);
    expect(plan.unknown).toBe(0); // the first row was just synced
    expect(plan.wrongHourBefore).toBeGreaterThan(300);
    expect(plan.wrongHourAfter).toBe(0);
  });

  it("finds nothing to do the second time", () => {
    const all = rows(2000);
    expect(planUnit(apply(all, planUnit(all).moves)).moves).toEqual([]);
  });

  it("resumes on rows the ingester already corrected, without moving those", () => {
    const all = rows(2000);
    const done = apply(all, planUnit(all).moves);
    const mixed = all.map((r, i) => (i < 1000 ? r : done[i]));
    const plan = planUnit(mixed);
    expect(plan.moves).toHaveLength(planUnit(all).moves.length - 1000);
    expect(apply(mixed, plan.moves)).toEqual(done);
  });

  it("never lands two rows on one timestamp", () => {
    const all = rows(200);
    const target = planUnit(all).moves[50].to;
    const moves = planUnit(all, [target]).moves;
    expect(moves[50].to).toBe(target + 1);
    expect(new Set(moves.map((m) => m.to)).size).toBe(moves.length);
  });
});
