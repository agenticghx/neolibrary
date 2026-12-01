import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { appSettings, books, generations, reviewCards, users } from "@/lib/db/schema";
import { STYLE_NAMES, type Style } from "./levels";

export const MAX_BACKGROUND_CHARS = 240;

export type ReaderProfileSettings = {
  enabled: boolean;
  background: string;
  includeBooks: boolean;
  includeNotes: boolean;
  includeReviewGaps: boolean;
};

export type ReaderProfileView = {
  settings: ReaderProfileSettings;
  writingLevel: string;
  counts: {
    books: number;
    notes: number;
    reviewGaps: number;
  };
  books: { title: string; progressPct: number }[];
  notes: { bookTitle: string; text: string }[];
  reviewGaps: string[];
  /** Compact, grounded summary appended to AI prompts, or empty string when disabled or empty. */
  promptBlock: string;
};

const DEFAULT_SETTINGS: ReaderProfileSettings = {
  enabled: true,
  background: "",
  includeBooks: true,
  includeNotes: true,
  includeReviewGaps: true,
};

const settingName = (ownerId: string) => `reader-profile:${ownerId.toLowerCase()}`;

function cleanBackground(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_BACKGROUND_CHARS);
}

function cutSnippet(text: string, max: number): string {
  const cleaned = text.replace(/[<>]/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= max) return cleaned;
  const at = cleaned.lastIndexOf(" ", max - 1);
  return `${cleaned.slice(0, at > max / 2 ? at : max - 1).replace(/[\s,;:.]+$/, "")}...`;
}

function parseBool(v: string | undefined, fallback: boolean): boolean {
  if (v === "true") return true;
  if (v === "false") return false;
  return fallback;
}

export async function getReaderProfileSettings(db: Db, ownerId: string): Promise<ReaderProfileSettings> {
  const [row] = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.name, settingName(ownerId)));
  if (!row?.value) return { ...DEFAULT_SETTINGS };
  return {
    enabled: parseBool(row.value.enabled, DEFAULT_SETTINGS.enabled),
    background: cleanBackground(row.value.background ?? ""),
    includeBooks: parseBool(row.value.includeBooks, DEFAULT_SETTINGS.includeBooks),
    includeNotes: parseBool(row.value.includeNotes, DEFAULT_SETTINGS.includeNotes),
    includeReviewGaps: parseBool(row.value.includeReviewGaps, DEFAULT_SETTINGS.includeReviewGaps),
  };
}

export async function updateReaderProfileSettings(
  db: Db,
  ownerId: string,
  patch: Partial<ReaderProfileSettings>,
): Promise<ReaderProfileSettings> {
  const current = await getReaderProfileSettings(db, ownerId);
  const next: ReaderProfileSettings = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    background: typeof patch.background === "string" ? cleanBackground(patch.background) : current.background,
    includeBooks: typeof patch.includeBooks === "boolean" ? patch.includeBooks : current.includeBooks,
    includeNotes: typeof patch.includeNotes === "boolean" ? patch.includeNotes : current.includeNotes,
    includeReviewGaps: typeof patch.includeReviewGaps === "boolean" ? patch.includeReviewGaps : current.includeReviewGaps,
  };
  const stored: Record<string, string> = {
    enabled: String(next.enabled),
    background: next.background,
    includeBooks: String(next.includeBooks),
    includeNotes: String(next.includeNotes),
    includeReviewGaps: String(next.includeReviewGaps),
  };
  await db
    .insert(appSettings)
    .values({ name: settingName(ownerId), value: stored, updatedAt: new Date(), updatedBy: ownerId })
    .onConflictDoUpdate({
      target: appSettings.name,
      set: { value: stored, updatedAt: new Date(), updatedBy: ownerId },
    });
  return next;
}

type NoteRow = { bookTitle: string; body: string; quoteExact: string };
const rowsOf = <T,>(r: unknown): T[] => (Array.isArray(r) ? r : (r as { rows: T[] }).rows);

/**
 * Builds the reader's live Study memory from existing tables (books, annotations, review_cards, users).
 * Returns an empty `promptBlock` when disabled or when the reader has no background, reading progress,
 * notes, or review lapses yet.
 */
