import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "@/lib/db/client";
import { books, genealogyLinks, generations, sections, users, xrayEntries, xrayMentions } from "@/lib/db/schema";
import { testDatabase } from "@/lib/db/test-db";
import { studyBadgesFor } from "./study-badges";
import { findMentions, isGenericBareAlias } from "./xray";
import { libraryLinks } from "./xray-layers";

let testDb: Database;
const ownerId = "00000000-0000-4000-8000-000000000901";
const chipWarId = "00000000-0000-4000-8000-000000000911";
const payOffScanId = "00000000-0000-4000-8000-000000000912";
const payOffTextId = "00000000-0000-4000-8000-000000000913";

beforeAll(async () => {
  testDb = await testDatabase();
  await testDb.db.insert(users).values({
    id: ownerId,
    email: "study@example.com",
    passwordHash: "hash",
    name: "Study Reader",
    role: "admin",
  });
  await testDb.db.insert(books).values([
    { id: chipWarId, ownerId, title: "Chip War", author: "Chris Miller", fileType: "epub" },
    { id: payOffScanId, ownerId, title: "The Pay Off", author: "Author", fileType: "pdf" },
    { id: payOffTextId, ownerId, title: "The Pay Off", author: "Author", fileType: "epub", editionOf: payOffScanId },
  ]);
  await testDb.db.insert(sections).values([
    { bookId: payOffScanId, id: "s1", kind: "paragraph", position: 1, chapterIndex: 0, href: "p1", cfi: "epubcfi(/6/2)", text: "China grew fast." },
    { bookId: payOffTextId, id: "t1", kind: "paragraph", position: 1, chapterIndex: 0, href: "c1.xhtml", cfi: "epubcfi(/6/2!/4/2)", text: "China grew fast." },
  ]);
  await testDb.db.insert(xrayEntries).values([
    { bookId: chipWarId, id: "x-china", name: "China", kind: "place", aliases: ["China"] },
    { bookId: payOffScanId, id: "x-china", name: "China", kind: "place", aliases: ["China"] },
    { bookId: payOffTextId, id: "x-china", name: "China", kind: "place", aliases: ["China"] },
  ]);
  await testDb.db.insert(xrayMentions).values([
    { bookId: payOffScanId, entryId: "x-china", sectionId: "s1", chapterIndex: 0, position: 1, startAt: 0, endAt: 5 },
    { bookId: payOffTextId, entryId: "x-china", sectionId: "t1", chapterIndex: 0, position: 1, startAt: 0, endAt: 5 },
  ]);
  const [gen] = await testDb.db
    .insert(generations)
    .values({
      ownerId,
      bookId: chipWarId,
      sectionId: "ch1",
      kind: "prerequisites",
      cacheKey: "k1",
      provider: "fake",
      promptName: "prerequisites",
      promptHash: "h1",
      inputHash: "i1",
      model: "fake",
      output: "{}",
    })
    .returning({ id: generations.id });
  await testDb.db.insert(genealogyLinks).values({
    bookId: chipWarId,
    generationId: gen.id,
    ord: 0,
    fromName: "Robert Noyce",
    fromKind: "person",
    toName: "Intel",
    toKind: "organisation",
    relation: "founded",
    chapterIndex: 0,
    sectionId: "s1",
    position: 1,
    startAt: 0,
    endAt: 26,
    quote: "Robert Noyce founded Intel.",
  });
});

afterAll(async () => {
  await testDb.raw.close();
});

describe("Study Wave 1 fixes", () => {
  it("ignores bare lowercase generic aliases like 'crisis' in findMentions", () => {
    expect(isGenericBareAlias("crisis", "2008-2009 financial crisis")).toBe(true);
    expect(isGenericBareAlias("financial crisis", "2008-2009 financial crisis")).toBe(false);
    expect(isGenericBareAlias("TSMC", "Taiwan Semiconductor Manufacturing Company")).toBe(false);

    const mentions = findMentions(
      [{ id: "x-fin", name: "2008-2009 financial crisis", kind: "term", aliases: ["2008-2009 financial crisis", "financial crisis", "crisis"] }],
      [
        { id: "p1", chapterIndex: 0, position: 1, text: "A new Taiwan Strait crisis would be far more dangerous." },
        { id: "p2", chapterIndex: 0, position: 2, text: "After the 2008-2009 financial crisis, chipmakers adapted." },
      ],
    );
    expect(mentions).toHaveLength(1);
    expect(mentions[0].sectionId).toBe("p2");
  });

  it("deduplicates scan and text edition pairs in X-Ray From your library links", async () => {
    const links = await libraryLinks(testDb.db, ownerId, chipWarId, { id: "x-china", name: "China", kind: "place", aliases: ["China"] });
    expect(links).toHaveLength(1);
    expect(links[0].bookId).toBe(payOffTextId);
  });

  it("computes quiet cached badges for Study tabs in one query", async () => {
    const badges = await studyBadgesFor(testDb.db, ownerId, chipWarId);
    expect(badges).toEqual({ know: "Saved", xray: "1", genealogy: "1" });
  });
});
