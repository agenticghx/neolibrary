"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReviewCard, ScheduleSnapshot } from "@/lib/library/review";
import { formatDay, RATINGS, whenLabel, type Rating } from "@/lib/library/review-schedule";
import styles from "./page.module.css";

const LABELS: Record<Rating, string> = { again: "Again", hard: "Hard", good: "Good", easy: "Easy" };

type TypeFilter = "all" | "questions" | "notes";

type HistoryEntry = {
  card: ReviewCard;
  rating: Rating;
  previous: ScheduleSnapshot | null;
  appendedAgain: boolean;
  deckIndex: number;
};

type Props = { cards: ReviewCard[]; nextDueAt: string | null; total: number };

function matchesType(card: ReviewCard, filter: TypeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "questions") return card.kind === "question" || card.kind === "gap";
  return card.kind === "highlight" || card.kind === "note";
}

/**
 * One card at a time (M21): the passage with its book and chapter; the reader's note stays hidden
 * until Show (or Space); then Again, Hard, Good or Easy (or keys 1 to 4). A Test yourself question
 * (M28 S1) shows the question first and its answer on Show; a gap Explain it back found (M28 S2)
 * shows Claude's question first and the book's own line on Show. Again puts the card at the
 * end of today's cards. Each rating is saved before the next card shows, and Z (or Undo) restores
 * the previous schedule on the server.
 */
