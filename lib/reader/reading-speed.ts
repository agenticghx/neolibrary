/**
 * Adaptive Bayesian + Huber + Complexity reading speed engine.
 *
 * Designed to beat naive sliding-window page-turn estimators (e.g. Kindle):
 * 1. Instant Page-1 estimates via a hierarchical Bayesian prior (this book -> user's history -> 238 WPM Brysbaert 2019).
 * 2. Word-level & complexity-adjusted forecasting (accounts for lexical density, sentence length, and equations).
 * 3. Per-page skim/flip rejection (< 1.5s or > 900 WPM) so flipping past figures never poisons pace or stats.
 * 4. Huber outlier damping for long study pauses so thinking about an equation doesn't spike time-left to "4 hours".
 * 5. Exponential recency decay (25-min half-life) so pace adapts naturally as focus/fatigue changes.
 */

/** Adult silent reading average for non-fiction/prose (Brysbaert, 2019), also cited in StatsCharts.tsx. */
export const DEFAULT_PRIOR_WPM = 238;
export const MIN_WPM = 60;
export const MAX_WPM = 650;

/** Per-page dwell guards. */
export const MIN_SAMPLE_WORDS = 15;
export const SKIM_MIN_MS = 1500;
export const SKIM_MAX_WPM = 900;
export const PAUSE_MIN_WPM = 45;

/** Exponential half-life (in active reading minutes) for recency adaptation. */
export const RECENCY_HALF_LIFE_MIN = 25;

export const MIN_COMPLEXITY = 0.85;
export const MAX_COMPLEXITY = 1.65;

export type PriorSource = "book" | "user" | "default";

export type PacePrior = {
  wpm: number;
  source: PriorSource;
};

export type ChapterPaceMeta = {
  /** Chapter href (or key) matching foliate tocItem.href / sections.href. */
  href: string;
  label: string;
  words: number;
  /** Complexity multiplier in [0.85, 1.65]; 1.0 = ordinary prose. */
  complexity: number;
  /** Cumulative share of total book words where this chapter starts (0..1). */
  startFraction: number;
  /** Cumulative share of total book words where this chapter ends (0..1). */
  endFraction: number;
};

export type BookPaceData = {
  totalWords: number;
  avgComplexity: number;
  chapters: ChapterPaceMeta[];
  prior: PacePrior;
};

export type DwellKind = "ignored" | "skim" | "pause" | "normal";

export type DwellResult = {
  kind: DwellKind;
  impliedWpm: number | null;
  baseWpm: number;
};

export type PaceSnapshot = {
  /** Normalized base reading speed (WPM at complexity 1.0). */
  baseWpm: number;
  /** Effective speed on the current chapter (baseWpm / chapterComplexity). */
  chapterWpm: number;
  /** Estimated minutes left in the current chapter, or null if book has no word data. */
  chapterMinutesLeft: number | null;
  /** Estimated minutes left in the entire book, or null if book has no word data. */
  bookMinutesLeft: number | null;
  /** Number of rapid page-flips filtered out this sitting. */
  skimsIgnored: number;
  /** Number of long study pauses damped this sitting. */
  pausesDamped: number;
  /** Count of valid reading page samples absorbed this sitting. */
  samples: number;
  priorSource: PriorSource;
};

export type PaceDisplayMode = "chapter" | "book" | "percent" | "wpm";

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Count whitespace-separated words in text. */
export function countWords(text: string): number {
  const m = text.match(/\S+/g);
  return m ? m.length : 0;
}

/**
 * Lightweight, deterministic text complexity multiplier in [0.85, 1.65].
 * 1.0 = typical prose (~4.8 chars/word, ~16 words/sentence, 0 equations).
 * Dense scientific/mathematical prose with long words and equations scores ~1.25–1.55.
 */
export function textComplexity(text: string, equationCount = 0): number {
  const words = text.match(/[A-Za-z0-9\u00C0-\u024F]+/g) ?? [];
  const wordCount = words.length;
  if (wordCount === 0) return equationCount > 0 ? 1.35 : 1.0;

  let totalChars = 0;
  for (let i = 0; i < wordCount; i++) totalChars += words[i].length;
  const avgWordLen = totalChars / wordCount;

  const sentences = text.split(/[.!?]+/).filter((s) => /\S/.test(s)).length || 1;
  const avgSentenceLen = wordCount / sentences;

  const lexical = 1 + clamp((avgWordLen - 4.8) * 0.12, -0.15, 0.35);
  const syntactic = clamp((avgSentenceLen - 16) * 0.008, -0.05, 0.15);
  const eqDensity = equationCount > 0 ? Math.min(0.4, (equationCount / Math.max(1, wordCount / 100)) * 0.15) : 0;

  return clamp(Number((lexical + syntactic + eqDensity).toFixed(3)), MIN_COMPLEXITY, MAX_COMPLEXITY);
}

