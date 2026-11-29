import { and, asc, desc, eq, gt, gte, inArray, lt, type SQL } from "drizzle-orm";
import { capsFromEnv, keptHold, reserveSpend, type Caps, type SpendHold } from "@/lib/ai/generate";
import { sha256 } from "@/lib/ai/prompts";
import type { Db } from "@/lib/db/client";
import { audioTracks, books, readalongImports, sections } from "@/lib/db/schema";
import { nonSpaceBefore } from "@/lib/reader/text-range";
import { speechCost, type SpeechModel, type SpeechResult } from "@/lib/speech/model";
import { wordTimings, type WordTiming } from "@/lib/speech/timings";
import type { Storage } from "@/lib/storage";
import { sectionForCfi } from "./annotations";
import { pageReadings, placeWords, scanSpeechOf } from "./scan-speech";
import { isOwnBook } from "@/lib/library/own-book";

/**
 * Reading aloud (M7). Audio is made one paragraph at a time when first
 * played, stored, and re-served after (ground rule 5): the same paragraph,
 * voice and model is never paid for twice. Each track keeps word timings so
 * the reader can highlight the word being spoken. ElevenLabs bills per
 * character, so a cost estimate comes first and the voice caps
 * (VOICE_CAP_PER_BOOK_USD, VOICE_CAP_PER_MONTH_USD) stop it (ground rule 8).
 */
export class AudioError extends Error {}

export type Track = {
  id: string;
  sectionId: string;
  voice: string;
  source: "tts" | "upload";
  provider: string | null;
  model: string | null;
  audioKey: string;
  mime: string;
  durationMs: number;
  words: WordTiming[];
  characters: number;
  costUsd: number;
  createdAt: string;
  /** M13: an uploaded track is this stretch of a longer file (ms), and its word times are times in that file. */
  audioStartMs: number | null;
  audioEndMs: number | null;
  importId: string | null;
  /**
   * A made track in a PDF book (docs/pdf-narration-plan.md, Part A): where
   * each word is on its page, as an uploaded audiobook's `inPage`. Worked out
   * when asked (placeOnPage), never stored. null: a word with no place on
   * the page (a scan read aloud from its text edition: scan-speech.ts).
   */
  inPage?: ([number, number] | null)[];
};

type Row = typeof audioTracks.$inferSelect;

const toTrack = (r: Row): Track => ({
  id: r.id,
  sectionId: r.sectionId,
  voice: r.voice,
  source: r.source,
  provider: r.provider,
  model: r.model,
  audioKey: r.audioKey,
  mime: r.mime,
  durationMs: r.durationMs,
  words: r.words,
  characters: r.characters,
  costUsd: r.costUsd,
  createdAt: r.createdAt.toISOString(),
  audioStartMs: r.audioStartMs,
  audioEndMs: r.audioEndMs,
  importId: r.importId,
});

export type Passage = {
  id: string;
  text: string;
  cfi: string;
  chapterIndex: number;
  /** Its place in reading order (sections.position). */
  position: number;
  nextId: string | null;
  /** The paragraph before (M14 step 6b: back 15 s past the start of this one's audio goes there). */
  prevId: string | null;
  previousText: string;
  nextText: string;
};

