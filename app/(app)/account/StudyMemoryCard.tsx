"use client";

import { useState } from "react";
import type { ReaderProfileSettings, ReaderProfileView } from "@/lib/library/reader-profile";
import styles from "./page.module.css";

/**
 * Study memory (Reader Profile, Option A): lets the reader control what AI study tools
 * remember about their reading history, notes, and missed review cards, and inspect the
 * exact summary sent to Claude.
 */
export function StudyMemoryCard({ initial }: { initial: ReaderProfileView }) {
  const [profile, setProfile] = useState(initial);
  const [background, setBackground] = useState(initial.settings.background);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async (patch: Partial<ReaderProfileSettings>, savedMessage?: string) => {
    const before = profile;
    setError(null);
    setStatus(null);
    setSaving(true);
    setProfile((prev) => ({ ...prev, settings: { ...prev.settings, ...patch } }));
    const res = await fetch("/api/account/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => null);
    setSaving(false);
    if (res?.ok) {
      const updated = (await res.json()) as ReaderProfileView;
      setProfile(updated);
      setBackground(updated.settings.background);
      if (savedMessage) setStatus(savedMessage);
    } else {
      setProfile(before);
      setError("Not saved. Try again.");
    }
  };

  const bgDirty = background.trim() !== profile.settings.background;

  return (
    <section id="study-memory" className={styles.card} aria-labelledby="study-memory-title" data-testid="study-memory-card">
      <h2 id="study-memory-title" className={styles.cardTitle}>
        Study memory
      </h2>
      <p className={styles.cardText}>
        Lets Ask, Ask your library, What do I need to know?, and Explain it back tailor explanations to what you have read and what you missed in Daily review. Every
        factual claim still cites the book passages strictly.
      </p>

      <fieldset className={styles.choice}>
        <legend className={styles.choiceLegend}>Remember my reading</legend>
        <div className={styles.segment}>
          <button
            type="button"
            className={styles.segmentButton}
            aria-pressed={profile.settings.enabled}
            disabled={saving}
            onClick={() => void save({ enabled: true })}
          >
            On
          </button>
          <button
            type="button"
            className={styles.segmentButton}
            aria-pressed={!profile.settings.enabled}
            disabled={saving}
            onClick={() => void save({ enabled: false })}
          >
            Paused
          </button>
        </div>
      </fieldset>

      <div className={styles.choice}>
        <label htmlFor="study-memory-bg" className={styles.choiceLegend}>
          Your background (optional, one line)
        </label>
        <div className={styles.memoryRow}>
          <input
            id="study-memory-bg"
            type="text"
            maxLength={240}
            className={styles.memoryInput}
            placeholder="e.g. Scientist studying semiconductors, energy, and history of science"
            value={background}
            onChange={(e) => {
              setBackground(e.target.value);
              setStatus(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && bgDirty && !saving) {
                e.preventDefault();
                void save({ background }, "Saved.");
              }
            }}
          />
          <button
            type="button"
            className={styles.memorySave}
            disabled={!bgDirty || saving}
            onClick={() => void save({ background }, "Saved.")}
          >
            Save
          </button>
        </div>
      </div>

      <fieldset className={styles.choice}>
        <legend className={styles.choiceLegend}>Signals included automatically</legend>
        <div className={styles.signalList}>
          <label className={styles.signalPill}>
            <input
              type="checkbox"
              checked={profile.settings.includeBooks}
              disabled={!profile.settings.enabled || saving}
              onChange={(e) => void save({ includeBooks: e.target.checked })}
            />
            <span>Books &amp; progress ({profile.counts.books})</span>
          </label>
          <label className={styles.signalPill}>
            <input
              type="checkbox"
              checked={profile.settings.includeNotes}
              disabled={!profile.settings.enabled || saving}
              onChange={(e) => void save({ includeNotes: e.target.checked })}
            />
            <span>Recent highlights &amp; notes ({profile.counts.notes})</span>
          </label>
          <label className={styles.signalPill}>
            <input
              type="checkbox"
              checked={profile.settings.includeReviewGaps}
              disabled={!profile.settings.enabled || saving}
              onChange={(e) => void save({ includeReviewGaps: e.target.checked })}
            />
            <span>Review cards missed ({profile.counts.reviewGaps})</span>
          </label>
        </div>
      </fieldset>

      <details className={styles.previewDetails}>
        <summary className={styles.previewSummary}>Preview what the tutor sees</summary>
        <pre className={styles.previewBox} data-testid="study-memory-preview">
          {!profile.settings.enabled
            ? "Study memory is paused. No reader profile is sent to AI prompts."
            : profile.promptBlock || "Nothing recorded yet. Add a background line above, read a few pages, or make a highlight to build your study memory."}
        </pre>
      </details>

      {status ? <p className={styles.status}>{status}</p> : null}
      {error ? (
        <p className={styles.status} role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
