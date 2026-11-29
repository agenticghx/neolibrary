import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acceptInvite, createFirstAdmin, createInvite } from "@/lib/auth/service";
import type { Database } from "@/lib/db/client";
import { testDatabase } from "@/lib/db/test-db";
import { MemoryStorage } from "@/lib/storage";
import {
  createAnnotation,
  createAnnotationOnce,
  deleteAnnotation,
  history,
  listAnnotations,
  listRemovedAnnotations,
  restoreAnnotation,
  updateAnnotation,
} from "./annotations";
import { importBook } from "./import";
import { getSections } from "./sections-store";

let database: Database;
let ownerId: string;
let bookId: string;
let paras: { id: string; cfi: string; text: string }[];

beforeEach(async () => {
  database = await testDatabase();
  ownerId = (await createFirstAdmin(database.db, { email: "o@example.com", name: "O", password: "long enough pw" })).id;
  const bytes = new Uint8Array(readFileSync(new URL("../../fixtures/books/stevenson-jekyll-and-hyde.epub", import.meta.url)));
  bookId = (await importBook(database.db, new MemoryStorage(), ownerId, { name: "j.epub", bytes })).bookId;
  paras = (await getSections(database.db, ownerId, bookId)).filter((s) => s.kind === "paragraph");
});
afterEach(() => database.raw.close());

/** A range CFI covering the first `n` characters of a paragraph's first text. */
const rangeIn = (p: { cfi: string }, from: number, to: number) => p.cfi.replace(/\)$/, `,/1:${from},/1:${to})`);

describe("annotations", () => {
  it("a highlight remembers its paragraph, CFI and quote with context", async () => {
    const p = paras.find((x) => x.text.startsWith("Mr. Utterson the lawyer"))!;
    const a = await createAnnotation(database.db, ownerId, {
      kind: "highlight",
      bookId,
      cfi: rangeIn(p, 4, 23),
      quote: { exact: "Utterson the lawyer", prefix: "Mr. ", suffix: " was a man of a rugged countenance" },
      color: "amber",
    });
    expect(a).toMatchObject({ kind: "highlight", sectionId: p.id, color: "amber", version: 1, targetType: "passage" });
    expect(a.quote).toEqual({ exact: "Utterson the lawyer", prefix: "Mr. ", suffix: " was a man of a rugged countenance" });
  });

  it("edits add versions and deletes only hide (ground rule 9)", async () => {
    const p = paras[40];
    const a = await createAnnotation(database.db, ownerId, { kind: "highlight", bookId, cfi: rangeIn(p, 0, 5), quote: { exact: p.text.slice(0, 5) } });
    const t1 = new Date(Date.now() + 1000);
    const b = await updateAnnotation(database.db, ownerId, a.id, { body: "First thought", color: "rose" }, t1);
    expect(b).toMatchObject({ id: a.id, version: 2, body: "First thought", color: "rose", createdAt: a.createdAt });
    await updateAnnotation(database.db, ownerId, a.id, { body: "Second thought" });
    expect((await listAnnotations(database.db, ownerId, bookId))[0]).toMatchObject({ version: 3, body: "Second thought" });

    await deleteAnnotation(database.db, ownerId, a.id);
    expect(await listAnnotations(database.db, ownerId, bookId)).toEqual([]);
    const all = await history(database.db, ownerId, a.id);
    expect(all.map((v) => [v.version, v.body, v.deleted])).toEqual([
      [1, "", false],
      [2, "First thought", false],
      [3, "Second thought", false],
      [4, "Second thought", true],
    ]);
    await expect(updateAnnotation(database.db, ownerId, a.id, { body: "x" })).rejects.toThrow("not found");
  });

  it("lists book notes first, then passages in reading order", async () => {
    const later = await createAnnotation(database.db, ownerId, { kind: "highlight", bookId, cfi: rangeIn(paras[90], 0, 4), quote: { exact: "x" } });
    const earlier = await createAnnotation(database.db, ownerId, { kind: "bookmark", bookId, cfi: paras[10].cfi, quote: { exact: paras[10].text.slice(0, 40) } });
    const note = await createAnnotation(database.db, ownerId, { kind: "note", bookId, body: "Read this alongside Chip War." });
    expect((await listAnnotations(database.db, ownerId, bookId)).map((a) => a.id)).toEqual([note.id, earlier.id, later.id]);
    expect(note).toMatchObject({ targetType: "book", cfi: null });
  });

  it("refuses bad input and other people's books", async () => {
    await expect(createAnnotation(database.db, ownerId, { kind: "highlight", bookId, cfi: "nope", quote: { exact: "x" } })).rejects.toThrow("not a place");
    await expect(createAnnotation(database.db, ownerId, { kind: "highlight", bookId, cfi: paras[0].cfi, quote: { exact: "" } })).rejects.toThrow("Select some text");
    await expect(createAnnotation(database.db, ownerId, { kind: "note", bookId, body: "  " })).rejects.toThrow("Write something");
    await expect(createAnnotation(database.db, ownerId, { kind: "doodle", bookId })).rejects.toThrow("Unknown kind");

    const admin = { id: ownerId, email: "o@example.com", name: "O", role: "admin" as const };
    const { token } = await createInvite(database.db, admin);
    const other = await acceptInvite(database.db, token, { email: "r@example.com", name: "R", password: "long enough pw" });
    await expect(createAnnotation(database.db, other.id, { kind: "note", bookId, body: "hi" })).rejects.toThrow("Book not found");
    const mine = await createAnnotation(database.db, ownerId, { kind: "note", bookId, body: "mine" });
    await expect(updateAnnotation(database.db, other.id, mine.id, { body: "theirs" })).rejects.toThrow("not found");
    await expect(deleteAnnotation(database.db, other.id, mine.id)).rejects.toThrow("not found");
    expect(await listAnnotations(database.db, other.id)).toEqual([]);
  });
});

