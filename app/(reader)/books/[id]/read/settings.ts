/** Reader preferences, kept on this device (localStorage). */
/** Theme names stored on this device. The second column is the label Aa shows. */
export const READER_THEMES = [
  ["auto", "Auto"],
  ["paper", "Paper"],
  ["sepia", "Sepia"],
  ["night", "Night"],
  ["north", "North Window"],
  ["press", "Private Press"],
  ["calfskin", "Calfskin"],
] as const;
export type ReaderTheme = (typeof READER_THEMES)[number][0];
const THEME_IDS: readonly string[] = READER_THEMES.map(([id]) => id);
function isTheme(v: unknown): v is ReaderTheme {
  return typeof v === "string" && THEME_IDS.includes(v);
}

export type ReaderSettings = {
  flow: "paginated" | "scrolled";
  pages: "one" | "two";
  size: number; // percent of the book's base size
  spacing: "compact" | "normal" | "loose";
  face: "serif" | "sans" | "book";
  theme: ReaderTheme;
  /** PDFs only: in the Night theme (or Auto while the device is dark), show the page dimmed: dark paper, light ink (M19). */
  dimPdf: boolean;
  /**
   * EPUBs only (M21): help to keep your place. "ruler" puts a soft band behind the line under the pointer (or the line
   * last tapped) and dims the rest; "paragraph" dims every paragraph but the one you are on.
   */
  focus: FocusMode;
  /**
   * How many lines the ruler covers (Samuel, 2026-11-08: "focus on 3 lines at a time, not one", so the eye moves on
   * less often): the line tapped and the ones after it.
   */
  rulerLines: RulerLines;
  /**
   * M41 R5: a paper's author–year citations as written, as numbers in the reference list's order ("[12]"), or not
   * shown. Only offered for a book whose reference list and citations were found (citations.ts).
   */
  citations: CitationMode;
  /** M41 R6: a paper's figures redrawn cleanly (figure-redraws.ts) or as printed. Only offered when some are redrawn. */
  figures: FigureMode;
  /**
   * M27 Q3 (Samuel, 2026-11-07, "like Apple Books"): how wide the text runs. Comfortable keeps lines short, as before;
   * Wide and Full use more of the screen. Each width keeps its own text size (`sizes`), bigger for the wider ones at
   * first, since a long line in small type is hard to follow.
   */
  width: WidthMode;
  sizes: Partial<Record<WidthMode, number>>;
  /** Text set flush on both sides, as Apple Books does. */
  justify: boolean;
  /**
   * M42 S1: for an e-ink screen (a Boox, a Kindle: greys only, slow to redraw, faint ghosts after anything moves).
   * Black ink on white paper (white on black in Night), nothing that moves or blurs, and Pages only (`withEink`).
   */
  eink: boolean;
};

export type WidthMode = "comfortable" | "wide" | "full";
export const WIDTH_MODES: readonly WidthMode[] = ["comfortable", "wide", "full"];
/** The text column's widest line (px) at each width; Full is the whole screen less the page's own margins. */
export const WIDTH_PX: Record<WidthMode, number> = { comfortable: 680, wide: 960, full: 4000 };
/** The text size a width starts at, before the reader picks one there. */
export const WIDTH_SIZE: Record<WidthMode, number> = { comfortable: 100, wide: 150, full: 170 };

/**
 * Switches the width, keeping the text size in use for the width left behind and bringing back the one last used at
 * the new width (or its starting size): wider text is bigger, and going back is as it was.
 */
export function withWidth(s: ReaderSettings, width: WidthMode): ReaderSettings {
  if (width === s.width) return s;
  const sizes = { ...s.sizes, [s.width]: s.size };
  return { ...s, width, sizes, size: sizes[width] ?? WIDTH_SIZE[width] };
}

export type FigureMode = "redrawn" | "printed";
export const FIGURE_MODES: readonly FigureMode[] = ["redrawn", "printed"];

export type CitationMode = "as-written" | "numbered" | "hidden";
export const CITATION_MODES: readonly CitationMode[] = ["as-written", "numbered", "hidden"];

export type FocusMode = "off" | "ruler" | "paragraph";
export const FOCUS_MODES: readonly FocusMode[] = ["off", "ruler", "paragraph"];
export type RulerLines = 1 | 2 | 3;
export const RULER_LINES: readonly RulerLines[] = [1, 2, 3];

export const DEFAULT_SETTINGS: ReaderSettings = {
  flow: "paginated",
  pages: "one",
  size: 100,
  spacing: "normal",
  face: "serif",
  theme: "auto",
  dimPdf: true,
  focus: "off",
  rulerLines: 1,
  citations: "as-written",
  figures: "redrawn",
  width: "comfortable",
  sizes: {},
  justify: false,
  eink: false,
};
export const SIZES = [80, 90, 100, 110, 120, 135, 150, 170, 190];
export const SPACING = { compact: 1.4, normal: 1.6, loose: 1.85 } as const;
const KEY = "neolibrary.reader.v1";

