import { currentUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { assertOwnBook, AskNotFound } from "@/lib/library/ask";
import { BookAngleNotFound, getBookAngle, updateBookAngle } from "@/lib/library/book-angle";

export const dynamic = "force-dynamic";

const isId = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** Reads the reader's per-book reading angle (used across Ask, Counterpoint, and Study tools). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in required" }, { status: 401 });
  const bookId = (await params).id;
  if (!isId(bookId)) return Response.json({ error: "Book not found." }, { status: 404 });
  const db = await getDb();
  try {
    await assertOwnBook(db, user.id, bookId);
    return Response.json(await getBookAngle(db, user.id, bookId));
  } catch (e) {
    if (e instanceof AskNotFound) return Response.json({ error: e.message }, { status: 404 });
    throw e;
  }
}

/** Saves, edits, pauses, or clears this book's reading angle. */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in required" }, { status: 401 });
  const bookId = (await params).id;
  if (!isId(bookId)) return Response.json({ error: "Book not found." }, { status: 404 });
  const body = ((await req.json().catch(() => null)) ?? {}) as { text?: unknown; paused?: unknown };
  const patch: { text?: string; paused?: boolean } = {};
  if (typeof body.text === "string") patch.text = body.text;
  if (typeof body.paused === "boolean") patch.paused = body.paused;
  try {
    const saved = await updateBookAngle(await getDb(), user.id, bookId, patch);
    return Response.json(saved);
  } catch (e) {
    if (e instanceof BookAngleNotFound) return Response.json({ error: e.message }, { status: 404 });
    throw e;
  }
}