describe("notes on paths and pillars", () => {
  it("attach to your own path or pillar, and are listed per target", async () => {
    const { seedPath, getPathView } = await import("./paths");
    const { hiddenMachinery } = await import("@/data/paths/hidden-machinery");
    const { notesForPath } = await import("./annotations");
    await seedPath(database.db, ownerId, hiddenMachinery);
    const view = (await getPathView(database.db, ownerId, "hidden-machinery"))!;
    const semis = view.pillars.find((p) => p.slug === "semiconductors")!;
    const onPillar = await createAnnotation(database.db, ownerId, { kind: "note", targetType: "pillar", targetId: semis.id, body: "Pair with a fab tour." });
    const onPath = await createAnnotation(database.db, ownerId, { kind: "note", targetType: "path", targetId: view.id, body: "One pillar a month." });
    expect(onPillar).toMatchObject({ targetType: "pillar", targetId: semis.id, bookId: null, cfi: null });
    const notes = await notesForPath(database.db, ownerId, view.id);
    expect(notes.get(semis.id)!.map((n) => n.body)).toEqual(["Pair with a fab tour."]);
    expect(notes.get(view.id)!.map((n) => n.body)).toEqual(["One pillar a month."]);
    await deleteAnnotation(database.db, ownerId, onPath.id);
    expect((await notesForPath(database.db, ownerId, view.id)).get(view.id)).toBeUndefined();

    const admin = { id: ownerId, email: "o@example.com", name: "O", role: "admin" as const };
    const { token } = await createInvite(database.db, admin);
    const other = await acceptInvite(database.db, token, { email: "r2@example.com", name: "R", password: "long enough pw" });
    await expect(createAnnotation(database.db, other.id, { kind: "note", targetType: "pillar", targetId: semis.id, body: "x" })).rejects.toThrow("Not found");
  });

  it("a note with a browser-chosen id is stored once, however often it is sent (offline sync)", async () => {
    const id = "0f6a2b4c-1111-4222-8333-444455556666";
    const input = { kind: "note", bookId, body: "Written on the train." };
    const first = await createAnnotationOnce(database.db, ownerId, id, input);
    expect(first).toMatchObject({ created: true, annotation: { id, body: "Written on the train." } });
    const again = await createAnnotationOnce(database.db, ownerId, id.toUpperCase(), input);
    expect(again).toMatchObject({ created: false, annotation: { id, body: "Written on the train." } });
    expect((await listAnnotations(database.db, ownerId, bookId)).filter((a) => a.id === id)).toHaveLength(1);
    // After an edit, a late resend returns the edited version and changes nothing.
    await updateAnnotation(database.db, ownerId, id, { body: "Edited later." });
    expect((await createAnnotationOnce(database.db, ownerId, id, input)).annotation).toMatchObject({ body: "Edited later.", version: 2 });

    const { token } = await createInvite(database.db, { id: ownerId, email: "o@example.com", name: "O", role: "admin" });
    const other = (await acceptInvite(database.db, token, { email: "x@example.com", name: "X", password: "long enough pw" })).id;
    await expect(createAnnotationOnce(database.db, other, id, input)).rejects.toThrow("already taken");
    await expect(createAnnotationOnce(database.db, ownerId, "not-a-uuid", input)).rejects.toThrow("Bad annotation id.");
  });

  it("an edit or removal made offline is applied once, however often it is sent", async () => {
    const note = await createAnnotation(database.db, ownerId, { kind: "note", bookId, body: "First." });
    const edit = "1a2b3c4d-0000-4000-8000-00000000000e";
    expect(await updateAnnotation(database.db, ownerId, note.id, { body: "Edited on the train.", changeId: edit })).toMatchObject({ version: 2, body: "Edited on the train." });
    // A later edit, then the first one arrives again: nothing changes.
    await updateAnnotation(database.db, ownerId, note.id, { body: "Edited at home." });
    expect(await updateAnnotation(database.db, ownerId, note.id, { body: "Edited on the train.", changeId: edit.toUpperCase() })).toMatchObject({
      version: 3,
      body: "Edited at home.",
    });
    expect(await history(database.db, ownerId, note.id)).toHaveLength(3);

    const removal = "1a2b3c4d-0000-4000-8000-00000000000d";
    await deleteAnnotation(database.db, ownerId, note.id, new Date(), removal);
    await deleteAnnotation(database.db, ownerId, note.id, new Date(), removal); // resent: fine, nothing added
    expect(await history(database.db, ownerId, note.id)).toHaveLength(4);
    expect((await listAnnotations(database.db, ownerId, bookId)).find((a) => a.id === note.id)).toBeUndefined();
    // Without the same change id, a removed note stays "not found".
    await expect(deleteAnnotation(database.db, ownerId, note.id)).rejects.toThrow("Annotation not found.");

    // verify-outbox F8: a removal sent with its own change id when the note is already removed (on another device)
    // is kept under that id, so the same removal arriving again after the note is brought back adds nothing.
    const late = "1a2b3c4d-0000-4000-8000-0000000000d2";
    await deleteAnnotation(database.db, ownerId, note.id, new Date(), late);
    expect((await history(database.db, ownerId, note.id)).map((v) => v.deleted)).toEqual([false, false, false, true, true]);
    await restoreAnnotation(database.db, ownerId, note.id);
    await deleteAnnotation(database.db, ownerId, note.id, new Date(), late); // a tab that read its outbox earlier sends it again
    expect((await listAnnotations(database.db, ownerId, bookId)).find((a) => a.id === note.id)?.body).toBe("Edited at home.");

    // A change id used on one note cannot be reused on another, and must be a uuid.
    const other = await createAnnotation(database.db, ownerId, { kind: "note", bookId, body: "Other." });
    await expect(updateAnnotation(database.db, ownerId, other.id, { body: "x", changeId: edit })).rejects.toThrow("already taken");
    await expect(updateAnnotation(database.db, ownerId, other.id, { body: "x", changeId: "nope" })).rejects.toThrow("Bad change id.");
  });
});

