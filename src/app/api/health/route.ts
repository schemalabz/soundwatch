import { NextResponse } from "next/server";

// "This container can serve requests", for the Dockerfile HEALTHCHECK. No
// database check on purpose: start.sh already needs the database before the
// server starts, and the proxy stops routing to an unhealthy container, so a
// database restart would replace the whole site with the proxy's 503.
export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json({ ok: true });
}