/**
 * Prior pseudo-weight in reading minutes:
 * - Own history in this exact book: 8 min (strongest anchor)
 * - Own history across other books: 5 min
 * - Cold-start population average: 3 min (adapts within 2–3 pages)
 */
function priorWeightMinutes(source: PriorSource): number {
  if (source === "book") return 8;
  if (source === "user") return 5;
  return 3;
}

/**
 * Stateful Bayesian + Huber + Complexity reading pace estimator for one sitting.
 */
export class ReadingPaceEngine {
  private readonly priorWpm: number;
  private readonly priorSource: PriorSource;
  private readonly priorMin: number;
  private obsMinutes = 0;
  private obsNormWords = 0;
  private skimsIgnored = 0;
  private pausesDamped = 0;
  private samples = 0;

  constructor(prior?: Partial<PacePrior>) {
    this.priorSource = prior?.source ?? "default";
    const raw = prior?.wpm;
    this.priorWpm = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? clamp(raw, 80, 500) : DEFAULT_PRIOR_WPM;
    this.priorMin = priorWeightMinutes(this.priorSource);
  }

  /** Current posterior base WPM (normalized to complexity = 1.0). */
  get baseWpm(): number {
    const totalMin = this.priorMin + this.obsMinutes;
    const totalWords = this.priorWpm * this.priorMin + this.obsNormWords;
    return Math.round(clamp(totalWords / totalMin, MIN_WPM, MAX_WPM));
  }

  /**
   * Absorb one completed page dwell.
   * Returns how the dwell was classified ("normal", "pause", "skim", or "ignored").
   */
  recordDwell(input: { words: number; activeMs: number; complexity?: number }): DwellResult {
    const { words, activeMs } = input;
    const complexity = clamp(input.complexity ?? 1.0, MIN_COMPLEXITY, MAX_COMPLEXITY);

    if (!Number.isFinite(words) || !Number.isFinite(activeMs) || words < MIN_SAMPLE_WORDS || activeMs <= 0) {
      return { kind: "ignored", impliedWpm: null, baseWpm: this.baseWpm };
    }

    const rawMinutes = activeMs / 60_000;
    const impliedWpm = words / rawMinutes;

    // 1. Skim / flip rejection: never corrupts the estimator.
    if (activeMs < SKIM_MIN_MS || impliedWpm > SKIM_MAX_WPM) {
      this.skimsIgnored += 1;
      return { kind: "skim", impliedWpm: Math.round(impliedWpm), baseWpm: this.baseWpm };
    }

    // 2. Huber robust pause damping: long pauses gently nudge pace instead of blowing it up.
    const currentBase = this.baseWpm;
    const expectedMs = ((words * complexity) / currentBase) * 60_000;
    const isPause = activeMs > expectedMs * 2.8 || impliedWpm < PAUSE_MIN_WPM;

    let effectiveMs = activeMs;
    let weight = 1.0;
    if (isPause) {
      this.pausesDamped += 1;
      const capMs = Math.max(expectedMs * 2.2, (words / 55) * 60_000);
      effectiveMs = Math.min(activeMs, capMs);
      weight = 0.35;
    }

    const effectiveMin = effectiveMs / 60_000;

    // 3. Exponential recency decay so pace adapts smoothly over long sittings.
    const decay = Math.pow(0.5, (effectiveMin * weight) / RECENCY_HALF_LIFE_MIN);
    this.obsMinutes = this.obsMinutes * decay + effectiveMin * weight;
    this.obsNormWords = this.obsNormWords * decay + words * complexity * weight;
    this.samples += 1;

    return {
      kind: isPause ? "pause" : "normal",
      impliedWpm: Math.round(impliedWpm),
      baseWpm: this.baseWpm,
    };
  }

