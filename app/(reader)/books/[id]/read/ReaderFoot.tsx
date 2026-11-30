"use client";

import { useSyncExternalStore } from "react";
import type { CrossLink } from "@/lib/library/crosslinks";
import {
  formatPaceDisplay,
  nextPaceDisplayMode,
  type PaceDisplayMode,
  type PaceSnapshot,
} from "@/lib/reader/reading-speed";
import { EditionSwitch } from "./ReaderControls";
import { type ReaderPanel } from "./reader-helpers";
import styles from "./reader.module.css";

const PACE_STORAGE_KEY = "neolibrary.paceDisplay";
const VALID_MODES = new Set<PaceDisplayMode>(["chapter", "book", "percent", "wpm"]);
const PACE_EVENT = "neolibrary:pace-display";

function subscribePaceMode(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(PACE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(PACE_EVENT, onChange);
  };
}

function readPaceMode(): PaceDisplayMode {
  try {
    const saved = window.localStorage.getItem(PACE_STORAGE_KEY) as PaceDisplayMode | null;
    if (saved && VALID_MODES.has(saved)) return saved;
  } catch {
    // Ignore storage access errors in private browsing.
  }
  return "chapter";
}

/**
 * The foot of the reading page: the chapter's name, links to the reader's other books, the progress line, Scan | Text
 * for a scanned book, Listen, and the quiet pace/progress cycle pill (Option A: chapter time -> book time -> % -> WPM).
 */
export function ReaderFoot(props: {
  where: { cfi: string | null; fraction: number; chapter: string };
  percent: number;
  pace?: PaceSnapshot | null;
  links: CrossLink[];
  panel: ReaderPanel;
  setPanel: (panel: ReaderPanel) => void;
  edition?: { scanId: string; textId: string; current: "scan" | "text" };
  scanPage: number | null;
  /** A visitor has no Listen (M34). */
  visitor?: boolean;
  listening: boolean;
  setListening: (on: boolean) => void;
  stopListening: () => void;
  dismissSelection: () => void;
}) {
  const { where, percent, pace = null, links, panel, setPanel, scanPage, listening, setListening, stopListening, dismissSelection } = props;
  const mode = useSyncExternalStore<PaceDisplayMode>(subscribePaceMode, readPaceMode, () => "chapter");

  const { text: paceText, shortText: paceShortText, activeMode } = formatPaceDisplay(mode, percent, pace);
  const cyclePace = () => {
    const next = nextPaceDisplayMode(activeMode, pace);
    try {
      window.localStorage.setItem(PACE_STORAGE_KEY, next);
      window.dispatchEvent(new Event(PACE_EVENT));
    } catch {
      // Ignore storage access errors.
    }
  };

  const linksLabel = links.length === 1 ? "1 link to your other books" : `${links.length} links to your other books`;
  const paceAriaLabel = activeMode === "percent" ? `${percent}% read` : `${paceText}, ${percent}% read`;

  return (
    <footer className={styles.foot}>
      <span className={styles.progress} aria-hidden="true">
        <span className={styles.progressFill} data-progress={where.fraction > 0 ? Math.min(100, Math.max(2, Math.round(where.fraction * 50) * 2)) : 0} />
      </span>
      <span className={styles.chapter}>
        <span className={styles.chapterName}>{where.chapter}</span>
        {links.length ? (
          <button
            type="button"
            className={styles.linksButton}
            aria-expanded={panel === "links"}
            aria-label={linksLabel}
            title={linksLabel}
            onClick={() => setPanel(panel === "links" ? "none" : "links")}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6.8 9.2a3.2 3.2 0 0 0 4.5 0l1.9-1.9a3.2 3.2 0 0 0-4.5-4.5L7.6 3.9" />
              <path d="M9.2 6.8a3.2 3.2 0 0 0-4.5 0L2.8 8.7a3.2 3.2 0 0 0 4.5 4.5l1.1-1.1" />
            </svg>
            <span aria-hidden="true">{links.length}</span>
          </button>
        ) : null}
      </span>
      <span className={styles.footRight}>
        {props.edition ? <EditionSwitch edition={props.edition} scanPage={scanPage} /> : null}
        {props.visitor ? null : (
          <button
            type="button"
            className={styles.listenButton}
            aria-pressed={listening}
            aria-label="Listen"
            disabled={!where.cfi}
            title="Read aloud"
            onClick={() => {
              // The Read aloud bar opens where the selected-text bar sits (M27 Q1): one at a time.
              if (!listening) dismissSelection();
              if (listening) stopListening();
              else setListening(true);
            }}
          >
            <svg width="15" height="15" viewBox="0 0 14 14" aria-hidden="true">
              <path d="M2 5h2.5L8 2v10L4.5 9H2z" fill="currentColor" />
              <path d="M10 4.5a3.5 3.5 0 0 1 0 5M11.5 3a5.5 5.5 0 0 1 0 8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </button>
        )}
        <button
          type="button"
          className={styles.paceButton}
          data-percent={percent}
          data-pace-mode={activeMode}
          aria-label={paceAriaLabel}
          title="Click to switch reading pace readout"
          onClick={cyclePace}
        >
          <span className={styles.paceFull}>{paceText}</span>
          <span className={styles.paceShort} aria-hidden="true">
            {paceShortText}
          </span>
        </button>
      </span>
    </footer>
  );
}
