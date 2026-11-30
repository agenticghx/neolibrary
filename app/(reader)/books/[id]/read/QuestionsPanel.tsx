"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { STYLE_NAMES, type Style } from "@/lib/library/levels";
import { StudyHeader, VISITOR_TABS, type StudyBadges, type StudyTab } from "./StudyTabs";
import type { QuestionsView } from "@/lib/library/questions";
import styles from "./reader.module.css";
import { AiNote } from "./AiNote";
import { aiFetch } from "@/lib/own-keys";

type Data = {
  chapter: { id: string; label: string };
  versions: QuestionsView[];
  marks: Record<string, boolean>;
  style: Style;
  estimate: number | null;
  fake: boolean;
};

const TYPE_LABEL = { recall: "Recall", understanding: "Understanding", application: "Application" } as const;
const usd = (n: number) => (n < 0.01 ? "under $0.01" : `about $${n.toFixed(2)}`);
/**
 * Question bank for the chapter being read (M6): answers stay hidden until
 * asked for; the reader marks each one right or wrong.
 */
export function QuestionsPanel({ bookId, cfi, onTab, visitor = false, badges }: { bookId: string; cfi: string; onTab: (tab: StudyTab) => void; visitor?: boolean; badges?: StudyBadges }) {
  const [data, setData] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<Set<number>>(new Set());
  const [filter, setFilter] = useState<"all" | "missed" | "todo">("all");
  const [at] = useState(cfi);

  const show = useCallback((res: Response, body: Data & { error?: string }) => {
    if (!res.ok) setError(body.error ?? "This chapter has no questions.");
    else setData(body);
  }, []);

  useEffect(() => {
    let live = true;
    aiFetch(`/api/books/${bookId}/questions?${new URLSearchParams({ cfi: at })}`)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (live) show(res, body);
      })
      .catch(() => live && setError("This chapter could not be loaded."));
    return () => {
      live = false;
    };
  }, [bookId, at, show]);

  const ask = async (fresh: boolean) => {
    if (!data) return;
    setBusy(true);
    setError(null);
    try {
      const res = await aiFetch(`/api/books/${bookId}/questions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chapterId: data.chapter.id, fresh }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "That did not work. Try again.");
      setShown(new Set());
      setData((d) => (d ? { ...d, versions: [...d.versions.filter((v) => v.id !== body.generation.id), body.generation] } : d));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const mark = async (generationId: string, index: number, correct: boolean) => {
    if (!data) return;
    const key = `${generationId}:${index}`;
    const had = Object.hasOwn(data.marks, key);
    const prev = data.marks[key];
    setData((d) => (d ? { ...d, marks: { ...d.marks, [key]: correct } } : d));
    if (visitor) return; // M34: a visitor's marks stay on this page; nothing is saved for them
    const revert = () =>
      setData((d) => {
        if (!d) return d;
        const next = { ...d.marks };
        if (had) next[key] = prev;
        else delete next[key];
        return { ...d, marks: next };
      });
    try {
      const res = await fetch(`/api/books/${bookId}/questions/marks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ generationId, index, correct }),
      });
      if (res.ok) {
        const body = await res.json();
        setData((d) => (d ? { ...d, marks: body.marks } : d));
      } else {
        revert();
        setError("The mark was not saved. Try again.");
      }
    } catch {
      revert();
      setError("The mark was not saved. Try again.");
    }
  };

  const mine = data?.versions.filter((v) => v.style === data.style) ?? [];
  const bank = mine.at(-1);
  const markOf = (i: number) => (bank && data ? data.marks[`${bank.id}:${i}`] : undefined);
  const right = bank?.questions.filter((q) => markOf(q.index) === true).length ?? 0;
  const wrong = bank?.questions.filter((q) => markOf(q.index) === false).length ?? 0;
  const todo = (bank?.questions.length ?? 0) - right - wrong;
  const visibleQuestions = (bank?.questions ?? []).filter((q) => {
    if (filter === "missed") return markOf(q.index) === false;
    if (filter === "todo") return markOf(q.index) === undefined;
    return true;
  });

  return (
    <section className={styles.panel} aria-label="Test yourself">
      <StudyHeader title="Test yourself" current="questions" onPick={onTab} only={visitor ? VISITOR_TABS : undefined} badges={badges} />
      {!data && !error ? <p className={styles.hint}>Finding the chapter…</p> : null}
      {data ? (
        <p className={styles.groupLabel}>
          {data.chapter.label} · {STYLE_NAMES[data.style]}
        </p>
      ) : null}
      {data && !bank ? (
        <>
          <p className={styles.hint}>
            Nine questions on this chapter, to check you understood it: recall, understanding and application. Answers stay
            hidden until you ask.
          </p>
          {data.estimate === null ? (
            <p className={styles.hint}>No AI key for new answers here: add your own Anthropic key in Reading settings (Aa). Answers already saved stay free.</p>
          ) : (
            <div className={styles.noteActions}>
              <button type="button" className={styles.primaryTool} disabled={busy} onClick={() => void ask(false)}>
                {busy ? "Writing questions…" : `Make questions (${usd(data.estimate)})`}
              </button>
            </div>
          )}
        </>
      ) : null}
      {error ? (
        <p className={styles.formError} role="alert">
          {error}
        </p>
      ) : null}
      {data && bank ? (
        <>
          <p className={styles.score} aria-live="polite" data-testid="question-score">
            {right} right · {wrong} wrong · {todo} to go
          </p>
          {!visitor ? (
            <p className={styles.reviewHint}>
              These questions join tomorrow’s <Link href="/review">Daily review</Link> automatically.
            </p>
          ) : null}
          {right > 0 || wrong > 0 ? (
            <div className={styles.questionFilters} role="group" aria-label="Filter questions">
              <button type="button" className={styles.filterPill} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
                All ({bank.questions.length})
              </button>
              <button type="button" className={styles.filterPill} aria-pressed={filter === "missed"} onClick={() => setFilter("missed")}>
                Missed ({wrong})
              </button>
              <button type="button" className={styles.filterPill} aria-pressed={filter === "todo"} onClick={() => setFilter("todo")}>
                To go ({todo})
              </button>
            </div>
          ) : null}
          <aside className={`${styles.machine} ${styles.machineNoted}`} aria-label="Machine-written questions" data-testid="questions">
            <p className={styles.machineLabel}>Question bank · written by {data.fake ? "the test AI" : "AI"}</p>
            {visibleQuestions.length ? (
              <ol className={styles.questions}>
                {visibleQuestions.map((q) => {
                const m = markOf(q.index);
                return (
                  <li key={q.index} className={styles.question}>
                    <p className={styles.questionType}>{TYPE_LABEL[q.type]}</p>
                    <p>{q.question}</p>
                    {shown.has(q.index) ? (
                      <>
                        <p className={styles.answer}>{q.answer}</p>
                        <div className={styles.markRow} role="group" aria-label="Your mark">
                          <button type="button" className={styles.markButton} aria-pressed={m === true} onClick={() => void mark(bank.id, q.index, true)}>
                            I got it right
                          </button>
                          <button type="button" className={styles.markButton} aria-pressed={m === false} onClick={() => void mark(bank.id, q.index, false)}>
                            I got it wrong
                          </button>
                        </div>
                      </>
                    ) : (
                      <button type="button" className={styles.tool} onClick={() => setShown(new Set(shown).add(q.index))}>
                        Show answer
                      </button>
                    )}
                  </li>
                );
              })}
              </ol>
            ) : (
              <p className={styles.hint}>
                {filter === "missed" ? "No missed questions in this chapter." : "Every question in this chapter has been marked."}
              </p>
            )}
            <AiNote ste={bank.ste} provenance={bank.provenance} />
          </aside>
          <div className={styles.versionRow}>
            <span className={styles.versionCount}>{mine.length === 1 ? "Saved questions" : `Latest of ${mine.length} sets`}</span>
            <button type="button" className={styles.tool} disabled={busy || data.estimate === null} onClick={() => void ask(true)}>
              {busy ? "Writing…" : "New questions"}
            </button>
          </div>
        </>
      ) : null}
    </section>
  );
}