  /**
   * Compute complexity-adjusted remaining time for the current chapter and entire book.
   */
  snapshot(book: BookPaceData | null, position: { fraction: number; chapterHref?: string }): PaceSnapshot {
    const baseWpm = this.baseWpm;
    if (!book || book.totalWords <= 0) {
      return {
        baseWpm,
        chapterWpm: baseWpm,
        chapterMinutesLeft: null,
        bookMinutesLeft: null,
        skimsIgnored: this.skimsIgnored,
        pausesDamped: this.pausesDamped,
        samples: this.samples,
        priorSource: this.priorSource,
      };
    }

    const frac = clamp(Number.isFinite(position.fraction) ? position.fraction : 0, 0, 1);
    const chapters = book.chapters;

    // Find current chapter by href (exact or base-href without fragment), falling back to fraction range.
    let idx = -1;
    if (position.chapterHref && chapters.length > 0) {
      const bare = position.chapterHref.split("#")[0];
      idx = chapters.findIndex((c) => c.href === position.chapterHref || c.href.split("#")[0] === bare);
    }
    if (idx === -1 && chapters.length > 0) {
      idx = chapters.findIndex((c) => frac >= c.startFraction && frac <= c.endFraction);
      if (idx === -1) idx = frac >= 1 ? chapters.length - 1 : 0;
    }

    if (idx === -1 || chapters.length === 0) {
      const remWords = book.totalWords * (1 - frac);
      const bookMin = (remWords * book.avgComplexity) / baseWpm;
      return {
        baseWpm,
        chapterWpm: Math.round(baseWpm / book.avgComplexity),
        chapterMinutesLeft: null,
        bookMinutesLeft: Math.max(0, bookMin),
        skimsIgnored: this.skimsIgnored,
        pausesDamped: this.pausesDamped,
        samples: this.samples,
        priorSource: this.priorSource,
      };
    }

    const cur = chapters[idx];
    const span = Math.max(1e-6, cur.endFraction - cur.startFraction);
    const chProgress = clamp((frac - cur.startFraction) / span, 0, 1);
    const curRemNormWords = cur.words * (1 - chProgress) * cur.complexity;

    let futureNormWords = 0;
    for (let i = idx + 1; i < chapters.length; i++) {
      futureNormWords += chapters[i].words * chapters[i].complexity;
    }

    const chapterMinutesLeft = Math.max(0, curRemNormWords / baseWpm);
    const bookMinutesLeft = Math.max(0, (curRemNormWords + futureNormWords) / baseWpm);

    return {
      baseWpm,
      chapterWpm: Math.round(clamp(baseWpm / cur.complexity, MIN_WPM, MAX_WPM)),
      chapterMinutesLeft,
      bookMinutesLeft,
      skimsIgnored: this.skimsIgnored,
      pausesDamped: this.pausesDamped,
      samples: this.samples,
      priorSource: this.priorSource,
    };
  }
}

/** Format remaining minutes concisely: "<1 min", "7 min", "1h 12m", "2h". */
export function formatMinutesLeft(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "<1 min";
  if (minutes < 1) return "<1 min";
  const rounded = Math.round(minutes);
  if (rounded < 60) return `${rounded} min`;
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/** Format remaining minutes compactly for narrow phone footers: "<1m", "7m", "1h12m", "2h". */
export function formatMinutesShort(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes < 1) return "<1m";
  const rounded = Math.round(minutes);
  if (rounded < 60) return `${rounded}m`;
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

/** Build the Option A cycle label (desktop full + phone compact) for the reader footer. */
export function formatPaceDisplay(
  mode: PaceDisplayMode,
  percent: number,
  pace: PaceSnapshot | null,
): { text: string; shortText: string; activeMode: PaceDisplayMode } {
  if (mode === "percent" || !pace) {
    return { text: `${percent}%`, shortText: `${percent}%`, activeMode: "percent" };
  }
  if (mode === "wpm") {
    return { text: `${pace.baseWpm} wpm`, shortText: `${pace.baseWpm} wpm`, activeMode: "wpm" };
  }
  if (mode === "chapter") {
    if (pace.chapterMinutesLeft !== null) {
      if (percent >= 100 || pace.chapterMinutesLeft === 0) {
        return { text: "End of chapter", shortText: "End", activeMode: "chapter" };
      }
      return {
        text: `${formatMinutesLeft(pace.chapterMinutesLeft)} left in chapter`,
        shortText: `${formatMinutesShort(pace.chapterMinutesLeft)} ch`,
        activeMode: "chapter",
      };
    }
    if (pace.bookMinutesLeft !== null) {
      return {
        text: `${formatMinutesLeft(pace.bookMinutesLeft)} left in book`,
        shortText: `${formatMinutesShort(pace.bookMinutesLeft)} left`,
        activeMode: "book",
      };
    }
    return { text: `${percent}%`, shortText: `${percent}%`, activeMode: "percent" };
  }
  // mode === "book"
  if (pace.bookMinutesLeft !== null) {
    if (percent >= 100 || pace.bookMinutesLeft === 0) {
      return { text: "Finished", shortText: "Done", activeMode: "book" };
    }
    return {
      text: `${formatMinutesLeft(pace.bookMinutesLeft)} left in book`,
      shortText: `${formatMinutesShort(pace.bookMinutesLeft)} left`,
      activeMode: "book",
    };
  }
  return { text: `${percent}%`, shortText: `${percent}%`, activeMode: "percent" };
}

const MODE_ORDER: PaceDisplayMode[] = ["chapter", "book", "percent", "wpm"];

/** Cycle to the next available display mode, skipping unavailable time modes on books without word data. */
export function nextPaceDisplayMode(current: PaceDisplayMode, pace: PaceSnapshot | null): PaceDisplayMode {
  const start = MODE_ORDER.indexOf(current);
  for (let offset = 1; offset <= MODE_ORDER.length; offset++) {
    const candidate = MODE_ORDER[(start + offset) % MODE_ORDER.length];
    if (candidate === "percent") return "percent";
    if (!pace) continue;
    if (candidate === "chapter" && pace.chapterMinutesLeft === null) continue;
    if (candidate === "book" && pace.bookMinutesLeft === null) continue;
    return candidate;
  }
  return "percent";
}