export function loadSettings(): ReaderSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return withEink({
      flow: raw.flow === "scrolled" ? "scrolled" : "paginated",
      pages: raw.pages === "two" ? "two" : "one",
      size: SIZES.includes(raw.size) ? raw.size : 100,
      spacing: raw.spacing in SPACING ? raw.spacing : "normal",
      face: ["serif", "sans", "book"].includes(raw.face) ? raw.face : "serif",
      theme: isTheme(raw.theme) ? raw.theme : "auto",
      dimPdf: raw.dimPdf !== false, // on unless turned off; settings saved before it existed get it on
      focus: FOCUS_MODES.includes(raw.focus) ? raw.focus : "off", // off for settings saved before it existed
      rulerLines: RULER_LINES.includes(raw.rulerLines) ? raw.rulerLines : 1,
      citations: CITATION_MODES.includes(raw.citations) ? raw.citations : "as-written",
      figures: FIGURE_MODES.includes(raw.figures) ? raw.figures : "redrawn",
      width: WIDTH_MODES.includes(raw.width) ? raw.width : "comfortable",
      sizes: Object.fromEntries(WIDTH_MODES.filter((w) => SIZES.includes(raw.sizes?.[w])).map((w) => [w, raw.sizes[w]])),
      justify: raw.justify === true,
      eink: raw.eink === true, // off for settings saved before it existed
    });
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/**
 * M42 S1: with E-ink on, the layout is Pages. Scrolling smears on an e-ink screen: every step of a scroll is a redraw
 * that leaves a ghost of the step before. Applied wherever settings are read or changed, so no other code has to ask.
 */
export function withEink(s: ReaderSettings): ReaderSettings {
  return s.eink && s.flow === "scrolled" ? { ...s, flow: "paginated" } : s;
}

export function saveSettings(s: ReaderSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // Private mode or storage full: settings just won't persist.
  }
}

/**
 * CSS injected into each book page. Colours come from the app's design tokens
 * (read from the page at run time), fonts from /public/fonts.
 */
export function bookCss(s: ReaderSettings, colors: Record<string, string>, origin: string): string {
  const fonts = `
    @font-face { font-family: "NL Serif"; src: url("${origin}/fonts/source-serif-4-latin-opsz-normal.woff2") format("woff2"); font-weight: 200 900; font-style: normal; }
    @font-face { font-family: "NL Serif"; src: url("${origin}/fonts/source-serif-4-latin-opsz-italic.woff2") format("woff2"); font-weight: 200 900; font-style: italic; }
    @font-face { font-family: "NL Sans"; src: url("${origin}/fonts/source-sans-3-latin-wght-normal.woff2") format("woff2"); font-weight: 200 900; font-style: normal; }
    @font-face { font-family: "NL Math"; src: url("${origin}/fonts/stix-two-math.woff2") format("woff2"); font-weight: 400; font-style: normal; }`;
  const family = s.face === "serif" ? '"NL Serif", Georgia, serif' : s.face === "sans" ? '"NL Sans", Arial, sans-serif' : null;
  return `
    ${fonts}
    @namespace epub "http://www.idpf.org/2007/ops";
    html { color-scheme: ${colors.scheme}; font-size: ${s.size}% !important; --theme-bg-color: ${colors.paper}; }
    html, body { background: ${colors.paper} !important; color: ${colors.ink} !important; }
    ${colors.scheme === "dark" ? `h1, h2, h3, h4, h5, h6, p, li, dd, dt, blockquote, figcaption, caption, th, td, div, section, article, header, footer, span, strong, b, em, i, small, label, code, pre { color: ${colors.ink} !important; }` : ""}
    ${family ? `body, p, li, blockquote, dd, div, span, h1, h2, h3, h4, h5, h6 { font-family: ${family} !important; }` : ""}
    /* M41: formulas in a font made for mathematics, so brackets and roots stretch to fit (Chrome uses no system math
       font; Android and Windows have none). The browser downloads it only for a page that has a formula. */
    math { font-family: "NL Math", math !important; }
    p, li, blockquote, dd {
      line-height: ${SPACING[s.spacing]} !important;
      ${s.focus === "off" ? "hyphens: auto;" : "hyphens: manual !important; /* Focus dims text, not the hyphens a browser adds at line ends */"}
      widows: 2;
      orphans: 2;
    }
    a:link, a:visited, a:link *, a:visited * { color: ${colors.accent} !important; }
    ::selection { background: ${colors.highlight}; }
    ::highlight(nl-spoken) { background-color: ${colors.spoken}; color: ${colors.ink}; }
    ${focusCss(colors, s.eink)}
    ${citationCss(s.citations, colors)}
    ${s.justify ? "/* M27 Q3: flush on both sides; a paragraph the book aligns by its own class keeps it. */ p, li, dd, blockquote { text-align: justify; }" : ""}
    /* M41 R6: under a figure shown redrawn (figure-redraws.ts marks its holder), whose drawing it is. Drawn by CSS: not
       text a search, a note or Listen meets. */
    [data-nl-redrawn]::after {
      content: "Redrawn by AI from the paper\\2019s figure \\00b7  tap it to compare";
      display: block; margin: 0.4em 0 0; text-align: center; text-indent: 0;
      font: 400 0.75rem/1.3 "NL Sans", Arial, sans-serif; letter-spacing: 0.01em;
      color: color-mix(in srgb, ${colors.ink} 62%, ${colors.paper});
    }
    img, svg { max-width: 100%; height: auto; }
    /* M41: a tap on a picture shows it full screen (FigureView.tsx); a linked picture is the link's. */
    img { cursor: zoom-in; }
    /* M41 R4b: a tap on a displayed equation opens Explain this equation (EquationView.tsx). */
    math[display="block"][alttext] { cursor: help; }
    a img { cursor: pointer; }
    /* A table wider than the column (The Pay Off's 9-column table, 2026-10-17) spilled over the text beside it: it
       stays within the column. Clipped, not scrolled (M41): a box that scrolls cannot be split across pages, so a
       table taller than a page lost every row past the page's foot (Greco's Table 3 showed 21 of its 40 rows), and on
       a phone the page's own swipe left it no way to scroll anyway. A row is never split; a caption keeps to its table.
       A table wider than the column is marked by the reader (data-nl-wide, markWideTables in figure.ts): its cut edge
       fades, it says so, and a tap shows the whole table (TableView.tsx). */
    table { display: block; width: max-content; max-width: 100%; overflow-x: clip; }
    tr { break-inside: avoid; }
    p:has(+ table) { break-after: avoid; }
    table[data-nl-wide] { cursor: zoom-in; mask-image: linear-gradient(to left, transparent, #000 2.5em); }
    table[data-nl-wide]::before {
      content: "Wider than the page \\2014  tap to see the whole table";
      display: block; margin: 0.3em 0 0.5em; font: 600 0.75rem/1.3 "NL Sans", Arial, sans-serif; letter-spacing: 0.02em;
      color: ${colors.accent};
    }
    pre { white-space: pre-wrap !important; }
    aside[epub|type~="footnote"], aside[epub|type~="endnote"], aside[epub|type~="note"], aside[epub|type~="rearnote"] { display: none; }
  `;
}

