import { sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { SPEED_MAX_WPM, SPEED_MIN_SECONDS, wordsPerMinute } from "@/lib/library/reading-stats";
import {
  DEFAULT_PRIOR_WPM,
  MAX_COMPLEXITY,
  MIN_COMPLEXITY,
  type BookPaceData,
  type ChapterPaceMeta,
  type PacePrior,
} from "@/lib/reader/reading-speed";

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Compute chapter complexity multiplier directly from SQL-aggregated counts
 * (no need to stream the whole book's text out of Postgres).
 */
export function chapterComplexityFromStats(words: number, nonSpaceChars: number, sentences: number, equations: number): number {
  if (words <= 0) return equations > 0 ? 1.35 : 1.0;
  const avgWordLen = nonSpaceChars / words;
  const avgSentenceLen = words / Math.max(1, sentences);
  const lexical = 1 + clamp((avgWordLen - 4.8) * 0.12, -0.15, 0.35);
  const syntactic = clamp((avgSentenceLen - 16) * 0.008, -0.05, 0.15);
  const eqDensity = equations > 0 ? Math.min(0.4, (equations / Math.max(1, words / 100)) * 0.15) : 0;
  return clamp(Number((lexical + syntactic + eqDensity).toFixed(3)), MIN_COMPLEXITY, MAX_COMPLEXITY);
}

type ChapterAggRow = {
  chapterIndex: number;
  href: string;
  label: string;
  words: number;
  nonSpaceChars: number;
  sentences: number;
  equations: number;
};

type PriorRow = {
  bookWords: number;
  bookSeconds: number;
  kindWords: number;
  kindSeconds: number;
  allWords: number;
  allSeconds: number;
};

/**
 * Load per-chapter word counts, complexity multipliers, and the reader's
 * hierarchical Bayesian prior WPM (this book -> same kind -> all books -> 238 WPM).
 * Runs two lightweight SQL aggregations in parallel; zero DB migrations needed.
 */
export async function bookPaceDataFor(
  db: Db,
  ownerId: string | null,
  bookId: string,
  bookKind: "book" | "paper" = "book",
): Promise<BookPaceData> {
  const [chaptersRes, priorRes] = await Promise.all([
    db.execute(sql`
      SELECT
        s.chapter_index AS "chapterIndex",
        min(s.href) AS href,
        coalesce(max(case when s.kind = 'chapter' and s.label <> '' then s.label else '' end), '') AS label,
        coalesce(sum(case when s.kind = 'paragraph' and trim(s.text) <> ''
          then cardinality(regexp_split_to_array(trim(s.text), E'\\s+'))
          else 0 end), 0)::int AS words,
        coalesce(sum(case when s.kind = 'paragraph' and trim(s.text) <> ''
          then length(regexp_replace(s.text, E'\\s+', '', 'g'))
          else 0 end), 0)::int AS "nonSpaceChars",
        coalesce(sum(case when s.kind = 'paragraph' and trim(s.text) <> ''
          then greatest(1, length(s.text) - length(translate(s.text, '.!?', '')))
          else 0 end), 0)::int AS sentences,
        count(*) FILTER (WHERE s.kind = 'paragraph' AND s.form = 'equation')::int AS equations
      FROM sections s
      WHERE s.book_id = ${bookId}
      GROUP BY s.chapter_index
      ORDER BY s.chapter_index ASC
    `),
    ownerId
      ? db.execute(sql`
          WITH target AS (
            SELECT coalesce(edition_of, id) AS head_id FROM books WHERE id = ${bookId}
          )
          SELECT
            coalesce(sum(case when coalesce(b.edition_of, b.id) = (SELECT head_id FROM target) then s.words else 0 end), 0)::int AS "bookWords",
            coalesce(sum(case when coalesce(b.edition_of, b.id) = (SELECT head_id FROM target) then s.active_seconds else 0 end), 0)::int AS "bookSeconds",
            coalesce(sum(case when b.kind = ${bookKind} then s.words else 0 end), 0)::int AS "kindWords",
            coalesce(sum(case when b.kind = ${bookKind} then s.active_seconds else 0 end), 0)::int AS "kindSeconds",
            coalesce(sum(s.words), 0)::int AS "allWords",
            coalesce(sum(s.active_seconds), 0)::int AS "allSeconds"
          FROM reading_sessions s
          JOIN books b ON b.id = s.book_id
          WHERE s.owner_id = ${ownerId}
            AND s.active_seconds >= ${SPEED_MIN_SECONDS}
            AND s.words * 60 <= ${SPEED_MAX_WPM} * s.active_seconds
        `)
      : Promise.resolve([]),
  ]);

  const chapterRows = (Array.isArray(chaptersRes) ? chaptersRes : (chaptersRes as { rows: unknown[] }).rows) as ChapterAggRow[];
  const priorRows = (Array.isArray(priorRes) ? priorRes : (priorRes as { rows: unknown[] }).rows) as PriorRow[];

  // Build hierarchical Bayesian prior (requires >= 120s of valid reading to trust a level).
  const p = priorRows[0];
  let prior: PacePrior = { wpm: DEFAULT_PRIOR_WPM, source: "default" };
  if (p) {
    const bookWpm = Number(p.bookSeconds) >= 120 ? wordsPerMinute(Number(p.bookWords), Number(p.bookSeconds)) : null;
    const kindWpm = Number(p.kindSeconds) >= 120 ? wordsPerMinute(Number(p.kindWords), Number(p.kindSeconds)) : null;
    const allWpm = Number(p.allSeconds) >= 120 ? wordsPerMinute(Number(p.allWords), Number(p.allSeconds)) : null;
    if (bookWpm && bookWpm >= 60 && bookWpm <= 650) {
      prior = { wpm: bookWpm, source: "book" };
    } else if (kindWpm && kindWpm >= 60 && kindWpm <= 650) {
      prior = { wpm: kindWpm, source: "user" };
    } else if (allWpm && allWpm >= 60 && allWpm <= 650) {
      prior = { wpm: allWpm, source: "user" };
    }
  }

  const nonEmpty = chapterRows
    .map((r) => ({
      href: r.href || `ch-${r.chapterIndex}`,
      label: r.label || "",
      words: Number(r.words) || 0,
      complexity: chapterComplexityFromStats(
        Number(r.words) || 0,
        Number(r.nonSpaceChars) || 0,
        Number(r.sentences) || 0,
        Number(r.equations) || 0,
      ),
    }))
    .filter((c) => c.words > 0);

  const totalWords = nonEmpty.reduce((acc, c) => acc + c.words, 0);
  if (totalWords <= 0) {
    return { totalWords: 0, avgComplexity: 1.0, chapters: [], prior };
  }

  let cursor = 0;
  let weightedComplexity = 0;
  const chapters: ChapterPaceMeta[] = nonEmpty.map((c) => {
    const startFraction = cursor / totalWords;
    cursor += c.words;
    const endFraction = cursor / totalWords;
    weightedComplexity += c.words * c.complexity;
    return {
      href: c.href,
      label: c.label,
      words: c.words,
      complexity: c.complexity,
      startFraction,
      endFraction,
    };
  });

  return {
    totalWords,
    avgComplexity: Number((weightedComplexity / totalWords).toFixed(3)),
    chapters,
    prior,
  };
}
