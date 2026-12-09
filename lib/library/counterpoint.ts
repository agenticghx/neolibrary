import { and, desc, eq, sql } from "drizzle-orm";
import { estimateCost, generate, toGeneration, type Caps, type Generation, type GenerationRequest } from "@/lib/ai/generate";
import type { TextModel } from "@/lib/ai/model";
import { fill, readPrompt, sha256, splitPrompt } from "@/lib/ai/prompts";
import type { Db } from "@/lib/db/client";
import { generations } from "@/lib/db/schema";
import {
  assertOwnBook,
  chapterIndexFromCfi,
  cut,
  findPassages,
  parseCitations,
  passagesBlock,
  type Passage,
  type PassageView,
  type Segment,
} from "./ask";
import { bookAnglePromptContext, combinePromptContexts } from "./book-angle";
import { bookLine } from "./prerequisites";
import { readerProfilePromptContext } from "./reader-profile";

export class CounterpointError extends Error {}

export const MAX_QUOTE_CHARS = 800;
const MAX_RELATED_PASSAGES = 4;
const EXCERPT_CHARS = 160;
const MAX_TOKENS = 1800;

export const SCHEMA = {
  type: "object",
  properties: {
    pushback: {
      type: "string",
      description: "The strongest counter-argument or qualification against the passage, citing related book passages as [1] when relevant.",
    },
    assumptions: {
      type: "array",
      items: { type: "string" },
      description: "2 to 4 concise unstated assumptions or failure conditions that the claim rests on.",
    },
    angleNote: {
      type: "string",
      description: "1 to 2 sentences applying the critique to the reader's per-book reading angle, or empty string if none is set.",
    },
  },
  required: ["pushback", "assumptions", "angleNote"],
  additionalProperties: false,
};

