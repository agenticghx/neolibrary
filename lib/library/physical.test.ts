import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFirstAdmin } from "@/lib/auth/service";
import type { Database } from "@/lib/db/client";
import { books } from "@/lib/db/schema";
import { testDatabase } from "@/lib/db/test-db";
import {
  ingestRfidEvent,
  listPhysicalCopies,
  normalizeEpc,
  PhysicalError,
  physicalMapForOwner,
  removePhysicalCopy,
  upsertPhysicalCopy,
} from "./physical";

let database: Database;
let ownerId: string;
let bookA: string;
let bookB: string;

beforeEach(async () => {
  database = await testDatabase();
  ownerId = (await createFirstAdmin(database.db, { email: "rfid@example.com", name: "Samuel", password: "long enough pw" })).id;
  const [a] = await database.db.insert(books).values({ ownerId, title: "Chip War", author: "Chris Miller" }).returning({ id: books.id });
  const [b] = await database.db.insert(books).values({ ownerId, title: "The Grid", author: "Gretchen Bakke" }).returning({ id: books.id });
  bookA = a.id;
  bookB = b.id;
});

afterEach(() => database.raw.close());

describe("Physical books & UHF RFID engine", () => {
  it("normalizes EPC strings into uppercase 4-char hyphen groups and rejects malformed tags", () => {
    expect(normalizeEpc("e2801191a5030041")).toBe("E280-1191-A503-0041");
    expect(normalizeEpc(" E280-1191 a503 0041 ")).toBe("E280-1191-A503-0041");
    expect(normalizeEpc("")).toBeNull();
    expect(() => normalizeEpc("abc")).toThrow(PhysicalError);
    expect(() => normalizeEpc("E280119")).toThrow(PhysicalError);
  });

  it("links an existing book, creates a paper-only book, enforces EPC uniqueness, and supports removal", async () => {
    const c1 = await upsertPhysicalCopy(database.db, ownerId, {
      bookId: bookA,
      zone: "home",
      location: "Home · Study shelf 2",
      spot: "1st from left",
      epc: "e2801191a5030041",
      spineColor: "navy",
    });
    expect(c1.epc).toBe("E280-1191-A503-0041");
    expect(c1.shelfId).toBe("home:home-study-shelf-2");

    // Duplicate EPC is refused unless forceReassign is set.
    await expect(
      upsertPhysicalCopy(database.db, ownerId, {
        bookId: bookB,
        zone: "home",
        epc: "E280-1191-A503-0041",
      }),
    ).rejects.toThrow(PhysicalError);

    // Paper-only book creation.
    const c2 = await upsertPhysicalCopy(database.db, ownerId, {
      createBook: { title: "Gödel, Escher, Bach", author: "Douglas Hofstadter" },
      zone: "home",
      location: "Home · Study shelf 2",
      spineColor: "plum",
    });
    expect(c2.bookId).toBeTruthy();

    const listed = await listPhysicalCopies(database.db, ownerId);
    expect(listed.copies).toHaveLength(2);
    expect(listed.copies.find((x) => x.bookId === c2.bookId)?.title).toBe("Gödel, Escher, Bach");

    const map = await physicalMapForOwner(database.db, ownerId);
    expect(map.get(bookA)?.location).toBe("Home · Study shelf 2");

    expect(await removePhysicalCopy(database.db, ownerId, bookA)).toBe(true);
    expect((await listPhysicalCopies(database.db, ownerId)).copies).toHaveLength(1);
  });

  it("captures unpaired RFID scans for 3-second pairing and deduplicates rapid heartbeats", async () => {
    const t0 = new Date("2026-12-02T08:00:00Z");
    const r1 = await ingestRfidEvent(
      database.db,
      ownerId,
      {
        kind: "seen",
        stationId: "bench-pad",
        stationName: "M7E Hecto USB-C pad",
        zone: "home",
        location: "Home · Study desk",
        tags: [{ epc: "e2801191a5030099", rssi: -44 }],
      },
      t0,
    );
    expect(r1.unpaired).toEqual(["E280-1191-A503-0099"]);

    const beforePair = await listPhysicalCopies(database.db, ownerId);
    expect(beforePair.stations[0]?.id).toBe("bench-pad");
    expect(beforePair.lastUnpairedScan).toBeNull(); // now is real clock > 5 min from t0 if not close; test with fresh date below

    const now = new Date();
    await ingestRfidEvent(
      database.db,
      ownerId,
      {
        kind: "seen",
        stationId: "bench-pad",
        stationName: "M7E Hecto USB-C pad",
        zone: "home",
        location: "Home · Study desk",
        tags: [{ epc: "e2801191a5030099", rssi: -42 }],
      },
      now,
    );
    const live = await listPhysicalCopies(database.db, ownerId);
    expect(live.lastUnpairedScan?.epc).toBe("E280-1191-A503-0099");

    // Pairing clears lastUnpairedScan.
    await upsertPhysicalCopy(database.db, ownerId, { bookId: bookA, epc: "E280-1191-A503-0099", zone: "home" }, now);
    const afterPair = await listPhysicalCopies(database.db, ownerId);
    expect(afterPair.lastUnpairedScan).toBeNull();

    // Two heartbeats 30 seconds apart collapse into a single trail entry.
    await ingestRfidEvent(
      database.db,
      ownerId,
      { kind: "heartbeat", stationId: "bench-pad", zone: "home", location: "Home · Study desk", tags: [{ epc: "E280-1191-A503-0099", rssi: -41 }] },
      new Date(now.getTime() + 10_000),
    );
    await ingestRfidEvent(
      database.db,
      ownerId,
      { kind: "heartbeat", stationId: "bench-pad", zone: "home", location: "Home · Study desk", tags: [{ epc: "E280-1191-A503-0099", rssi: -40 }] },
      new Date(now.getTime() + 40_000),
    );
    const afterBeat = await listPhysicalCopies(database.db, ownerId);
    const copyA = afterBeat.copies.find((x) => x.bookId === bookA)!;
    expect(copyA.trail.filter((e) => e.location === "Home · Study desk")).toHaveLength(1);
  });

  it("moves books automatically from Home bag-drop to In bag and then Work via iPhone presence", async () => {
    const t0 = new Date("2026-12-02T08:00:00Z");
    await upsertPhysicalCopy(database.db, ownerId, { bookId: bookA, epc: "E280-1191-A503-0041", zone: "home" }, t0);

    // Book sits in backpack on Home bag-drop mat.
    await ingestRfidEvent(
      database.db,
      ownerId,
      {
        kind: "seen",
        stationId: "home-bag-drop",
        stationName: "Home bag-drop mat",
        zone: "bag",
        location: "Home · Bag-drop mat",
        source: "rfid-home-mat",
        tags: [{ epc: "E280-1191-A503-0041", rssi: -45 }],
      },
      new Date("2026-12-02T08:05:00Z"),
    );

    // iPhone leaves Home Wi-Fi.
    const leaveRes = await ingestRfidEvent(
      database.db,
      ownerId,
      { kind: "presence", zone: "away" },
      new Date("2026-12-02T08:10:00Z"),
    );
    expect(leaveRes.matched).toContain(bookA);

    // iPhone arrives at Work 35 minutes later.
    const workRes = await ingestRfidEvent(
      database.db,
      ownerId,
      { kind: "presence", zone: "work" },
      new Date("2026-12-02T08:45:00Z"),
    );
    expect(workRes.matched).toContain(bookA);
    const listed = await listPhysicalCopies(database.db, ownerId);
    expect(listed.copies[0]?.zone).toBe("work");
    expect(listed.copies[0]?.location).toBe("Work · In bag / desk");
  });

  it("updates shelf order and flags missing books during a handheld wand sweep", async () => {
    const t0 = new Date("2026-12-02T09:00:00Z");
    await upsertPhysicalCopy(
      database.db,
      ownerId,
      { bookId: bookA, epc: "E280-1191-A503-0041", zone: "home", location: "Home · Study shelf 2" },
      t0,
    );
    await upsertPhysicalCopy(
      database.db,
      ownerId,
      { bookId: bookB, epc: "E280-1191-A503-0042", zone: "home", location: "Home · Study shelf 2" },
      t0,
    );

    // Sweep finds only Book B; Book A is flagged missing from that shelf.
    const res = await ingestRfidEvent(
      database.db,
      ownerId,
      {
        kind: "sweep",
        zone: "home",
        location: "Home · Study shelf 2",
        epcs: ["E280-1191-A503-0042", "E280-1191-A503-9999"],
      },
      new Date("2026-12-02T10:00:00Z"),
    );
    expect(res.matched).toEqual([bookB]);
    expect(res.unpaired).toEqual(["E280-1191-A503-9999"]);
    expect(res.missingFromShelf).toEqual([bookA]);

    const listed = await listPhysicalCopies(database.db, ownerId);
    expect(listed.copies.find((x) => x.bookId === bookB)?.shelfOrder).toBe(1);
    expect(listed.copies.find((x) => x.bookId === bookA)?.spot).toBe("Not seen in latest shelf sweep");
  });
});
