import { existsSync } from "node:fs";
import { NextResponse } from "next/server";

// "This container can serve requests", for the Dockerfile HEALTHCHECK. No
// database check on purpose: start.sh already needs the database before the
// server starts, and the proxy stops routing to an unhealthy container, so a
// database restart would replace the whole site with the proxy's 503.
export const dynamic = "force-dynamic";

export function GET() {
  // Set by start.sh when the container has been asked to stop.
  if (existsSync("/tmp/draining")) return NextResponse.json({ ok: false, draining: true }, { status: 503 });
  return NextResponse.json({ ok: true });
}
