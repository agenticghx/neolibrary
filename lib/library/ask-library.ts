import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { estimateCost, generate, toGeneration, type Caps, type Generation, type GenerationRequest } from "@/lib/ai/generate";
import type { TextModel } from "@/lib/ai/model";
import { fill, readPrompt, sha256, splitPrompt } from "@/lib/ai/prompts";
import type { Db } from "@/lib/db/client";
import { generations } from "@/lib/db/schema";
import { readerProfilePromptContext } from "./reader-profile";
import {
  AskError,
  cleanQuestion,
  cut,
  MAX_QUESTION_CHARS,
  orQuery,
  parseCitations,
  questionTerms,
  type Segment,
} from "./ask";

/**
 * Ask your whole library (grounded cross-book RAG, zero DB migrations):
 * 1. Postgres full-text search across all of the reader's books (optional scope: all / books / papers / one collection),
 *    deduplicating scan + text edition pairs and capping each book at MAX_PER_BOOK passages so one long book
 *    cannot crowd out cross-book synthesis.
 * 2. One grounded Claude call (`prompts/ask-library.md`) citing passages as [1], [2], stored in `generations`
 *    with `kind = 'ask-library'` and `bookId = null` (inherits monthly spending caps + free cache re-serves).
 * 3. Every citation [n] is verified against the actual retrieved passages and links straight to `/books/<id>/read?at=<cfi>`.
 */

export const MAX_LIBRARY_PASSAGES = 10;
export const MAX_PER_BOOK = 3;
export const MAX_LIBRARY_PASSAGE_CHARS = 1200;
const EXCERPT_CHARS = 180;
const MAX_TOKENS = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LibraryAskScope =
  | { kind: "all" }
  | { kind: "books" }
  | { kind: "papers" }
  | { kind: "collection"; collectionId: string };

export function parseLibraryScope(raw: unknown): LibraryAskScope {
  if (!raw || typeof raw !== "object") return { kind: "all" };
  const r = raw as Record<string, unknown>;
  if (r.kind === "books") return { kind: "books" };
  if (r.kind === "papers") return { kind: "papers" };
  if (r.kind === "collection" && typeof r.collectionId === "string" && UUID_RE.test(r.collectionId)) {
    return { kind: "collection", collectionId: r.collectionId.toLowerCase() };
  }
  return { kind: "all" };
}

export function scopeKey(scope: LibraryAskScope): string {
  return scope.kind === "collection" ? `collection:${scope.collectionId}` : scope.kind;
}

export function scopeLabel(scope: LibraryAskScope, collectionName?: string): string {
  if (scope.kind === "books") return "Books only";
  if (scope.kind === "papers") return "Papers only";
  if (scope.kind === "collection") return collectionName ? `Collection: ${collectionName}` : "One collection";
  return "Entire library";
}

export type LibraryPassage = {
  n: number;
  bookId: string;
  bookTitle: string;
  bookAuthor: string;
  sectionId: string;
  cfi: string;
  chapter: string;
  text: string;
};

export type LibraryPassageView = Omit<LibraryPassage, "text"> & { excerpt: string };

export type LibraryAskView = {
  id: string;
  question: string;
  scope: string;
  paragraphs: Segment[][];
  passages: LibraryPassageView[];
  cited: number[];
  provenance: Generation["provenance"];
};

export type LibraryAskResult =
  | { found: false; terms: string[] }
  | { found: true; reused: boolean; answer: LibraryAskView };

type PassageRow = {
  bookId: string;
  bookTitle: string;
  bookAuthor: string;
  sectionId: string;
  cfi: string;
  chapter: string;
  text: string;
};

const rowsOf = (r: unknown) => (Array.isArray(r) ? r : (r as { rows: unknown[] }).rows) as PassageRow[];

/** Format numbered cross-book passages for the prompt. */
export function libraryPassagesBlock(passages: Pick<LibraryPassage, "n" | "bookTitle" | "bookAuthor" | "chapter" | "text">[]): string {
  return passages
    .map((p) => {
      const by = p.bookAuthor ? ` by ${p.bookAuthor}` : "";
      const ch = p.chapter ? ` — ${p.chapter}` : "";
      return `[${p.n}] ${p.bookTitle}${by}${ch}\n${p.text}`;
    })
    .join("\n\n");
}

/**
 * Diversity-ranked full-text retrieval across the reader's library.
 * - Excludes deleted books and raw scans that already have a text edition (so a book never duplicates itself).
 * - Caps each book to `maxPerBook` passages via ROW_NUMBER() OVER (PARTITION BY head_book_id).
 */