/** The paragraph at a place in the book (a CFI) or with an id, and the one after it (to read on). */
export async function passageFor(db: Db, ownerId: string, bookId: string, at: { cfi: string } | { sectionId: string }): Promise<Passage> {
  const [book] = await db.select({ id: books.id }).from(books).where(isOwnBook(bookId, ownerId));
  if (!book) throw new AudioError("Book not found");
  // A CFI with no place inside its chapter (no "!") is the top of a chapter,
  // or a whole PDF page: every paragraph of a page has its page's CFI, so
  // matching it would give the page's last paragraph; read from the first.
  const id = "cfi" in at ? (at.cfi.includes("!") ? await sectionForCfi(db, bookId, at.cfi) : null) : at.sectionId;
  let [row] = id
    ? await db
        .select({ id: sections.id, kind: sections.kind, form: sections.form, text: sections.text, cfi: sections.cfi, chapterIndex: sections.chapterIndex, position: sections.position })
        .from(sections)
        .where(and(eq(sections.bookId, bookId), eq(sections.id, id)))
    : [];
  // From a heading, or the top of a chapter (or page), read on from the next
  // paragraph: the chapter's first, or the next chapter's if it has none.
  if (!row && "cfi" in at) {
    const spine = /^epubcfi\(\/6\/(\d+)/.exec(at.cfi)?.[1];
    if (spine) {
      [row] = await db
        .select({ id: sections.id, kind: sections.kind, form: sections.form, text: sections.text, cfi: sections.cfi, chapterIndex: sections.chapterIndex, position: sections.position })
        .from(sections)
        .where(and(eq(sections.bookId, bookId), gte(sections.chapterIndex, Math.floor(Number(spine) / 2) - 1), eq(sections.kind, "paragraph"), eq(sections.form, "prose")))
        .orderBy(asc(sections.position))
        .limit(1);
    }
  }
  // An equation, heading, or table cell (M41 R1d) is not read aloud: read on from the next paragraph of prose,
  // or fall back to the nearest preceding prose paragraph when near the end of a book/paper (e.g. trailing section/table).
  if (row && (row.kind !== "paragraph" || row.form !== "prose")) {
    const pos = row.position;
    [row] = await db
      .select({ id: sections.id, kind: sections.kind, form: sections.form, text: sections.text, cfi: sections.cfi, chapterIndex: sections.chapterIndex, position: sections.position })
      .from(sections)
      .where(and(eq(sections.bookId, bookId), eq(sections.kind, "paragraph"), gt(sections.position, pos), eq(sections.form, "prose")))
      .orderBy(asc(sections.position))
      .limit(1);
    if (!row) {
      [row] = await db
        .select({ id: sections.id, kind: sections.kind, form: sections.form, text: sections.text, cfi: sections.cfi, chapterIndex: sections.chapterIndex, position: sections.position })
        .from(sections)
        .where(and(eq(sections.bookId, bookId), eq(sections.kind, "paragraph"), lt(sections.position, pos), eq(sections.form, "prose")))
        .orderBy(desc(sections.position))
        .limit(1);
    }
  }
  if (!row) throw new AudioError("There is nothing to read aloud here.");
  // A scan with a text edition (scan-speech.ts): a page read for it is read whole, from its first paragraph;
  // a page found blank is passed over; a page not read is read from its own paragraphs.
  const speech = await scanSpeechOf(db, bookId);
  const prose = and(eq(sections.bookId, bookId), eq(sections.kind, "paragraph"), eq(sections.form, "prose"));
  const columns = { id: sections.id, text: sections.text, cfi: sections.cfi, chapterIndex: sections.chapterIndex, position: sections.position };
  if (!speech) {
    // Any other book: this paragraph and the ones before and after it, not the whole book's text (audit 2026-11-09).
    const here = row;
    const [[prev], [next]] = await Promise.all([
      db.select(columns).from(sections).where(and(prose, lt(sections.position, here.position))).orderBy(desc(sections.position)).limit(1),
      db.select(columns).from(sections).where(and(prose, gt(sections.position, here.position))).orderBy(asc(sections.position)).limit(1),
    ]);
    return {
      id: here.id,
      text: here.text,
      cfi: here.cfi,
      chapterIndex: here.chapterIndex,
      position: here.position,
      nextId: next?.id ?? null,
      prevId: prev?.id ?? null,
      previousText: prev ? prev.text.slice(-300) : "",
      nextText: next ? next.text.slice(0, 300) : "",
    };
  }
  const all = await db.select(columns).from(sections).where(prose).orderBy(asc(sections.position));
  const pageOf = (s: { chapterIndex: number }) => s.chapterIndex + 1;
  const around = speech
    ? all.filter((s, k) => !speech.blank.has(pageOf(s)) && (!speech.read.has(pageOf(s)) || all[k - 1]?.chapterIndex !== s.chapterIndex))
    : all;
  const page = pageOf(row);
  const start = row;
  const i = speech?.read.has(page)
    ? around.findIndex((s) => s.chapterIndex === start.chapterIndex)
    : speech?.blank.has(page)
      ? around.findIndex((s) => s.position > start.position)
      : around.findIndex((s) => s.id === start.id);
  if (i < 0) throw new AudioError("There is nothing to read aloud here.");
  const readings = speech ? await pageReadings(db, speech, bookId, around.slice(Math.max(i - 1, 0), i + 2).map(pageOf)) : new Map<number, string>();
  const textOf = (s: { chapterIndex: number; text: string }) => readings.get(pageOf(s)) ?? s.text;
  const here = around[i];
  return {
    id: here.id,
    text: textOf(here),
    cfi: here.cfi,
    chapterIndex: here.chapterIndex,
    position: here.position,
    nextId: around[i + 1]?.id ?? null,
    prevId: around[i - 1]?.id ?? null,
    previousText: around[i - 1] ? textOf(around[i - 1]).slice(-300) : "",
    nextText: around[i + 1] ? textOf(around[i + 1]).slice(0, 300) : "",
  };
}

/**
 * How a made paragraph is found again: by its voice and its text, for its owner (any of their books).
 * Whole-book narration (lib/library/narration.ts) counts a paragraph as saved by this same key.
 */
export const cacheKeyOf = (model: Pick<SpeechModel, "provider" | "model">, voice: string, text: string) =>
  sha256(JSON.stringify([model.provider, model.model, voice, sha256(text)]));

export async function storedTrack(db: Db, ownerId: string, model: SpeechModel, voice: string, passage: Passage) {
  const [row] = await db
    .select()
    .from(audioTracks)
    .where(and(eq(audioTracks.ownerId, ownerId), eq(audioTracks.cacheKey, cacheKeyOf(model, voice, passage.text))))
    .orderBy(desc(audioTracks.createdAt))
    .limit(1);
  return row ? toTrack(row) : null;
}

/**
 * The paragraph's saved track in the first of `voices` (in that order) that has one, or null; one query for
 * all of them. The Listen bar opens in that voice, so a book narrated whole in a voice that is not the first
 * on offer plays for free from the start (review of #100).
 */
export async function firstStoredTrack(db: Db, ownerId: string, model: SpeechModel, voices: readonly string[], passage: Pick<Passage, "text">) {
  if (!voices.length) return null;
  const keys = voices.map((v) => cacheKeyOf(model, v, passage.text));
  const rows = await db
    .select()
    .from(audioTracks)
    .where(and(eq(audioTracks.ownerId, ownerId), inArray(audioTracks.cacheKey, keys)))
    .orderBy(desc(audioTracks.createdAt));
  for (const key of keys) {
    const row = rows.find((r) => r.cacheKey === key);
    if (row) return toTrack(row);
  }
  return null;
}

/**
 * Any saved TTS track for `passage.text` owned by `ownerId` (optionally in `voice`), used when no voice key is
 * configured so audio already paid for stays playable at no cost (ground rule 8).
 */
export async function savedTrackWithoutKey(
  db: Db,
  ownerId: string,
  passage: Pick<Passage, "text">,
  voice?: string | null,
): Promise<Track | null> {
  const filters = [eq(audioTracks.ownerId, ownerId), eq(audioTracks.source, "tts"), eq(audioTracks.inputHash, sha256(passage.text))];
  if (voice && !voice.startsWith("upload:")) filters.push(eq(audioTracks.voice, voice));
  const [row] = await db
    .select()
    .from(audioTracks)
    .where(and(...filters))
    .orderBy(desc(audioTracks.createdAt))
    .limit(1);
  return row ? toTrack(row) : null;
}

/** The rough cost of reading a paragraph aloud, in US dollars. */
export const estimateSpeech = (passage: Pick<Passage, "text">) => speechCost(passage.text.length);

const EXT: Record<string, string> = { "audio/mpeg": "mp3", "audio/wav": "wav" };

/**
 * Where the reader plays a made track (`audio/<owner>/<book>/<id>.<ext>`):
 * app/api/books/[id]/audio/[track], checked by the sign-in cookie as an
 * uploaded audiobook is, not by a five-minute link. A PDF page's audio lasts
 * minutes; paused longer than the link's life, the player asked for the rest
 * of the file with an expired link and was refused (403, 2026-10-10).
 */
export function trackAudioUrl(audioKey: string): string {
  const m = /^audio\/[^/]+\/([0-9a-f-]{36})\/([0-9a-f-]{36}\.[a-z0-9]+)$/i.exec(audioKey);
  if (!m) throw new AudioError("Not a made track's file");
  return `/api/books/${m[1]}/audio/${m[2]}`;
}

/** The stored file a track address names, for its owner only; null for any other name. */
export const trackAudioKey = (ownerId: string, bookId: string, file: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bookId) && /^[0-9a-f-]{36}\.(mp3|wav|bin)$/i.test(file) ? `audio/${ownerId}/${bookId}/${file}` : null;

/**
 * The paid calls going on in this server, by owner and text (verify-narration finding 3): two requests for the same
 * words at the same moment, for one paragraph or for two that read alike (in any of the owner's books), share one
 * call. The key is how a saved track is found again (cacheKeyOf), so nothing the cache would serve is paid for twice
 * because two requests came at once.
 */
const inflight = new Map<string, Promise<{ track: Track; reused: boolean }>>();

/**
 * Paid audio whose save failed on every try (verify-narration finding 2), kept in this server's memory with its
 * spending hold, by the same key as `inflight`. The next request for those words (Continue, or the Listen bar) saves
 * it instead of paying the voice again; the hold counts the money meanwhile. A restart loses what is kept here (its
 * hold stays counted in the database). At most KEEP_MAX are kept: the oldest then becomes a billed failure.
 */
type Paid = {
  result: SpeechResult;
  hold: SpendHold;
  /** The track's id and file, the same on every try: a retried insert that was written already is found by its id. */
  id: string;
  audioKey: string;
  bookId: string;
  sectionId: string;
  voice: string;
  /** The voice model that made it (written on its failed_spend row if it is dropped). */
  model: string;
  text: string;
  why: string;
};
const kept = new Map<string, Paid>();
const KEEP_MAX = 20;

/** How long to wait before each new try of a failed save (storage.put, then the audio_tracks insert), in ms. */
export const SAVE_RETRY_MS: readonly number[] = [500, 2000];

/** Forgets every paid call and kept audio of this server, as a restart does. Tests only. */
export function forgetPaidAudioForTests() {
  inflight.clear();
  kept.clear();
}

type SpeakOptions = { caps?: Caps; now?: () => Date; saveRetryMs?: readonly number[] };

/** Reads a paragraph aloud, or re-serves the stored track. */
export async function speakPassage(
  db: Db,
  storage: Storage,
  model: SpeechModel,
  ownerId: string,
  input: { bookId: string; sectionId: string; voice: string },
  opts: SpeakOptions = {},
): Promise<{ track: Track; reused: boolean }> {
  const passage = await passageFor(db, ownerId, input.bookId, { sectionId: input.sectionId });
  // From here to inflight.set nothing waits: two requests cannot both find no call going on and both start one.
  const key = `${ownerId}|${cacheKeyOf(model, input.voice, passage.text)}`;
  const running = inflight.get(key);
  if (running) return { track: (await running).track, reused: true };
  const job = speak(db, storage, model, ownerId, input.bookId, input.voice, passage, key, opts);
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

async function speak(
  db: Db,
  storage: Storage,
  model: SpeechModel,
  ownerId: string,
  bookId: string,
  voice: string,
  passage: Passage,
  key: string,
  opts: SpeakOptions,
): Promise<{ track: Track; reused: boolean }> {
  if (!(await model.voices()).some((v) => v.id === voice)) throw new AudioError("Choose one of the voices on offer.");
  const now = opts.now?.() ?? new Date();
  // Paid already, but not saved (finding 2): save it now, without paying again. Taken out of the list before any
  // wait, so that no other request takes it too; put back if this save fails as well.
  let paid = kept.get(key);
  if (paid) {
    kept.delete(key);
    // Saved under the paragraph that asks now (same words): the one it was paid for may be gone with its book.
    paid = { ...paid, bookId, sectionId: passage.id, audioKey: `audio/${ownerId}/${bookId}/${paid.id}.${EXT[paid.result.mime] ?? "bin"}` };
  } else {
    const stored = await storedTrack(db, ownerId, model, voice, passage);
    if (stored) return { track: stored, reused: true };
    const hold = await reserveSpend(
      db,
      model.provider,
      { ownerId, bookId, model: model.model, kind: "speech" },
      estimateSpeech(passage),
      opts.caps ?? capsFromEnv(process.env, "VOICE"),
      now,
      "voice",
    );
    let result: SpeechResult;
    try {
      result = await model.speak({ text: passage.text, voiceId: voice, previousText: passage.previousText, nextText: passage.nextText });
    } catch (e) {
      await hold.release().catch(keptHold);
      throw e;
    }
    const id = crypto.randomUUID();
    const audioKey = `audio/${ownerId}/${bookId}/${id}.${EXT[result.mime] ?? "bin"}`;
    paid = { result, hold, id, audioKey, bookId, sectionId: passage.id, voice, model: model.model, text: passage.text, why: "" };
  }
  try {
    const row = await saveTrack(db, storage, model, ownerId, paid, now, opts.saveRetryMs ?? SAVE_RETRY_MS);
    await paid.hold.release().catch(keptHold);
    return { track: toTrack(row), reused: false };
  } catch (e) {
    // Paid, but the audio could not be kept in storage or the database: keep it here, with its hold, for the next ask.
    keep(key, { ...paid, why: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}

/** Saves paid audio: its file, then its audio_tracks row; each try again after SAVE_RETRY_MS while it fails. */
async function saveTrack(db: Db, storage: Storage, model: SpeechModel, ownerId: string, paid: Paid, now: Date, retryMs: readonly number[]) {
  const { result } = paid;
  for (let attempt = 0; ; attempt++) {
    try {
      // An earlier try (or a rescued kept track) may have written the row although it reported a failure: then that row is this audio's.
      const [written] = await db.select().from(audioTracks).where(eq(audioTracks.id, paid.id));
      if (written) return written;
      await storage.put(paid.audioKey, result.audio, result.mime);
      const [row] = await db
        .insert(audioTracks)
        .values({
          id: paid.id,
          ownerId,
          bookId: paid.bookId,
          sectionId: paid.sectionId,
          source: "tts",
          provider: model.provider,
          model: model.model,
          voice: paid.voice,
          cacheKey: cacheKeyOf(model, paid.voice, paid.text),
          inputHash: sha256(paid.text),
          characters: result.characters,
          costUsd: speechCost(result.characters),
          audioKey: paid.audioKey,
          mime: result.mime,
          durationMs: Math.round(Math.max(...result.alignment.ends, 0) * 1000),
          words: wordTimings(paid.text, result.alignment),
          createdAt: now,
        })
        .returning();
      return row;
    } catch (e) {
      if (attempt >= retryMs.length) throw e;
      await new Promise((resolve) => setTimeout(resolve, retryMs[attempt]));
    }
  }
}

function keep(key: string, paid: Paid) {
  kept.set(key, paid);
  while (kept.size > KEEP_MAX) {
    const [oldest, dropped] = kept.entries().next().value!;
    kept.delete(oldest);
    // No longer kept: the money was spent for nothing, so the hold becomes the paid cost (failed_spend).
    const reason = `Paid, but the audio could not be saved: ${dropped.why}`;
    void dropped.hold.billed({ model: dropped.model, costUsd: speechCost(dropped.result.characters), reason }).catch(keptHold);
  }
}

/**
 * A made track as the reader of a PDF book needs it (docs/pdf-narration-plan.md,
 * Part A): with where each word is on the page of paragraph `sectionId`,
 * counted as an uploaded audiobook's words are (asParagraphs), so the reader
 * lights it in the page's text layer. The track's word offsets are into the
 * text it was made from, and a track is found again by that text (its cache
 * key), so they hold for `sectionId` even when the track was first made for
 * another book. An EPUB's track, or a paragraph not in this book, is returned as it is.
 */
export async function placeOnPage<T extends Track>(db: Db, bookId: string, sectionId: string, track: T): Promise<T> {
  const [book] = await db.select({ fileType: books.fileType }).from(books).where(eq(books.id, bookId));
  if (book?.fileType !== "pdf") return track;
  const [section] = await db
    .select({ chapterIndex: sections.chapterIndex, kind: sections.kind })
    .from(sections)
    .where(and(eq(sections.bookId, bookId), eq(sections.id, sectionId)));
  if (section?.kind !== "paragraph") return track;
  // A page read for the scan's text edition is read aloud from that reading: its words are lined up with the page's own.
  const speech = await scanSpeechOf(db, bookId);
  const page = section.chapterIndex + 1;
  const spoken = speech?.read.has(page) ? (await pageReadings(db, speech, bookId, [page])).get(page) : undefined;
  if (spoken !== undefined) {
    const ocr = await db
      .select({ text: sections.text })
      .from(sections)
      .where(and(eq(sections.bookId, bookId), eq(sections.kind, "paragraph"), eq(sections.chapterIndex, section.chapterIndex)))
      .orderBy(asc(sections.position));
    const place = placeWords(
      spoken,
      ocr.map((r) => r.text),
    );
    return { ...track, inPage: track.words.map(([, , from, to]) => place(from, to)) };
  }
  const at = (await pageOffsets(db, bookId, new Set([section.chapterIndex]))).get(sectionId);
  if (!at) return track;
  return { ...track, inPage: track.words.map(([, , from, to]) => [at.base + at.before[from], at.base + at.before[to]]) };
}

/** Every track of a book, oldest first (for the export). */
export async function listTracks(db: Db, ownerId: string, bookId: string) {
  return (
    await db
      .select()
      .from(audioTracks)
      .where(and(eq(audioTracks.ownerId, ownerId), eq(audioTracks.bookId, bookId)))
      .orderBy(asc(audioTracks.createdAt))
  ).map(toTrack);
}

/** One paragraph of an uploaded audiobook, as the player needs it (M13 (d)). */
export type ReadingParagraph = {
  sectionId: string;
  /** Where it is in the book: the paragraph's CFI (EPUB), or its page's (PDF). */
  cfi: string;
  /** Its chapter (EPUB spine index) or page (PDF, from 0). */
  chapterIndex: number;
  /** Its place in reading order (sections.position). */
  position: number;
  /** Its text (M14 step 6b: away from the page, the mini-player shows the sentence being read from it). */
  text: string;
  /** Which of the audiobook's files it is in (an index into `files`). */
  file: number;
  /** Its stretch of that file, in milliseconds from the file's start. */
  startMs: number;
  endMs: number;
  /** [startMs, endMs, from, to]: times in the file, offsets into the paragraph's text. */
  words: WordTiming[];
  /**
   * PDF books only (M13 (e)): where each word is on its page, counted in
   * non-space characters from the top of the page's text (end exclusive).
   * The page's text layer in the reader holds the same characters, spaced
   * differently, so the reader finds each word by this count.
   */
  inPage?: [number, number][];
};

/**
 * A part of an audiobook's paragraphs, where the next part starts (a
 * sections.position), if there is more, and the name of each chapter (or PDF
 * page, "Page 3") its paragraphs are in, by chapterIndex.
 */
export type ReadingPart = { paragraphs: ReadingParagraph[]; more: number | null; chapters: Record<number, string> };

/**
 * The part of an audiobook's paragraphs just before a place in the book
 * (asked for with `?before=<position>`): going back from where the reading
 * began needs the paragraphs before it. In reading order. `earlier`: where
 * the part before this one ends (ask `?before=<earlier>`), or null when
 * nothing of the audiobook comes before it.
 */
export type EarlierPart = { paragraphs: ReadingParagraph[]; earlier: number | null; chapters: Record<number, string> };

/** A book's uploaded audiobook, from a place in the book on (M13 (d)). */
export type UploadedReading = ReadingPart & {
  importId: string;
  /** How the Listen bar names it among the voices: "upload:<importId>". */
  voice: string;
  title: string | null;
  /** Its audio files, each played from one address (see the audio route). */
  files: { url: string; mime: string }[];
  /** Where the next part of `paragraphs` is asked for (add `?from=<more>`), and the part before them (`?before=<earlier>`). */
  partsUrl: string;
  /** Where the part before `paragraphs` ends (ask `?before=<earlier>`): null when nothing of the audiobook comes before them. */
  earlier: number | null;
};

/**
 * Paragraphs are sent in parts of this many (a whole book's word times are a
 * few MB): the Listen bar asks for the next part well before it reaches the
 * end of the one it has.
 */
export const READING_PART = 200;
/**
 * ...and of about this many words at most (always at least one paragraph):
 * a PDF "paragraph" is often a whole page (Kuhn's are marked by indents, not
 * space), so 200 of them would be most of a book. 8,000 words is about an
 * hour of listening and about 300 KB of times and places.
 */
export const READING_WORDS = 8000;

async function readyImport(db: Db, ownerId: string, bookId: string, importId?: string) {
  const [imp] = await db
    .select({ id: readalongImports.id, title: readalongImports.title, audio: readalongImports.audio })
    .from(readalongImports)
    .where(
      and(
        eq(readalongImports.ownerId, ownerId),
        eq(readalongImports.bookId, bookId),
        eq(readalongImports.status, "ready"),
        ...(importId ? [eq(readalongImports.id, importId)] : []),
      ),
    )
    .orderBy(desc(readalongImports.createdAt))
    .limit(1);
  return imp ?? null;
}

/**
 * The book's uploaded audiobook (the newest finished import; a finished
 * import replaces the earlier ones), with the first part of the paragraphs
 * it reads from `fromPosition` (a sections.position) on. Paragraphs where no
 * spoken word matched have no track and are not listed; nor is any track
 * without words. The audio is served by
 * app/api/books/[id]/readalong/[importId]/audio/[n], further parts by
 * .../reading (see readingPart).
 */
export async function uploadedReading(
  db: Db,
  ownerId: string,
  bookId: string,
  fromPosition: number,
  part = READING_PART,
  words = READING_WORDS,
): Promise<UploadedReading | null> {
  const imp = await readyImport(db, ownerId, bookId);
  if (!imp) return null;
  // Anything of it before `fromPosition` (going back from where the reading began asks for it: readingPartBefore).
  const [prior] = await trackRows(db, ownerId, bookId, imp, lt(sections.position, fromPosition), desc(sections.position), 1);
  return {
    importId: imp.id,
    voice: `upload:${imp.id}`,
    title: imp.title,
    files: imp.audio.map((a, i) => ({ url: `/api/books/${bookId}/readalong/${imp.id}/audio/${i}`, mime: a.mime })),
    partsUrl: `/api/books/${bookId}/readalong/${imp.id}/reading`,
    ...(await paragraphsOf(db, ownerId, bookId, imp, fromPosition, part, words)),
    earlier: prior ? fromPosition : null,
  };
}

/** The next part of a finished import's paragraphs, from `fromPosition` on; null if the import is not this owner's, or not finished. */
export async function readingPart(
  db: Db,
  ownerId: string,
  bookId: string,
  importId: string,
  fromPosition: number,
  part = READING_PART,
  words = READING_WORDS,
): Promise<ReadingPart | null> {
  const imp = await readyImport(db, ownerId, bookId, importId);
  return imp ? paragraphsOf(db, ownerId, bookId, imp, fromPosition, part, words) : null;
}

/**
 * The part of a finished import's paragraphs just before `beforePosition`
 * (in reading order, the same size as a part from a place on), and where the
 * part before it ends; null if the import is not this owner's, or not finished.
 */
export async function readingPartBefore(
  db: Db,
  ownerId: string,
  bookId: string,
  importId: string,
  beforePosition: number,
  part = READING_PART,
  words = READING_WORDS,
): Promise<EarlierPart | null> {
  const imp = await readyImport(db, ownerId, bookId, importId);
  if (!imp) return null;
  // The nearest first, then put back in reading order.
  const rows = await trackRows(db, ownerId, bookId, imp, lt(sections.position, beforePosition), desc(sections.position), part + 1);
  const kept = partSize(rows, part, words);
  const taken = rows.slice(0, kept).reverse();
  return { ...(await asParagraphs(db, bookId, imp, taken)), earlier: kept < rows.length ? taken[0].position : null };
}

async function paragraphsOf(
  db: Db,
  ownerId: string,
  bookId: string,
  imp: { id: string; audio: { key: string }[] },
  fromPosition: number,
  part: number,
  words: number,
): Promise<ReadingPart> {
  const rows = await trackRows(db, ownerId, bookId, imp, gte(sections.position, fromPosition), asc(sections.position), part + 1);
  const kept = partSize(rows, part, words);
  return { ...(await asParagraphs(db, bookId, imp, rows.slice(0, kept))), more: rows[kept]?.position ?? null };
}

/** An import's tracks with their paragraphs in the book, where the paragraph's place matches `at`, in `order`. */
function trackRows(db: Db, ownerId: string, bookId: string, imp: { id: string }, at: SQL, order: SQL, limit: number) {
  return db
    .select({
      sectionId: audioTracks.sectionId,
      audioKey: audioTracks.audioKey,
      startMs: audioTracks.audioStartMs,
      endMs: audioTracks.audioEndMs,
      words: audioTracks.words,
      cfi: sections.cfi,
      chapterIndex: sections.chapterIndex,
      position: sections.position,
      text: sections.text,
    })
    .from(audioTracks)
    .innerJoin(sections, and(eq(sections.bookId, audioTracks.bookId), eq(sections.id, audioTracks.sectionId)))
    .where(and(eq(audioTracks.ownerId, ownerId), eq(audioTracks.bookId, bookId), eq(audioTracks.importId, imp.id), at))
    .orderBy(order)
    .limit(limit);
}
type TrackRow = Awaited<ReturnType<typeof trackRows>>[number];

/** How many of `rows` make a part: up to `part` paragraphs, stopping once `words` words are in (at least one paragraph). */
function partSize(rows: TrackRow[], part: number, words: number): number {
  let kept = 0;
  let count = 0;
  while (kept < Math.min(rows.length, part) && (kept === 0 || count < words)) count += rows[kept++].words.length;
  return kept;
}

/** Rows as the player's paragraphs (those it can play), with the names of their chapters. */
async function asParagraphs(db: Db, bookId: string, imp: { audio: { key: string }[] }, taken: TrackRow[]) {
  const fileOf = new Map(imp.audio.map((a, i) => [a.key, i]));
  const [book] = await db.select({ fileType: books.fileType }).from(books).where(eq(books.id, bookId));
  const pages = book?.fileType === "pdf" && taken.length ? await pageOffsets(db, bookId, new Set(taken.map((r) => r.chapterIndex))) : null;
  const paragraphs: ReadingParagraph[] = [];
  for (const r of taken) {
    const file = fileOf.get(r.audioKey);
    if (file === undefined || !r.words.length || r.startMs === null || r.endMs === null) continue;
    const p: ReadingParagraph = {
      sectionId: r.sectionId,
      cfi: r.cfi,
      chapterIndex: r.chapterIndex,
      position: r.position,
      text: r.text,
      file,
      startMs: r.startMs,
      endMs: r.endMs,
      words: r.words,
    };
    if (pages) {
      const at = pages.get(r.sectionId);
      if (!at) continue;
      p.inPage = r.words.map(([, , from, to]) => [at.base + at.before[from], at.base + at.before[to]]);
    }
    paragraphs.push(p);
  }
  return { paragraphs, chapters: await chapterNames(db, bookId, new Set(paragraphs.map((p) => p.chapterIndex))) };
}

/** The name of each chapter (EPUB spine item) or page (PDF, "Page 3") in `indexes`, as the book's sections name them. */
export async function chapterNames(db: Db, bookId: string, indexes: Set<number>): Promise<Record<number, string>> {
  if (!indexes.size) return {};
  const rows = await db
    .select({ chapterIndex: sections.chapterIndex, label: sections.label })
    .from(sections)
    .where(and(eq(sections.bookId, bookId), eq(sections.kind, "chapter"), inArray(sections.chapterIndex, [...indexes])));
  return Object.fromEntries(rows.filter((r) => r.label.trim()).map((r) => [r.chapterIndex, r.label.trim()]));
}

/**
 * For PDF paragraphs on the given pages (M13 (e)): where each paragraph
 * starts on its page in non-space characters (the paragraphs before it on
 * that page), and the count before each position of its own text.
 */
async function pageOffsets(db: Db, bookId: string, pages: Set<number>) {
  const rows = await db
    .select({ id: sections.id, chapterIndex: sections.chapterIndex, text: sections.text })
    .from(sections)
    .where(and(eq(sections.bookId, bookId), eq(sections.kind, "paragraph"), inArray(sections.chapterIndex, [...pages])))
    .orderBy(asc(sections.position));
  const out = new Map<string, { base: number; before: number[] }>();
  let page = -1;
  let base = 0;
  for (const r of rows) {
    if (r.chapterIndex !== page) {
      page = r.chapterIndex;
      base = 0;
    }
    const before = nonSpaceBefore(r.text);
    out.set(r.id, { base, before });
    base += before[r.text.length];
  }
  return out;
}
