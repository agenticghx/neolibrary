"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import type { BookAngle } from "@/lib/library/book-angle";
import styles from "./reader.module.css";
import own from "./StudyTabs.module.css";

const MAX_ANGLE_CHARS = 240;

const PRESETS = [
  { label: "Read critically", text: "Challenge causal claims, flag unstated assumptions, and separate evidence from speculation." },
  { label: "Focus on mechanisms", text: "Explain concrete mechanisms, trade-offs, and failure modes in plain steps." },
  { label: "Connect to my work", text: "Highlight methods, analogies, and blind spots relevant to my own research." },
] as const;

type StudyAngleCtx = {
  angle: BookAngle;
  busy: boolean;
  onSave: (patch: Partial<BookAngle>) => Promise<boolean>;
};

const Ctx = createContext<StudyAngleCtx | null>(null);

export function StudyAngleProvider({
  angle,
  busy = false,
  onSave,
  children,
}: {
  angle: BookAngle;
  busy?: boolean;
  onSave: (patch: Partial<BookAngle>) => Promise<boolean>;
  children: ReactNode;
}) {
  return <Ctx.Provider value={{ angle, busy, onSave }}>{children}</Ctx.Provider>;
}

export function useStudyAngle(): StudyAngleCtx | null {
  return useContext(Ctx);
}

/**
 * Quiet 1-line per-book reading angle strip rendered inside the sticky StudyHeader (Option A).
 * Invisible for visitors (no provider). Lets the reader set, edit, pause, or clear why they are
 * reading this specific book, shaping Ask, Counterpoint, Need to know, Test yourself, and Explain it back.
 */
export function BookAngleStrip() {
  const ctx = useStudyAngle();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  if (!ctx) return null;
  const { angle, busy, onSave } = ctx;
  const hasAngle = Boolean(angle.text.trim());

  const openEditor = () => {
    setDraft(angle.text);
    setError(null);
    setEditing(true);
  };

  const submit = async (nextText: string) => {
    setError(null);
    const ok = await onSave({ text: nextText, paused: false });
    if (ok) setEditing(false);
    else setError("Could not save reading angle. Try again.");
  };

  const togglePause = async () => {
    setError(null);
    const ok = await onSave({ paused: !angle.paused });
    if (!ok) setError("Could not update reading angle.");
  };

  return (
    <div className={own.angleStrip} data-testid="book-angle-strip">
      <div className={own.angleRow}>
        <span className={own.angleLabel}>Reading angle · this book</span>
        <div className={own.angleActions}>
          {hasAngle && !editing ? (
            <button type="button" className={own.angleLink} disabled={busy} onClick={() => void togglePause()}>
              {angle.paused ? "Resume" : "Pause"}
            </button>
          ) : null}
          {editing ? (
            <button type="button" className={own.angleLink} disabled={busy} onClick={() => setEditing(false)}>
              Cancel
            </button>
          ) : (
            <button type="button" className={own.angleLink} disabled={busy} onClick={openEditor}>
              {hasAngle ? "Edit" : "+ Set angle"}
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <form
          className={own.angleEditor}
          onSubmit={(e) => {
            e.preventDefault();
            void submit(draft);
          }}
        >
          <label htmlFor="book-angle-input" className="visually-hidden">
            Reading angle for this book
          </label>
          <textarea
            id="book-angle-input"
            className={own.angleInput}
            rows={2}
            maxLength={MAX_ANGLE_CHARS}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Why are you reading this book? (e.g., test the methodology, compare with my work)"
            autoFocus
          />
          <div className={own.anglePresets} role="group" aria-label="Angle presets">
            {PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                className={own.presetPill}
                disabled={busy}
                onClick={() => setDraft(p.text)}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className={own.angleBtns}>
            {hasAngle || draft.trim() ? (
              <button
                type="button"
                className={styles.tool}
                disabled={busy}
                onClick={() => {
                  setDraft("");
                  void submit("");
                }}
              >
                Clear
              </button>
            ) : null}
            <button type="submit" className={styles.primaryTool} disabled={busy}>
              {busy ? "Saving…" : "Save angle"}
            </button>
          </div>
        </form>
      ) : hasAngle ? (
        <p className={`${own.angleText} ${angle.paused ? own.anglePaused : ""}`}>{angle.text}</p>
      ) : null}

      {error ? (
        <p className={styles.formError} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
