import { SpendingCapReached } from "@/lib/ai/generate";
import { savedOrNewModelFor } from "@/lib/ai/model-picks";
import { AiError, AiNotConfigured, AiRefused } from "@/lib/ai/model";
import { currentUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { draftPathFromGoal, GoalPathError, saveDraftedPath } from "@/lib/library/path-from-goal";
import { PathError } from "@/lib/library/paths";

export const dynamic = "force-dynamic";

function errorResponse(e: unknown) {
  if (e instanceof GoalPathError || e instanceof PathError) return Response.json({ error: e.message }, { status: 400 });
  if (e instanceof SpendingCapReached) return Response.json({ error: e.message }, { status: 429 });
  if (e instanceof AiNotConfigured) return Response.json({ error: e.message }, { status: 503 });
  if (e instanceof AiRefused) return Response.json({ error: e.message }, { status: 422 });
  if (e instanceof AiError) return Response.json({ error: e.message }, { status: 502 });
  throw e;
}

/** Drafts a paced reading Path from a goal, timeframe, and daily reading budget. */
export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in required" }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Invalid JSON." }, { status: 400 });
  }
  const db = await getDb();
  try {
    const model = await savedOrNewModelFor(db, "ask", user, req);
    const draft = await draftPathFromGoal(db, model, user.id, {
      goal: body.goal,
      weeks: body.weeks,
      minutesPerDay: body.minutesPerDay,
    });
    return Response.json(draft);
  } catch (e) {
    return errorResponse(e);
  }
}

/** Saves an approved/edited drafted Path into real Paths, sections, and slots. */
export async function PUT(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in required" }, { status: 401 });
  let body: {
    title?: unknown;
    description?: unknown;
    sections?: { title?: unknown; items?: { bookId?: unknown; title?: unknown; author?: unknown; note?: unknown }[] }[];
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return Response.json({ error: "Invalid JSON." }, { status: 400 });
  }
  const db = await getDb();
  try {
    const saved = await saveDraftedPath(db, user.id, {
      title: body.title,
      description: body.description,
      sections: (body.sections ?? []).map((s) => ({
        title: s.title,
        items: s.items ?? [],
      })),
    });
    return Response.json(saved, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
