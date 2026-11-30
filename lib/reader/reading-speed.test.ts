import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRIOR_WPM,
  MAX_COMPLEXITY,
  MAX_WPM,
  MIN_COMPLEXITY,
  MIN_WPM,
  ReadingPaceEngine,
  formatMinutesLeft,
  formatPaceDisplay,
  nextPaceDisplayMode,
  textComplexity,
  type BookPaceData,
} from "./reading-speed";
import { makeRng } from "@/lib/test-utils/property";

const SAMPLE_BOOK: BookPaceData = {
  totalWords: 10_000,
  avgComplexity: 1.1,
  prior: { wpm: 240, source: "book" },
  chapters: [
    { href: "ch1.xhtml", label: "Introduction", words: 2500, complexity: 0.95, startFraction: 0, endFraction: 0.25 },
    { href: "ch2.xhtml", label: "Methods & Equations", words: 4000, complexity: 1.4, startFraction: 0.25, endFraction: 0.65 },
    { href: "ch3.xhtml", label: "Discussion", words: 3500, complexity: 1.0, startFraction: 0.65, endFraction: 1.0 },
  ],
};

describe("textComplexity", () => {
  it("scores dense scientific text with equations higher than simple prose", () => {
    const simple = "The cat sat on the mat. It was a warm day. She read a short book by the fire.";
    const dense =
      "Retrotransposition of non-autonomous interspersed nuclear elements requires endonuclease-mediated nicking and reverse transcription across heterochromatic chromosomal loci.";
    const cSimple = textComplexity(simple, 0);
    const cDense = textComplexity(dense, 3);
    expect(cSimple).toBeGreaterThanOrEqual(MIN_COMPLEXITY);
    expect(cSimple).toBeLessThanOrEqual(1.05);
    expect(cDense).toBeGreaterThan(cSimple + 0.25);
    expect(cDense).toBeLessThanOrEqual(MAX_COMPLEXITY);
  });
});