export async function buildReaderProfile(db: Db, ownerId: string): Promise<ReaderProfileView> {
  const [settings, userRows, bookRows, activeNotesRes, gapRows] = await Promise.all([
    getReaderProfileSettings(db, ownerId),
    db.select({ aiStyle: users.aiStyle }).from(users).where(eq(users.id, ownerId)),
    db
      .select({ title: books.title, progress: books.progress })
      .from(books)
      .where(and(eq(books.ownerId, ownerId), isNull(books.deletedAt), isNull(books.editionOf), gt(books.progress, 0)))
      .orderBy(desc(books.lastOpenedAt), desc(books.updatedAt))
      .limit(8),
    db.execute(sql`
      WITH latest AS (
        SELECT DISTINCT ON (a.annotation_id)
          a.annotation_id,
          a.book_id,
          a.body,
          a.quote_exact,
          a.deleted,
          a.created_at
        FROM annotations a
        WHERE a.owner_id = ${ownerId}
          AND a.kind IN ('highlight', 'note')
        ORDER BY a.annotation_id, a.version DESC
      )
      SELECT b.title AS "bookTitle", l.body AS body, l.quote_exact AS "quoteExact"
      FROM latest l
      JOIN books b ON b.id = l.book_id
      WHERE l.deleted = false
        AND b.deleted_at IS NULL
        AND (l.body <> '' OR l.quote_exact <> '')
      ORDER BY l.created_at DESC
      LIMIT 6
    `),
    db
      .select({
        cardId: reviewCards.cardId,
        annotationId: reviewCards.annotationId,
        lapses: reviewCards.lapses,
      })
      .from(reviewCards)
      .where(and(eq(reviewCards.ownerId, ownerId), or(gt(reviewCards.lapses, 0), eq(reviewCards.lastRating, "again"))))
      .orderBy(desc(reviewCards.lapses), desc(reviewCards.lastReviewedAt))
      .limit(5),
  ]);

  const style = (userRows[0]?.aiStyle ?? "ste-light") as Style;
  const writingLevel = STYLE_NAMES[style] ?? "Plain English";

  const bookItems = bookRows.map((b) => ({
    title: cutSnippet(b.title, 60),
    progressPct: Math.min(100, Math.max(1, Math.round(b.progress * 100))),
  }));

  const noteItems = rowsOf<NoteRow>(activeNotesRes).map((r) => ({
    bookTitle: cutSnippet(r.bookTitle, 40),
    text: cutSnippet(r.body.trim() ? r.body : r.quoteExact, 90),
  }));

  // Resolve missed review cards to readable snippets.
  const reviewGaps: string[] = [];
  if (gapRows.length > 0) {
    const annIds = gapRows.map((g) => g.annotationId).filter((id): id is string => Boolean(id));
    const genIds = new Set<string>();
    for (const g of gapRows) {
      const m = /^[qg]:([0-9a-f-]+):(\d+)$/i.exec(g.cardId);
      if (m) genIds.add(m[1]);
    }

    const annMap = new Map<string, string>();
    if (annIds.length > 0) {
      const aRes = await db.execute(sql`
        SELECT DISTINCT ON (a.annotation_id)
          a.annotation_id AS "annotationId",
          a.body AS body,
          a.quote_exact AS "quoteExact",
          a.deleted AS deleted
        FROM annotations a
        WHERE a.owner_id = ${ownerId}
          AND a.annotation_id IN (${sql.join(annIds.map((id) => sql`${id}::uuid`), sql`, `)})
        ORDER BY a.annotation_id, a.version DESC
      `);
      for (const r of rowsOf<{ annotationId: string; body: string; quoteExact: string; deleted: boolean }>(aRes)) {
        if (!r.deleted) {
          const t = r.body.trim() || r.quoteExact.trim();
          if (t) annMap.set(r.annotationId, cutSnippet(t, 90));
        }
      }
    }

    const genMap = new Map<string, string>();
    if (genIds.size > 0) {
      const gRows = await db
        .select({ id: generations.id, output: generations.output })
        .from(generations)
        .where(and(eq(generations.ownerId, ownerId), sql`${generations.id} IN (${sql.join([...genIds].map((id) => sql`${id}::uuid`), sql`, `)})`));
      for (const gr of gRows) genMap.set(gr.id.toLowerCase(), gr.output);
    }

    for (const g of gapRows) {
      if (g.annotationId) {
        const text = annMap.get(g.annotationId);
        if (text) reviewGaps.push(text);
        continue;
      }
      const m = /^([qg]):([0-9a-f-]+):(\d+)$/i.exec(g.cardId);
      if (!m) continue;
      const raw = genMap.get(m[2].toLowerCase());
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { questions?: { index?: number; question?: string }[]; items?: { question?: string }[] };
        const idx = Number(m[3]);
        if (m[1].toLowerCase() === "q") {
          const found = parsed.questions?.find((q) => q.index === idx) ?? parsed.questions?.[idx];
          if (found?.question) reviewGaps.push(cutSnippet(found.question, 90));
        } else {
          const found = parsed.items?.[idx];
          if (found?.question) reviewGaps.push(cutSnippet(found.question, 90));
        }
      } catch {
        // Ignore malformed generation JSON.
      }
    }
  }

  const lines: string[] = [];
  if (settings.enabled) {
    if (settings.background) lines.push(`- Background: ${settings.background}`);
    if (settings.includeBooks && bookItems.length > 0) {
      lines.push(`- Books read or in progress: ${bookItems.map((b) => `${b.title} (${b.progressPct === 100 ? "Finished" : `${b.progressPct}%`})`).join("; ")}`);
    }
    if (settings.includeNotes && noteItems.length > 0) {
      lines.push(`- Recent notes: ${noteItems.map((n) => `${n.bookTitle}: "${n.text}"`).join("; ")}`);
    }
    if (settings.includeReviewGaps && reviewGaps.length > 0) {
      lines.push(`- Concepts missed in Daily review: ${reviewGaps.join("; ")}`);
    }
  }

  const promptBlock =
    lines.length > 0
      ? [
          "Reader study memory (use only to tailor framing and connections; every factual claim about the book must still come strictly from the passages provided):",
          `- Writing level: ${writingLevel}`,
          ...lines,
        ].join("\n")
      : "";

  return {
    settings,
    writingLevel,
    counts: {
      books: bookItems.length,
      notes: noteItems.length,
      reviewGaps: reviewGaps.length,
    },
    books: bookItems,
    notes: noteItems,
    reviewGaps,
    promptBlock,
  };
}

/**
 * Returns the formatted prompt block (empty string when disabled or empty) plus a stable `cacheTag`
 * that changes only when the user pauses Study memory or edits their background, so routine reading
 * progress or notes never bust the free AI answer cache.
 */
export async function readerProfilePromptContext(db: Db, ownerId: string): Promise<{ promptBlock: string; cacheTag: string }> {
  const profile = await buildReaderProfile(db, ownerId);
  const cacheTag = profile.settings.enabled ? profile.settings.background : "paused";
  return { promptBlock: profile.promptBlock, cacheTag };
}

/** Returns only the formatted prompt block (empty string when disabled or empty). */
export async function readerProfilePromptBlock(db: Db, ownerId: string): Promise<string> {
  const profile = await buildReaderProfile(db, ownerId);
  return profile.promptBlock;
}
