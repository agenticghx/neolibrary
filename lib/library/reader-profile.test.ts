import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFirstAdmin } from "@/lib/auth/service";
import type { Database } from "@/lib/db/client";
import { books } from "@/lib/db/schema";
import { testDatabase } from "@/lib/db/test-db";
import { MemoryStorage } from "@/lib/storage";
import { createAnnotation } from "./annotations";
import { importBook } from "./import";
import { buildReaderProfile, getReaderProfileSettings, readerProfilePromptBlock, updateReaderProfileSettings } from "./reader-profile";
import { rateCard } from "./review";
import { getSections } from "./sections-store";

let database: Database;
let ownerId: string;
let bookId: string;
let firstCfi: string;

beforeEach(async () => {
  database = await testDatabase();
  ownerId = (await createFirstAdmin(database.db, { email: "profile@example.com", name: "Samuel", password: "long enough pw" })).id;
  const storage = new MemoryStorage();
  const imported = await importBook(database.db, storage, ownerId, {
    name: "stevenson-jekyll-and-hyde.epub",
    bytes: readFileSync("fixtures/books/stevenson-jekyll-and-hyde.epub"),
  });
  bookId = imported.bookId;
  const paras = (await getSections(database.db, ownerId, bookId)).filter((s) => s.kind === "paragraph" && s.text.length > 40);
  firstCfi = paras[2].cfi;
});

afterEach(() => database.raw.close());

describe("Reader Profile (Study memory)", () => {
  it("returns default settings and an empty promptBlock when the reader has no background, progress, notes, or review lapses", async () => {
    const settings = await getReaderProfileSettings(database.db, ownerId);
    expect(settings).toEqual({
      enabled: true,
      background: "",
      includeBooks: true,
      includeNotes: true,
      includeReviewGaps: true,
    });
    const profile = await buildReaderProfile(database.db, ownerId);
    expect(profile.counts).toEqual({ books: 0, notes: 0, reviewGaps: 0 });
    expect(profile.promptBlock).toBe("");
  });

  it("aggregates background, books in progress, recent notes, and missed review cards into a grounded promptBlock", async () => {
    await updateReaderProfileSettings(database.db, ownerId, {
      background: "Scientist <biologist> studying semiconductors\nand energy.",
    });
    await database.db.update(books).set({ progress: 0.62, lastOpenedAt: new Date("2026-11-30T10:00:00Z") }).where(eq(books.id, bookId));
    const h = await createAnnotation(database.db, ownerId, {
      bookId,
      kind: "highlight",
      cfi: firstCfi,
      quote: { exact: "Mr. Utterson the lawyer was a man of a rugged countenance" },
      color: "sage",
      body: "Utterson represents Victorian restraint and duality.",
    });
    await rateCard(database.db, ownerId, h.id, "again", new Date("2026-11-30T12:00:00Z"));

    const profile = await buildReaderProfile(database.db, ownerId);
    expect(profile.settings.background).toBe("Scientist biologist studying semiconductors and energy.");
    expect(profile.counts).toEqual({ books: 1, notes: 1, reviewGaps: 1 });
    expect(profile.promptBlock).toContain("Background: Scientist biologist studying semiconductors and energy.");
    expect(profile.promptBlock).toContain("(62%)");
    expect(profile.promptBlock).toContain("Utterson represents Victorian restraint and duality.");
    expect(profile.promptBlock).toContain("Concepts missed in Daily review:");
  });

  it("respects the enabled toggle and individual signal switches", async () => {
    await updateReaderProfileSettings(database.db, ownerId, { background: "Computational biologist" });
    await database.db.update(books).set({ progress: 0.4 }).where(eq(books.id, bookId));
    expect(await readerProfilePromptBlock(database.db, ownerId)).toContain("Books read or in progress:");

    await updateReaderProfileSettings(database.db, ownerId, { includeBooks: false });
    const noBooks = await readerProfilePromptBlock(database.db, ownerId);
    expect(noBooks).toContain("Background: Computational biologist");
    expect(noBooks).not.toContain("Books read or in progress:");

    await updateReaderProfileSettings(database.db, ownerId, { enabled: false });
    expect(await readerProfilePromptBlock(database.db, ownerId)).toBe("");
  });
});
