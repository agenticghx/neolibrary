import { SpendingCapReached } from "@/lib/ai/generate";
import { aiIsFake } from "@/lib/ai/index";
import { AiError, AiNotConfigured, AiRefused } from "@/lib/ai/model";
import { savedOrNewModelFor, textModelFor } from "@/lib/ai/model-picks";
import { currentUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { AskNotFound, assertOwnBook } from "@/lib/library/ask";
import { getBookAngle } from "@/lib/library/book-angle";
import {
  CounterpointError,
  counterpointPassage,
  estimateCounterpoint,
  listCounterpoints,
} from "@/lib/library/counterpoint";
import { getReaderProfileSettings } from "@/lib/library/reader-profile";

export const dynamic = "force-dynamic";

const isId = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

function errorResponse(e: unknown) {
  if (e instanceof AskNotFound) return Response.json({ error: e.message }, { status: 404 });
  if (e instanceof CounterpointError) return Response.json({ error: e.message }, { status: 400 });
  if (e instanceof SpendingCapReached) return Response.json({ error: e.message }, { status: 429 });
  if (e instanceof AiNotConfigured) return Response.json({ error: e.message }, { status: 503 });
  if (e instanceof AiRefused) return Response.json({ error: e.message }, { status: 422 });
  if (e instanceof AiError) return Response.json({ error: e.message }, { status: 502 });
  throw e;
}

/** Counterpoint: returns cost estimate, saved counterpoints for this book, and current reading angle. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in required" }, { status: 401 });
  const bookId = (await params).id;
  if (!isId(bookId)) return Response.json({ error: "Book not found." }, { status: 404 });
  const db = await getDb();
  try {
    await assertOwnBook(db, user.id, bookId);
    let estimate: number | null = null;
    try {
      estimate = await estimateCounterpoint(db, await textModelFor(db, "ask", user, req), bookId);
    } catch (e) {
      if (!(e instanceof AiNotConfigured)) throw e;
    }
    const [history, angle, profileSettings] = await Promise.all([
      listCounterpoints(db, user.id, bookId, 30),
      getBookAngle(db, user.id, bookId),
      getReaderProfileSettings(db, user.id),
    ]);
    return Response.json({
      estimate,
      history,
      angle,
      fake: aiIsFake(),
      memoryEnabled: profileSettings.enabled,
    });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Challenges a selected passage { quote, cfi?, chapter? } and returns a grounded counterpoint. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in required" }, { status: 401 });
  const bookId = (await params).id;
  if (!isId(bookId)) return Response.json({ error: "Book not found." }, { status: 404 });
  const body = ((await req.json().catch(() => null)) ?? {}) as {
    quote?: unknown;
    cfi?: unknown;
    chapter?: unknown;
  };
  const db = await getDb();
  try {
    const out = await counterpointPassage(
      db,
      await savedOrNewModelFor(db, "ask", user, req),
      user.id,
      { bookId, quote: body.quote, cfi: body.cfi, chapter: body.chapter },
    );
    return Response.json(out, { status: out.reused ? 200 : 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