describe("bringing back a removed note (M19)", () => {
  it("adds a version with the note as it was, once however often it is sent; another reader cannot", async () => {
    const p = paras[40];
    const a = await createAnnotation(database.db, ownerId, { kind: "highlight", bookId, cfi: rangeIn(p, 0, 5), quote: { exact: p.text.slice(0, 5) }, color: "sky" });
    await updateAnnotation(database.db, ownerId, a.id, { body: "Keep this." });
    await deleteAnnotation(database.db, ownerId, a.id);
    expect(await listAnnotations(database.db, ownerId, bookId)).toEqual([]);

    const removed = await listRemovedAnnotations(database.db, ownerId);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ id: a.id, body: "Keep this.", color: "sky", cfi: a.cfi });
    expect(removed[0].on).toMatch(/Jekyll/);
    expect(Date.parse(removed[0].removedAt)).not.toBeNaN();

    const change = "1a2b3c4d-0000-4000-8000-0000000000aa";
    expect(await restoreAnnotation(database.db, ownerId, a.id, new Date(), change)).toMatchObject({
      id: a.id,
      version: 4,
      body: "Keep this.",
      color: "sky",
      cfi: a.cfi,
      createdAt: a.createdAt,
    });
    await restoreAnnotation(database.db, ownerId, a.id, new Date(), change); // sent again (offline sync): nothing added
    await restoreAnnotation(database.db, ownerId, a.id); // already back: nothing added
    expect((await history(database.db, ownerId, a.id)).map((v) => [v.version, v.body, v.deleted])).toEqual([
      [1, "", false],
      [2, "Keep this.", false],
      [3, "Keep this.", true],
      [4, "Keep this.", false],
    ]);
    expect(await listAnnotations(database.db, ownerId, bookId)).toHaveLength(1);
    expect(await listRemovedAnnotations(database.db, ownerId)).toEqual([]);

    // Removed again and brought back again: still nothing overwritten.
    await deleteAnnotation(database.db, ownerId, a.id);
    await restoreAnnotation(database.db, ownerId, a.id);
    expect(await history(database.db, ownerId, a.id)).toHaveLength(6);

    // Symmetric to verify-outbox F8: an offline restore with its own changeId arriving when the note is already
    // restored must be recorded under that id, so a stale replay after a later delete never resurrects the note.
    const lateRestore = "1a2b3c4d-0000-4000-8000-0000000000ab";
    await restoreAnnotation(database.db, ownerId, a.id, new Date(), lateRestore);
    await deleteAnnotation(database.db, ownerId, a.id);
    await restoreAnnotation(database.db, ownerId, a.id, new Date(), lateRestore); // stale outbox replay
    expect(await listAnnotations(database.db, ownerId, bookId)).toEqual([]);
    expect(await listRemovedAnnotations(database.db, ownerId)).toHaveLength(1);
    await restoreAnnotation(database.db, ownerId, a.id); // leave live for the assertions below

    const { token } = await createInvite(database.db, { id: ownerId, email: "o@example.com", name: "O", role: "admin" });
    const other = (await acceptInvite(database.db, token, { email: "x@example.com", name: "X", password: "long enough pw" })).id;
    await deleteAnnotation(database.db, ownerId, a.id);
    await expect(restoreAnnotation(database.db, other, a.id)).rejects.toThrow("not found");
    expect(await listRemovedAnnotations(database.db, other)).toEqual([]);
    await expect(restoreAnnotation(database.db, ownerId, "00000000-0000-4000-8000-000000000000")).rejects.toThrow("not found");
    // Edge limits (0, negative, NaN) never crash SQL LIMIT
    expect(await listRemovedAnnotations(database.db, ownerId, 0)).toEqual([]);
    expect(await listRemovedAnnotations(database.db, ownerId, -5)).toEqual([]);
    expect(await listRemovedAnnotations(database.db, ownerId, Number.NaN)).toHaveLength(1);
  });
});
