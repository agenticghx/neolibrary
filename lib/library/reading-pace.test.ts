import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { books, readingSessions, sections, users } from "@/lib/db/schema";
import { bookPaceDataFor } from "./reading-pace";
import { DEFAULT_PRIOR_WPM } from "@/lib/reader/reading-speed";
import type { Database } from "@/lib/db/client";
import { testDatabase } from "@/lib/db/test-db";

let testDb: Database;
const ownerId = "00000000-0000-4000-8000-000000000101";
const bookId = "00000000-0000-4000-8000-000000000201";
const otherPaperId = "00000000-0000-4000-8000-000000000202";

beforeAll(async () => {
  testDb = await testDatabase();
  await testDb.db.insert(users).values({
    id: ownerId,
    email: "pace@example.com",
    passwordHash: "hash",
    name: "Pace Reader",
    role: "admin",
  });
  await testDb.db.insert(books).values([
    { id: bookId, ownerId, title: "Reading the SINEs", author: "Author", kind: "paper", fileType: "epub" },
    { id: otherPaperId, ownerId, title: "Other Paper", author: "Author", kind: "paper", fileType: "epub" },
  ]);
  await testDb.db.insert(sections).values([
    { bookId, id: "ch-0", kind: "chapter", position: 0, chapterIndex: 0, href: "intro.xhtml", cfi: "epubcfi(/6/2!/4)", label: "Introduction", text: "" },
    {
      bookId,
      id: "p-0",
      kind: "paragraph",
      parentId: "ch-0",
      position: 1,
      chapterIndex: 0,
      href: "intro.xhtml",
      cfi: "epubcfi(/6/2!/4/2)",
      label: "",
      text: "The short story began on a warm day in the garden. It was quiet and clear.",
      form: "prose",
    },
    { bookId, id: "ch-1", kind: "chapter", position: 2, chapterIndex: 1, href: "methods.xhtml", cfi: "epubcfi(/6/4!/4)", label: "Methods", text: "" },
    {
      bookId,
      id: "p-1",
      kind: "paragraph",
      parentId: "ch-1",
      position: 3,
      chapterIndex: 1,
      href: "methods.xhtml",
      cfi: "epubcfi(/6/4!/4/2)",
      label: "",
      text: "Retrotransposition quantification utilizes maximum-likelihood phylogenetic reconstruction across orthologous genomic insertions.",
      form: "prose",
    },
    {
      bookId,
      id: "eq-1",
      kind: "paragraph",
      parentId: "ch-1",
      position: 4,
      chapterIndex: 1,
      href: "methods.xhtml",
      cfi: "epubcfi(/6/4!/4/4)",
      label: "",
      text: "L(theta) = sum_i log P(x_i | theta)",
      form: "equation",
    },
  ]);
});

afterAll(async () => {
  await testDb.raw.close();
});

describe("bookPaceDataFor", () => {
  it("computes per-chapter word counts, complexity multipliers, and default prior", async () => {
    const data = await bookPaceDataFor(testDb.db, ownerId, bookId, "paper");
    expect(data.prior).toEqual({ wpm: DEFAULT_PRIOR_WPM, source: "default" });
    expect(data.chapters).toHaveLength(2);
    expect(data.chapters[0].href).toBe("intro.xhtml");
    expect(data.chapters[1].href).toBe("methods.xhtml");
    expect(data.chapters[1].complexity).toBeGreaterThan(data.chapters[0].complexity);
    expect(data.chapters[0].startFraction).toBe(0);
    expect(data.chapters[1].endFraction).toBeCloseTo(1, 5);
  });

  it("uses hierarchical Bayesian prior: same-kind history -> this-book history", async () => {
    const now = new Date();
    // Add 3 minutes of reading on another paper at 190 WPM
    await testDb.db.insert(readingSessions).values({
      id: "00000000-0000-4000-8000-000000000301",
      ownerId,
      bookId: otherPaperId,
      startedAt: now,
      endedAt: now,
      activeSeconds: 180,
      words: 570,
      pages: 2,
      chapters: [],
    });

    const withUserPrior = await bookPaceDataFor(testDb.db, ownerId, bookId, "paper");
    expect(withUserPrior.prior).toEqual({ wpm: 190, source: "user" });

    // Now add 3 minutes of reading on THIS exact book at 215 WPM -> overrides user prior
    await testDb.db.insert(readingSessions).values({
      id: "00000000-0000-4000-8000-000000000302",
      ownerId,
      bookId,
      startedAt: now,
      endedAt: now,
      activeSeconds: 180,
      words: 645,
      pages: 2,
      chapters: [],
    });

    const withBookPrior = await bookPaceDataFor(testDb.db, ownerId, bookId, "paper");
    expect(withBookPrior.prior).toEqual({ wpm: 215, source: "book" });
  });
});
