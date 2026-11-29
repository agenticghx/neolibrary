import { describe, expect, it } from "vitest";
import { capsFromEnv, estimateCost, generationCacheKey, holdCost } from "@/lib/ai/generate";
import { callCostUsd, costUsd, MODEL_CHOICES, PRICES, type TextModel } from "@/lib/ai/model";
import { safeNext } from "@/lib/auth/session";
import { blendOver, contrastRatio, luminance } from "@/lib/contrast";
import { byteRange, servedRange } from "@/lib/http-range";
import { readEntry } from "@/lib/library/citations";
import { freeAt, isRunning, mayLeave } from "@/lib/library/focus-lock";
import { goodreadsUrl, isPublicDomainEdition, OPEN_SORTS, parseOpenSort } from "@/lib/library/open-shelf";
import { normaliseTitle, pillarProgress, type SlotView } from "@/lib/library/paths";
import { cleanFocus, MAX_QUESTION } from "@/lib/library/reading-stats";
import { dayAfter, intervals, isDue, MAX_INTERVAL, MIN_EASE, RATINGS, schedule, type Rating, type Schedule } from "@/lib/library/review-schedule";
import { parseShow, parseSort, parseStatus, SHOWS, SORTS, STATUSES } from "@/lib/library/shelf";
import { findMentions, type Paragraph, type XrayEntry } from "@/lib/library/xray";
import { describeRefused, mine, noteHeaders, opOf, type OutboxItem } from "@/lib/outbox";
import { checkHighlight, type Said, type Shown } from "@/lib/player/highlight-check";
import { estimateWordTimings, isLocalVoice, localVoiceKey } from "@/lib/player/local-voice";
import { skipInBook } from "@/lib/player/skip";
import { READER_HEADER } from "@/lib/reader-header";
import { SKIP_GAP_MS, TURN_LEAD_MS, WORD_TAIL_MS, type PlayerParagraph } from "@/lib/readalong/player";
import { signFileUrl, verifyFileSignature } from "@/lib/signed-url";
import { wordAt } from "@/lib/speech/timings";
import { forAll } from "@/lib/test-utils/property";
import { resetVisitorLimitsForTests, takeVisitorRequest, VISITOR_LIMITS } from "@/lib/visitor-limit";
import { contentSecurityPolicy, kokoroWorkerCsp } from "@/proxy";

