"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { AskResult, AskView, PassageView } from "@/lib/library/ask";
import type { CounterpointResult, CounterpointView } from "@/lib/library/counterpoint";
import { useStudyAngle } from "./StudyAngleContext";
import { StudyHeader, type StudyBadges, type StudyTab } from "./StudyTabs";
import own from "./AskPanel.module.css";
import styles from "./reader.module.css";
import { aiFetch } from "@/lib/own-keys";

type AskData = { estimate: number | null; latest: AskView | null; history?: AskView[]; fake: boolean; memoryEnabled?: boolean };
type CounterpointData = { estimate: number | null; history: CounterpointView[]; fake: boolean };

export type CounterpointSeed = {
  quote: string;
  cfi: string;
  prefix?: string;
  suffix?: string;
  chapter?: string;
};

const usd = (n: number) => (n < 0.01 ? "under $0.01" : `about $${n.toFixed(2)}`);
const when = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const PHONE = "(width <= 48rem)";

function formatCounterpointNote(item: CounterpointView): string {
  const pushback = item.paragraphs
    .map((para) => para.map((s) => ("cite" in s ? `[${s.cite}]` : s.text)).join(""))
    .join("\n\n");
  const lines = [`Counterpoint: ${pushback}`];
  if (item.assumptions.length) {
    lines.push("", "Assumptions to test:", ...item.assumptions.map((a) => `- ${a}`));
  }
  if (item.angleNote) {
    lines.push("", `Reading angle: ${item.angleNote}`);
  }
  return lines.join("\n");
}

/**
 * Ask this book (M21 + Study Wave 2 + Counterpoint Option A):
 * Pairs "Answer from book" with "Counterpoint" inside the docked Study column so the 2x3 Study tabs stay balanced.
 */
