import { SpendingCapReached } from "@/lib/ai/generate";
import { aiIsFake } from "@/lib/ai/index";
import { AiError, AiNotConfigured, AiRefused } from "@/lib/ai/model";
import { savedOrNewModelFor, textModelFor } from "@/lib/ai/model-picks";
import { currentUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { AskError, askLibrary, estimateLibraryAsk, listLibraryAsks } from "@/lib/library/ask-library";

export const dynamic = "force-dynamic";

function errorResponse(e: unknown) {
  if (e instanceof AskError) return Response.json({ error: e.message }, { status: 400 });
  if (e instanceof SpendingCapReached) return Response.json({ error: e.message }, { status: 429 });
  if (e instanceof AiNotConfigured) return Response.json({ error: e.message }, { status: 503 });
  if (e instanceof AiRefused) return Response.json({ error: e.message }, { status: 422 });
  if (e instanceof AiError) return Response.json({ error: e.message }, { status: 502 });
  throw e;
}

/** Ask your whole library: max cost estimate (null if AI not configured) + past Q&A history. */
export async function GET(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in required" }, { status: 401 });
  const db = await getDb();
  try {
    let estimate: number | null = null;
    try {
      estimate = await estimateLibraryAsk(await textModelFor(db, "ask", user, req));
    } catch (e) {
      if (!(e instanceof AiNotConfigured)) throw e;
    }
    const history = await listLibraryAsks(db, user.id, 30);
    return Response.json({ estimate, latest: history[0] ?? null, history, fake: aiIsFake() });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Answers { question, scope } across the reader's books, strictly from retrieved passages with citations. */
export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in required" }, { status: 401 });
  const body = ((await req.json().catch(() => null)) ?? {}) as { question?: unknown; scope?: unknown };
  const db = await getDb();
  try {
    const out = await askLibrary(db, await savedOrNewModelFor(db, "ask", user, req), user.id, {
      question: body.question,
      scope: body.scope,
    });
    return Response.json(out, { status: out.found && !out.reused ? 201 : 200 });
  } catch (e) {
    return errorResponse(e);
  }
}