/**
 * M41 R5: what a citation shows (citations.ts wraps each one: a "cite" span holding a "text" span with the words).
 * As written adds nothing, so the page is laid out exactly as before. Numbered hides the words and draws the
 * number after them (`::after` is not text: selection, search and read-along still see the words), and numbers the
 * reference list. Hidden draws neither.
 */
export function citationCss(mode: CitationMode, colors: Record<string, string>): string {
  if (mode === "as-written") return "";
  const hide = `[data-nl-cite="text"] { display: none !important; }`;
  if (mode === "hidden") return `${hide} [data-nl-cite="cite"] { display: none !important; }`;
  return `
    ${hide}
    [data-nl-cite="cite"]::after { content: attr(data-n); color: ${colors.accent}; cursor: help; }
    [data-nl-cite="cite"][data-space]::after { content: "\\00a0" attr(data-n); }
    li[data-nl-ref] { list-style: none; }
    [data-nl-ref]::before { content: attr(data-nl-ref) ". "; color: ${colors.accent}; font-variant-numeric: tabular-nums; font-weight: 600; }`;
}

/**
 * Focus (M21), inside the book's frames. Reader.tsx sets data-nl-focus on the page's root element and does the rest
 * from where the ruler is (focus.ts): the text outside the line or paragraph in front of the reader is painted in a
 * dimmer ink with a custom highlight (no element is added around the text, so clicks, selection and notes are
 * untouched). The ruler's band is drawn by the reader over the book (Reader.module.css, .lens), not in the page.
 */
function focusCss(colors: Record<string, string>, eink = false): string {
  // M42 S1: on an e-ink screen the place marked after a layout switch is a black outline that stays still: a tint
  // turns to a pale grey that is hard to see, and a fade is a series of redraws, each leaving a ghost.
  const place = eink
    ? `[data-nl-place] { background: none !important; outline: 2px solid ${colors.ink}; outline-offset: 1px; animation: nl-place-eink 2.4s step-end forwards !important; }
    @keyframes nl-place-eink { 0% { visibility: visible; } 100% { visibility: hidden; } }`
    : "";
  return `
    ::highlight(nl-dim) { color: color-mix(in srgb, ${colors.ink} 45%, ${colors.paper}); }
    [data-nl-place] {
      position: fixed; left: 0; top: 0; z-index: 1;
      pointer-events: none; user-select: none; -webkit-user-select: none;
      border-radius: 4px;
      background: color-mix(in srgb, ${colors.accent} 22%, transparent);
      animation: nl-place 2.4s ease-out forwards;
    }
    @keyframes nl-place { 0% { opacity: 0; } 8% { opacity: 1; } 70% { opacity: 1; } 100% { opacity: 0; } }
    @media (prefers-reduced-motion: reduce) { [data-nl-place] { animation: none; } }
    ${place}
  `;
}

/** The rewritten view (M17): saved on the reader's account (lib/library/preferences.ts), not on this device. */
export type { RewrittenView as RewrittenMode } from "@/lib/library/levels";
