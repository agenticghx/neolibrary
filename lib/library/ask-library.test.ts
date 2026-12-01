import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeModel } from "@/lib/ai/fake";
import { resetSpendHoldsForTests } from "@/lib/ai/generate";
import { acceptInvite, createFirstAdmin, createInvite } from "@/lib/auth/service";
import type { Database } from "@/lib/db/client";
import { books, collectionBooks, collections } from "@/lib/db/schema";
import { testDatabase } from "@/lib/db/test-db";
import { MemoryStorage } from "@/lib/storage";
import { importBook } from "./import";
import {
  askLibrary,
  estimateLibraryAsk,
  findLibraryPassages,
  listLibraryAsks,
  MAX_PER_BOOK,
  parseLibraryScope,
} from "./ask-library";
import { eq } from "drizzle-orm";

describe("Ask your whole library (grounded cross-book RAG)", () => {
  let database: Database;
  let ownerId: string;
  let jekyll: string;
  let wells: string;
  const fixture = (name: string) => ({ name, bytes: new Uint8Array(readFileSync(new URL(`../../fixtures/books/${name}`, import.meta.url))) });

  beforeEach(async () => {
    database = await testDatabase();
    ownerId = (await createFirstAdmin(database.db, { email: "o@example.com", name: "O", password: "long enough pw" })).id;
    const storage = new MemoryStorage();
    jekyll = (await importBook(database.db, storage, ownerId, fixture("stevenson-jekyll-and-hyde.epub"))).bookId;
    wells = (await importBook(database.db, storage, ownerId, fixture("wells-the-time-machine.epub"))).bookId;
  });

  afterEach(async () => {
    resetSpendHoldsForTests();
    await database.raw.close();
  });

  it("retrieves diversity-capped passages across multiple books and supports scope filters", async () => {
    const passages = await findLibraryPassages(database.db, ownerId, "How do doctor Jekyll and the Time Traveller describe darkness?");
    expect(passages.length).toBeGreaterThan(0);
    const byBook = new Map<string, number>();
    for (const p of passages) byBook.set(p.bookId, (byBook.get(p.bookId) ?? 0) + 1);
    expect(byBook.size).toBe(2);
    for (const count of byBook.values()) {
      expect(count).toBeLessThanOrEqual(MAX_PER_BOOK);
    }

    // Scope: papers only (neither fixture is a paper yet -> 0 matches)
    expect(await findLibraryPassages(database.db, ownerId, "Jekyll", { kind: "papers" })).toEqual([]);
    // Mark wells as paper and re-check
    await database.db.update(books).set({ kind: "paper" }).where(eq(books.id, wells));
    const paperOnly = await findLibraryPassages(database.db, ownerId, "Eloi Morlocks", { kind: "papers" });
    expect(paperOnly.length).toBeGreaterThan(0);
    expect(paperOnly.every((p) => p.bookId === wells)).toBe(true);

    // Scope: single collection
    const [col] = await database.db.insert(collections).values({ ownerId, name: "Victorian" }).returning({ id: collections.id });
    await database.db.insert(collectionBooks).values({ collectionId: col.id, bookId: jekyll });
    const colHits = await findLibraryPassages(database.db, ownerId, "Jekyll Eloi", { kind: "collection", collectionId: col.id });
    expect(colHits.length).toBeGreaterThan(0);
    expect(colHits.every((p) => p.bookId === jekyll)).toBe(true);
  });

  it("answers across books with citations, re-serves identical questions free, and lists history newest-first", async () => {
    const model = new FakeModel();
    const t1 = new Date("2026-11-30T10:00:00Z");
    const t2 = new Date("2026-11-30T10:05:00Z");

    const first = await askLibrary(database.db, model, ownerId, { question: "What happens with Jekyll and the Eloi?" }, { now: () => t1 });
    if (!first.found) throw new Error("expected passages");
    expect(first.reused).toBe(false);
    expect(model.calls).toHaveLength(1);
    expect(first.answer.passages.length).toBeGreaterThan(0);

    // Asking the exact same question again is served from cache for $0
    const repeat = await askLibrary(database.db, model, ownerId, { question: "What happens with Jekyll and the Eloi?" }, { now: () => t1 });
    if (!repeat.found) throw new Error("expected cached answer");
    expect(repeat.reused).toBe(true);
    expect(model.calls).toHaveLength(1);

    // No-match question spends nothing
    const none = await askLibrary(database.db, model, ownerId, { question: "quantum superconductivity" });
    expect(none.found).toBe(false);
    expect(model.calls).toHaveLength(1);

    // Second distinct question -> history returns newest first
    await askLibrary(database.db, model, ownerId, { question: "Who are the Morlocks?" }, { now: () => t2 });
    const history = await listLibraryAsks(database.db, ownerId);
    expect(history).toHaveLength(2);
    expect(history[0].question).toBe("Who are the Morlocks?");
    expect(history[1].question).toBe("What happens with Jekyll and the Eloi?");
  });

  it("enforces owner isolation and produces a sane cost ceiling", async () => {
    const admin = { id: ownerId, email: "o@example.com", name: "O", role: "admin" as const };
    const { token } = await createInvite(database.db, admin);
    const other = await acceptInvite(database.db, token, { email: "r@example.com", name: "R", password: "long enough pw" });
    expect(await findLibraryPassages(database.db, other.id, "Jekyll Eloi")).toEqual([]);
    expect(parseLibraryScope({ kind: "collection", collectionId: "not-a-uuid" })).toEqual({ kind: "all" });

    const est = await estimateLibraryAsk(new FakeModel());
    expect(est).toBeGreaterThan(0.04);
    expect(est).toBeLessThan(0.08);
  });
});
