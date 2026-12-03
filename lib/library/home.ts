import { byline } from "@/lib/papers/model";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { annotations, books, type Book } from "@/lib/db/schema";
import { toAnnotation, type Annotation } from "./annotations";
import { availabilityOf, type Availability } from "./availability";
import { audiobookBookIds, narrationOn, savedTrackBookIds } from "./listenable";
import { physicalMapForOwner, type PhysicalBookSummary } from "./physical";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What Home shows (M14 step 3, decisions D3 and D7 in docs/m14-home-plan.md):
 * the books to continue, the newest note in each, and the titles with
 * nothing to read or listen to yet.
 */

/** Books opened before and not finished, with a book file, newest opened first. */
export async function continueBooks(db: Db, ownerId: string, limit = 2) {
  return db
    .select()
    .from(books)
    .where(
      and(
        eq(books.ownerId, ownerId),
        isNull(books.deletedAt),
        isNotNull(books.fileKey),
        isNotNull(books.lastOpenedAt),
        lt(books.progress, 1),
        isNull(books.editionOf),
      ),
    )
    .orderBy(desc(books.lastOpenedAt))
    .limit(limit);
}

/**
 * For each book, the reader's newest note, voice note or highlight, by when
 * it last changed (its latest version), skipping deleted ones and notes an
 * AI agent added (the card says "Your last note"; ground rule 5: AI output
 * is never shown as the reader's own). Books with none are left out of the
 * map.
 */
export async function latestNotes(db: Db, ownerId: string, bookIds: string[]): Promise<Map<string, Annotation>> {
  const out = new Map<string, Annotation>();
  const validIds = [...new Set(bookIds.filter((id) => UUID.test(id)))];
  if (!validIds.length) return out;
  const idValues = sql.join(
    validIds.map((id) => sql`(${id}::uuid)`),
    sql`, `,
  );
  const result = await db.execute(sql`
    WITH req(id) AS (VALUES ${idValues}),
    latest AS (
      SELECT DISTINCT ON (req.id, a.annotation_id)
        req.id AS root_book_id,
        a.annotation_id, a.book_id, a.kind, a.deleted, a.created_at
      FROM req
      JOIN books b ON (b.id = req.id OR b.edition_of = req.id) AND b.owner_id = ${ownerId} AND b.deleted_at IS NULL
      JOIN annotations a ON a.book_id = b.id AND a.owner_id = ${ownerId}
      ORDER BY req.id, a.annotation_id, a.version DESC
    ),
    firsts AS (
      SELECT DISTINCT ON (annotation_id) annotation_id, agent
      FROM annotations
      WHERE owner_id = ${ownerId}
        AND annotation_id IN (SELECT annotation_id FROM latest WHERE NOT deleted AND kind IN ('note', 'voice', 'highlight'))
      ORDER BY annotation_id, version ASC
    )
    SELECT DISTINCT ON (l.root_book_id)
      l.root_book_id AS "rootBookId",
      l.annotation_id AS "annotationId"
    FROM latest l
    JOIN firsts f ON f.annotation_id = l.annotation_id
    WHERE NOT l.deleted
      AND l.kind IN ('note', 'voice', 'highlight')
      AND f.agent IS NULL
    ORDER BY l.root_book_id, l.created_at DESC
  `);
  const winners = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { rootBookId: string; annotationId: string }[];
  if (!winners.length) return out;

  const rows = await db
    .select()
    .from(annotations)
    .where(and(eq(annotations.ownerId, ownerId), inArray(annotations.annotationId, [...new Set(winners.map((w) => w.annotationId))])))
    .orderBy(asc(annotations.annotationId), asc(annotations.version));
  const byId = new Map<string, (typeof rows)[number][]>();
  for (const r of rows) {
    let list = byId.get(r.annotationId);
    if (!list) {
      list = [];
      byId.set(r.annotationId, list);
    }
    list.push(r);
  }
  for (const { rootBookId, annotationId } of winners) {
    const versions = byId.get(annotationId);
    if (!versions?.length) continue;
    out.set(rootBookId, toAnnotation(versions[versions.length - 1], versions[0]));
  }
  return out;
}

/** Titles with nothing available yet: no book file and no finished uploaded audiobook (D3), by title. */
export async function notYetAvailable(db: Db, ownerId: string) {
  const rows = await db
    .select()
    .from(books)
    .where(and(eq(books.ownerId, ownerId), isNull(books.deletedAt), isNull(books.fileKey), isNull(books.editionOf)))
    .orderBy(asc(sql`lower(${books.title})`));
  const listenable = await audiobookBookIds(
    db,
    ownerId,
    rows.map((b) => b.id),
  );
  return rows.filter((b) => !listenable.has(b.id));
}

/** Books with any of the reader's marks in them (not bookmarks), for the folded corner on a cover. */
export async function bookIdsWithNotes(db: Db, ownerId: string): Promise<Set<string>> {
  const result = await db.execute(sql`
    SELECT DISTINCT coalesce(b.edition_of, latest.book_id) AS "bookId" FROM (
      SELECT DISTINCT ON (annotation_id) book_id, kind, deleted FROM annotations
      WHERE owner_id = ${ownerId} AND book_id IS NOT NULL
      ORDER BY annotation_id, version DESC
    ) latest
    JOIN books b ON b.id = latest.book_id
    WHERE NOT latest.deleted AND latest.kind <> 'bookmark'
  `);
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { bookId: string }[];
  return new Set(rows.map((r) => r.bookId));
}

/** One title as the library grid and the spine view draw it. */
export type LibraryItem = {
  id: string;
  title: string;
  author: string;
  coverUrl: string | null;
  progress: number;
  pageCount: number | null;
  /** The book file's size in bytes: a stand-in for length when there is no page count (EPUBs). */
  fileSize: number | null;
  available: Availability;
  /** The reader has notes or highlights in it (folded corner). */
  notes: boolean;
  /** It has a finished uploaded audiobook (headphones; narration alone does not count, D1). */
  audiobook: boolean;
  /** M41 R3: a research paper's card line ("Greco, Bravo and Parsons · 1995 · Pharmacol Rev"); null for a book. */
  paper?: string | null;
  /** Physical copy location & RFID metadata when tracked (Option A). */
  physical?: PhysicalBookSummary | null;
};

/** Adds availability and marks to books, with one query each for audiobooks and notes. */
export async function libraryItems(
  db: Db,
  ownerId: string,
  list: Book[],
  signCover: (key: string | null) => string | null = () => null,
  narration: boolean = narrationOn(),
): Promise<LibraryItem[]> {
  const bookIds = list.map((b) => b.id);
  const [audio, savedTracks, noted, physicalMap] = await Promise.all([
    audiobookBookIds(db, ownerId, bookIds),
    narration ? Promise.resolve(new Set<string>()) : savedTrackBookIds(db, ownerId, bookIds),
    bookIdsWithNotes(db, ownerId),
    physicalMapForOwner(db, ownerId),
  ]);
  return list.map((b) => ({
    id: b.id,
    title: b.title,
    author: b.author,
    // A title not available yet shows its cover too (M22: found in a catalogue), greyed by Cover.
    coverUrl: signCover(b.coverKey),
    progress: b.progress,
    pageCount: b.pageCount,
    fileSize: b.fileSize,
    available: availabilityOf(b, audio.has(b.id), narration || savedTracks.has(b.id)),
    notes: noted.has(b.id),
    audiobook: audio.has(b.id),
    paper: b.kind === "paper" ? byline(b) || b.author || "Research paper" : null,
    physical: physicalMap.get(b.id) ?? null,
  }));
}

