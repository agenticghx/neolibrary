import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { estimateCost, generate, type Caps, type GenerationRequest } from "@/lib/ai/generate";
import type { TextModel } from "@/lib/ai/model";
import { fill, readPrompt, sha256, splitPrompt } from "@/lib/ai/prompts";
import type { Db } from "@/lib/db/client";
import { books, slots } from "@/lib/db/schema";
import { DEFAULT_PRIOR_WPM } from "@/lib/reader/reading-speed";
import { SPEED_MAX_WPM, SPEED_MIN_SECONDS, wordsPerMinute } from "./reading-stats";
import { addSection, addTitle, createPath, PathError } from "./paths";
import { readerProfilePromptContext } from "./reader-profile";

export class GoalPathError extends Error {}

export const MAX_GOAL_CHARS = 400;
const MAX_TOKENS = 2400;

export type DraftedPathItem = {
  bookId: string | null;
  title: string;
  author: string;
  note: string;
  estimatedDays: number;
  onShelf: boolean;
  progressPct: number;
};

export type DraftedPathSection = {
  title: string;
  items: DraftedPathItem[];
};

export type DraftedPath = {
  title: string;
  description: string;
  weeks: number;
  minutesPerDay: number;
  wpm: number;
  measuredPace: boolean;
  wordBudget: number;
  sections: DraftedPathSection[];
  reused: boolean;
};

const SCHEMA: NonNullable<GenerationRequest["schema"]> = {
  name: "path_from_goal",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["title", "description", "sections"],
    properties: {
      title: { type: "string" },
      description: { type: "string" },
      sections: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["title", "items"],
          properties: {
            title: { type: "string" },
            items: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["bookId", "title", "author", "note", "estimatedDays"],
                properties: {
                  bookId: { type: ["string", "null"] },
                  title: { type: "string" },
                  author: { type: "string" },
                  note: { type: "string" },
                  estimatedDays: { type: "integer" },
                },
              },
            },
          },
        },
      },
    },
  },
};

const rowsOf = <T,>(r: unknown): T[] => (Array.isArray(r) ? r : (r as { rows: T[] }).rows);

/** Returns the reader's measured reading speed (WPM) across valid reading sessions, or the default 238 WPM prior. */
export async function readerPaceSummary(db: Db, ownerId: string): Promise<{ wpm: number; measured: boolean }> {
  const res = await db.execute(sql`
    SELECT
      coalesce(sum(s.words), 0)::int AS words,
      coalesce(sum(s.active_seconds), 0)::int AS seconds
    FROM reading_sessions s
    WHERE s.owner_id = ${ownerId}
      AND s.active_seconds >= ${SPEED_MIN_SECONDS}
      AND s.words * 60 <= ${SPEED_MAX_WPM} * s.active_seconds
  `);
  const row = rowsOf<{ words: number; seconds: number }>(res)[0];
  if (row && row.seconds >= 120 && row.words > 0) {
    const wpm = wordsPerMinute(row.words, row.seconds);
    if (wpm && wpm >= 80 && wpm <= SPEED_MAX_WPM) {
      return { wpm: Math.round(wpm), measured: true };
    }
  }
  return { wpm: DEFAULT_PRIOR_WPM, measured: false };
}

type ShelfEntry = {
  id: string;
  title: string;
  author: string;
  kind: "book" | "paper";
  progressPct: number;
  hasFile: boolean;
  approxWords: number;
};

/** Loads up to 40 books/papers on the reader's shelf (files first) for the goal planner prompt. */
export async function shelfCatalogForGoal(db: Db, ownerId: string): Promise<ShelfEntry[]> {
  const rows = await db
    .select({
      id: books.id,
      title: books.title,
      author: books.author,
      kind: books.kind,
      progress: books.progress,
      fileKey: books.fileKey,
      pageCount: books.pageCount,
    })
    .from(books)
    .where(and(eq(books.ownerId, ownerId), isNull(books.deletedAt), isNull(books.editionOf)))
    .orderBy(sql`CASE WHEN ${books.fileKey} IS NOT NULL THEN 0 ELSE 1 END`, desc(books.lastOpenedAt), desc(books.createdAt))
    .limit(40);

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    author: r.author || "Unknown",
    kind: r.kind,
    progressPct: Math.min(100, Math.max(0, Math.round(r.progress * 100))),
    hasFile: Boolean(r.fileKey),
    approxWords: r.pageCount && r.pageCount > 0 ? r.pageCount * 280 : r.kind === "paper" ? 8000 : 75000,
  }));
}

