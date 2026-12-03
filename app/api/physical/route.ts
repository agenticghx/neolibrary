import { NextResponse } from "next/server";
import { physicalAuthUser } from "@/lib/auth/physical";
import { getDb } from "@/lib/db";
import { coverSigner } from "@/lib/library/covers";
import {
  listPhysicalCopies,
  PhysicalError,
  removePhysicalCopy,
  upsertPhysicalCopy,
  type UpsertPhysicalInput,
} from "@/lib/library/physical";

export async function GET(req: Request) {
  const user = await physicalAuthUser(req);
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const [db, sign] = await Promise.all([getDb(), coverSigner()]);
  const data = await listPhysicalCopies(db, user.id, sign);
  return NextResponse.json(data);
}

export async function PUT(req: Request) {
  const user = await physicalAuthUser(req);
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });

  let body: UpsertPhysicalInput;
  try {
    body = (await req.json()) as UpsertPhysicalInput;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  try {
    const db = await getDb();
    const copy = await upsertPhysicalCopy(db, user.id, body);
    const sign = await coverSigner();
    const data = await listPhysicalCopies(db, user.id, sign);
    return NextResponse.json({ copy, ...data });
  } catch (err) {
    if (err instanceof PhysicalError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }
}

export async function DELETE(req: Request) {
  const user = await physicalAuthUser(req);
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });

  const url = new URL(req.url);
  let bookId = url.searchParams.get("bookId")?.trim() ?? "";
  if (!bookId) {
    try {
      const body = (await req.json()) as { bookId?: string };
      bookId = body.bookId?.trim() ?? "";
    } catch {
      // ignore empty body
    }
  }
  if (!bookId) return NextResponse.json({ error: "Missing bookId" }, { status: 400 });

  const db = await getDb();
  const removed = await removePhysicalCopy(db, user.id, bookId);
  return NextResponse.json({ removed });
}