export async function findLibraryPassages(
  db: Db,
  ownerId: string,
  question: string,
  scope: LibraryAskScope = { kind: "all" },
  limit = MAX_LIBRARY_PASSAGES,
  maxPerBook = MAX_PER_BOOK,
): Promise<LibraryPassage[]> {
  const terms = questionTerms(question);
  if (!terms.length) return [];

  const kindFilter =
    scope.kind === "books"
      ? sql`AND b.kind = 'book'`
      : scope.kind === "papers"
        ? sql`AND b.kind = 'paper'`
        : sql``;

  const collectionJoin =
    scope.kind === "collection"
      ? sql`JOIN collection_books cb ON cb.book_id = coalesce(b.edition_of, b.id) AND cb.collection_id = ${scope.collectionId}
            JOIN collections col ON col.id = cb.collection_id AND col.owner_id = ${ownerId}`
      : sql``;

  const res = await db.execute(sql`
    WITH query AS (SELECT websearch_to_tsquery('english', ${orQuery(terms)}) AS q),
    ranked AS (
      SELECT
        b.id AS "bookId",
        b.title AS "bookTitle",
        b.author AS "bookAuthor",
        s.id AS "sectionId",
        s.cfi,
        s.text,
        s.position,
        coalesce(ch.label, '') AS chapter,
        ts_rank(s.search, query.q) AS rank,
        row_number() OVER (
          PARTITION BY coalesce(b.edition_of, b.id)
          ORDER BY ts_rank(s.search, query.q) DESC, s.position ASC
        ) AS book_rn
      FROM sections s
      JOIN books b ON b.id = s.book_id
      ${collectionJoin}
      JOIN query ON s.search @@ query.q
      LEFT JOIN sections ch ON ch.book_id = s.book_id AND ch.kind = 'chapter' AND ch.chapter_index = s.chapter_index
      WHERE b.owner_id = ${ownerId}
        AND b.deleted_at IS NULL
        AND s.kind = 'paragraph'
        AND s.text <> ''
        ${kindFilter}
        AND NOT EXISTS (
          SELECT 1 FROM books te
          WHERE te.edition_of = b.id AND te.owner_id = ${ownerId} AND te.deleted_at IS NULL
        )
    )
    SELECT "bookId", "bookTitle", "bookAuthor", "sectionId", cfi, chapter, text
    FROM ranked
    WHERE book_rn <= ${maxPerBook}
    ORDER BY rank DESC, "bookTitle" ASC, position ASC
    LIMIT ${limit}
  `);

  return rowsOf(res).map((r, i) => ({
    n: i + 1,
    bookId: r.bookId,
    bookTitle: r.bookTitle,
    bookAuthor: r.bookAuthor,
    sectionId: r.sectionId,
    cfi: r.cfi,
    chapter: r.chapter,
    text: cut(r.text, MAX_LIBRARY_PASSAGE_CHARS),
  }));
}

async function passagesByPairs(db: Db, ownerId: string, pairs: { bookId: string; sectionId: string }[]): Promise<Map<string, PassageRow>> {
  if (!pairs.length) return new Map();
  const bookIds = [...new Set(pairs.map((p) => p.bookId))];
  const sectionIds = [...new Set(pairs.map((p) => p.sectionId))];
  const res = await db.execute(sql`
    SELECT
      b.id AS "bookId",
      b.title AS "bookTitle",
      b.author AS "bookAuthor",
      s.id AS "sectionId",
      s.cfi,
      coalesce(ch.label, '') AS chapter,
      s.text
    FROM sections s
    JOIN books b ON b.id = s.book_id
    LEFT JOIN sections ch ON ch.book_id = s.book_id AND ch.kind = 'chapter' AND ch.chapter_index = s.chapter_index
    WHERE b.owner_id = ${ownerId}
      AND b.deleted_at IS NULL
      AND s.book_id IN (${sql.join(bookIds.map((id) => sql`${id}::uuid`), sql`, `)})
      AND s.id IN (${sql.join(sectionIds.map((id) => sql`${id}`), sql`, `)})
  `);
  const map = new Map<string, PassageRow>();
  for (const r of rowsOf(res)) {
    map.set(`${r.bookId}:${r.sectionId}`, r);
  }
  return map;
}

export function viewLibraryAsk(g: Generation, passages: LibraryPassage[]): LibraryAskView {
  const { paragraphs, cited } = parseCitations(
    g.output,
    passages.map((p) => p.n),
  );
  return {
    id: g.id,
    question: g.options.question ?? "",
    scope: g.options.scope ?? "all",
    paragraphs,
    passages: passages.map(({ text, ...p }) => ({ ...p, excerpt: cut(text, EXCERPT_CHARS) })),
    cited,
    provenance: g.provenance,
  };
}

