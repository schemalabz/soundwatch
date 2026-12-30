import type { MqttClient } from "mqtt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmAfter, ingesterClientId, isDatabaseDown, untilStored } from "./delivery";

const down = Object.assign(new Error("Can't reach database server at `postgres:5432`"), { code: "P1001" });
const refused = Object.assign(new Error("value out of range"), { code: "P2020" });

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("ingesterClientId", () => {
  it("survives a move to another host, changes with the password, never shows it", () => {
    const a = ingesterClientId("postgresql://u:s3cret@postgres:5432/db");
    expect(ingesterClientId("postgresql://u:s3cret@other-host:5432/db?x=1")).toBe(a);
    expect(ingesterClientId("postgresql://u:different@postgres:5432/db")).not.toBe(a);
    expect(a).not.toContain("s3cret");
  });
});

describe("isDatabaseDown", () => {
  it("tells an unreachable database from a refused row", () => {
    expect(isDatabaseDown(down)).toBe(true);
    expect(isDatabaseDown(new Error('FATAL: the database system is shutting down, code: "57P03"'))).toBe(true);
    expect(isDatabaseDown(new Error('PostgresError { code: "53100", message: "could not extend file: No space left on device" }'))).toBe(true);
    expect(isDatabaseDown(new Error("invalid value: 53100"))).toBe(false);
    expect(isDatabaseDown(refused)).toBe(false);
    expect(isDatabaseDown(Object.assign(new Error("unique"), { code: "P2002" }))).toBe(false);
    expect(isDatabaseDown(undefined)).toBe(false);
  });
});

describe("untilStored", () => {
  it("retries while the database is down, then stops", async () => {
    const task = vi.fn().mockRejectedValueOnce(down).mockRejectedValueOnce(down).mockResolvedValue(undefined);
    await untilStored(task, 1000, 1);
    expect(task).toHaveBeenCalledTimes(3);
  });
  it("gives up after the limit, and does not retry a refused row", async () => {
    await expect(untilStored(vi.fn().mockRejectedValue(down), 10, 2)).rejects.toBe(down);
    const task = vi.fn().mockRejectedValue(refused);
    await expect(untilStored(task, 1000, 1)).rejects.toBe(refused);
    expect(task).toHaveBeenCalledTimes(1);
  });
});

describe("confirmAfter", () => {
  const setup = (handle: () => Promise<void>) => {
    const client = {} as MqttClient;
    const onDown = vi.fn();
    confirmAfter(client, handle, onDown);
    const confirm = vi.fn();
    client.handleMessage({ topic: "t", payload: Buffer.from("x") } as never, confirm);
    return { confirm, onDown };
  };
  it("does not confirm before the reading is stored", async () => {
    let stored = () => {};
    const { confirm } = setup(() => new Promise((r) => (stored = r)));
    await new Promise((r) => setTimeout(r, 5));
    expect(confirm).not.toHaveBeenCalled();
    stored();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  });
  it("confirms a refused message, so it does not block the ones behind it", async () => {
    const { confirm, onDown } = setup(() => Promise.reject(refused));
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(onDown).not.toHaveBeenCalled();
  });
  it("never confirms while the database is down", async () => {
    vi.useFakeTimers();
    const { confirm, onDown } = setup(() => Promise.reject(down));
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    expect(onDown).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
  });
});
