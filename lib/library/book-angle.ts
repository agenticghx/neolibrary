import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { appSettings, books } from "@/lib/db/schema";
import { isOwnBook } from "@/lib/library/own-book";

export const MAX_BOOK_ANGLE_CHARS = 240;

export class BookAngleNotFound extends Error {}

export type BookAngle = {
  text: string;
  paused: boolean;
};

export type PromptContext = {
  promptBlock: string;
  cacheTag: string;
};

const settingName = (ownerId: string, bookId: string) =>
  `book-angle:${ownerId.toLowerCase()}:${bookId.toLowerCase()}`;

export function cleanBookAngle(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_BOOK_ANGLE_CHARS);
}

async function assertOwnBookAngle(db: Db, ownerId: string, bookId: string) {
  const [book] = await db
    .select({ id: books.id })
    .from(books)
    .where(isOwnBook(bookId, ownerId));
  if (!book) throw new BookAngleNotFound("Book not found.");
}

/** Reads the reader's per-book reading angle (zero migrations: stored in app_settings). */
export async function getBookAngle(db: Db, ownerId: string, bookId: string): Promise<BookAngle> {
  const [row] = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.name, settingName(ownerId, bookId)));
  if (!row?.value) return { text: "", paused: false };
  return {
    text: cleanBookAngle(row.value.text ?? ""),
    paused: row.value.paused === "true",
  };
}

/** Updates (or clears/pauses) the per-book reading angle for one of the reader's own books. */
export async function updateBookAngle(
  db: Db,
  ownerId: string,
  bookId: string,
  patch: Partial<BookAngle>,
): Promise<BookAngle> {
  await assertOwnBookAngle(db, ownerId, bookId);
  const current = await getBookAngle(db, ownerId, bookId);
  const next: BookAngle = {
    text: typeof patch.text === "string" ? cleanBookAngle(patch.text) : current.text,
    paused: typeof patch.paused === "boolean" ? patch.paused : current.paused,
  };
  if (!next.text) next.paused = false;
  const stored: Record<string, string> = {
    text: next.text,
    paused: String(next.paused),
  };
  await db
    .insert(appSettings)
    .values({ name: settingName(ownerId, bookId), value: stored, updatedAt: new Date(), updatedBy: ownerId })
    .onConflictDoUpdate({
      target: appSettings.name,
      set: { value: stored, updatedAt: new Date(), updatedBy: ownerId },
    });
  return next;
}

/**
 * Returns a prompt block and cache tag for this book's reading angle.
 * Both are empty strings when unset or paused, leaving existing cache keys untouched.
 */
export async function bookAnglePromptContext(
  db: Db,
  ownerId: string,
  bookId: string,
): Promise<PromptContext> {
  const angle = await getBookAngle(db, ownerId, bookId);
  if (!angle.text || angle.paused) return { promptBlock: "", cacheTag: "" };
  return {
    promptBlock: [
      "Reader's reading angle for this specific book (tailor emphasis, framing, and examples to this goal while keeping factual claims strictly grounded in the provided passages):",
      `- ${angle.text}`,
    ].join("\n"),
    cacheTag: `book-angle:${angle.text}`,
  };
}

/** Combines multiple prompt contexts without changing the tag when only one is active. */
export function combinePromptContexts(...parts: PromptContext[]): PromptContext {
  const promptBlock = parts
    .map((p) => p.promptBlock)
    .filter(Boolean)
    .join("\n\n");
  const cacheTag = parts
    .map((p) => p.cacheTag)
    .filter(Boolean)
    .join("\n");
  return { promptBlock, cacheTag };
}