export function ReviewSession({ cards, nextDueAt, total }: Props) {
  const router = useRouter();
  const [deck, setDeck] = useState(cards);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [bookFilter, setBookFilter] = useState<string>("all");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState("");
  const [next, setNext] = useState(nextDueAt);
  const busy = useRef(false);
  const cardRef = useRef<HTMLElement>(null);
  const moved = useRef(false);

  const books = useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of cards) {
      if (!seen.has(c.bookId)) seen.set(c.bookId, c.bookTitle);
    }
    return [...seen.entries()].map(([id, title]) => ({
      id,
      title,
      count: deck.filter((c) => c.bookId === id && matchesType(c, typeFilter)).length,
    }));
  }, [cards, deck, typeFilter]);

  const hasQuestions = useMemo(() => cards.some((c) => c.kind === "question" || c.kind === "gap"), [cards]);
  const hasNotes = useMemo(() => cards.some((c) => c.kind === "highlight" || c.kind === "note"), [cards]);
  const hasBothTypes = hasQuestions && hasNotes;
  const showFilters = books.length > 1 || hasBothTypes;

  const filteredDeck = useMemo(
    () => deck.filter((c) => (bookFilter === "all" || c.bookId === bookFilter) && matchesType(c, typeFilter)),
    [deck, bookFilter, typeFilter],
  );

  const doneInScope = useMemo(
    () => history.filter((h) => (bookFilter === "all" || h.card.bookId === bookFilter) && matchesType(h.card, typeFilter)).length,
    [history, bookFilter, typeFilter],
  );

  const totalInScope = doneInScope + filteredDeck.length;
  const dueCount = useMemo(() => filteredDeck.filter((c) => !c.isNew).length, [filteredDeck]);
  const newCount = filteredDeck.length - dueCount;
  const card = filteredDeck[0];

  // After Show, rating, or undo, keyboard focus goes to the card (not a button: a second Space must not rate it).
  useEffect(() => {
    if (moved.current) cardRef.current?.focus();
  }, [card?.id, history.length, revealed]);

  const reveal = useCallback(() => {
    moved.current = true;
    setRevealed(true);
  }, []);

  const rate = useCallback(
    async (rating: Rating) => {
      if (!card || busy.current) return;
      busy.current = true;
      setError("");
      const res = await fetch("/api/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cardId: card.id, rating }),
      }).catch(() => null);
      busy.current = false;
      if (!res?.ok) {
        setError("That rating was not saved. Check the connection and rate it again.");
        return;
      }
      const data = (await res.json()) as { nextDueAt: string | null; previous?: ScheduleSnapshot | null };
      setNext(data.nextDueAt);
      const deckIndex = deck.indexOf(card);
      const appendedAgain = rating === "again";
      setDeck((prev) => {
        const without = prev.filter((_, idx) => idx !== deckIndex);
        // Again: once more at the end of today's cards, as a card learned from the start.
        return appendedAgain ? [...without, { ...card, isNew: false, next: { again: 0, hard: 1, good: 1, easy: 4 } }] : without;
      });
      setHistory((prev) => [...prev, { card, rating, previous: data.previous ?? null, appendedAgain, deckIndex }]);
      moved.current = true;
      setRevealed(false);
      router.refresh(); // the sidebar's count
    },
    [card, deck, router],
  );

  const undo = useCallback(async () => {
    if (history.length === 0 || busy.current) return;
    const last = history[history.length - 1];
    busy.current = true;
    setError("");
    const res = await fetch("/api/review", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cardId: last.card.id, previous: last.previous }),
    }).catch(() => null);
    busy.current = false;
    if (!res?.ok) {
      setError("Could not undo the last rating. Check the connection and try again.");
      return;
    }
    const data = (await res.json()) as { nextDueAt: string | null };
    setNext(data.nextDueAt);
    setDeck((prev) => {
      const trimmed = last.appendedAgain ? prev.slice(0, -1) : prev;
      const insertAt = Math.min(Math.max(0, last.deckIndex), trimmed.length);
      return [...trimmed.slice(0, insertAt), last.card, ...trimmed.slice(insertAt)];
    });
    setHistory((prev) => prev.slice(0, -1));
    if (bookFilter !== "all" && last.card.bookId !== bookFilter) setBookFilter("all");
    if (!matchesType(last.card, typeFilter)) setTypeFilter("all");
    moved.current = true;
    setRevealed(false);
    router.refresh();
  }, [history, bookFilter, typeFilter, router]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true'], dialog")) return;
      if (e.key === "z" || e.key === "Z") {
        if (history.length > 0) {
          e.preventDefault();
          void undo();
        }
        return;
      }
      if (!card) return;
      if (e.key === " ") {
        if (target?.closest("button")) return; // a focused button presses itself
        e.preventDefault(); // no scrolling
        if (!revealed) reveal();
      } else if (revealed && /^[1-4]$/.test(e.key)) {
        e.preventDefault();
        void rate(RATINGS[Number(e.key) - 1]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [card, revealed, reveal, rate, undo, history.length]);

  const rememberedCount = history.filter((h) => h.rating !== "again").length;
  const rememberedPct = history.length > 0 ? Math.round((rememberedCount / history.length) * 100) : 0;

  if (!card) {
    if (deck.length > 0) {
      return (
        <div className={styles.session}>
          <section className={styles.empty} aria-labelledby="review-filtered-empty">
            <h2 id="review-filtered-empty" className={styles.emptyTitle}>
              All caught up in this filter.
            </h2>
            <p className={styles.emptyText}>
              {deck.length} {deck.length === 1 ? "card remains" : "cards remain"} in today&rsquo;s deck.
            </p>
            <div className={styles.emptyActions}>
              <button
                type="button"
                className={styles.show}
                onClick={() => {
                  setBookFilter("all");
                  setTypeFilter("all");
                }}
              >
                Show all remaining ({deck.length})
              </button>
              {history.length > 0 ? (
                <button type="button" className={styles.undoBtn} onClick={() => void undo()}>
                  Undo last rating
                </button>
              ) : null}
            </div>
          </section>
        </div>
      );
    }
    return (
      <section className={styles.empty} aria-labelledby="review-empty" data-testid="review-empty">
        <h2 id="review-empty" className={styles.emptyTitle}>
          {total === 0 ? "Nothing to review yet." : "Nothing to review today."}
        </h2>
        {history.length > 0 ? (
          <p className={styles.summary}>
            {history.length} {history.length === 1 ? "card" : "cards"} reviewed · {rememberedPct}% remembered
          </p>
        ) : null}
        {next ? (
          <p className={styles.emptyText}>Next card: {formatDay(next)}.</p>
        ) : (
          <p className={styles.emptyText}>
            Highlight a passage, write a note, or open Test yourself or Explain it back in Study while you read, and it comes back here on a schedule that helps you
            remember it.
          </p>
        )}
        <div className={styles.emptyActions}>
          {history.length > 0 ? (
            <button type="button" className={styles.undoBtn} onClick={() => void undo()}>
              Undo last rating
            </button>
          ) : null}
          <Link href="/" className={styles.quiet}>
            Back to Home
          </Link>
        </div>
      </section>
    );
  }

  const where = card.on !== "book" && card.cfi ? `/books/${card.bookId}/read?at=${encodeURIComponent(card.cfi)}` : `/books/${card.bookId}`;
  const isQuestion = card.kind === "question";
  const isGap = card.kind === "gap";
  const progressStep = totalInScope > 0 && doneInScope > 0 ? Math.min(100, Math.max(5, Math.round((doneInScope / totalInScope) * 20) * 5)) : 0;

  return (
    <div className={styles.session}>
      <div className={styles.topBar}>
        <div className={styles.progressRow}>
          <p className={styles.progress} aria-live="polite" data-testid="review-progress">
            {doneInScope + 1} of {totalInScope}
            {card.isNew ? <span className={styles.badge}>New</span> : null}
          </p>
          <div className={styles.progressRight}>
            <span className={styles.counts}>
              {dueCount} due · {newCount} new
            </span>
            {history.length > 0 ? (
              <button type="button" className={styles.undoBtn} onClick={() => void undo()} aria-keyshortcuts="z">
                Undo
              </button>
            ) : null}
          </div>
        </div>
        <div
          className={styles.progressTrack}
          role="progressbar"
          aria-label="Review session progress"
          aria-valuenow={doneInScope}
          aria-valuemin={0}
          aria-valuemax={totalInScope}
        >
          <div className={styles.progressFill} data-progress={progressStep} />
        </div>
        {showFilters ? (
          <div className={styles.filters}>
            {books.length > 1 ? (
              <select
                aria-label="Filter by book"
                className={styles.bookSelect}
                value={bookFilter}
                onChange={(e) => {
                  setBookFilter(e.target.value);
                  setRevealed(false);
                }}
              >
                <option value="all">All books ({deck.filter((c) => matchesType(c, typeFilter)).length})</option>
                {books.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.title} ({b.count})
                  </option>
                ))}
              </select>
            ) : null}
            {hasBothTypes ? (
              <div className={styles.typePills} role="group" aria-label="Filter by card type">
                {(
                  [
                    ["all", "All"],
                    ["questions", "Questions & gaps"],
                    ["notes", "Highlights & notes"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={typeFilter === value ? styles.pillActive : styles.pill}
                    aria-pressed={typeFilter === value}
                    onClick={() => {
                      setTypeFilter(value);
                      setRevealed(false);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <article ref={cardRef} tabIndex={-1} className={styles.card} aria-label={`Card ${doneInScope + 1} of ${totalInScope}`} data-testid="review-card">
        <p className={styles.source}>
          {card.bookTitle}
          {card.chapter ? <span className={styles.chapter}> · {card.chapter}</span> : null}
        </p>
        {isQuestion || isGap ? (
          <>
            <p className={styles.answerLabel}>{isGap ? "From Explain it back" : "Test yourself"}</p>
            <p className={styles.question} data-testid="review-question">
              {card.question}
            </p>
          </>
        ) : card.on === "passage" ? (
          <blockquote className={styles.quote}>{card.quote}</blockquote>
        ) : (
          <p className={styles.bookWide}>Your note on the whole book. What did you write?</p>
        )}
        {revealed ? (
          <div className={styles.answer} data-testid="review-answer">
            {isQuestion ? (
              <>
                <p className={styles.answerLabel}>Test yourself&rsquo;s answer</p>
                <p className={styles.modelAnswer}>{card.answer}</p>
              </>
            ) : isGap ? (
              card.quote ? (
                <>
                  <p className={styles.answerLabel}>The book says</p>
                  <blockquote className={styles.bookLine}>{card.quote}</blockquote>
                </>
              ) : (
                <>
                  {/* Claude's quote was not found word for word in the book, so it is not shown as the book's words. */}
                  <p className={styles.answerLabel}>The passage begins</p>
                  <p className={styles.bookLine}>{card.answer}</p>
                </>
              )
            ) : (
              <>
                <p className={styles.answerLabel}>Your note</p>
                {card.note ? <p className={styles.note}>{card.note}</p> : <p className={styles.noNote}>No note: you highlighted this passage.</p>}
              </>
            )}
          </div>
        ) : null}
        <Link href={where} className={styles.go}>
          {isQuestion ? "Go to chapter" : card.on === "passage" ? "Go to passage" : "Open the book"}
        </Link>
      </article>
      {revealed ? (
        <div role="group" aria-label="How well did you remember it?" className={styles.ratings}>
          {RATINGS.map((r, i) => (
            <button key={r} type="button" className={r === "good" ? styles.ratePrimary : styles.rate} onClick={() => void rate(r)} aria-keyshortcuts={String(i + 1)}>
              <span className={styles.rateName}>{LABELS[r]}</span>
              <span className={styles.rateWhen}>{whenLabel(card.next[r])}</span>
            </button>
          ))}
        </div>
      ) : (
        <button type="button" className={styles.show} onClick={reveal} aria-keyshortcuts="Space">
          Show
        </button>
      )}
      {error ? (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      ) : null}
      <p className={styles.hint}>Keys: Space shows {isQuestion ? "the answer" : isGap ? "the book's line" : "your note"}; 1 Again, 2 Hard, 3 Good, 4 Easy. Z undoes.</p>
    </div>
  );
}
