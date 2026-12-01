import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { buildReaderProfile, updateReaderProfileSettings, type ReaderProfileSettings } from "@/lib/library/reader-profile";

export async function GET() {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const db = await getDb();
  const profile = await buildReaderProfile(db, user.id);
  return NextResponse.json(profile);
}

export async function PUT(request: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }
  const patch: Partial<ReaderProfileSettings> = {};
  if ("enabled" in body) {
    if (typeof body.enabled !== "boolean") return NextResponse.json({ error: "enabled must be a boolean." }, { status: 400 });
    patch.enabled = body.enabled;
  }
  if ("background" in body) {
    if (typeof body.background !== "string") return NextResponse.json({ error: "background must be a string." }, { status: 400 });
    patch.background = body.background;
  }
  if ("includeBooks" in body) {
    if (typeof body.includeBooks !== "boolean") return NextResponse.json({ error: "includeBooks must be a boolean." }, { status: 400 });
    patch.includeBooks = body.includeBooks;
  }
  if ("includeNotes" in body) {
    if (typeof body.includeNotes !== "boolean") return NextResponse.json({ error: "includeNotes must be a boolean." }, { status: 400 });
    patch.includeNotes = body.includeNotes;
  }
  if ("includeReviewGaps" in body) {
    if (typeof body.includeReviewGaps !== "boolean") return NextResponse.json({ error: "includeReviewGaps must be a boolean." }, { status: 400 });
    patch.includeReviewGaps = body.includeReviewGaps;
  }
  const db = await getDb();
  await updateReaderProfileSettings(db, user.id, patch);
  const profile = await buildReaderProfile(db, user.id);
  return NextResponse.json(profile);
}
