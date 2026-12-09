import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeModel } from "@/lib/ai/fake";
import { resetSpendHoldsForTests } from "@/lib/ai/generate";
import { acceptInvite, createFirstAdmin, createInvite } from "@/lib/auth/service";
import type { Database } from "@/lib/db/client";
import { testDatabase } from "@/lib/db/test-db";
import { MemoryStorage } from "@/lib/storage";
import { askBook, AskNotFound } from "./ask";
import {
  BookAngleNotFound,
  bookAnglePromptContext,
  combinePromptContexts,
  getBookAngle,
  MAX_BOOK_ANGLE_CHARS,
  updateBookAngle,
} from "./book-angle";
import {
  cleanQuote,
  CounterpointError,
  counterpointPassage,
  estimateCounterpoint,
  listCounterpoints,
  parseCounterpointOutput,
} from "./counterpoint";
import { importBook } from "./import";
import { studyBadgesFor } from "./study-badges";

const EPUB = new Uint8Array(readFileSync(new URL("../../fixtures/books/stevenson-jekyll-and-hyde.epub", import.meta.url)));

describe("counterpoint pure helpers", () => {
  it("cleans and validates quotes", () => {
    expect(cleanQuote("  A bold <claim> about   markets.  ")).toBe("A bold claim about markets.");
    expect(() => cleanQuote("short")).toThrow(CounterpointError);
    expect(() => cleanQuote(null)).toThrow(CounterpointError);
  });

  it("parses JSON output and falls back cleanly on plain text", () => {
    const parsed = parseCounterpointOutput(
      JSON.stringify({
        pushback: "An opposing view [1].",
        assumptions: ["Premise A", "Premise B"],
        angleNote: "For your lens, check B.",
      }),
    );
    expect(parsed).toEqual({
      pushback: "An opposing view [1].",
      assumptions: ["Premise A", "Premise B"],
      angleNote: "For your lens, check B.",
    });
    expect(parseCounterpointOutput("Plain fallback text.")).toEqual({
      pushback: "Plain fallback text.",
      assumptions: [],
      angleNote: "",
    });
  });

  it("combines prompt contexts without altering single active tags", () => {
    expect(combinePromptContexts({ promptBlock: "A", cacheTag: "t1" }, { promptBlock: "", cacheTag: "" })).toEqual({
      promptBlock: "A",
      cacheTag: "t1",
    });
    expect(combinePromptContexts({ promptBlock: "A", cacheTag: "t1" }, { promptBlock: "B", cacheTag: "t2" })).toEqual({
      promptBlock: "A\n\nB",
      cacheTag: "t1\nt2",
    });
  });
});

