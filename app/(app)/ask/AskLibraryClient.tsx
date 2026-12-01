"use client";

import Link from "next/link";
import { useState } from "react";
import type { LibraryAskResult, LibraryAskScope, LibraryAskView } from "@/lib/library/ask-library";
import { aiFetch } from "@/lib/own-keys";
import styles from "./page.module.css";

const usd = (n: number) => (n < 0.01 ? "under $0.01" : `about $${n.toFixed(2)}`);
const when = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

export function AskLibraryClient(props: {
  initialHistory: LibraryAskView[];
  initialEstimate: number | null;
  initialMemoryEnabled: boolean;
  collections: { id: string; name: string }[];
  totalBooks: number;
  fake: boolean;
}) {
  const [scope, setScope] = useState<LibraryAskScope>({ kind: "all" });
  const [question, setQuestion] = useState("");
  const [history, setHistory] = useState<LibraryAskView[]>(props.initialHistory);
  const [historyFilter, setHistoryFilter] = useState("");
  const [answer, setAnswer] = useState<LibraryAskView | null>(props.initialHistory[0] ?? null);
  const [litSource, setLitSource] = useState<number | null>(null);
  const [reused, setReused] = useState(false);
  const [missing, setMissing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [memoryOn, setMemoryOn] = useState(props.initialMemoryEnabled);
  const [memoryBusy, setMemoryBusy] = useState(false);

  const toggleMemory = async () => {
    if (memoryBusy) return;
    const next = !memoryOn;
    setMemoryOn(next);
    setMemoryBusy(true);
    const res = await fetch("/api/account/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: next }),
    }).catch(() => null);
    setMemoryBusy(false);
    if (!res?.ok) setMemoryOn(!next);
  };

  const ask = async () => {
    const q = question.trim();
    if (!q || busy) return;
    setBusy(true);
    setError(null);
    setMissing(null);
    setLitSource(null);
    try {
      const res = await aiFetch("/api/library/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: q, scope }),
      });
      const body = (await res.json().catch(() => ({}))) as LibraryAskResult & { error?: string };
      if (!res.ok) throw new Error(body.error ?? "That did not work. Try again.");
      if (!body.found) {
        setMissing(q);
        return;
      }
      setAnswer(body.answer);
      setReused(body.reused);
      setHistory((prev) => [body.answer, ...prev.filter((h) => h.id !== body.answer.id)]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const passage = (n: number) => answer?.passages.find((p) => p.n === n);
  const cited = answer ? [...answer.cited].sort((a, b) => a - b).flatMap((n) => passage(n) ?? []) : [];
  const uniqueBooks = new Set(cited.map((p) => p.bookId)).size;
  const fq = historyFilter.trim().toLowerCase();
  const visibleHistory = fq ? history.filter((h) => h.question.toLowerCase().includes(fq)) : history;

  return (
    <main className={styles.main}>
      <header className={styles.head}>
        <div>
          <p className={styles.eyebrow}>Library · Research</p>
          <h1 className={styles.title}>Ask your library</h1>
          <div className={styles.memoryPill}>
            <span>{memoryOn ? "Using study memory" : "Study memory paused"}</span>
            <button type="button" className={styles.memoryBtn} disabled={memoryBusy} onClick={() => void toggleMemory()}>
              {memoryOn ? "Pause" : "Turn on"}
            </button>
            <Link href="/account#study-memory" className={styles.memoryLink}>
              Edit
            </Link>
          </div>
        </div>
        <div className={styles.scopes} role="group" aria-label="Search scope">
          <button type="button" className={styles.scopePill} aria-pressed={scope.kind === "all"} onClick={() => setScope({ kind: "all" })}>
            All library ({props.totalBooks})
          </button>
          <button type="button" className={styles.scopePill} aria-pressed={scope.kind === "books"} onClick={() => setScope({ kind: "books" })}>
            Books
          </button>
          <button type="button" className={styles.scopePill} aria-pressed={scope.kind === "papers"} onClick={() => setScope({ kind: "papers" })}>
            Papers
          </button>
          {props.collections.map((c) => (
            <button
              key={c.id}
              type="button"
              className={styles.scopePill}
              aria-pressed={scope.kind === "collection" && scope.collectionId === c.id}
              onClick={() => setScope({ kind: "collection", collectionId: c.id })}
            >
              {c.name}
            </button>
          ))}
        </div>
      </header>

      <div className={styles.grid}>
        <section className={styles.primary} aria-label="Ask your library">
          <form
            className={styles.form}
            onSubmit={(e) => {
              e.preventDefault();
              void ask();
            }}
          >
            <label htmlFor="library-ask-input" className="visually-hidden">
              Your question across your library
            </label>
            <textarea
              id="library-ask-input"
              className={styles.textarea}
              rows={3}
              maxLength={300}
              value={question}
              placeholder="Compare an idea across your books, e.g. How do my books describe single points of failure?"
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void ask();
                }
              }}
            />
            <div className={styles.formFoot}>
              <p className={styles.hint}>
                Answered strictly from your books’ own paragraphs (at most 3 per book so multiple titles contribute), with clickable citations.
              </p>
              {props.initialEstimate === null ? (
                <p className={styles.hint}>No AI key configured for new answers. Saved answers stay free.</p>
              ) : (
                <button type="submit" className={styles.askButton} disabled={busy || !question.trim()}>
                  {busy ? "Searching your library…" : `Ask library (${usd(props.initialEstimate)})`}
                </button>
              )}
            </div>
          </form>

          {error ? (
            <p className={styles.error} role="alert">
              {error}
            </p>
          ) : null}

          {missing ? (
            <p className={styles.hint} role="status">
              No paragraph in this scope has the words of “{missing}”, so nothing was asked and nothing was spent. Try the words your authors might use.
            </p>
          ) : null}

          {answer && !missing ? (
            <>
              <p className={styles.asked}>“{answer.question}”</p>
              <aside className={styles.machine} aria-label="Machine-written answer across your library" data-testid="library-ask-answer">
                <p className={styles.machineLabel}>
                  Answer across {uniqueBooks || 1} {uniqueBooks === 1 ? "book" : "books"} · written by {props.fake ? "the test AI" : "AI"}
                </p>
                {answer.paragraphs.map((para, i) => (
                  <p key={i}>
                    {para.map((s, j) =>
                      "cite" in s ? (
                        <button
                          key={j}
                          type="button"
                          className={styles.cite}
                          onClick={() => setLitSource(s.cite)}
                        >
                          [{s.cite}]<span className="visually-hidden"> highlight passage {s.cite}</span>
                        </button>
                      ) : (
                        <span key={j}>{s.text}</span>
                      ),
                    )}
                  </p>
                ))}
                <p className={styles.provenance}>
                  {answer.provenance.model} · {when(answer.provenance.createdAt)} · $
                  {answer.provenance.costUsd.toFixed(answer.provenance.costUsd < 0.01 ? 4 : 2)}
                  {reused ? " · asked before, so this time free" : ""}
                </p>
              </aside>

              {cited.length ? (
                <div className={styles.sourcesSection}>
                  <p className={styles.sectionLabel}>Cited passages (click to open exact page)</p>
                  <ol className={styles.sourcesGrid} data-testid="library-ask-passages">
                    {cited.map((p) => (
                      <li key={p.n}>
                        <Link
                          href={`/books/${p.bookId}/read?at=${encodeURIComponent(p.cfi)}&from=/ask`}
                          className={styles.sourceCard}
                          data-active={litSource === p.n ? "true" : undefined}
                        >
                          <span className={styles.sourceHead}>
                            <span className={styles.sourceBook}>
                              [{p.n}] {p.bookTitle}
                            </span>
                            <span className={styles.sourceOpen}>Open page</span>
                          </span>
                          <span className={styles.sourceChapter}>
                            {p.bookAuthor ? `${p.bookAuthor} · ` : ""}
                            {p.chapter || "Book text"}
                          </span>
                          <span className={styles.sourceExcerpt}>“{p.excerpt}”</span>
                        </Link>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}
            </>
          ) : null}
        </section>

        <aside className={styles.historyBox} aria-label="Past library questions">
          <div className={styles.historyHead}>
            <span className={styles.sectionLabel}>Past questions ({history.length})</span>
            <span className={styles.hint}>Free to revisit</span>
          </div>
          {history.length >= 3 ? (
            <input
              type="search"
              className={styles.historySearch}
              value={historyFilter}
              onChange={(e) => setHistoryFilter(e.target.value)}
              placeholder="Filter history…"
              aria-label="Filter past library questions"
            />
          ) : null}
          {visibleHistory.length ? (
            <ul className={styles.historyList}>
              {visibleHistory.map((h) => {
                const count = new Set(h.passages.filter((p) => h.cited.includes(p.n)).map((p) => p.bookId)).size;
                return (
                  <li key={h.id}>
                    <button
                      type="button"
                      className={styles.historyBtn}
                      aria-current={answer?.id === h.id ? "true" : undefined}
                      onClick={() => {
                        setAnswer(h);
                        setMissing(null);
                        setLitSource(null);
                        setReused(false);
                      }}
                    >
                      <span className={styles.historyQuestion}>{h.question}</span>
                      <span className={styles.historyMeta}>
                        {shortDate(h.provenance.createdAt)} · {count} {count === 1 ? "book" : "books"}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className={styles.hint}>{history.length ? "No saved questions match that filter." : "Your saved cross-book answers will appear here."}</p>
          )}
        </aside>
      </div>
    </main>
  );
}
