import { NextResponse } from "next/server";
import { physicalAuthUser } from "@/lib/auth/physical";
import { getDb } from "@/lib/db";
import { ingestRfidEvent, PhysicalError, type RfidIngestPayload } from "@/lib/library/physical";

const ALLOWED_KINDS = new Set(["seen", "heartbeat", "departed", "presence", "sweep"]);

export async function POST(req: Request) {
  const user = await physicalAuthUser(req);
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });

  let body: RfidIngestPayload;
  try {
    body = (await req.json()) as RfidIngestPayload;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || !ALLOWED_KINDS.has(body.kind)) {
    return NextResponse.json({ error: "Unsupported RFID event kind" }, { status: 400 });
  }

  try {
    const db = await getDb();
    const result = await ingestRfidEvent(db, user.id, body);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof PhysicalError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }
}
