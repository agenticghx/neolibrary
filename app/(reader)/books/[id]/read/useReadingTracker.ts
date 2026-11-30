"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FocusReport } from "@/lib/library/reading-stats";
import {
  ReadingPaceEngine,
  countWords,
  textComplexity,
  type BookPaceData,
  type PaceSnapshot,
} from "@/lib/reader/reading-speed";

/** No input or page turn for this long means the reader has stopped reading. */
export const IDLE_MS = 2 * 60 * 1000;
/** When idle triggers, keep at most this much final reading grace and roll back the dead tail. */
const IDLE_GRACE_MS = 15 * 1000;
const FLUSH_MS = 30 * 1000;
/** A page reported this soon after the last one, with no key or tap between, is the same page re-laid out. */
const SETTLE_MS = 1500;

/** The chapter a page belongs to: its link in the contents, its title, and how far into the book it is (0 to 1). */
export type PageChapter = { key: string; label: string; position: number };

type ChapterTally = { label: string; position: number; activeMs: number; pages: Map<string, number> };

/**
 * Honest reading time & adaptive pace (M10 + Adaptive Bayesian Pace Engine):
 * - The clock runs only while the tab is visible, something happened in the last two minutes,
 *   reading aloud is not playing, and no study/notes side panel is blocking reading.
 * - If the reader goes idle (> 2 min), the dead tail beyond 15 s is rolled back instead of inflating time.
 * - Each completed page dwell is fed into ReadingPaceEngine (Bayesian prior + Huber pause damping +
 *   complexity adjustment). Rapid skim flips (< 1.5 s or > 900 WPM) are ignored by both live pace and
 *   the sitting's reported word count so flipping past figures never poisons /stats WPM.
 */