export async function buildLibraryAskRequest(
  ownerId: string,
  question: string,
  scope: LibraryAskScope,
  passages: LibraryPassage[],
  collectionName?: string,
  profileBlock = "",
  cacheTag = "",
): Promise<GenerationRequest> {
  const file = await readPrompt("ask-library");
  const { system, user } = splitPrompt(file);
  const block = libraryPassagesBlock(passages);
  const sKey = scopeKey(scope);
  const fullSystem = profileBlock ? `${system}\n\n${profileBlock}` : system;
  return {
    ownerId,
    bookId: null,
    sectionId: null,
    kind: "ask-library",
    options: {
      question,
      scope: sKey,
      passages: passages.map((p) => `${p.bookId}:${p.sectionId}`).join(" "),
    },
    promptName: "ask-library",
    promptHash: sha256(cacheTag ? `${file}\n\n${cacheTag}` : file),
    input: `Scope: ${sKey}\nQuestion: ${question}\n\n${block}`,
    system: fullSystem,
    prompt: fill(user, { scope: scopeLabel(scope, collectionName), question, passages: block }),
    maxTokens: MAX_TOKENS,
    effort: "medium",
  };
}

/**
 * Ask a question across the reader's whole library (or filtered scope).
 * If no paragraphs match any term, nothing is sent to AI and $0 is spent.
 */
export async function askLibrary(
  db: Db,
  model: TextModel,
  ownerId: string,
  input: { question: unknown; scope?: unknown },
  opts: { caps?: Caps; now?: () => Date } = {},
): Promise<LibraryAskResult> {
  const question = cleanQuestion(input.question);
  const scope = parseLibraryScope(input.scope);
  const passages = await findLibraryPassages(db, ownerId, question, scope);
  if (!passages.length) return { found: false, terms: questionTerms(question) };
  const { promptBlock, cacheTag } = await readerProfilePromptContext(db, ownerId);
  const req = await buildLibraryAskRequest(ownerId, question, scope, passages, undefined, promptBlock, cacheTag);
  const out = await generate(db, model, req, opts);
  return { found: true, reused: out.reused, answer: viewLibraryAsk(out.generation, passages) };
}

/** Conservative maximum cost for a library-wide question before it is asked. */
export async function estimateLibraryAsk(model: TextModel): Promise<number> {
  const longest = Array.from({ length: MAX_LIBRARY_PASSAGES }, (_, i) => ({
    n: i + 1,
    bookTitle: "A book title",
    bookAuthor: "An Author",
    chapter: "A chapter",
    text: "x".repeat(MAX_LIBRARY_PASSAGE_CHARS),
  }));
  const file = await readPrompt("ask-library");
  const { system, user } = splitPrompt(file);
  const question = "x".repeat(MAX_QUESTION_CHARS);
  const block = libraryPassagesBlock(longest);
  const prompt = fill(user, { scope: "Entire library", question, passages: block });
  return estimateCost(model, { system, prompt, input: `Question: ${question}\n\n${block}`, maxTokens: MAX_TOKENS });
}

/** Past library-wide answers for this reader, newest first, with passages loaded in one batched query. */
export async function listLibraryAsks(db: Db, ownerId: string, limit = 30): Promise<LibraryAskView[]> {
  const rows = await db
    .select()
    .from(generations)
    .where(and(eq(generations.ownerId, ownerId), isNull(generations.bookId), eq(generations.kind, "ask-library")))
    .orderBy(desc(generations.createdAt), desc(generations.id))
    .limit(limit);
  if (!rows.length) return [];
  const gens = rows.map(toGeneration);
  const allPairs: { bookId: string; sectionId: string }[] = [];
  const seen = new Set<string>();
  for (const g of gens) {
    for (const token of (g.options.passages ?? "").split(" ").filter(Boolean)) {
      const sep = token.indexOf(":");
      if (sep <= 0) continue;
      const bookId = token.slice(0, sep);
      const sectionId = token.slice(sep + 1);
      if (!UUID_RE.test(bookId) || !sectionId) continue;
      const key = `${bookId}:${sectionId}`;
      if (!seen.has(key)) {
        seen.add(key);
        allPairs.push({ bookId, sectionId });
      }
    }
  }
  const byKey = await passagesByPairs(db, ownerId, allPairs);
  return gens.map((g) => {
    const tokens = (g.options.passages ?? "").split(" ").filter(Boolean);
    const passages: LibraryPassage[] = [];
    for (const token of tokens) {
      const row = byKey.get(token);
      if (!row) continue;
      passages.push({
        n: passages.length + 1,
        bookId: row.bookId,
        bookTitle: row.bookTitle,
        bookAuthor: row.bookAuthor,
        sectionId: row.sectionId,
        cfi: row.cfi,
        chapter: row.chapter,
        text: cut(row.text, MAX_LIBRARY_PASSAGE_CHARS),
      });
    }
    return viewLibraryAsk(g, passages);
  });
}

export { AskError };
