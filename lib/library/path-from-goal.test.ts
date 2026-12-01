import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeModel } from "@/lib/ai/fake";
import { createFirstAdmin } from "@/lib/auth/service";
import type { Database } from "@/lib/db/client";
import { readingSessions } from "@/lib/db/schema";
import { testDatabase } from "@/lib/db/test-db";
import { MemoryStorage } from "@/lib/storage";
import { importBook } from "./import";
import { draftPathFromGoal, estimatePathFromGoal, GoalPathError, readerPaceSummary, saveDraftedPath } from "./path-from-goal";
import { getPathView } from "./paths";

let database: Database;
let ownerId: string;
let bookId: string;

beforeEach(async () => {
  database = await testDatabase();
  ownerId = (await createFirstAdmin(database.db, { email: "goal@example.com", name: "Samuel", password: "long enough pw" })).id;
  const imported = await importBook(database.db, new MemoryStorage(), ownerId, {
    name: "stevenson-jekyll-and-hyde.epub",
    bytes: readFileSync("fixtures/books/stevenson-jekyll-and-hyde.epub"),
  });
  bookId = imported.bookId;
});

afterEach(() => database.raw.close());

describe("Path from a goal", () => {
  it("falls back to 238 WPM before sessions exist and uses measured WPM once enough reading is recorded", async () => {
    expect(await readerPaceSummary(database.db, ownerId)).toEqual({ wpm: 238, measured: false });

    await database.db.insert(readingSessions).values({
      id: crypto.randomUUID(),
      ownerId,
      bookId,
      startedAt: new Date("2026-11-30T10:00:00Z"),
      endedAt: new Date("2026-11-30T10:10:00Z"),
      activeSeconds: 600,
      words: 2000,
      pages: 7,
    });
    expect(await readerPaceSummary(database.db, ownerId)).toEqual({ wpm: 200, measured: true });
  });

  it("drafts a paced Path from the shelf, re-serves identical goals free, and saves into real Paths", async () => {
    const model = new FakeModel();
    const first = await draftPathFromGoal(database.db, model, ownerId, {
      goal: "Understand Victorian duality and scientific ambition",
      weeks: 3,
      minutesPerDay: 25,
    });
    expect(first.reused).toBe(false);
    expect(first.weeks).toBe(3);
    expect(first.minutesPerDay).toBe(25);
    expect(first.sections).toHaveLength(1);
    expect(first.sections[0].items[0]).toMatchObject({ bookId, onShelf: true });

    const second = await draftPathFromGoal(database.db, model, ownerId, {
      goal: "Understand Victorian duality and scientific ambition",
      weeks: 3,
      minutesPerDay: 25,
    });
    expect(second.reused).toBe(true);
    expect(model.calls).toHaveLength(1);

    const saved = await saveDraftedPath(database.db, ownerId, {
      title: first.title,
      description: first.description,
      sections: [
        ...first.sections,
        {
          title: "Part 2: Companion",
          items: [{ bookId: null, title: "The Picture of Dorian Gray", author: "Oscar Wilde", note: "Optional companion." }],
        },
      ],
    });
    const view = await getPathView(database.db, ownerId, saved.slug);
    expect(view).not.toBeNull();
    expect(view!.pillars).toHaveLength(2);
    expect(view!.pillars[0].slots[0].book.id).toBe(bookId);
    expect(view!.pillars[1].slots[0].book.title).toBe("The Picture of Dorian Gray");
  });

  it("rejects empty/short goals and produces a positive cost estimate", async () => {
    const model = new FakeModel();
    await expect(draftPathFromGoal(database.db, model, ownerId, { goal: "hi" })).rejects.toThrow(GoalPathError);
    const est = await estimatePathFromGoal(database.db, model, ownerId);
    expect(est).toBeGreaterThanOrEqual(0);
  });
});
