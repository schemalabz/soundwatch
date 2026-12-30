// A reading is confirmed to the broker only once it is stored. Until then the
// broker keeps it, through restarts of either side (mosquitto.conf:
// upgrade_outgoing_qos, max_queued_messages).
import { createHash } from "node:crypto";
import type { IClientOptions, MqttClient } from "mqtt";

/**
 * Same id on every start, so the broker recognises the ingester and hands over
 * what it kept. Not guessable: anyone may connect to the device listener, and a
 * second client with this id would disconnect the ingester. Taken from the
 * password alone, so the database can move to another host.
 */
export function ingesterClientId(databaseUrl: string | undefined): string {
  const secret = databaseUrl ? new URL(databaseUrl).password : "";
  return `ingester-${createHash("sha256").update(`mqtt-client-id:${secret}`).digest("hex").slice(0, 24)}`;
}

export function deliveryOptions(databaseUrl: string | undefined): IClientOptions {
  return { clientId: ingesterClientId(databaseUrl), clean: false };
}

/** The database cannot store anything now, as opposed to refusing this one row. */
export function isDatabaseDown(err: unknown): boolean {
  const e = err as { name?: string; code?: string; errorCode?: string; message?: string } | null;
  if (e?.name === "PrismaClientInitializationError" || e?.name === "PrismaClientRustPanicError") return true;
  // Unreachable, timed out, connection closed, no free connection.
  if (["P1000", "P1001", "P1002", "P1008", "P1017", "P2024"].includes(e?.code ?? e?.errorCode ?? "")) return true;
  // A dropped connection reaches raw queries and "unknown" errors as text:
  // 57P01-57P03 are Postgres shutting down, crashing and starting up; class 53
  // is a full disk, no memory or too many connections.
  return /code: ["`](53\d{3}|57P0[123])|Can't reach database server|Server has closed the connection|Connection (reset|refused|terminated)|kind: Closed/i.test(
    e?.message ?? ""
  );
}

/**
 * Runs `task` again while the database is down. Gives up after `giveUpMs`, less
 * than the MQTT keepalive, by throwing: the process then exits without
 * confirming the message, Docker restarts it, and the broker sends it again.
 */
export async function untilStored(task: () => Promise<void>, giveUpMs = 40_000, waitMs = 1_000): Promise<void> {
  const deadline = Date.now() + giveUpMs;
  for (;;) {
    try {
      return await task();
    } catch (err) {
      if (!isDatabaseDown(err) || Date.now() + waitMs > deadline) throw err;
      console.warn("Database not answering, will retry:", (err as Error).message.trim().split("\n").at(-1));
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/**
 * Handles messages one at a time, in arrival order, confirming each after
 * `handle` is done. (mqtt.js sends the confirmation when the callback runs; its
 * "message" event would confirm at once.) A message the database refuses is
 * logged and confirmed, or it would come back forever.
 */
export function confirmAfter(
  client: MqttClient,
  handle: (topic: string, message: Buffer, receivedAt: Date) => Promise<void>,
  onDatabaseDown: (err: unknown) => void
): void {
  client.handleMessage = (packet, confirm) => {
    const receivedAt = new Date();
    untilStored(() => handle(packet.topic, packet.payload as Buffer, receivedAt)).then(
      () => confirm(),
      (err) => {
        if (isDatabaseDown(err)) return onDatabaseDown(err);
        console.error(`Failed to handle message on ${packet.topic}:`, err);
        confirm();
      }
    );
  };
}