export function cleanQuote(quote: unknown): string {
  if (typeof quote !== "string") throw new CounterpointError("Select a passage to challenge.");
  const q = quote.replace(/[<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_QUOTE_CHARS);
  if (q.length < 8) throw new CounterpointError("Select at least a few words to challenge.");
  return q;
}

function cleanCfi(cfi: unknown): string {
  return typeof cfi === "string" ? cfi.trim().slice(0, 500) : "";
}

function cleanChapter(chapter: unknown): string {
  return typeof chapter === "string" ? chapter.replace(/[<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) : "";
}

type Row = { sectionId: string; cfi: string; chapter: string; text: string; position: number };
const rowsOf = (r: unknown) => (Array.isArray(r) ? r : (r as { rows: unknown[] }).rows) as Row[];

async function passagesByIds(db: Db, bookId: string, ids: string[]): Promise<Passage[]> {
  if (!ids.length) return [];
  const rows = rowsOf(
    await db.execute(sql`
      SELECT s.id AS "sectionId", s.cfi, s.text, s.position, coalesce(ch.label, '') AS chapter
      FROM sections s
      LEFT JOIN sections ch ON ch.book_id = s.book_id AND ch.kind = 'chapter' AND ch.chapter_index = s.chapter_index
      WHERE s.book_id = ${bookId} AND s.id IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})
    `),
  );
  return ids.flatMap((id, i) => {
    const r = rows.find((x) => x.sectionId === id);
    return r ? [{ n: i + 1, sectionId: r.sectionId, cfi: r.cfi, chapter: r.chapter, text: cut(r.text, 1500) }] : [];
  });
}

type ParsedCounterpoint = {
  pushback: string;
  assumptions: string[];
  angleNote: string;
};

export function parseCounterpointOutput(raw: string): ParsedCounterpoint {
  try {
    const parsed = JSON.parse(raw) as { pushback?: unknown; assumptions?: unknown; angleNote?: unknown };
    const pushback = typeof parsed.pushback === "string" ? parsed.pushback.trim() : "";
    const assumptions = Array.isArray(parsed.assumptions)
      ? parsed.assumptions
          .filter((a): a is string => typeof a === "string" && Boolean(a.trim()))
          .map((a) => a.trim())
          .slice(0, 5)
      : [];
    const angleNote = typeof parsed.angleNote === "string" ? parsed.angleNote.trim() : "";
    if (pushback) return { pushback, assumptions, angleNote };
  } catch {
    // Fall back to plain text if a non-JSON output was stored.
  }
  return { pushback: raw.trim(), assumptions: [], angleNote: "" };
}

export type CounterpointView = {
  id: string;
  quote: string;
  cfi: string;
  chapter: string;
  paragraphs: Segment[][];
  assumptions: string[];
  angleNote: string;
  passages: PassageView[];
  cited: number[];
  provenance: Generation["provenance"];
};

export function viewCounterpoint(g: Generation, passages: Passage[]): CounterpointView {
  const parsed = parseCounterpointOutput(g.output);
  const { paragraphs, cited } = parseCitations(
    parsed.pushback,
    passages.map((p) => p.n),
  );
  return {
    id: g.id,
    quote: g.options.quote ?? "",
    cfi: g.options.cfi ?? "",
    chapter: g.options.chapter ?? "",
    paragraphs,
    assumptions: parsed.assumptions,
    angleNote: parsed.angleNote,
    passages: passages.map(({ text, ...p }) => ({ ...p, excerpt: cut(text, EXCERPT_CHARS) })),
    cited,
    provenance: g.provenance,
  };
}

export async function buildCounterpointRequest(
  ownerId: string,
  bookId: string,
  book: string,
  quote: string,
  cfi: string,
  chapter: string,
  passages: Passage[],
  contextBlock = "",
  cacheTag = "",
): Promise<GenerationRequest> {
  const file = await readPrompt("counterpoint");
  const { system, user } = splitPrompt(file);
  const block = passages.length ? passagesBlock(passages) : "(No additional passages matched.)";
  const fullSystem = contextBlock ? `${system}\n\n${contextBlock}` : system;
  return {
    ownerId,
    bookId,
    sectionId: null,
    kind: "counterpoint",
    options: {
      quote,
      cfi,
      chapter,
      passages: passages.map((p) => p.sectionId).join(" "),
    },
    promptName: "counterpoint",
    promptHash: sha256(cacheTag ? `${file}\n\n${cacheTag}` : file),
    input: `Quote: ${quote}\n\n${block}`,
    system: fullSystem,
    prompt: fill(user, {
      book,
      chapter: chapter || "Current passage",
      quote,
      passages: block,
    }),
    maxTokens: MAX_TOKENS,
    effort: "low",
    schema: SCHEMA,
  };
}

export type CounterpointResult = { reused: boolean; item: CounterpointView };

/** Generates or re-serves a Counterpoint critique for a selected passage in one of the reader's books. */
export async function counterpointPassage(
  db: Db,
  model: TextModel,
  ownerId: string,
  input: { bookId: string; quote: unknown; cfi?: unknown; chapter?: unknown },
  opts: { caps?: Caps; now?: () => Date } = {},
): Promise<CounterpointResult> {
  await assertOwnBook(db, ownerId, input.bookId);
  const quote = cleanQuote(input.quote);
  const cfi = cleanCfi(input.cfi);
  const chapter = cleanChapter(input.chapter);
  const preferChapter = chapterIndexFromCfi(cfi);
  const [passages, profileCtx, angleCtx, book] = await Promise.all([
    findPassages(db, ownerId, input.bookId, quote, MAX_RELATED_PASSAGES, preferChapter),
    readerProfilePromptContext(db, ownerId),
    bookAnglePromptContext(db, ownerId, input.bookId),
    bookLine(db, input.bookId),
  ]);
  const { promptBlock, cacheTag } = combinePromptContexts(profileCtx, angleCtx);
  const req = await buildCounterpointRequest(
    ownerId,
    input.bookId,
    book,
    quote,
    cfi,
    chapter,
    passages,
    promptBlock,
    cacheTag,
  );
  const out = await generate(db, model, req, opts);
  return { reused: out.reused, item: viewCounterpoint(out.generation, passages) };
}

/** Generous upper-bound cost estimate shown before challenging a passage. */
export async function estimateCounterpoint(db: Db, model: TextModel, bookId: string) {
  const longest = Array.from({ length: MAX_RELATED_PASSAGES }, (_, i) => ({
    n: i + 1,
    chapter: "A chapter",
    text: "x".repeat(1200),
  }));
  const file = await readPrompt("counterpoint");
  const { system, user } = splitPrompt(file);
  const quote = "x".repeat(MAX_QUOTE_CHARS);
  const block = passagesBlock(longest);
  const prompt = fill(user, { book: await bookLine(db, bookId), chapter: "A chapter", quote, passages: block });
  return estimateCost(model, { system, prompt, input: `Quote: ${quote}\n\n${block}`, maxTokens: MAX_TOKENS });
}

/** Lists saved counterpoints for this book, newest first, with related passages loaded in one batched query. */
export async function listCounterpoints(db: Db, ownerId: string, bookId: string, limit = 30): Promise<CounterpointView[]> {
  const rows = await db
    .select()
    .from(generations)
    .where(and(eq(generations.ownerId, ownerId), eq(generations.bookId, bookId), eq(generations.kind, "counterpoint")))
    .orderBy(desc(generations.createdAt), desc(generations.id))
    .limit(limit);
  if (!rows.length) return [];
  const gens = rows.map(toGeneration);
  const allIds = [...new Set(gens.flatMap((g) => (g.options.passages ?? "").split(" ").filter(Boolean)))];
  const allPassages = await passagesByIds(db, bookId, allIds);
  const byId = new Map(allPassages.map((p) => [p.sectionId, p]));
  return gens.map((g) => {
    const ids = (g.options.passages ?? "").split(" ").filter(Boolean);
    const matched = ids.map((id) => byId.get(id)).filter((p): p is Passage => Boolean(p));
    const renumbered = matched.map((p, i) => ({ ...p, n: i + 1 }));
    return viewCounterpoint(g, renumbered);
  });
}