describe("ReadingPaceEngine", () => {
  it("provides instant page-1 estimates from hierarchical prior", () => {
    const cold = new ReadingPaceEngine();
    expect(cold.baseWpm).toBe(DEFAULT_PRIOR_WPM);

    const warm = new ReadingPaceEngine({ wpm: 210, source: "book" });
    expect(warm.baseWpm).toBe(210);

    const snap = warm.snapshot(SAMPLE_BOOK, { fraction: 0, chapterHref: "ch1.xhtml" });
    expect(snap.chapterMinutesLeft).toBeCloseTo((2500 * 0.95) / 210, 2);
    expect(snap.bookMinutesLeft).toBeCloseTo((2500 * 0.95 + 4000 * 1.4 + 3500 * 1.0) / 210, 2);
  });

  it("completely ignores rapid skim-flips so pace is never poisoned", () => {
    const engine = new ReadingPaceEngine({ wpm: 220, source: "book" });
    const before = engine.baseWpm;

    for (let i = 0; i < 15; i++) {
      const res = engine.recordDwell({ words: 320, activeMs: 1100, complexity: 1.0 });
      expect(res.kind).toBe("skim");
    }

    expect(engine.baseWpm).toBe(before);
    const snap = engine.snapshot(SAMPLE_BOOK, { fraction: 0.1, chapterHref: "ch1.xhtml" });
    expect(snap.skimsIgnored).toBe(15);
    expect(snap.samples).toBe(0);
  });

  it("Huber-damps long study pauses instead of spiking remaining time", () => {
    const engine = new ReadingPaceEngine({ wpm: 240, source: "book" });
    // Read 3 normal pages at ~240 WPM
    for (let i = 0; i < 3; i++) {
      const res = engine.recordDwell({ words: 300, activeMs: 75_000, complexity: 1.0 });
      expect(res.kind).toBe("normal");
    }
    const beforePause = engine.baseWpm;

    // Now pause for 8 minutes on a single 300-word page (raw 37.5 WPM)
    const pauseRes = engine.recordDwell({ words: 300, activeMs: 8 * 60_000, complexity: 1.0 });
    expect(pauseRes.kind).toBe("pause");

    // Pace nudges gently downward (< 12% drop), never crashes to 40 WPM like Kindle
    expect(engine.baseWpm).toBeGreaterThan(beforePause * 0.88);
    expect(engine.baseWpm).toBeLessThanOrEqual(beforePause);
  });

  it("forecasts dense upcoming chapters accurately via complexity multipliers", () => {
    const engine = new ReadingPaceEngine({ wpm: 250, source: "book" });
    const atIntroEnd = engine.snapshot(SAMPLE_BOOK, { fraction: 0.25, chapterHref: "ch2.xhtml" });
    // Methods has 4000 words at 1.4x complexity -> 5600 effective words / 250 wpm = 22.4 min
    expect(atIntroEnd.chapterMinutesLeft).toBeCloseTo(22.4, 1);
    expect(atIntroEnd.chapterWpm).toBe(Math.round(250 / 1.4));
  });

  it("adapts smoothly when reading speed genuinely shifts over time", () => {
    const engine = new ReadingPaceEngine({ wpm: 240, source: "default" });
    // Reader consistently reads at 340 WPM for 15 pages
    for (let i = 0; i < 15; i++) {
      engine.recordDwell({ words: 340, activeMs: 60_000, complexity: 1.0 });
    }
    expect(engine.baseWpm).toBeGreaterThan(310);
    expect(engine.baseWpm).toBeLessThanOrEqual(345);
  });

  it("satisfies boundedness and monotonicity invariants across 200 randomized traces", () => {
    const rng = makeRng(0x5eed1234);
    for (let trial = 0; trial < 200; trial++) {
      const priorWpm = 50 + rng.next() * 500;
      const engine = new ReadingPaceEngine({ wpm: priorWpm, source: trial % 3 === 0 ? "book" : trial % 3 === 1 ? "user" : "default" });
      const steps = 1 + Math.floor(rng.next() * 25);
      for (let s = 0; s < steps; s++) {
        const words = Math.floor(rng.next() * 800);
        const activeMs = Math.floor(rng.next() * 400_000);
        const complexity = 0.5 + rng.next() * 1.5;
        engine.recordDwell({ words, activeMs, complexity });
        expect(engine.baseWpm).toBeGreaterThanOrEqual(MIN_WPM);
        expect(engine.baseWpm).toBeLessThanOrEqual(MAX_WPM);
      }
      const frac = rng.next();
      const snap = engine.snapshot(SAMPLE_BOOK, { fraction: frac });
      expect(snap.chapterMinutesLeft).not.toBeNull();
      expect(snap.bookMinutesLeft).not.toBeNull();
      expect(snap.chapterMinutesLeft!).toBeGreaterThanOrEqual(0);
      expect(snap.bookMinutesLeft!).toBeGreaterThanOrEqual(snap.chapterMinutesLeft! - 1e-9);
    }
  });
});

describe("Option A formatting & mode cycling", () => {
  it("formats minutes cleanly", () => {
    expect(formatMinutesLeft(0.3)).toBe("<1 min");
    expect(formatMinutesLeft(7.4)).toBe("7 min");
    expect(formatMinutesLeft(60)).toBe("1h");
    expect(formatMinutesLeft(75)).toBe("1h 15m");
  });

  it("cycles chapter -> book -> percent -> wpm and falls back cleanly when pace is null", () => {
    const engine = new ReadingPaceEngine({ wpm: 226, source: "book" });
    const snap = engine.snapshot(SAMPLE_BOOK, { fraction: 0.42, chapterHref: "ch2.xhtml" });

    expect(nextPaceDisplayMode("chapter", snap)).toBe("book");
    expect(nextPaceDisplayMode("book", snap)).toBe("percent");
    expect(nextPaceDisplayMode("percent", snap)).toBe("wpm");
    expect(nextPaceDisplayMode("wpm", snap)).toBe("chapter");

    expect(formatPaceDisplay("chapter", 42, snap).text).toContain("left in chapter");
    expect(formatPaceDisplay("book", 42, snap).text).toContain("left in book");
    expect(formatPaceDisplay("percent", 42, snap).text).toBe("42%");
    expect(formatPaceDisplay("wpm", 42, snap).text).toBe("226 wpm");

    expect(formatPaceDisplay("chapter", 42, null)).toEqual({ text: "42%", shortText: "42%", activeMode: "percent" });
    expect(nextPaceDisplayMode("chapter", null)).toBe("percent");
  });
});
