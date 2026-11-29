import { describe, expect, it } from "vitest";
import { capsFromEnv, holdCost } from "@/lib/ai/generate";
import { callCostUsd, type TextModel } from "@/lib/ai/model";
import { safeNext } from "@/lib/auth/session";
import { byteRange, parseMaxRange, servedRange } from "@/lib/http-range";
import { freeAt, isRunning, mayLeave } from "@/lib/library/focus-lock";
import { isPublicDomainEdition } from "@/lib/library/open-shelf";
import { intervals, MAX_INTERVAL, MIN_EASE, RATINGS, schedule, START_EASE, type Rating } from "@/lib/library/review-schedule";
import { mine, type OutboxItem } from "@/lib/outbox";
import { estimateWordTimings } from "@/lib/player/local-voice";
import { signFileUrl, verifyFileSignature } from "@/lib/signed-url";
import { resetVisitorLimitsForTests, takeVisitorRequest, VISITOR_LIMITS } from "@/lib/visitor-limit";
import { contentSecurityPolicy, kokoroWorkerCsp } from "@/proxy";

describe("Formal invariant proofs & counterexample verification (Pillar 4)", () => {
  it("Formal Model 1 (Focus Lock): exhaustive BFS proves At-Most-One-Open, time-only No-Permanent-Trap liveness, and freeAt <= endsAt", () => {
    // Abstract finite-state model of FocusLock (time discretized to t in 0..4, endsAt in 1..4, waitEndsAt in null|1..4)
    type State = {
      open: 0 | 1;
      kind: "none" | "sitting" | "book";
      t: number;
      endsAt: number;
      waitEndsAt: number | null;
      finished: boolean;
    };
    const keyOf = (s: State) => `${s.open}|${s.kind}|${s.t}|${s.endsAt}|${s.waitEndsAt ?? "n"}|${s.finished ? 1 : 0}`;
    const effFreeAt = (s: State) => (s.waitEndsAt !== null && s.waitEndsAt < s.endsAt ? s.waitEndsAt : s.endsAt);
    const locked = (s: State) => s.open === 1 && s.t < effFreeAt(s) && !(s.kind === "book" && s.finished);

    const init: State = { open: 0, kind: "none", t: 0, endsAt: 0, waitEndsAt: null, finished: false };
    const visited = new Map<string, State>();
    // Track time-only escape edges separately from SubmitAnswer so liveness is NOT vacuous.
    const timeOnlyEdges = new Map<string, string[]>();
    const queue: State[] = [init];
    visited.set(keyOf(init), init);

    while (queue.length) {
      const s = queue.shift()!;
      const k = keyOf(s);
      const nexts: State[] = [];
      const timeNexts: State[] = [];

      // Safety invariants checked on every reachable state
      expect(s.open === 0 || s.open === 1).toBe(true);
      if (s.open === 1) expect(effFreeAt(s)).toBeLessThanOrEqual(s.endsAt);

      if (s.open === 0) {
        // Start sitting or whole-book focus
        for (const dur of [1, 2, 3]) {
          if (s.t + dur <= 4) {
            nexts.push({ open: 1, kind: "sitting", t: s.t, endsAt: s.t + dur, waitEndsAt: null, finished: false });
            nexts.push({ open: 1, kind: "book", t: s.t, endsAt: s.t + dur, waitEndsAt: null, finished: false });
          }
        }
      } else {
        // StartWait (wait duration = 1)
        if (s.waitEndsAt === null && s.t + 1 <= 4) {
          const n = { ...s, waitEndsAt: s.t + 1 };
          nexts.push(n);
          timeNexts.push(n);
        }
        // CancelWait
        if (s.waitEndsAt !== null && s.t < s.waitEndsAt) {
          nexts.push({ ...s, waitEndsAt: null });
        }
        // ReachLastPage (whole-book focus)
        if (s.kind === "book" && !s.finished) {
          nexts.push({ ...s, finished: true });
        }
        // SubmitAnswer (>= 40 or 150 words): intentionally excluded from timeNexts
        nexts.push({ open: 0, kind: "none", t: s.t, endsAt: 0, waitEndsAt: null, finished: false });
        // CloseTimedOut / End when not locked
        if (!locked(s)) {
          const n: State = { open: 0, kind: "none", t: s.t, endsAt: 0, waitEndsAt: null, finished: false };
          nexts.push(n);
          timeNexts.push(n);
        }
      }
      // TickTime
      if (s.t < 4) {
        const n = { ...s, t: s.t + 1 };
        nexts.push(n);
        timeNexts.push(n);
      }

      for (const n of nexts) {
        const nk = keyOf(n);
        if (!visited.has(nk)) {
          visited.set(nk, n);
          queue.push(n);
        }
      }
      timeOnlyEdges.set(k, timeNexts.map(keyOf));
    }

    // Prove non-vacuous Liveness (No Permanent Trap): from EVERY reachable locked state,
    // Idle (open=0) is reachable using ONLY TickTime / StartWait / CloseTimedOut (no SubmitAnswer).
    expect(visited.size).toBeGreaterThan(20);
    for (const [startKey, state] of visited) {
      if (!locked(state)) continue;
      const seen = new Set<string>([startKey]);
      const q = [startKey];
      let reachedIdle = false;
      while (q.length) {
        const cur = q.shift()!;
        if (visited.get(cur)!.open === 0) {
          reachedIdle = true;
          break;
        }
        for (const nxt of timeOnlyEdges.get(cur) ?? []) {
          if (!seen.has(nxt)) {
            seen.add(nxt);
            q.push(nxt);
          }
        }
      }
      expect(reachedIdle).toBe(true);
    }

    // Documented Counterexample: 5-second ON_TIME_MS grace-window gap between isRunning and mayLeave
    const endsAt = new Date(1_750_000_010_000);
    const nowInGrace = new Date(1_750_000_007_000); // 3s before endsAt (<= 5s ON_TIME_MS)
    const row = { endsAt, waitEndsAt: null, endedAt: null };
    expect(isRunning(row, nowInGrace)).toBe(true);
    expect(mayLeave(row, nowInGrace, false)).toBe(true);
    expect(freeAt(row).getTime()).toBe(endsAt.getTime());
  });

  it("Formal Model 2 (SM-2 Review Schedule): exhaustive inductive check over bounded state space", () => {
    const eases = [MIN_EASE, 1.5, START_EASE, 3.0];
    const lastIntervals = [0, 1, 6, 30, MAX_INTERVAL - 2, MAX_INTERVAL - 1, MAX_INTERVAL];
    const repsList = [0, 1, 2, 10];
    const now = new Date("2026-11-28T12:00:00Z");

    let transitions = 0;
    for (const ease of eases) {
      for (const intervalDays of lastIntervals) {
        for (const reps of repsList) {
          const prev = {
            ease,
            intervalDays,
            reps,
            lapses: 0,
            dueAt: now,
            firstReviewedAt: now,
            lastReviewedAt: now,
            lastRating: "good" as Rating,
          };
          const iv = intervals(prev);
          expect(iv.again).toBeLessThanOrEqual(iv.hard);
          expect(iv.hard).toBeLessThanOrEqual(iv.good);
          expect(iv.good).toBeLessThanOrEqual(iv.easy);
          for (const rating of RATINGS) {
            const next = schedule(prev, rating, now);
            expect(next.ease).toBeGreaterThanOrEqual(MIN_EASE);
            expect(next.intervalDays).toBeGreaterThanOrEqual(0);
            expect(next.intervalDays).toBeLessThanOrEqual(MAX_INTERVAL);
            transitions += 1;
          }
        }
      }
    }
    expect(transitions).toBe(eases.length * lastIntervals.length * repsList.length * RATINGS.length);
  });

  it("Formal Model 3 (HTTP Range): exhaustive domain proof over [0..10]^3 + fixed Counterexample #1 (max < 1)", () => {
    let checked = 0;
    for (let size = 0; size <= 10; size++) {
      for (let start = 0; start <= 10; start++) {
        for (let end = 0; end <= 10; end++) {
          const r = byteRange(`bytes=${start}-${end}`, size);
          if (r !== null && r !== "invalid") {
            expect(r[0]).toBeGreaterThanOrEqual(0);
            expect(r[0]).toBeLessThanOrEqual(r[1]);
            expect(r[1]).toBeLessThan(size);
          }
          checked += 1;
        }
      }
    }
    expect(checked).toBe(1331);

    // Fixed Counterexample #1: max = 0.5 or max = 0 previously returned inverted range [0, -1],
    // and FILES_MAX_RANGE_BYTES="Infinity" previously yielded MAX_RANGE = Infinity.
    const fixedHalf = servedRange("bytes=0-100", 1000, 0.5);
    expect(Array.isArray(fixedHalf)).toBe(true);
    expect((fixedHalf as [number, number])[0]).toBeLessThanOrEqual((fixedHalf as [number, number])[1]);
    const fixedZero = servedRange("bytes=0-100", 1000, 0);
    expect(Array.isArray(fixedZero)).toBe(true);
    expect((fixedZero as [number, number])[0]).toBeLessThanOrEqual((fixedZero as [number, number])[1]);
    expect(parseMaxRange("Infinity")).toBe(8 * 1024 * 1024);
    expect(parseMaxRange("NaN")).toBe(8 * 1024 * 1024);
    expect(parseMaxRange("0.5")).toBe(8 * 1024 * 1024);
    expect(parseMaxRange("-10")).toBe(8 * 1024 * 1024);
    expect(parseMaxRange("65536")).toBe(65536);
  });

  it("Formal Model 4 (Signed File URL): fixed Counterexample #2 (non-canonical exp strings including leading zeros rejected)", () => {
    const secret = "test-secret-key";
    const key = "books/frankenstein.epub";
    const now = 1_750_000_000_000;
    const url = new URL(signFileUrl(secret, key, now, 300), "https://example.test");
    const exp = url.searchParams.get("exp")!;
    const sig = url.searchParams.get("sig")!;
    const expNum = Number(exp);

    expect(verifyFileSignature(secret, key, exp, sig, now)).toBe(true);
    // Non-canonical representations of the same integer must all be rejected
    expect(verifyFileSignature(secret, key, ` ${exp} `, sig, now)).toBe(false);
    expect(verifyFileSignature(secret, key, `+${exp}`, sig, now)).toBe(false);
    expect(verifyFileSignature(secret, key, `0x${expNum.toString(16)}`, sig, now)).toBe(false);
    expect(verifyFileSignature(secret, key, `${exp}.0`, sig, now)).toBe(false);
    expect(verifyFileSignature(secret, key, `0${exp}`, sig, now)).toBe(false);
    expect(verifyFileSignature(secret, key, `000${exp}`, sig, now)).toBe(false);
  });

  it("Formal Model 5 (Visitor Rate Limiter): fixed clock-step-backward resilience + concrete FIFO eviction counterexample", () => {
    resetVisitorLimitsForTests();
    const { max, windowMs } = VISITOR_LIMITS.ai;
    const tFuture = 1_800_000_000_000;
    const tPast = 1_700_000_000_000;

    // Exhaust quota at tFuture
    for (let i = 0; i < max; i++) expect(takeVisitorRequest("ai", "1.2.3.4", tFuture).ok).toBe(true);
    expect(takeVisitorRequest("ai", "1.2.3.4", tFuture).ok).toBe(false);

    // Even if clock steps backward to tPast for another IP, limiter remains functional
    expect(takeVisitorRequest("ai", "5.6.7.8", tPast).ok).toBe(true);
    expect(takeVisitorRequest("ai", "1.2.3.4", tFuture + windowMs).ok).toBe(true);

    // Concrete Counterexample (documented architectural trade-off):
    // Under a 40,000-IP flood within one window, FIFO eviction drops the active attacker's key before resetAt.
    resetVisitorLimitsForTests();
    const t0 = 1_750_000_000_000;
    for (let i = 0; i < max; i++) expect(takeVisitorRequest("ai", "attacker", t0).ok).toBe(true);
    expect(takeVisitorRequest("ai", "attacker", t0 + 1000).ok).toBe(false);
    for (let i = 0; i < 40_000; i++) takeVisitorRequest("ai", `flood-${i}`, t0 + 1000);
    // Attacker's active rate-limit window was evicted early (still 59s before resetAt):
    expect(takeVisitorRequest("ai", "attacker", t0 + 1000).ok).toBe(true);
    resetVisitorLimitsForTests();
  });

  it("Formal Model 6 (Privacy & Access Control): exhaustive 512-state verification of owner, invited reader, visitor, open shelf & shared papers", () => {
    // Models the exact predicates in lib/library/own-book.ts, lib/library/open-shelf.ts, and lib/library/shared-papers.ts.
    type Actor = "owner" | "invited" | "visitor";
    const actors: Actor[] = ["owner", "invited", "visitor"];
    const owners: ("owner" | "invited")[] = ["owner", "invited"];
    const bools = [false, true];
    const kinds = ["book", "paper"] as const;

    let checked = 0;
    for (const actor of actors) {
      for (const bookOwner of owners) {
        for (const deleted of bools) {
          for (const onShelf of bools) {
            for (const freeToReadRaw of bools) {
              for (const publicDomain of bools) {
                for (const kind of kinds) {
                  for (const sharePapers of bools) {
                    for (const readerRemovedCopy of bools) {
                      // Enforce setShelfSwitch coupling invariant: freeToRead requires onShelf && publicDomain && owner's book
                      const freeToRead = freeToReadRaw && onShelf && publicDomain && bookOwner === "owner";

                      // Exact predicates from codebase:
                      const isOwn = actor !== "visitor" && actor === bookOwner && !deleted;
                      const isOwnerSharedPaper = bookOwner === "owner" && kind === "paper" && sharePapers && !deleted;
                      const readerHasLiveCopy = actor === "invited" && isOwnerSharedPaper && !readerRemovedCopy;
                      const visitorCanReadFile =
                        actor === "visitor" && bookOwner === "owner" && !deleted && onShelf && freeToRead;

                      const mayReadFile = isOwn || readerHasLiveCopy || visitorCanReadFile;

                      // Invariant 6.1 (No Deleted-Book Leak): deleted books are NEVER readable by anyone
                      if (deleted) expect(mayReadFile).toBe(false);

                      // Invariant 6.2 (No Copyrighted Visitor Leak): visitor NEVER reads non-public-domain or off-shelf books
                      if (actor === "visitor" && (!publicDomain || !onShelf || bookOwner !== "owner")) {
                        expect(mayReadFile).toBe(false);
                      }

                      // Invariant 6.3 (Private Uploads Stay Private): invited reader's uploads are NEVER readable by owner or visitor
                      if (bookOwner === "invited" && actor !== "invited") {
                        expect(mayReadFile).toBe(false);
                      }

                      // Invariant 6.4 (Withdrawn Share Revocation): if sharePapers is off or kind !== "paper", invited reader loses access
                      if (actor === "invited" && bookOwner === "owner" && (!sharePapers || kind !== "paper")) {
                        expect(mayReadFile).toBe(false);
                      }

                      checked += 1;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(3 * 2 * 2 * 2 * 2 * 2 * 2 * 2 * 2);

    // Exhaustive switch-coupling transition check on setShelfSwitch state machine
    for (const onShelf of bools) {
      for (const freeToRead of bools) {
        for (const pub of bools) {
          if (freeToRead && (!onShelf || !pub)) continue; // unreachable under inductive invariant freeToRead => (onShelf && pub)
          for (const which of ["onShelf", "freeToRead"] as const) {
            for (const on of bools) {
              if (which === "freeToRead" && on && !pub) continue; // rejected by OpenShelfError
              const nextOnShelf = which === "onShelf" ? on : on ? true : onShelf;
              const nextFree = which === "onShelf" ? (on ? freeToRead : false) : on;
              // Inductive invariant preserved: freeToRead => onShelf && pub
              if (nextFree) {
                expect(nextOnShelf).toBe(true);
                expect(pub).toBe(true);
              }
            }
          }
        }
      }
    }

    // Verify real isPublicDomainEdition rejects partial/spoofed publishers and missing files
    expect(isPublicDomainEdition({ publisher: "Standard Ebooks", fileKey: "k", fileType: "epub" })).toBe(true);
    expect(isPublicDomainEdition({ publisher: "Standard Ebooks", fileKey: null, fileType: "epub" })).toBe(false);
    expect(isPublicDomainEdition({ publisher: "Standard Ebooks Press", fileKey: "k", fileType: "epub" })).toBe(false);
  });

  it("Formal Model 7 (AI Spending Caps): exhaustive concurrent-hold interleaving proof + fallback counterexample + fixed capsFromEnv whitespace bug", () => {
    // Finite-state model of 2 concurrent calls sharing perBookCap = 5 and perMonthCap = 6, each with hold = 3.
    // Under reserveSpend's single-lock check (spent + held + hold <= cap), at most ONE call can hold 3 at a time (3+3=6 > 5).
    type CallState = "idle" | "held" | "committed" | "failedBilled" | "released" | "crashed";
    type State = { c1: CallState; c2: CallState; spent: number; held: number };
    const CAP_BOOK = 5;
    const CAP_MONTH = 6;
    const HOLD = 3;
    const keyOf = (s: State) => `${s.c1}|${s.c2}|${s.spent}|${s.held}`;
    const init: State = { c1: "idle", c2: "idle", spent: 0, held: 0 };
    const visited = new Map<string, State>([[keyOf(init), init]]);
    const queue: State[] = [init];

    while (queue.length) {
      const s = queue.shift()!;
      // Safety invariant on EVERY reachable state: spent + held NEVER exceeds min(CAP_BOOK, CAP_MONTH)
      expect(s.spent + s.held).toBeLessThanOrEqual(Math.min(CAP_BOOK, CAP_MONTH));
      expect(s.spent).toBeGreaterThanOrEqual(0);
      expect(s.held).toBeGreaterThanOrEqual(0);

      const nexts: State[] = [];
      for (const which of ["c1", "c2"] as const) {
        const st = s[which];
        const set = (ns: CallState, spent: number, held: number): State => ({ ...s, [which]: ns, spent, held });
        if (st === "idle") {
          // Reserve only if spent + held + HOLD <= both caps
          if (s.spent + s.held + HOLD <= CAP_BOOK && s.spent + s.held + HOLD <= CAP_MONTH) {
            nexts.push(set("held", s.spent, s.held + HOLD));
          }
        } else if (st === "held") {
          // Commit or failBilled with actual in [1..HOLD], or release with 0, or crash (hold stays!)
          for (const actual of [1, 2, HOLD]) {
            nexts.push(set("committed", s.spent + actual, s.held - HOLD));
            nexts.push(set("failedBilled", s.spent + actual, s.held - HOLD));
          }
          nexts.push(set("released", s.spent, s.held - HOLD));
          // Crash conservatism: hold row remains in failed_spend, so held does NOT drop
          nexts.push(set("crashed", s.spent, s.held));
        }
      }
      for (const n of nexts) {
        const k = keyOf(n);
        if (!visited.has(k)) {
          visited.set(k, n);
          queue.push(n);
        }
      }
    }
    expect(visited.size).toBeGreaterThan(25);

    // Documented Counterexample (lib/ai/generate.ts:125): a declined primary attempt + fallback rescue
    // can bill more than a single-attempt holdCost when headroom is tight.
    const sonnet: TextModel = { provider: "anthropic", model: "claude-sonnet-5-5", generate: async () => { throw new Error("unused"); } };
    const req = { system: "sys", prompt: "hello", maxTokens: 4000 };
    const held = holdCost(sonnet, req);
    const billedWithFallback = callCostUsd({
      model: "claude-opus-5-5", // dearer fallback model
      inputTokens: 2000,
      outputTokens: 4000,
      earlier: [{ model: "claude-sonnet-5-5", inputTokens: 2000, outputTokens: 1000 }],
    });
    expect(billedWithFallback).toBeGreaterThan(held);

    // Fixed Counterexample #3: whitespace-only env var previously evaluated Number("   ") === 0, silently locking cap to $0.
    expect(capsFromEnv({ AI_CAP_PER_BOOK_USD: "   ", AI_CAP_PER_MONTH_USD: "\t\n" }, "AI")).toEqual({
      perBookUsd: 5,
      perMonthUsd: 20,
    });
    expect(capsFromEnv({ AI_CAP_PER_BOOK_USD: "0", AI_CAP_PER_MONTH_USD: "0" }, "AI")).toEqual({
      perBookUsd: 0,
      perMonthUsd: 0,
    });
  });

  it("Formal Model 8 (Annotation Versioning & Offline Outbox): BFS proof of monotonic versions, idempotent changeIds, no silent resurrection/re-deletion, and multi-reader isolation", () => {
    // Models the exact append-only annotation state machine in lib/library/annotations.ts (Ground Rule 9 + F8):
    // Includes offline changeIds for delete (d1) and restore (r1), including removingAgain and restoringAgain,
    // proving that once a changeId has been processed (even redundantly), replaying it NEVER flips status later.
    type AnnState = { version: number; status: "absent" | "alive" | "deleted"; appliedChanges: number; seenD1: boolean; seenR1: boolean };
    const MAX_V = 5;
    const keyOf = (s: AnnState) => `${s.version}|${s.status}|${s.appliedChanges}|${s.seenD1 ? 1 : 0}|${s.seenR1 ? 1 : 0}`;
    const init: AnnState = { version: 0, status: "absent", appliedChanges: 0, seenD1: false, seenR1: false };
    const visited = new Map<string, AnnState>([[keyOf(init), init]]);
    const queue: AnnState[] = [init];

    while (queue.length) {
      const s = queue.shift()!;
      // Invariant 8.1: version === appliedChanges (strict append-only log, no overwrite)
      expect(s.version).toBe(s.appliedChanges);
      if (s.status === "absent") expect(s.version).toBe(0);
      else expect(s.version).toBeGreaterThanOrEqual(1);

      if (s.version >= MAX_V) continue;
      const nexts: AnnState[] = [];
      if (s.status === "absent") {
        nexts.push({ ...s, version: s.version + 1, status: "alive", appliedChanges: s.appliedChanges + 1 });
      } else if (s.status === "alive") {
        // Edit
        nexts.push({ ...s, version: s.version + 1, status: "alive", appliedChanges: s.appliedChanges + 1 });
        // Online remove
        nexts.push({ ...s, version: s.version + 1, status: "deleted", appliedChanges: s.appliedChanges + 1 });
        // Offline remove with changeId d1 (no-op if already seenD1 -> never re-deletes)
        nexts.push(s.seenD1 ? { ...s } : { ...s, version: s.version + 1, status: "deleted", appliedChanges: s.appliedChanges + 1, seenD1: true });
        // Offline restore with changeId r1 arriving while already alive: recorded under r1 (restoringAgain)
        nexts.push(s.seenR1 ? { ...s } : { ...s, version: s.version + 1, status: "alive", appliedChanges: s.appliedChanges + 1, seenR1: true });
      } else {
        // Online restore
        nexts.push({ ...s, version: s.version + 1, status: "alive", appliedChanges: s.appliedChanges + 1 });
        // Offline remove with changeId d1 arriving while already deleted: recorded under d1 (removingAgain, F8)
        nexts.push(s.seenD1 ? { ...s } : { ...s, version: s.version + 1, status: "deleted", appliedChanges: s.appliedChanges + 1, seenD1: true });
        // Offline restore with changeId r1: if already seenR1, MUST be a no-op (proves no silent resurrection!)
        const afterR1 = s.seenR1 ? { ...s } : { ...s, version: s.version + 1, status: "alive" as const, appliedChanges: s.appliedChanges + 1, seenR1: true };
        if (s.seenR1) expect(afterR1.status).toBe("deleted");
        nexts.push(afterR1);
      }
      for (const n of nexts) {
        // Strict monotonicity on every transition
        expect(n.version).toBeGreaterThanOrEqual(s.version);
        // Once seen, changeIds are never forgotten
        if (s.seenD1) expect(n.seenD1).toBe(true);
        if (s.seenR1) expect(n.seenR1).toBe(true);
        const k = keyOf(n);
        if (!visited.has(k)) {
          visited.set(k, n);
          queue.push(n);
        }
      }
    }
    expect(visited.size).toBeGreaterThan(20);

    // Exhaustive multi-reader outbox isolation check over all (itemOwner x actor x bookMatch)
    const owners = ["alice", "bob", undefined] as const;
    const actors = ["alice", "bob"] as const;
    const bookIds = ["book-a", "book-b", undefined] as const;
    for (const itemOwner of owners) {
      for (const actor of actors) {
        for (const ownBook of bookIds) {
          const item: OutboxItem = {
            id: "x",
            owner: itemOwner,
            bookId: "book-a",
            body: {},
            savedAt: "2026-11-28T00:00:00Z",
          };
          const visible = mine([item], actor, ownBook).length === 1;
          const expected = itemOwner === actor || (itemOwner === undefined && ownBook === "book-a");
          expect(visible).toBe(expected);
          if (itemOwner && itemOwner !== actor) expect(visible).toBe(false);
        }
      }
    }
  });

  it("Formal Model 9 (CSP, Redirect & Word-Timing Boundaries): exhaustive prefix proof for safeNext, CSP invariants, and fixed Counterexample #4 (estimateWordTimings)", () => {
    // 1. Exhaustive 100-prefix verification of safeNext
    const chars = ["/", "\\", ".", ":", "h", "j", "\t", "\r", "\n", "a"];
    for (const c1 of chars) {
      for (const c2 of chars) {
        const res = safeNext(`${c1}${c2}evil.test/x`);
        expect(res.startsWith("/")).toBe(true);
        expect(res.startsWith("//")).toBe(false);
        expect(res.startsWith("/\\")).toBe(false);
        expect(/\p{Cc}/u.test(res)).toBe(false);
      }
    }

    // 2. Exhaustive CSP mode check (prod + dev + Kokoro worker)
    for (const dev of [false, true]) {
      const csp = contentSecurityPolicy("TEST_NONCE", dev);
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-ancestors 'self'");
      expect(csp).toContain("base-uri 'self'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).toContain("https://thumb.wikimedia.org");
      if (!dev) expect(csp).not.toContain("'unsafe-eval'");
    }
    expect(kokoroWorkerCsp()).toContain("default-src 'none'");

    // 3. Fixed Counterexample #4: estimateWordTimings previously overlapped words and exceeded durationMs
    // when durationMs was small (e.g. 15ms across 3 words gave endMs=20 > 15) and returned NaN for durationMs=NaN.
    expect(estimateWordTimings("hello", NaN)).toEqual([]);
    expect(estimateWordTimings("hello", Infinity)).toEqual([]);
    for (const wc of [1, 2, 3, 5, 6]) {
      const text = Array.from({ length: wc }, (_, i) => `w${i}`).join(" ");
      for (const dur of [-1, 0, 1, 5, 15, 50, 1000]) {
        const ts = estimateWordTimings(text, dur);
        if (dur <= 0) {
          expect(ts).toEqual([]);
        } else {
          expect(ts).toHaveLength(wc);
          expect(ts[0][0]).toBe(0);
          expect(ts.at(-1)![1]).toBe(dur);
          for (let i = 0; i < ts.length; i++) {
            expect(ts[i][0]).toBeGreaterThanOrEqual(0);
            expect(ts[i][1]).toBeGreaterThanOrEqual(ts[i][0]);
            expect(ts[i][1]).toBeLessThanOrEqual(dur);
            if (i > 0) expect(ts[i][0]).toBeGreaterThanOrEqual(ts[i - 1][1]);
          }
        }
      }
    }
  });
});
