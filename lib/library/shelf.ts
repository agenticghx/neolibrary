import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { books, collectionBooks, collections, readalongImports } from "@/lib/db/schema";
import { isOwnBook } from "@/lib/library/own-book";

/** The library's books with a file: sorted, searched, filtered (M14 D5) and by collection. */
export const SORTS = {
  recent: { label: "Recently added", order: [desc(books.updatedAt)] },
  title: { label: "Title", order: [asc(sql`lower(${books.title})`)] },
  author: { label: "Author", order: [asc(sql`lower(${books.author})`), asc(sql`lower(${books.title})`)] },
  progress: { label: "Progress", order: [desc(books.progress), desc(books.lastOpenedAt)] },
} as const;
export type Sort = keyof typeof SORTS;

export function parseSort(value: unknown): Sort {
  return typeof value === "string" && Object.hasOwn(SORTS, value) ? (value as Sort) : "recent";
}

/**
 * The library's filters (M14 D5, Samuel 2026-10-05), as the sidebar names them.
 * Books is every title, in whatever forms it came (ebook, PDF, audiobook): a
 * title you read and listen to is one thing, not two (Samuel 2026-10-29), so
 * there are no separate Audiobooks and PDFs filters any more. Inside Books,
 * Has audio (`audio`) keeps the titles with an uploaded audiobook, never
 * narration alone (D1). Want to Read is automatic: everything not started
 * (never opened, no progress); its titles not available yet are listed beside
 * it by the page.
 */
export const SHOWS = {
  all: "Books",
  want: "Want to Read",
  finished: "Finished",
  /** M41 R3: titles marked as research papers (by DOI or PubMed ID); they are in Books too. */
  papers: "Papers",
} as const;
export type Show = keyof typeof SHOWS;

/** Reading-status filter available inside both Books and Papers. */
export const STATUSES = {
  all: "All",
  want: "Want to Read",
  finished: "Finished",
} as const;
export type ReadingStatus = keyof typeof STATUSES;

export function parseStatus(value: unknown): ReadingStatus {
  return typeof value === "string" && Object.hasOwn(STATUSES, value) ? (value as ReadingStatus) : "all";
}

/** The old format filters' addresses, kept so a bookmark still opens Books (and Audiobooks its Has audio). */
export const OLD_SHOWS: Record<string, { audio: boolean }> = { books: { audio: false }, pdfs: { audio: false }, audiobooks: { audio: true } };

export function parseShow(value: unknown): Show {
  return typeof value === "string" && Object.hasOwn(SHOWS, value) ? (value as Show) : "all";
}

export async function listShelf(
  db: Db,
  ownerId: string,
  opts: { sort?: Sort; q?: string; collectionId?: string | null; show?: Show; status?: ReadingStatus; audio?: boolean } = {},
) {
  const q = opts.q?.trim().slice(0, 100);
  const filters = [eq(books.ownerId, ownerId), isNull(books.deletedAt), isNotNull(books.fileKey), isNull(books.editionOf)];
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    filters.push(or(ilike(books.title, like), ilike(books.author, like))!);
  }
  if (opts.collectionId) {
    const ids = db
      .select({ id: collectionBooks.bookId })
      .from(collectionBooks)
      .innerJoin(collections, eq(collections.id, collectionBooks.collectionId))
      .where(and(eq(collections.id, opts.collectionId), eq(collections.ownerId, ownerId)));
    filters.push(inArray(books.id, ids));
  }
  const show = opts.show ?? "all";
  const status: ReadingStatus = show === "want" || show === "finished" ? show : (opts.status ?? "all");
  if (show === "papers") filters.push(eq(books.kind, "paper"));
  if (status === "want") filters.push(eq(books.progress, 0), isNull(books.lastOpenedAt));
  else if (status === "finished") filters.push(gte(books.progress, 1));
  if (opts.audio) {
    const ready = db
      .select({ id: readalongImports.bookId })
      .from(readalongImports)
      .where(and(eq(readalongImports.ownerId, ownerId), eq(readalongImports.status, "ready")));
    filters.push(inArray(books.id, ready));
  }
  return db
    .select()
    .from(books)
    .where(and(...filters))
    .orderBy(...SORTS[opts.sort ?? "recent"].order);
}

/** Lightweight count of books with a file on the reader's shelf (avoids loading all book rows). */
export async function countShelfBooks(db: Db, ownerId: string): Promise<number> {
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(books)
    .where(and(eq(books.ownerId, ownerId), isNull(books.deletedAt), isNotNull(books.fileKey), isNull(books.editionOf)));
  return n;
}

export class CollectionError extends Error {}

export async function listCollections(db: Db, ownerId: string) {
  const rows = await db
    .select({ id: collections.id, name: collections.name, count: sql<number>`count(${books.id})::int` })
    .from(collections)
    .leftJoin(collectionBooks, eq(collectionBooks.collectionId, collections.id))
    // Only books on the shelf with a file count (removed books, M19, and fileless placeholders stay out until ready).
    .leftJoin(books, and(eq(books.id, collectionBooks.bookId), isNull(books.deletedAt), isNotNull(books.fileKey)))
    .where(eq(collections.ownerId, ownerId))
    .groupBy(collections.id)
    .orderBy(asc(sql`lower(${collections.name})`));
  return rows;
}

export async function createCollection(db: Db, ownerId: string, name: string) {
  const clean = name.trim().replace(/\s+/g, " ").slice(0, 60);
  if (!clean) throw new CollectionError("Give the collection a name.");
  const [row] = await db.insert(collections).values({ ownerId, name: clean }).onConflictDoNothing().returning();
  if (!row) throw new CollectionError("You already have a collection with that name.");
  return row;
}

export async function deleteCollection(db: Db, ownerId: string, id: string) {
  await db.delete(collections).where(and(eq(collections.id, id), eq(collections.ownerId, ownerId)));
}

/** Puts a book in (or takes it out of) a collection; both must belong to the user. */
export async function setInCollection(db: Db, ownerId: string, collectionId: string, bookId: string, inside: boolean) {
  const [[c], [b]] = await Promise.all([
    db
      .select({ id: collections.id })
      .from(collections)
      .where(and(eq(collections.id, collectionId), eq(collections.ownerId, ownerId))),
    db
      .select({ id: books.id })
      .from(books)
      .where(isOwnBook(bookId, ownerId)),
  ]);
  if (!c || !b) throw new CollectionError("Not found.");
  if (inside) await db.insert(collectionBooks).values({ collectionId, bookId }).onConflictDoNothing();
  else
    await db
      .delete(collectionBooks)
      .where(and(eq(collectionBooks.collectionId, collectionId), eq(collectionBooks.bookId, bookId)));
}

export async function collectionsForBook(db: Db, ownerId: string, bookId: string) {
  const [all, rows] = await Promise.all([
    listCollections(db, ownerId),
    db
      .select({ id: collectionBooks.collectionId })
      .from(collectionBooks)
      .where(eq(collectionBooks.bookId, bookId)),
  ]);
  const inside = new Set(rows.map((r) => r.id));
  return all.map((c) => ({ ...c, inside: inside.has(c.id) }));
}