export function AskPanel({
  bookId,
  cfi,
  initialQuestion = "",
  initialMode = "ask",
  initialCounterpoint = null,
  onTab,
  onGo,
  onSaveCounterpointNote,
  badges,
}: {
  bookId: string;
  cfi?: string | null;
  initialQuestion?: string;
  initialMode?: "ask" | "counterpoint";
  initialCounterpoint?: CounterpointSeed | null;
  onTab: (tab: StudyTab) => void;
  onGo: (cfi: string, close: boolean) => void;
  onSaveCounterpointNote?: (input: { cfi: string; quote: string; prefix?: string; suffix?: string; body: string }) => Promise<void>;
  badges?: StudyBadges;
}) {
  const angleCtx = useStudyAngle();
  const angleActive = Boolean(angleCtx && angleCtx.angle.text.trim() && !angleCtx.angle.paused);

  const [mode, setMode] = useState<"ask" | "counterpoint">(initialMode);

  // Ask state
  const [data, setData] = useState<AskData | null>(null);
  const [question, setQuestion] = useState(initialQuestion);
  const [preferChapter, setPreferChapter] = useState(true);
  const [history, setHistory] = useState<AskView[]>([]);
  const [historyFilter, setHistoryFilter] = useState("");
  const [answer, setAnswer] = useState<AskView | null>(null);
  const [reused, setReused] = useState(false);
  const [missing, setMissing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [memoryOn, setMemoryOn] = useState<boolean | null>(null);
  const [memoryBusy, setMemoryBusy] = useState(false);

  // Counterpoint state
  const [cpData, setCpData] = useState<CounterpointData | null>(null);
  const [cpQuote, setCpQuote] = useState(initialCounterpoint?.quote ?? "");
  const [cpCfi, setCpCfi] = useState(initialCounterpoint?.cfi ?? "");
  const [cpPrefix, setCpPrefix] = useState(initialCounterpoint?.prefix ?? "");
  const [cpSuffix, setCpSuffix] = useState(initialCounterpoint?.suffix ?? "");
  const [cpChapter, setCpChapter] = useState(initialCounterpoint?.chapter ?? "");
  const [cpHistory, setCpHistory] = useState<CounterpointView[]>([]);
  const [cpCurrent, setCpCurrent] = useState<CounterpointView | null>(null);
  const [cpReused, setCpReused] = useState(false);
  const [cpBusy, setCpBusy] = useState(false);
  const [cpError, setCpError] = useState<string | null>(null);
  const [cpSavedIds, setCpSavedIds] = useState<Set<string>>(() => new Set());
  const [cpSavingNote, setCpSavingNote] = useState(false);

  const toggleMemory = async () => {
    if (memoryBusy || memoryOn === null) return;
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

  useEffect(() => {
    let live = true;
    aiFetch(`/api/books/${bookId}/ask`)
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as AskData & { error?: string };
        if (!live) return;
        if (!res.ok) return setError(body.error ?? "Ask could not be opened.");
        setData(body);
        if (typeof body.memoryEnabled === "boolean") setMemoryOn(body.memoryEnabled);
        const list = Array.isArray(body.history) && body.history.length ? body.history : body.latest ? [body.latest] : [];
        setHistory(list);
        setAnswer(list[0] ?? null);
      })
      .catch(() => live && setError("Ask could not be opened."));
    return () => {
      live = false;
    };
  }, [bookId]);

  useEffect(() => {
    if (mode !== "counterpoint" || cpData) return;
    let live = true;
    aiFetch(`/api/books/${bookId}/counterpoint`)
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as CounterpointData & { error?: string };
        if (!live) return;
        if (!res.ok) return setCpError(body.error ?? "Counterpoint could not be opened.");
        setCpData(body);
        const list = Array.isArray(body.history) ? body.history : [];
        setCpHistory(list);
        if (initialCounterpoint?.quote) {
          const norm = initialCounterpoint.quote.replace(/\s+/g, " ").trim().toLowerCase();
          const matched = list.find((h) => h.quote.replace(/\s+/g, " ").trim().toLowerCase() === norm);
          if (matched) setCpCurrent(matched);
        } else if (list[0]) {
          setCpCurrent(list[0]);
        }
      })
      .catch(() => live && setCpError("Counterpoint could not be opened."));
    return () => {
      live = false;
    };
  }, [bookId, mode, cpData, initialCounterpoint]);

  const ask = async () => {
    const q = question.trim();
    if (!q || busy) return;
    setBusy(true);
    setError(null);
    setMissing(null);
    try {
      const res = await aiFetch(`/api/books/${bookId}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: q, cfi: preferChapter && cfi ? cfi : undefined }),
      });
      const body = (await res.json().catch(() => ({}))) as AskResult & { error?: string };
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

  const runCounterpoint = async () => {
    const q = cpQuote.trim();
    if (q.length < 8 || cpBusy) return;
    setCpBusy(true);
    setCpError(null);
    try {
      const res = await aiFetch(`/api/books/${bookId}/counterpoint`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          quote: q,
          cfi: cpCfi || cfi || "",
          chapter: cpChapter,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as CounterpointResult & { error?: string };
      if (!res.ok) throw new Error(body.error ?? "Counterpoint failed. Try again.");
      setCpCurrent(body.item);
      setCpReused(body.reused);
      setCpHistory((prev) => [body.item, ...prev.filter((h) => h.id !== body.item.id)]);
    } catch (e) {
      setCpError((e as Error).message);
    } finally {
      setCpBusy(false);
    }
  };

  const saveCurrentNote = async () => {
    if (!cpCurrent || !onSaveCounterpointNote || cpSavingNote || cpSavedIds.has(cpCurrent.id)) return;
    setCpSavingNote(true);
    setCpError(null);
    try {
      await onSaveCounterpointNote({
        cfi: cpCurrent.cfi || cpCfi,
        quote: cpCurrent.quote,
        prefix: cpCurrent.quote === initialCounterpoint?.quote ? cpPrefix : "",
        suffix: cpCurrent.quote === initialCounterpoint?.quote ? cpSuffix : "",
        body: formatCounterpointNote(cpCurrent),
      });
      setCpSavedIds((prev) => new Set(prev).add(cpCurrent.id));
    } catch (e) {
      setCpError((e as Error).message || "Could not save note.");
    } finally {
      setCpSavingNote(false);
    }
  };

  const go = (p: PassageView) => onGo(p.cfi, window.matchMedia(PHONE).matches);
  const passage = (n: number) => answer?.passages.find((p) => p.n === n);
  const cited = answer ? [...answer.cited].sort((a, b) => a - b).flatMap((n) => passage(n) ?? []) : [];
  const cpPassage = (n: number) => cpCurrent?.passages.find((p) => p.n === n);
  const cpCited = cpCurrent ? [...cpCurrent.cited].sort((a, b) => a - b).flatMap((n) => cpPassage(n) ?? []) : [];
  const fq = historyFilter.trim().toLowerCase();
  const visibleHistory = fq ? history.filter((h) => h.question.toLowerCase().includes(fq)) : history;

  return (
    <section className={styles.panel} aria-label="Ask this book">
      <StudyHeader title="Ask this book" current="ask" onPick={onTab} badges={badges} />
      <div className={own.modeSwitch} role="group" aria-label="Ask mode">
        <button
          type="button"
          className={own.modeBtn}
          aria-pressed={mode === "ask"}
          onClick={() => setMode("ask")}
        >
          Answer from book
        </button>
        <button
          type="button"
          className={own.modeBtn}
          aria-pressed={mode === "counterpoint"}
          onClick={() => setMode("counterpoint")}
        >
          Counterpoint
        </button>
      </div>

      {mode === "ask" ? (
        <>
          <form
            className={own.form}
            onSubmit={(e) => {
              e.preventDefault();
              void ask();
            }}
          >
            <label htmlFor="ask-question" className={styles.groupLabel}>
              Your question
            </label>
            <textarea
              id="ask-question"
              className={own.question}
              rows={3}
              maxLength={300}
              value={question}
              placeholder="What does the book say about…"
              aria-describedby="ask-how"
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void ask();
                }
              }}
            />
            <p id="ask-how" className={styles.hint}>
              Answered by AI only from this book’s own paragraphs, with a link to each place it used.
            </p>
            {cfi ? (
              <label className={own.boostToggle}>
                <input type="checkbox" checked={preferChapter} onChange={(e) => setPreferChapter(e.target.checked)} />
                Prioritize current chapter
              </label>
            ) : null}
            {memoryOn !== null ? (
              <div className={own.memoryRow}>
                <span>
                  {memoryOn ? "Using study memory" : "Study memory paused"}
                  {angleActive ? " + book angle" : ""}
                </span>
                <button type="button" className={own.memoryBtn} disabled={memoryBusy} onClick={() => void toggleMemory()}>
                  {memoryOn ? "Pause" : "Turn on"}
                </button>
                <Link href="/account#study-memory" className={own.memoryLink}>
                  Edit
                </Link>
              </div>
            ) : null}
            {!data && !error ? <p className={styles.hint}>Opening…</p> : null}
            {data && data.estimate === null ? (
              <p className={styles.hint}>No AI key for new answers here: add your own Anthropic key in Reading settings (Aa). Answers already saved stay free.</p>
            ) : null}
            {data && data.estimate !== null ? (
              <div className={styles.noteActions}>
                <button type="submit" className={styles.primaryTool} disabled={busy || !question.trim()}>
                  {busy ? "Reading the book…" : `Ask (${usd(data.estimate)})`}
                </button>
              </div>
            ) : null}
          </form>
          {error ? (
            <p className={styles.formError} role="alert">
              {error}
            </p>
          ) : null}
          {missing ? (
            <p className={styles.hint} role="status">
              No paragraph of this book has the words of “{missing}”, so nothing was asked and nothing was spent. Try the words
              the author might use.
            </p>
          ) : null}
          {answer && !missing ? (
            <div className={own.result}>
              <p className={own.asked}>
                <span className="visually-hidden">You asked: </span>“{answer.question}”
              </p>
              <aside className={styles.machine} aria-label="Machine-written answer" data-testid="ask-answer">
                <p className={styles.machineLabel}>Answer from the book · written by {data?.fake ? "the test AI" : "AI"}</p>
                {answer.paragraphs.map((para, i) => (
                  <p key={i}>
                    {para.map((s, j) =>
                      "cite" in s ? (
                        <button key={j} type="button" className={own.cite} onClick={() => passage(s.cite) && go(passage(s.cite)!)}>
                          [{s.cite}]<span className="visually-hidden"> go to passage {s.cite}</span>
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
                <div className={own.sources}>
                  <p className={styles.groupLabel}>From the book</p>
                  <ol className={own.sourceList} data-testid="ask-passages">
                    {cited.map((p) => (
                      <li key={p.n}>
                        <button type="button" className={own.source} onClick={() => go(p)}>
                          <span className={own.sourceWhere}>
                            <span className={own.sourceNumber}>[{p.n}]</span> {p.chapter || "The book’s text"}
                          </span>
                          <span className={own.excerpt}>{p.excerpt}</span>
                        </button>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}
            </div>
          ) : null}
          {history.length > 1 ? (
            <div className={own.history} data-testid="ask-history">
              <div className={own.historyHead}>
                <span className={styles.groupLabel}>Past questions ({history.length})</span>
                {history.length >= 3 ? (
                  <input
                    type="search"
                    className={own.historyFilter}
                    value={historyFilter}
                    onChange={(e) => setHistoryFilter(e.target.value)}
                    placeholder="Filter history…"
                    aria-label="Filter past questions"
                  />
                ) : null}
              </div>
              {visibleHistory.length ? (
                <ul className={own.historyList}>
                  {visibleHistory.map((h) => (
                    <li key={h.id}>
                      <button
                        type="button"
                        className={own.historyItem}
                        aria-current={answer?.id === h.id ? "true" : undefined}
                        onClick={() => {
                          setAnswer(h);
                          setMissing(null);
                          setReused(false);
                        }}
                      >
                        <span className={own.historyQ}>{h.question}</span>
                        <span className={own.historyDate}>{shortDate(h.provenance.createdAt)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.hint}>No saved questions match “{historyFilter}”.</p>
              )}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <form
            className={own.form}
            onSubmit={(e) => {
              e.preventDefault();
              void runCounterpoint();
            }}
          >
            <label htmlFor="counterpoint-quote" className={styles.groupLabel}>
              Passage to challenge
            </label>
            <textarea
              id="counterpoint-quote"
              className={own.question}
              rows={3}
              maxLength={800}
              value={cpQuote}
              placeholder="Select a claim in the book and press Counterpoint, or paste a sentence here…"
              aria-describedby="counterpoint-how"
              onChange={(e) => {
                setCpQuote(e.target.value);
                if (e.target.value !== initialCounterpoint?.quote) {
                  setCpCfi("");
                  setCpPrefix("");
                  setCpSuffix("");
                  setCpChapter("");
                }
              }}
            />
            <p id="counterpoint-how" className={styles.hint}>
              Tests the claim with the strongest pushback and unstated assumptions, citing related passages from this book when they qualify it.
            </p>
            {!cpData && !cpError ? <p className={styles.hint}>Opening…</p> : null}
            {cpData && cpData.estimate === null ? (
              <p className={styles.hint}>No AI key for new counterpoints here: add your own Anthropic key in Reading settings (Aa). Saved counterpoints stay free.</p>
            ) : null}
            {cpData && cpData.estimate !== null ? (
              <div className={styles.noteActions}>
                <button type="submit" className={styles.primaryTool} disabled={cpBusy || cpQuote.trim().length < 8}>
                  {cpBusy ? "Testing the claim…" : `Challenge passage (${usd(cpData.estimate)})`}
                </button>
              </div>
            ) : null}
          </form>
          {cpError ? (
            <p className={styles.formError} role="alert">
              {cpError}
            </p>
          ) : null}
          {cpCurrent ? (
            <div className={own.result}>
              <p className={own.asked}>“{cpCurrent.quote}”</p>
              <aside className={styles.machine} aria-label="Counterpoint" data-testid="counterpoint-result">
                <p className={styles.machineLabel}>
                  Counterpoint · written by {cpData?.fake ? "the test AI" : "AI"}
                  {angleActive ? " · using book angle" : ""}
                </p>
                {cpCurrent.paragraphs.map((para, i) => (
                  <p key={i}>
                    {para.map((s, j) =>
                      "cite" in s ? (
                        <button key={j} type="button" className={own.cite} onClick={() => cpPassage(s.cite) && go(cpPassage(s.cite)!)}>
                          [{s.cite}]<span className="visually-hidden"> go to passage {s.cite}</span>
                        </button>
                      ) : (
                        <span key={j}>{s.text}</span>
                      ),
                    )}
                  </p>
                ))}
                {cpCurrent.assumptions.length ? (
                  <>
                    <p className={styles.groupLabel}>Assumptions to test</p>
                    <ul className={own.assumptions}>
                      {cpCurrent.assumptions.map((a, i) => (
                        <li key={i}>{a}</li>
                      ))}
                    </ul>
                  </>
                ) : null}
                {cpCurrent.angleNote ? <p className={own.angleCallout}>{cpCurrent.angleNote}</p> : null}
                <p className={styles.provenance}>
                  {cpCurrent.provenance.model} · {when(cpCurrent.provenance.createdAt)} · $
                  {cpCurrent.provenance.costUsd.toFixed(cpCurrent.provenance.costUsd < 0.01 ? 4 : 2)}
                  {cpReused ? " · challenged before, so this time free" : ""}
                </p>
              </aside>
              {onSaveCounterpointNote ? (
                <div className={styles.noteActions}>
                  {cpSavedIds.has(cpCurrent.id) ? (
                    <span className={own.savedBadge} role="status">
                      Saved to Notes
                    </span>
                  ) : (
                    <button type="button" className={styles.primaryTool} disabled={cpSavingNote} onClick={() => void saveCurrentNote()}>
                      {cpSavingNote ? "Saving…" : "Save as note"}
                    </button>
                  )}
                </div>
              ) : null}
              {cpCited.length ? (
                <div className={own.sources}>
                  <p className={styles.groupLabel}>Related passages in this book</p>
                  <ol className={own.sourceList} data-testid="counterpoint-passages">
                    {cpCited.map((p) => (
                      <li key={p.n}>
                        <button type="button" className={own.source} onClick={() => go(p)}>
                          <span className={own.sourceWhere}>
                            <span className={own.sourceNumber}>[{p.n}]</span> {p.chapter || "The book’s text"}
                          </span>
                          <span className={own.excerpt}>{p.excerpt}</span>
                        </button>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}
            </div>
          ) : null}
          {cpHistory.length > 0 ? (
            <div className={own.history} data-testid="counterpoint-history">
              <div className={own.historyHead}>
                <span className={styles.groupLabel}>Saved counterpoints ({cpHistory.length})</span>
              </div>
              <ul className={own.historyList}>
                {cpHistory.map((h) => (
                  <li key={h.id}>
                    <button
                      type="button"
                      className={own.historyItem}
                      aria-current={cpCurrent?.id === h.id ? "true" : undefined}
                      onClick={() => {
                        setCpCurrent(h);
                        setCpQuote(h.quote);
                        setCpCfi(h.cfi);
                        setCpChapter(h.chapter);
                        setCpReused(false);
                      }}
                    >
                      <span className={own.historyQ}>{h.quote}</span>
                      <span className={own.historyDate}>{shortDate(h.provenance.createdAt)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