function cleanGoal(raw: unknown): string {
  if (typeof raw !== "string") throw new GoalPathError("Describe what you want to learn.");
  const g = raw.replace(/[<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_GOAL_CHARS);
  if (g.length < 5) throw new GoalPathError("Write a short goal (at least a few words).");
  return g;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function formatShelf(entries: ShelfEntry[]): string {
  if (!entries.length) return "(No books on your shelf yet; suggest 3–5 foundational titles with bookId: null.)";
  return entries
    .map(
      (e) =>
        `- bookId: ${e.id} | ${e.title} by ${e.author} (${e.kind}, ${e.hasFile ? "on shelf" : "not uploaded yet"}, ${e.progressPct}% read, ~${Math.round(e.approxWords / 1000)}k words)`,
    )
    .join("\n");
}

async function buildGoalRequest(
  ownerId: string,
  goal: string,
  weeks: number,
  minutesPerDay: number,
  wpm: number,
  shelf: ShelfEntry[],
  profileBlock: string,
  cacheTag: string,
): Promise<GenerationRequest> {
  const file = await readPrompt("path-from-goal");
  const { system, user } = splitPrompt(file);
  const totalDays = weeks * 7;
  const wordBudget = totalDays * minutesPerDay * wpm;
  const shelfText = formatShelf(shelf);
  const fullSystem = profileBlock ? `${system}\n\n${profileBlock}` : system;
  return {
    ownerId,
    bookId: null,
    sectionId: null,
    kind: "path-from-goal",
    options: { goal, weeks: String(weeks), minutesPerDay: String(minutesPerDay) },
    promptName: "path-from-goal",
    promptHash: sha256(cacheTag ? `${file}\n\n${cacheTag}` : file),
    input: `Goal: ${goal}\nWeeks: ${weeks}\nMinutesPerDay: ${minutesPerDay}\nWpm: ${wpm}\nShelf:\n${shelfText}`,
    system: fullSystem,
    prompt: fill(user, {
      goal,
      weeks: String(weeks),
      totalDays: String(totalDays),
      minutesPerDay: String(minutesPerDay),
      wpm: String(wpm),
      wordBudget: wordBudget.toLocaleString("en-US"),
      shelf: shelfText,
    }),
    maxTokens: MAX_TOKENS,
    effort: "medium",
    schema: SCHEMA,
  };
}

/** Drafts a paced reading Path from a plain-English goal using the reader's shelf, measured WPM, and Study memory. */
export async function draftPathFromGoal(
  db: Db,
  model: TextModel,
  ownerId: string,
  input: { goal: unknown; weeks?: unknown; minutesPerDay?: unknown },
  opts: { caps?: Caps; now?: () => Date } = {},
): Promise<DraftedPath> {
  const goal = cleanGoal(input.goal);
  const weeks = clampInt(input.weeks, 1, 12, 3);
  const minutesPerDay = clampInt(input.minutesPerDay, 10, 120, 25);

  const [pace, shelf, profile] = await Promise.all([
    readerPaceSummary(db, ownerId),
    shelfCatalogForGoal(db, ownerId),
    readerProfilePromptContext(db, ownerId),
  ]);

  const req = await buildGoalRequest(ownerId, goal, weeks, minutesPerDay, pace.wpm, shelf, profile.promptBlock, profile.cacheTag);
  const out = await generate(db, model, req, opts);

  const shelfById = new Map(shelf.map((e) => [e.id.toLowerCase(), e]));
  let parsed: {
    title?: unknown;
    description?: unknown;
    sections?: { title?: unknown; items?: { bookId?: unknown; title?: unknown; author?: unknown; note?: unknown; estimatedDays?: unknown }[] }[];
  } = {};
  try {
    parsed = JSON.parse(out.generation.output) as typeof parsed;
  } catch {
    throw new GoalPathError("Could not read the drafted path. Try again.");
  }

  const sections: DraftedPathSection[] = (Array.isArray(parsed.sections) ? parsed.sections : [])
    .slice(0, 6)
    .map((s, idx) => {
      const sTitle = typeof s?.title === "string" && s.title.trim() ? s.title.trim().slice(0, 120) : `Part ${idx + 1}`;
      const items: DraftedPathItem[] = (Array.isArray(s?.items) ? s.items : [])
        .slice(0, 8)
        .map((it) => {
          const rawId = typeof it?.bookId === "string" ? it.bookId.trim().toLowerCase() : "";
          const match = rawId ? shelfById.get(rawId) : undefined;
          const title = match ? match.title : typeof it?.title === "string" ? it.title.trim().slice(0, 160) : "";
          if (!title) return null;
          const author = match ? match.author : typeof it?.author === "string" ? it.author.trim().slice(0, 120) : "";
          const note = typeof it?.note === "string" ? it.note.trim().slice(0, 320) : "";
          const estimatedDays = clampInt(it?.estimatedDays, 1, weeks * 7, 3);
          return {
            bookId: match ? match.id : null,
            title,
            author,
            note,
            estimatedDays,
            onShelf: Boolean(match?.hasFile),
            progressPct: match?.progressPct ?? 0,
          };
        })
        .filter((x): x is DraftedPathItem => x !== null);
      return { title: sTitle, items };
    })
    .filter((s) => s.items.length > 0);

  if (!sections.length) {
    throw new GoalPathError("The draft came back empty. Try rephrasing your goal.");
  }

  const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim().slice(0, 120) : goal.slice(0, 80);
  const description =
    typeof parsed.description === "string" && parsed.description.trim()
      ? parsed.description.trim().slice(0, 360)
      : `${weeks}-week reading plan (${minutesPerDay} min/day at ~${pace.wpm} wpm).`;

  return {
    title,
    description,
    weeks,
    minutesPerDay,
    wpm: pace.wpm,
    measuredPace: pace.measured,
    wordBudget: weeks * 7 * minutesPerDay * pace.wpm,
    sections,
    reused: out.reused,
  };
}

/** Conservative maximum cost for drafting a Path from a goal. */
export async function estimatePathFromGoal(db: Db, model: TextModel, ownerId: string): Promise<number> {
  const shelf = await shelfCatalogForGoal(db, ownerId);
  const req = await buildGoalRequest(ownerId, "x".repeat(MAX_GOAL_CHARS), 3, 25, DEFAULT_PRIOR_WPM, shelf, "", "");
  return estimateCost(model, req);
}

/** Saves an edited/approved drafted Path into real Paths, sections (pillars), and ordered slots. */
export async function saveDraftedPath(
  db: Db,
  ownerId: string,
  input: {
    title: unknown;
    description?: unknown;
    sections: { title: unknown; items: { bookId?: unknown; title?: unknown; author?: unknown; note?: unknown }[] }[];
  },
): Promise<{ id: string; slug: string }> {
  const validSections = (Array.isArray(input.sections) ? input.sections : []).filter((s) => Array.isArray(s?.items) && s.items.length > 0);
  if (!validSections.length) throw new GoalPathError("Keep at least one book in the path before saving.");

  const created = await createPath(db, ownerId, { title: input.title, description: input.description ?? "" });

  for (const sec of validSections) {
    const pillar = await addSection(db, ownerId, created.id, sec.title);
    const seenBooks = new Set<string>();
    for (const item of sec.items) {
      const bookId = typeof item.bookId === "string" && item.bookId.trim() ? item.bookId.trim() : undefined;
      if (bookId && seenBooks.has(bookId)) continue;
      try {
        const added = await addTitle(db, ownerId, pillar.id, bookId ? { bookId } : { title: item.title, author: item.author });
        seenBooks.add(added.bookId);
        const note = typeof item.note === "string" ? item.note.trim().slice(0, 320) : "";
        if (note) {
          await db.update(slots).set({ note }).where(eq(slots.id, added.slotId));
        }
      } catch (e) {
        if (e instanceof PathError) continue; // skip duplicate title in same section cleanly
        throw e;
      }
    }
  }

  return created;
}