describe("book reading angle & counterpoint (PGlite)", () => {
  let database: Database;
  let ownerId: string;
  let otherId: string;
  let bookId: string;

  beforeEach(async () => {
    resetSpendHoldsForTests();
    database = await testDatabase();
    const admin = await createFirstAdmin(database.db, {
      email: "owner@example.com",
      name: "Owner",
      password: "a long passphrase here",
    });
    ownerId = admin.id;
    const inv = await createInvite(database.db, admin, "other@example.com");
    const other = await acceptInvite(database.db, inv.token, {
      email: "other@example.com",
      name: "Other",
      password: "another long passphrase",
    });
    otherId = other.id;
    const imp = await importBook(database.db, new MemoryStorage(), ownerId, {
      name: "stevenson-jekyll-and-hyde.epub",
      bytes: EPUB,
    });
    bookId = imp.bookId;
  });

  afterEach(async () => {
    await database.raw.close();
  });

  it("saves, pauses, clears, and scopes per-book reading angles", async () => {
    expect(await getBookAngle(database.db, ownerId, bookId)).toEqual({ text: "", paused: false });
    expect(await bookAnglePromptContext(database.db, ownerId, bookId)).toEqual({ promptBlock: "", cacheTag: "" });

    const saved = await updateBookAngle(database.db, ownerId, bookId, {
      text: "  Focus on <supply> bottlenecks & mechanisms.  ",
    });
    expect(saved).toEqual({ text: "Focus on supply bottlenecks & mechanisms.", paused: false });

    const ctx = await bookAnglePromptContext(database.db, ownerId, bookId);
    expect(ctx.promptBlock).toContain("Focus on supply bottlenecks & mechanisms.");
    expect(ctx.cacheTag).toBe("book-angle:Focus on supply bottlenecks & mechanisms.");

    const paused = await updateBookAngle(database.db, ownerId, bookId, { paused: true });
    expect(paused.paused).toBe(true);
    expect(await bookAnglePromptContext(database.db, ownerId, bookId)).toEqual({ promptBlock: "", cacheTag: "" });

    const capped = await updateBookAngle(database.db, ownerId, bookId, { text: "x".repeat(400), paused: false });
    expect(capped.text).toHaveLength(MAX_BOOK_ANGLE_CHARS);

    const cleared = await updateBookAngle(database.db, ownerId, bookId, { text: "" });
    expect(cleared).toEqual({ text: "", paused: false });

    await expect(updateBookAngle(database.db, otherId, bookId, { text: "Nope" })).rejects.toThrow(BookAngleNotFound);
  });

  it("generates, caches, lists, and applies per-book reading angle to Counterpoint and Ask", async () => {
    const model = new FakeModel();
    const quote = "Mr. Utterson the lawyer was a man of a rugged countenance that was never lighted by a smile.";
    const est = await estimateCounterpoint(database.db, model, bookId);
    expect(est).toBeGreaterThanOrEqual(0);

    const first = await counterpointPassage(database.db, model, ownerId, {
      bookId,
      quote,
      cfi: "epubcfi(/6/4!/4/2)",
      chapter: "Story of the Door",
    });
    expect(first.reused).toBe(false);
    expect(first.item.assumptions.length).toBeGreaterThanOrEqual(2);
    expect(first.item.angleNote).toBe("");
    expect(model.calls).toHaveLength(1);

    // Same quote again re-serves free from cache.
    const second = await counterpointPassage(database.db, model, ownerId, {
      bookId,
      quote,
      cfi: "epubcfi(/6/4!/4/2)",
      chapter: "Story of the Door",
    });
    expect(second.reused).toBe(true);
    expect(second.item.id).toBe(first.item.id);
    expect(model.calls).toHaveLength(1);

    // Setting a per-book reading angle updates the prompt, populates angleNote, and creates a fresh entry.
    await updateBookAngle(database.db, ownerId, bookId, {
      text: "Read critically for causal claims.",
    });
    const third = await counterpointPassage(database.db, model, ownerId, {
      bookId,
      quote,
      cfi: "epubcfi(/6/4!/4/2)",
      chapter: "Story of the Door",
    });
    expect(third.reused).toBe(false);
    expect(third.item.angleNote).toContain("Read critically for causal claims.");
    expect(model.calls).toHaveLength(2);
    expect(model.calls[1].system).toContain("Read critically for causal claims.");

    // Ask this book also receives the active per-book reading angle.
    const askRes = await askBook(database.db, model, ownerId, {
      bookId,
      question: "What does the book say about Utterson?",
    });
    expect(askRes.found).toBe(true);
    expect(model.calls[2].system).toContain("Read critically for causal claims.");

    // Saved counterpoints list newest first and count in Study badges.
    const history = await listCounterpoints(database.db, ownerId, bookId);
    expect(history).toHaveLength(2);
    expect(history[0].id).toBe(third.item.id);

    const badges = await studyBadgesFor(database.db, ownerId, bookId);
    expect(badges.ask).toBe("3");

    // Ownership check enforced.
    await expect(
      counterpointPassage(database.db, model, otherId, { bookId, quote }),
    ).rejects.toThrow(AskNotFound);
  });
});
