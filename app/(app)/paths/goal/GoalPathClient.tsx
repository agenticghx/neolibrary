"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { DraftedPath, DraftedPathSection } from "@/lib/library/path-from-goal";
import { aiFetch } from "@/lib/own-keys";
import styles from "./page.module.css";

const usd = (n: number) => (n < 0.01 ? "under $0.01" : `about $${n.toFixed(2)}`);

const WEEK_OPTIONS = [
  { value: 2, label: "2 weeks" },
  { value: 3, label: "3 weeks" },
  { value: 4, label: "1 month" },
  { value: 6, label: "6 weeks" },
];

const MINUTE_OPTIONS = [
  { value: 15, label: "15 min/day" },
  { value: 25, label: "25 min/day" },
  { value: 45, label: "45 min/day" },
  { value: 60, label: "60 min/day" },
];

export function GoalPathClient(props: {
  wpm: number;
  measuredPace: boolean;
  totalBooks: number;
  memoryEnabled: boolean;
  initialEstimate: number | null;
  fake: boolean;
}) {
  const router = useRouter();
  const [goal, setGoal] = useState("");
  const [weeks, setWeeks] = useState(3);
  const [minutesPerDay, setMinutesPerDay] = useState(25);
  const [draft, setDraft] = useState<DraftedPath | null>(null);
  const [title, setTitle] = useState("");
  const [sections, setSections] = useState<DraftedPathSection[]>([]);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const totalDays = weeks * 7;
  const totalHours = ((totalDays * minutesPerDay) / 60).toFixed(1);
  const approxKWords = Math.round((totalDays * minutesPerDay * props.wpm) / 1000);

  const onDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = goal.trim();
    if (!q || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await aiFetch("/api/paths/goal", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ goal: q, weeks, minutesPerDay }),
      });
      const body = (await res.json().catch(() => ({}))) as DraftedPath & { error?: string };
      if (!res.ok) throw new Error(body.error ?? "Could not draft a path. Try again.");
      setDraft(body);
      setTitle(body.title);
      setSections(body.sections);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const removeItem = (secIndex: number, itemIndex: number) => {
    setSections((prev) =>
      prev
        .map((s, si) => (si === secIndex ? { ...s, items: s.items.filter((_, ii) => ii !== itemIndex) } : s))
        .filter((s) => s.items.length > 0),
    );
  };

  const onSave = async () => {
    if (!draft || !sections.length || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/paths/goal", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: title.trim() || draft.title,
          description: draft.description,
          sections: sections.map((s) => ({
            title: s.title,
            items: s.items.map((it) => ({
              bookId: it.bookId,
              title: it.title,
              author: it.author,
              note: it.note,
            })),
          })),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { slug?: string; error?: string };
      if (!res.ok || !body.slug) throw new Error(body.error ?? "Could not save this path. Try again.");
      router.push(`/paths/${body.slug}`);
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  };

  const totalItems = sections.reduce((sum, s) => sum + s.items.length, 0);

  return (
    <main className={styles.main}>
      <div className={styles.topRow}>
        <p className={styles.eyebrow}>Paths · Plan from a goal</p>
        <Link href="/paths" className={styles.backLink}>
          Back to Paths
        </Link>
      </div>
      <h1 className={styles.title}>Build a reading path from a goal</h1>
      <p className={styles.lede}>
        Describe what you want to understand. Neolibrary sizes the plan to your reading speed and builds it around the books and papers already on your shelf.
      </p>

      <form className={styles.card} onSubmit={(e) => void onDraft(e)}>
        <div className={styles.field}>
          <label htmlFor="goal-input" className={styles.label}>
            What do you want to understand?
          </label>
          <textarea
            id="goal-input"
            className={styles.textarea}
            rows={3}
            maxLength={400}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="e.g. Understand how semiconductor supply chains and electrical grid bottlenecks shape industrial power."
          />
        </div>

        <fieldset className={styles.field}>
          <legend className={styles.label}>Timeframe</legend>
          <div className={styles.pillRow}>
            {WEEK_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={styles.pill}
                aria-pressed={weeks === opt.value}
                onClick={() => setWeeks(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className={styles.field}>
          <legend className={styles.label}>Daily reading budget</legend>
          <div className={styles.pillRow}>
            {MINUTE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={styles.pill}
                aria-pressed={minutesPerDay === opt.value}
                onClick={() => setMinutesPerDay(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </fieldset>

        <div className={styles.paceStrip} data-testid="goal-pace-strip">
          <span>
            {props.measuredPace ? "Your measured pace:" : "Estimated pace:"} <strong>{props.wpm} wpm</strong>
          </span>
          <span>
            Budget: <strong>{totalHours} hrs</strong> (~{approxKWords}k words across {totalDays} days)
          </span>
        </div>

        <div className={styles.actions}>
          <button type="submit" className={styles.primaryBtn} disabled={busy || goal.trim().length < 5}>
            {busy
              ? "Drafting path..."
              : props.initialEstimate !== null
                ? `Draft path (${usd(props.initialEstimate)})`
                : "Draft path"}
          </button>
          <span className={styles.meta}>
            {props.memoryEnabled ? "Using study memory" : "Study memory paused"} · {props.totalBooks}{" "}
            {props.totalBooks === 1 ? "title" : "titles"} on your shelf
            {props.fake ? " · Test AI" : ""}
          </span>
        </div>

        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
      </form>

      {draft ? (
        <section className={styles.card} aria-labelledby="draft-heading" data-testid="goal-draft-preview">
          <div className={styles.previewHead}>
            <div className={styles.field}>
              <label htmlFor="draft-title" id="draft-heading" className={styles.label}>
                Drafted path title
              </label>
              <input
                id="draft-title"
                type="text"
                className={styles.titleInput}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={120}
              />
            </div>
            <button type="button" className={styles.primaryBtn} disabled={saving || totalItems === 0} onClick={() => void onSave()}>
              {saving ? "Saving..." : `Save as Path (${totalItems})`}
            </button>
          </div>
          <p className={styles.desc}>
            {draft.description}
            {draft.reused ? " (Re-served from cache at no cost.)" : ""}
          </p>

          <div className={styles.sectionList}>
            {sections.map((sec, si) => {
              const secDays = sec.items.reduce((acc, it) => acc + it.estimatedDays, 0);
              return (
                <div key={`${sec.title}-${si}`} className={styles.sectionBlock}>
                  <div className={styles.sectionHead}>
                    <h2 className={styles.sectionTitle}>{sec.title}</h2>
                    <span className={styles.meta}>
                      ~{secDays} {secDays === 1 ? "day" : "days"}
                    </span>
                  </div>
                  <ul className={styles.itemList}>
                    {sec.items.map((it, ii) => (
                      <li key={`${it.title}-${ii}`} className={styles.itemCard}>
                        <div className={styles.itemBody}>
                          <p className={styles.itemTitle}>
                            {it.title}
                            <span className={it.onShelf ? styles.badgeShelf : styles.badgeAdd}>
                              {it.onShelf ? "On your shelf" : "Not on shelf yet"}
                            </span>
                          </p>
                          <p className={styles.meta}>
                            {it.author} · ~{it.estimatedDays} {it.estimatedDays === 1 ? "day" : "days"}
                            {it.progressPct > 0 ? ` · ${it.progressPct}% read` : ""}
                          </p>
                          {it.note ? <p className={styles.itemNote}>{it.note}</p> : null}
                        </div>
                        <button type="button" className={styles.removeBtn} onClick={() => removeItem(si, ii)}>
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </main>
  );
}