export function useReadingTracker(
  bookId: string,
  listening: boolean,
  focus: FocusReport | null = null,
  enabled = true,
  paceData: BookPaceData | null = null,
  initialFraction = 0,
  pausedForPanel = false,
) {
  const engineRef = useRef<ReadingPaceEngine | null>(null);
  const paceDataRef = useRef(paceData);
  useEffect(() => {
    paceDataRef.current = paceData;
  }, [paceData]);

  const [pace, setPace] = useState<PaceSnapshot | null>(() =>
    paceData ? new ReadingPaceEngine(paceData.prior).snapshot(paceData, { fraction: initialFraction }) : null,
  );

  const state = useRef({
    id: "",
    startedAt: "",
    activeMs: 0,
    pendingIdleMs: 0,
    idleRolledBack: false,
    pages: new Map<string, number>(),
    chapters: new Map<string, ChapterTally>(),
    chapter: "",
    lastPage: "",
    lastPageAt: 0,
    lastPageWords: 0,
    lastPageText: "",
    pageActiveMs: 0,
    fraction: initialFraction,
    inputSincePage: false,
    lastActivity: 0,
    lastTick: 0,
    lastFlush: 0,
    sent: "",
    keepaliveSent: "",
  });

  const listeningRef = useRef(listening);
  useEffect(() => {
    listeningRef.current = listening;
  }, [listening]);

  const pausedForPanelRef = useRef(pausedForPanel);
  useEffect(() => {
    pausedForPanelRef.current = pausedForPanel;
  }, [pausedForPanel]);

  const focusRef = useRef(focus);

  const flush = useCallback(
    (keepalive = false) => {
      const s = state.current;
      if (!enabled || !s.id) return;
      const words = [...s.pages.values()].reduce((a, b) => a + b, 0);
      const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
      const chapters = [...s.chapters].map(([key, c]) => ({
        key,
        label: c.label,
        position: c.position,
        activeSeconds: Math.floor(c.activeMs / 1000),
        words: sum(c.pages),
      }));
      const body = JSON.stringify({
        sessionId: s.id,
        startedAt: s.startedAt,
        activeSeconds: Math.floor(s.activeMs / 1000),
        words,
        pages: s.pages.size,
        chapters,
        focus: focusRef.current ?? undefined,
      });
      // A save on leaving (keepalive) still goes after a timed save of the same totals (which the leaving may have
      // cut off), but visibilitychange and pagehide firing back-to-back do not send two identical keepalive requests.
      if (keepalive ? body === s.keepaliveSent : body === s.sent) return;
      s.sent = body;
      s.keepaliveSent = keepalive ? body : "";
      void fetch(`/api/books/${bookId}/reading`, { method: "POST", headers: { "content-type": "application/json" }, body, keepalive }).catch(() => {
        s.sent = "";
        s.keepaliveSent = "";
      });
    },
    [bookId, enabled],
  );

  useEffect(() => {
    const s = state.current;
    const now = Date.now();
    s.id = crypto.randomUUID();
    s.startedAt = new Date(now).toISOString();
    s.lastActivity = now;
    s.lastTick = now;
    s.lastFlush = now;

    const rollbackIdleTail = () => {
      if (s.idleRolledBack || s.pendingIdleMs <= IDLE_GRACE_MS) return;
      const excess = s.pendingIdleMs - IDLE_GRACE_MS;
      s.activeMs = Math.max(0, s.activeMs - excess);
      s.pageActiveMs = Math.max(0, s.pageActiveMs - excess);
      const chapter = s.chapters.get(s.chapter);
      if (chapter) chapter.activeMs = Math.max(0, chapter.activeMs - excess);
      s.pendingIdleMs = 0;
      s.idleRolledBack = true;
    };

    const timer = setInterval(() => {
      const t = Date.now();
      const step = Math.min(t - s.lastTick, 2000);
      s.lastTick = t;
      if (document.visibilityState === "visible" && !listeningRef.current && !pausedForPanelRef.current) {
        if (t - s.lastActivity <= IDLE_MS) {
          s.activeMs += step;
          s.pageActiveMs += step;
          s.pendingIdleMs += step;
          s.idleRolledBack = false;
          const chapter = s.chapters.get(s.chapter);
          if (chapter) chapter.activeMs += step;
        } else {
          rollbackIdleTail();
        }
      }
      if (t - s.lastFlush >= FLUSH_MS) {
        s.lastFlush = t;
        flush();
      }
    }, 1000);

    const active = () => {
      s.lastActivity = Date.now();
      s.pendingIdleMs = 0;
      s.idleRolledBack = false;
      s.inputSincePage = true;
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") {
        rollbackIdleTail();
        flush(true);
      }
    };
    const leave = () => {
      rollbackIdleTail();
      flush(true);
    };
    window.addEventListener("keydown", active);
    window.addEventListener("pointerdown", active);
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leave);
    return () => {
      clearInterval(timer);
      window.removeEventListener("keydown", active);
      window.removeEventListener("pointerdown", active);
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", leave);
      flush(true);
    };
  }, [flush]);

  // The focus session changed (started, ended with its answer saved): the server hears at once.
  const focusKey = focus ? `${focus.id} ${focus.question} ${focus.answerAnnotationId ?? ""}` : "";
  useEffect(() => {
    focusRef.current = focus;
    if (focus) flush();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key stands for the session's fields
  }, [focusKey, flush]);

  /** A page was shown: absorb the previous page's dwell into the pace engine and record the new page. */
  const onPage = useCallback((key: string, text: string, chapter?: PageChapter, fraction?: number) => {
    const s = state.current;
    const now = Date.now();
    s.lastActivity = now;
    s.pendingIdleMs = 0;
    s.idleRolledBack = false;
    if (!key) return;

    if (!engineRef.current) {
      engineRef.current = new ReadingPaceEngine(paceDataRef.current?.prior);
    }
    const isLayoutSettle = Boolean(s.lastPage && s.lastPage !== key && !s.inputSincePage && now - s.lastPageAt < SETTLE_MS);
    if (isLayoutSettle) {
      s.pages.delete(s.lastPage);
      for (const c of s.chapters.values()) c.pages.delete(s.lastPage);
    } else if (s.lastPage && s.lastPage !== key && s.lastPageWords > 0) {
      // Finalize dwell on the page we just finished reading.
      const dwell = engineRef.current.recordDwell({
        words: s.lastPageWords,
        activeMs: s.pageActiveMs,
        complexity: textComplexity(s.lastPageText),
      });
      // Rapid skim flips (< 1.5s or > 900 WPM) never inflate /stats word counts.
      if (dwell.kind === "skim") {
        s.pages.delete(s.lastPage);
        for (const c of s.chapters.values()) c.pages.delete(s.lastPage);
      }
      s.pageActiveMs = 0;
    }

    const words = countWords(text);
    s.lastPage = key;
    s.lastPageAt = now;
    s.lastPageWords = words;
    s.lastPageText = text;
    s.inputSincePage = false;
    if (typeof fraction === "number" && Number.isFinite(fraction)) {
      s.fraction = fraction;
    } else if (chapter && Number.isFinite(chapter.position)) {
      s.fraction = chapter.position;
    }

    s.pages.set(key, words);
    s.chapter = chapter?.key ?? "";
    if (chapter?.key) {
      const c = s.chapters.get(chapter.key) ?? { label: chapter.label, position: chapter.position, activeMs: 0, pages: new Map<string, number>() };
      c.position = Math.min(c.position, chapter.position);
      c.pages.set(key, words);
      s.chapters.set(chapter.key, c);
    }

    if (paceDataRef.current) {
      setPace(engineRef.current!.snapshot(paceDataRef.current, { fraction: s.fraction, chapterHref: chapter?.key }));
    }
  }, []);

  /** Input inside the book's own frame (keys and taps there do not reach the window). */
  const onActivity = useCallback(() => {
    const s = state.current;
    s.lastActivity = Date.now();
    s.pendingIdleMs = 0;
    s.idleRolledBack = false;
    s.inputSincePage = true;
  }, []);

  return { onPage, onActivity, pace };
}