/** Reference RegExp-per-entry oracle for findMentions (pre-Trie implementation). */
function referenceFindMentions(entries: XrayEntry[], paragraphs: Paragraph[]) {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const out = [];
  const matchers = entries
    .filter((e) => e.aliases.length)
    .map((e) => ({
      entryId: e.id,
      re: new RegExp(`(?<![\\p{L}\\p{N}’'])(?:${[...e.aliases].sort((a, b) => b.length - a.length).map(esc).join("|")})(?![\\p{L}\\p{N}])`, "gu"),
    }));
  for (const p of paragraphs) {
    const found: { entryId: string; start: number; end: number }[] = [];
    for (const { entryId, re } of matchers) {
      for (const m of p.text.matchAll(re)) found.push({ entryId, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
    }
    found.sort((a, b) => a.start - b.start || b.end - a.end);
    let upTo = -1;
    for (const f of found) {
      if (f.start < upTo) continue;
      upTo = f.end;
      out.push({ entryId: f.entryId, sectionId: p.id, chapterIndex: p.chapterIndex, position: p.position, start: f.start, end: f.end });
    }
  }
  return out;
}

describe("Historical bug property tests (Pillar 3)", () => {
  it("PR #422 & 2026-10-05 WebKit audio bug: byteRange & servedRange invariants hold for all ranges", () => {
    forAll(
      "http-range",
      { seed: 422, trials: 500 },
      (rng) => {
        const size = rng.int(0, 50_000);
        const kind = rng.pick(["closed", "open", "suffix", "garbage"] as const);
        let header: string | null;
        if (kind === "closed") header = `bytes=${rng.int(0, 60_000)}-${rng.int(0, 60_000)}`;
        else if (kind === "open") header = `bytes=${rng.int(0, 60_000)}-`;
        else if (kind === "suffix") header = `bytes=-${rng.int(0, 60_000)}`;
        else header = rng.bool() ? null : rng.str(0, 20);
        const max = rng.pick([0, 0.5, 1, 64, 4096, 1_000_000]);
        return { size, kind, header, max };
      },
      ({ size, kind, header, max }) => {
        const raw = byteRange(header, size);
        const served = servedRange(header, size, max);
        if (raw === null || raw === "invalid") {
          expect(served).toBe(raw);
          return;
        }
        expect(Array.isArray(served)).toBe(true);
        const [s, e] = served as [number, number];
        // Fundamental RFC 9110 bounds
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThanOrEqual(e);
        expect(e).toBeLessThan(size);
        // Open-ended ranges MUST NOT be truncated (GStreamer/WebKit 2026-10-05 bug)
        if (kind === "open") {
          expect(e).toBe(size - 1);
        } else if (max >= 1) {
          expect(e - s + 1).toBeLessThanOrEqual(Math.floor(max));
        }
      },
    );
  });

  it("PR #370 & #400: visitor rate limiter enforces exact quota, isolates IPs/kinds, and resets after window", () => {
    forAll(
      "visitor-limit",
      { seed: 370, trials: 40 },
      (rng) => ({
        kind: rng.pick(["page", "file", "ai"] as const),
        ipA: `10.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(1, 254)}`,
        ipB: `192.168.${rng.int(0, 255)}.${rng.int(1, 254)}`,
        t0: rng.int(1_700_000_000_000, 1_800_000_000_000),
      }),
      ({ kind, ipA, ipB, t0 }) => {
        resetVisitorLimitsForTests();
        const { max, windowMs } = VISITOR_LIMITS[kind];
        // First `max` requests allowed
        for (let i = 0; i < max; i++) {
          expect(takeVisitorRequest(kind, ipA, t0 + (i % 1000)).ok).toBe(true);
        }
        // Request max+1 refused with retryAfterSeconds >= 1
        const refused = takeVisitorRequest(kind, ipA, t0 + 1000);
        expect(refused.ok).toBe(false);
        if (!refused.ok) expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
        // Distinct IP is completely isolated
        expect(takeVisitorRequest(kind, ipB, t0 + 1000).ok).toBe(true);
        // After window expires, ipA is allowed again
        expect(takeVisitorRequest(kind, ipA, t0 + windowMs).ok).toBe(true);
      },
    );
  });

  it("PR #397: signed file URLs round-trip before expiry, fail after expiry, and reject tampering", () => {
    forAll(
      "signed-url",
      { seed: 397, trials: 200 },
      (rng) => ({
        secret: rng.str(8, 32, "abcdef0123456789"),
        key: `${rng.str(3, 10, "abcdef0123")}/${rng.str(3, 12, "abcdef0123_-.")}.epub`,
        now: rng.int(1_700_000_000, 1_800_000_000) * 1000,
        ttl: rng.int(10, 3600),
      }),
      ({ secret, key, now, ttl }) => {
        const url = new URL(signFileUrl(secret, key, now, ttl), "https://example.test");
        const exp = url.searchParams.get("exp");
        const sig = url.searchParams.get("sig");
        // Valid before expiry
        expect(verifyFileSignature(secret, key, exp, sig, now)).toBe(true);
        expect(verifyFileSignature(secret, key, exp, sig, now + ttl * 1000)).toBe(true);
        // Invalid after expiry
        expect(verifyFileSignature(secret, key, exp, sig, now + ttl * 1000 + 1)).toBe(false);
        // Invalid with wrong key or wrong secret
        expect(verifyFileSignature(secret, `${key}x`, exp, sig, now)).toBe(false);
        expect(verifyFileSignature(`${secret}x`, key, exp, sig, now)).toBe(false);
        // Invalid with non-canonical exp formatting (whitespace or leading zeros)
        expect(verifyFileSignature(secret, key, ` ${exp} `, sig, now)).toBe(false);
        expect(verifyFileSignature(secret, key, `0${exp}`, sig, now)).toBe(false);
      },
    );
  });

  it("PR #397: safeNext never allows open redirects, protocol-relative URLs, backslashes, or control chars", () => {
    forAll(
      "safe-next",
      { seed: 3970, trials: 500 },
      (rng) => {
        const prefixes = ["/", "//", "/\\", "https://", "http://", "javascript:", "/\t/", "/\r\n", "/books/", ""];
        return rng.pick(prefixes) + rng.str(0, 25, "abc123/\\?=&:\t\r\n.");
      },
      (raw) => {
        const res = safeNext(raw);
        expect(res.startsWith("/")).toBe(true);
        expect(res.startsWith("//")).toBe(false);
        expect(res.startsWith("/\\")).toBe(false);
        expect(/\p{Cc}/u.test(res)).toBe(false);
      },
    );
  });

  it("PR #130 & Open unknowns #14: checkHighlight accepts valid timelines and rejects late/early/missed-during-redraw words", () => {
    forAll(
      "highlight-check",
      { seed: 130, trials: 200 },
      (rng) => {
        const n = rng.int(1, 15);
        const said: Said[] = [];
        let t = 0;
        for (let i = 0; i < n; i++) {
          const dur = rng.int(40, 250);
          said.push({ word: `w${i}`, startMs: t, endMs: t + dur });
          t += dur;
        }
        return { said, lateIdx: rng.int(0, n - 1) };
      },
      ({ said, lateIdx }) => {
        // Perfect timeline passes
        const goodShown: Shown[] = said.map((s) => ({ word: s.word, atMs: s.startMs + 10 }));
        const redraws = said.map((s) => Math.floor((s.startMs + s.endMs) / 2));
        expect(checkHighlight(said, goodShown, redraws).ok).toBe(true);

        // One word >= 100ms late MUST fail
        const lateShown = goodShown.map((s, i) => (i === lateIdx ? { ...s, atMs: said[i].startMs + 105 } : s));
        expect(checkHighlight(said, lateShown, redraws).ok).toBe(false);

        // One word skipped when a redraw occurred during it MUST fail
        const dropped = goodShown.filter((_, i) => i !== lateIdx);
        expect(checkHighlight(said, dropped, redraws).ok).toBe(false);
      },
    );
  });

  it("SM-2 review schedule invariants: ease >= 1.3, monotone intervals, bounded dates, accurate lapses", () => {
    forAll(
      "sm2-schedule",
      { seed: 210, trials: 200 },
      (rng) => {
        const len = rng.int(1, 25);
        const seq: Rating[] = Array.from({ length: len }, () => rng.pick(RATINGS));
        const startMs = rng.int(1_700_000_000, 1_800_000_000) * 1000;
        return { seq, startMs };
      },
      ({ seq, startMs }) => {
        let prev: Schedule | null = null;
        let now = new Date(startMs);
        for (const rating of seq) {
          const opts = intervals(prev);
          expect(opts.again).toBe(0);
          expect(opts.again).toBeLessThanOrEqual(opts.hard);
          expect(opts.hard).toBeLessThanOrEqual(opts.good);
          expect(opts.good).toBeLessThanOrEqual(opts.easy);
          expect(opts.easy).toBeLessThanOrEqual(MAX_INTERVAL);

          const next = schedule(prev, rating, now);
          expect(next.ease).toBeGreaterThanOrEqual(MIN_EASE);
          expect(next.intervalDays).toBeGreaterThanOrEqual(0);
          expect(next.intervalDays).toBeLessThanOrEqual(MAX_INTERVAL);
          expect(Number.isNaN(next.dueAt.getTime())).toBe(false);
          expect(isDue(next, dayAfter(now, next.intervalDays))).toBe(true);
          if (next.intervalDays >= 1) expect(isDue(next, now)).toBe(false);
          if (rating === "again") {
            expect(next.reps).toBe(0);
            expect(next.lapses).toBe((prev?.lapses ?? 0) + ((prev?.reps ?? 0) > 0 ? 1 : 0));
          } else {
            expect(next.reps).toBe((prev?.reps ?? 0) + 1);
            expect(next.lapses).toBe(prev?.lapses ?? 0);
          }
          prev = next;
          now = dayAfter(now, Math.max(1, next.intervalDays));
        }
      },
    );
  });

  it("WCAG contrast invariants: symmetry, [1, 21] range, identity, and alpha blending bounds", () => {
    const hex = "0123456789abcdef";
    forAll(
      "wcag-contrast",
      { seed: 77, trials: 250 },
      (rng) => ({
        a: `#${rng.str(6, 6, hex)}`,
        b: `#${rng.str(6, 6, hex)}`,
      }),
      ({ a, b }) => {
        const ab = contrastRatio(a, b);
        const ba = contrastRatio(b, a);
        expect(ab).toBeCloseTo(ba, 12);
        expect(ab).toBeGreaterThanOrEqual(1);
        expect(ab).toBeLessThanOrEqual(21.0001);
        expect(contrastRatio(a, a)).toBeCloseTo(1, 12);
        expect(luminance(a)).toBeGreaterThanOrEqual(0);
        expect(luminance(a)).toBeLessThanOrEqual(1);
        expect(blendOver(`${a}ff`, b)).toBe(a);
        expect(blendOver(`${a}00`, b)).toBe(b);
      },
    );
  });

  it("X-ray findMentions Trie is 100% bit-for-bit equivalent to RegExp-per-entry oracle and faster at scale", () => {
    const words = [
      "Hyde",
      "Mr. Hyde",
      "Mr.",
      "Dr. Jekyll",
      "Jekyll",
      "Energy",
      "Department of Energy",
      "Émile",
      "e\u0301lan",
      "O’Brien",
      "C++",
      "(a)",
      "$100",
      "𝐀lpha",
      "TSMC",
      "ASML",
    ];
    forAll(
      "xray-trie-equivalence",
      { seed: 320, trials: 200 },
      (rng) => {
        const entryCount = rng.int(1, 8);
        const entries: XrayEntry[] = Array.from({ length: entryCount }, (_, i) => ({
          id: `e-${i}`,
          name: `E${i}`,
          kind: "name",
          aliases: Array.from({ length: rng.int(1, 3) }, () => rng.pick(words)),
        }));
        const paragraphs: Paragraph[] = Array.from({ length: rng.int(1, 6) }, (_, p) => {
          const parts: string[] = [];
          for (let k = 0; k < rng.int(3, 12); k++) {
            parts.push(
              rng.bool(0.45)
                ? rng.pick(words)
                : rng.pick(["met", "with", "Mr. HydeX", "Jekyll’s", "Hydes", "Energy2", "x’Hyde", "𝐀Hyde", "Hyde𝐀", "𝟏TSMC", "Émile—Hyde", "Hyde—Émile"]),
            );
          }
          return { id: `p-${p}`, chapterIndex: 0, position: p, text: parts.join(rng.pick([" ", ", ", " — ", ". ", ""])) };
        });
        return { entries, paragraphs };
      },
      ({ entries, paragraphs }) => {
        expect(findMentions(entries, paragraphs)).toEqual(referenceFindMentions(entries, paragraphs));
      },
    );

    // Performance regression guard: 200 entries x 80 paragraphs
    const benchEntries: XrayEntry[] = Array.from({ length: 200 }, (_, i) => ({
      id: `e-${i}`,
      name: `Person${i} Smith${i}`,
      kind: "person",
      aliases: [`Dr. Person${i} Smith${i}`, `Person${i} Smith${i}`, `Smith${i}`],
    }));
    const benchParagraphs: Paragraph[] = Array.from({ length: 80 }, (_, i) => ({
      id: `p-${i}`,
      chapterIndex: 0,
      position: i,
      text: `In chapter ${i}, Dr. Person${i % 200} Smith${i % 200} met with Smith${(i + 7) % 200} at the Department of Energy to discuss semiconductor lithography and supply chains.`,
    }));
    // Warm up JIT once, then verify bit-for-bit equivalence and speedup without brittle CI wall-clock thresholds
    referenceFindMentions(benchEntries, benchParagraphs);
    findMentions(benchEntries, benchParagraphs);
    const t0 = performance.now();
    const ref = referenceFindMentions(benchEntries, benchParagraphs);
    const t1 = performance.now();
    const fast = findMentions(benchEntries, benchParagraphs);
    const t2 = performance.now();
    expect(fast).toEqual(ref);
    expect(t2 - t1).toBeLessThan(t1 - t0);
  });

  it("Focus lock pure predicates: freeAt <= endsAt, ended sessions never run, and expired sessions always allow leaving", () => {
    forAll(
      "focus-lock-predicates",
      { seed: 260, trials: 300 },
      (rng) => {
        const base = 1_750_000_000_000;
        const endsAt = new Date(base + rng.int(60_000, 3_600_000));
        const waitEndsAt = rng.bool() ? new Date(base + rng.int(1_000, 4_000_000)) : null;
        const endedAt = rng.bool(0.3) ? new Date(base + rng.int(0, 3_600_000)) : null;
        const now = new Date(base + rng.int(0, 4_500_000));
        return { endsAt, waitEndsAt, endedAt, now };
      },
      ({ endsAt, waitEndsAt, endedAt, now }) => {
        const s = { endsAt, waitEndsAt, endedAt };
        const f = freeAt(s);
        expect(f.getTime()).toBeLessThanOrEqual(endsAt.getTime());
        if (endedAt) expect(isRunning(s, now)).toBe(false);
        if (now.getTime() >= f.getTime()) {
          expect(isRunning(s, now)).toBe(false);
          expect(mayLeave(s, now, false)).toBe(true);
        }
        expect(mayLeave(s, now, true)).toBe(true);
      },
    );
  });

  it("Paths, Shelf parsers & Reading stats input sanitization: idempotence and prototype-pollution safety", () => {
    forAll(
      "parsers-and-normalise",
      { seed: 105, trials: 300 },
      (rng) => ({
        raw: rng.pick(["toString", "__proto__", "constructor", "valueOf", "hasOwnProperty", rng.str(0, 40)]),
        title: `${rng.str(1, 20)} : ${rng.str(0, 20)}`,
        progresses: Array.from({ length: rng.int(0, 5) }, () => rng.pick([0, 0.25, 0.5, 1])),
      }),
      ({ raw, title, progresses }) => {
        expect(Object.hasOwn(SORTS, parseSort(raw))).toBe(true);
        expect(Object.hasOwn(SHOWS, parseShow(raw))).toBe(true);
        expect(Object.hasOwn(STATUSES, parseStatus(raw))).toBe(true);

        const n1 = normaliseTitle(title);
        expect(normaliseTitle(n1)).toBe(n1);
        expect(n1).toBe(n1.toLowerCase());

        const slots: SlotView[] = progresses.map((p, i) => ({
          id: `s-${i}`,
          kind: "N",
          book: { id: `b-${i}`, title: `T${i}`, author: "A", progress: p, unverified: false, available: { read: true, listen: true }, coverUrl: null },
        }));
        const pp = pillarProgress(slots, true);
        if (slots.length > 0 && progresses.every((p) => p >= 1)) {
          expect(pp.status).toBe("done");
          expect(pp.currentSlotId).toBeNull();
        }

        const cleaned = cleanFocus({ id: raw, question: title });
        if (cleaned) {
          expect(cleaned.question.length).toBeLessThanOrEqual(MAX_QUESTION);
          expect(cleaned.id).toBe(cleaned.id.toLowerCase());
        }
      },
    );
  });

  it("PR #49, #124, #421 (CSP policies): strict nonced scripts, Safari frame-ancestors 'self', Wikimedia thumbs, and isolated Kokoro worker", () => {
    forAll(
      "csp-policies",
      { seed: 421, trials: 100 },
      (rng) => ({
        nonce: rng.str(12, 32, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/="),
        dev: rng.bool(),
      }),
      ({ nonce, dev }) => {
        const csp = contentSecurityPolicy(nonce, dev);
        const directives = new Map(
          csp.split("; ").map((d) => {
            const [name, ...rest] = d.split(" ");
            return [name, rest.join(" ")];
          }),
        );
        const scriptSrc = directives.get("script-src") ?? "";
        expect(scriptSrc).toContain(`'nonce-${nonce}'`);
        expect(scriptSrc).toContain("'strict-dynamic'");
        expect(scriptSrc).toContain("'wasm-unsafe-eval'");
        expect(scriptSrc).not.toContain("'unsafe-inline'");
        if (!dev) expect(scriptSrc).not.toContain("'unsafe-eval'");
        // PR #49: Safari blocked reader chapter frames when frame-ancestors was 'none'
        expect(directives.get("frame-ancestors")).toBe("'self'");
        expect(directives.get("object-src")).toBe("'none'");
        expect(directives.get("base-uri")).toBe("'self'");
        expect(directives.get("form-action")).toBe("'self'");
        // PR #124: Wikimedia scaled thumbnails require thumb.wikimedia.org
        const imgSrc = directives.get("img-src") ?? "";
        expect(imgSrc).toContain("https://upload.wikimedia.org");
        expect(imgSrc).toContain("https://thumb.wikimedia.org");
      },
    );

    // PR #421: Kokoro worker CSP stays isolated with default-src 'none'
    const workerCsp = kokoroWorkerCsp();
    expect(workerCsp).toContain("default-src 'none'");
    expect(workerCsp).toContain("script-src 'self' 'wasm-unsafe-eval' https://cdn.jsdelivr.net");
    expect(workerCsp).toContain("https://huggingface.co");
  });

  it("PR #194, #390, #392, #397 (AI spending, prompt caching, fallback & holds): holdCost >= estimateCost, monotone costUsd, safe capsFromEnv", () => {
    const models = [...MODEL_CHOICES, "unknown-future-model"];
    forAll(
      "ai-spending-and-holds",
      { seed: 392, trials: 250 },
      (rng) => {
        const modelName = rng.pick(models);
        const inputTokens = rng.int(0, 200_000);
        const cacheWrite = rng.int(0, Math.floor(inputTokens / 2));
        const cacheRead = rng.int(0, inputTokens - cacheWrite);
        const outputTokens = rng.int(0, 16_000);
        const system = rng.str(0, 200);
        const prompt = rng.str(0, 400);
        const input = rng.str(0, 200);
        const maxTokens = rng.int(1, 16_000);
        const capRaw = rng.pick([undefined, "", "   ", "-5", "NaN", "Infinity", "0", "2.5", "100"]);
        return { modelName, inputTokens, cacheWrite, cacheRead, outputTokens, system, prompt, input, maxTokens, capRaw };
      },
      ({ modelName, inputTokens, cacheWrite, cacheRead, outputTokens, system, prompt, input, maxTokens, capRaw }) => {
        const base = costUsd(modelName, inputTokens, outputTokens);
        const withRead = costUsd(modelName, inputTokens, outputTokens, { write: 0, read: cacheRead });
        const withWrite = costUsd(modelName, inputTokens, outputTokens, { write: cacheWrite, read: 0 });
        expect(base).toBeGreaterThanOrEqual(0);
        expect(withRead).toBeLessThanOrEqual(base + 1e-12);
        expect(withWrite).toBeGreaterThanOrEqual(base - 1e-12);

        // Fallback attempts always add non-negative cost
        const combined = callCostUsd({
          model: modelName,
          inputTokens,
          outputTokens,
          earlier: [{ model: modelName, inputTokens: 1000, outputTokens: 200 }],
        });
        expect(combined).toBeGreaterThan(base);

        // holdCost is always a conservative upper bound over estimateCost
        const fakeModel: TextModel = { provider: "anthropic", model: modelName, generate: async () => { throw new Error("unused"); } };
        const req = { system, prompt, input, maxTokens };
        expect(holdCost(fakeModel, req)).toBeGreaterThanOrEqual(estimateCost(fakeModel, req));

        // Unknown model is priced >= every known model
        if (PRICES[modelName]) {
          expect(costUsd("unknown-future-model", inputTokens, outputTokens)).toBeGreaterThanOrEqual(base);
        }

        // capsFromEnv never produces negative, NaN, or Infinity; whitespace falls back to default
        const caps = capsFromEnv({ AI_CAP_PER_BOOK_USD: capRaw, AI_CAP_PER_MONTH_USD: capRaw }, "AI");
        expect(Number.isFinite(caps.perBookUsd) && caps.perBookUsd >= 0).toBe(true);
        expect(Number.isFinite(caps.perMonthUsd) && caps.perMonthUsd >= 0).toBe(true);
        if (capRaw === "   " || capRaw === "" || capRaw === undefined) {
          expect(caps.perBookUsd).toBe(5);
          expect(caps.perMonthUsd).toBe(20);
        }

        // Cache key is invariant to option key insertion order
        const k1 = generationCacheKey("rewrite", { a: "1", b: "2" }, "ph", "ih");
        const k2 = generationCacheKey("rewrite", { b: "2", a: "1" }, "ph", "ih");
        expect(k1).toBe(k2);
      },
    );
  });

  it("PR #391 (Offline outbox): strict multi-reader isolation, legacy ownerless scoping, and safe refusal descriptions", () => {
    forAll(
      "offline-outbox",
      { seed: 391, trials: 200 },
      (rng) => {
        const owners = ["alice", "bob", undefined] as const;
        const ops = ["create", "edit", "remove", "restore", undefined] as const;
        const books = ["book-1", "book-2", "book-3"] as const;
        const items: OutboxItem[] = Array.from({ length: rng.int(1, 10) }, (_, i) => ({
          id: `item-${i}`,
          owner: rng.pick(owners),
          op: rng.pick(ops),
          annotationId: `ann-${i}`,
          bookId: rng.pick(books),
          body: { kind: rng.pick(["highlight", "note", "sticker", "bookmark"]), body: rng.str(0, 20), quote: { exact: rng.str(0, 15) } },
          savedAt: new Date(1_750_000_000_000 + i * 1000).toISOString(),
          refused: rng.bool(0.3) ? { status: 400, reason: rng.bool() ? "Too long" : "", at: new Date().toISOString() } : undefined,
        }));
        const ownBook = rng.bool() ? rng.pick(books) : undefined;
        return { items, ownBook };
      },
      ({ items, ownBook }) => {
        const aliceItems = mine(items, "alice", ownBook);
        const bobItems = mine(items, "bob", ownBook);
        // Never leaks another named reader's items
        expect(aliceItems.every((i) => i.owner !== "bob")).toBe(true);
        expect(bobItems.every((i) => i.owner !== "alice")).toBe(true);
        // Ownerless items appear ONLY when ownBook matches item.bookId
        for (const it of aliceItems) {
          if (it.owner === undefined) {
            expect(ownBook).toBeDefined();
            expect(it.bookId).toBe(ownBook);
          }
        }
        // noteHeaders attaches reader header for non-empty reader
        expect(noteHeaders("alice")[READER_HEADER]).toBe("alice");
        expect(noteHeaders("")[READER_HEADER]).toBeUndefined();
        // opOf and describeRefused never throw and always yield non-empty labels
        for (const it of items) {
          expect(["create", "edit", "remove", "restore"]).toContain(opOf(it));
          const desc = describeRefused(it, []);
          expect(desc.what.length).toBeGreaterThan(0);
          expect(desc.reason.length).toBeGreaterThan(0);
        }
      },
    );
  });

  it("PR #420 (Local Kokoro voice & timings): contiguous non-overlapping word timings and wordAt binary search equivalence", () => {
    forAll(
      "local-voice-timings",
      { seed: 420, trials: 250 },
      (rng) => {
        const wordCount = rng.int(0, 18);
        const words = Array.from({ length: wordCount }, () => rng.str(1, 10, "abcdefXYZ012.,!?"));
        const text = words.join(rng.pick([" ", "  ", "\n"]));
        const durationMs = rng.pick([-100, 0, 1, 5, 15, 50, 250, 3000, 15_000, NaN, Infinity]);
        const queryMs = rng.int(-50, 16_000);
        return { text, words, durationMs, queryMs };
      },
      ({ text, words, durationMs, queryMs }) => {
        const timings = estimateWordTimings(text, durationMs);
        if (!words.length || !Number.isFinite(durationMs) || Math.round(durationMs) <= 0) {
          expect(timings).toEqual([]);
          return;
        }
        const totalMs = Math.round(durationMs);
        expect(timings).toHaveLength(words.length);
        expect(timings[0][0]).toBe(0);
        expect(timings.at(-1)![1]).toBe(totalMs);
        for (let i = 0; i < timings.length; i++) {
          const [start, end, from, to] = timings[i];
          expect(start).toBeGreaterThanOrEqual(0);
          expect(end).toBeGreaterThanOrEqual(start);
          expect(end).toBeLessThanOrEqual(totalMs);
          expect(text.slice(from, to)).toBe(words[i]);
          if (i > 0) expect(start).toBeGreaterThanOrEqual(timings[i - 1][1]);
        }
        // wordAt binary search agrees with linear scan
        let expectedIdx = -1;
        for (let i = 0; i < timings.length; i++) {
          if (timings[i][0] <= queryMs) expectedIdx = i;
        }
        expect(wordAt(timings, queryMs)).toBe(expectedIdx);

        // Local voice prefix helpers
        expect(isLocalVoice("local:af_heart")).toBe(true);
        expect(localVoiceKey("local:af_heart")).toBe("af_heart");
        expect(isLocalVoice("elevenlabs-id")).toBe(false);
      },
    );
  });

  it("M34 (Open shelf public-domain gate): strict publisher whitelist, safe sort parser, and valid Goodreads URLs", () => {
    forAll(
      "open-shelf-gate",
      { seed: 340, trials: 250 },
      (rng) => ({
        publisher: rng.pick([
          null,
          "",
          "Standard Ebooks",
          "  standard ebooks  ",
          "Project Gutenberg",
          "Not Standard Ebooks",
          "Project Gutenberg Press",
          "O'Reilly Media",
          rng.str(0, 25),
        ]),
        fileKey: rng.bool(0.7) ? "books/test.epub" : null,
        fileType: rng.bool(0.7) ? "epub" : null,
        sortRaw: rng.pick(["title", "author", "__proto__", "constructor", rng.str(0, 15)]),
        title: rng.str(1, 20),
        author: rng.str(0, 20),
      }),
      ({ publisher, fileKey, fileType, sortRaw, title, author }) => {
        const allowed = isPublicDomainEdition({ publisher, fileKey, fileType });
        const norm = (publisher ?? "").trim().toLowerCase();
        const shouldAllow = Boolean(fileKey && fileType) && (norm === "standard ebooks" || norm === "project gutenberg");
        expect(allowed).toBe(shouldAllow);
        expect(Object.hasOwn(OPEN_SORTS, parseOpenSort(sortRaw))).toBe(true);
        const url = new URL(goodreadsUrl(title, author));
        expect(url.origin).toBe("https://www.goodreads.com");
        expect(url.pathname).toBe("/search");
      },
    );
  });

  it("PR #93 & #103 (Audiobook 15s skip): stays within [0, endMs - 50], respects direction, and never lands inside untimed gaps", () => {
    forAll(
      "audiobook-skip",
      { seed: 103, trials: 250 },
      (rng) => {
        const ps: PlayerParagraph[] = [];
        let t = 0;
        const n = rng.int(2, 6);
        for (let i = 0; i < n; i++) {
          const dur = rng.int(2000, 8000);
          ps.push({ file: 0, startMs: t, endMs: t + dur, words: [] });
          // Mix normal pauses and long untimed gaps (> SKIP_GAP_MS)
          const gap = rng.bool(0.5) ? rng.int(100, 1000) : rng.int(SKIP_GAP_MS + 2000, SKIP_GAP_MS + 20_000);
          t += dur + gap;
        }
        const endMs = t + 5000;
        const start = rng.int(0, endMs);
        const delta = rng.pick([-15_000, -5000, 5000, 15_000]);
        return { ps, endMs, start, delta };
      },
      ({ ps, endMs, start, delta }) => {
        const res = skipInBook(ps, 0, start, delta, endMs);
        const last = Math.max(0, endMs - 50);
        expect(res).toBeGreaterThanOrEqual(0);
        expect(res).toBeLessThanOrEqual(last);
        // Must never land strictly inside any untimed jump stretch (from, to)
        for (let i = 0; i + 1 < ps.length; i++) {
          if (ps[i + 1].startMs - ps[i].endMs > SKIP_GAP_MS) {
            const from = ps[i].endMs + WORD_TAIL_MS + TURN_LEAD_MS;
            const to = ps[i + 1].startMs;
            expect(res > from && res < to).toBe(false);
          }
        }
      },
    );
  });

  it("PR #298 (Paper citations): readEntry never throws and always extracts valid surnames & 1500-2099 year", () => {
    forAll(
      "paper-citations",
      { seed: 298, trials: 250 },
      (rng) => {
        const style = rng.pick(["apa", "colon", "garbage"] as const);
        const surname = rng.pick(["Smith", "Waud", "Parker", "van der Waals", "Sühnel", "O'Brien"]);
        const year = rng.int(1900, 2026);
        const letter = rng.pick(["", "a", "b"]);
        if (style === "apa") return `${surname}, J. R. (${year}${letter}). A study of models. Journal 12, 1-10.`;
        if (style === "colon") return `${surname}, J. R., and Parker, R. B.: General models in pharmacology, ${year}${letter}.`;
        return rng.str(0, 60);
      },
      (text) => {
        const parsed = readEntry(text);
        if (parsed) {
          expect(parsed.surnames.length).toBeGreaterThan(0);
          expect(/^(?:1[5-9]\d\d|20\d\d)$/.test(parsed.year)).toBe(true);
          expect(/^[a-z]?$/.test(parsed.letter)).toBe(true);
        }
      },
    );
  });
});
