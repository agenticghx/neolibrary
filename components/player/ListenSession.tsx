"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { EarlierPart, ReadingPart, Track } from "@/lib/library/audio";
import { mark } from "@/lib/perf-marks";
import { ASK_AGAIN_MS, ASK_MORE_AT, firstVoice, loadSpeed, LOADING_AFTER_MS, LOOK_BACK_MS, mayLookAhead, mustAsk, noteFor, NOTHING_MADE, OFFLINE, saveSpeed, shortChapter, shouldMakeAhead, speedLabel, withEarlier, withPart, type Info, type Made } from "@/lib/player/session";
import { isLocalVoice, prefetchLocal, splitLocalChunks, synthesizeLocal, type TextChunk } from "@/lib/player/local-voice";
import { afterEnded, fileStart, follow as followAudiobook } from "@/lib/readalong/player";
import { wordAt } from "@/lib/speech/timings";
import { sentenceAt } from "@/lib/player/sentence";
import { skipAcross, skipInClip, type SkipStep } from "@/lib/player/skip";
import { MiniPlayer, type MiniView } from "./MiniPlayer";
import type { ListenView, PlayerPage } from "./PlayerProvider";
import { voiceFetch } from "@/lib/own-keys";

type Passage = Info["passage"];
const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/**
 * Read aloud (M7): plays the paragraph at the reading position, then the
 * next, one paragraph of audio at a time (made on first play, stored after),
 * and highlights each word as it is spoken. In a PDF, the next paragraph is
 * made while this one plays (one ahead, from Play, inside the $1 check:
 * lib/player/session.ts, mayLookAhead), so the voice does not stop for the
 * half-minute a page takes to make.
 *
 * With the book's own audiobook (M13 (d), "Your audiobook" among the voices):
 * one long file per chapter or book, played straight on from the reading
 * position. One audio element throughout: its source is set only when the
 * file changes (setting it again, even to the same address, reloads the audio
 * and starts it from 0), and where the audio is in the book is worked out on
 * every frame (lib/readalong/player.ts).
 *
 * One session per opening of Listen (M14 step 6a): it lives in the app's
 * PlayerProvider, so it goes on when the reader is left. The page showing the
 * book (`page`) lights the words, turns the pages and draws the bar; without
 * one the audio plays on, and the word is lit again once a page is back.
 */
export function ListenSession({
  bookId,
  startCfi,
  page,
  miniSlot,
  onStarted,
  prepared,
  playRef,
}: {
  bookId: string;
  startCfi: string;
  page: PlayerPage | null;
  /** Where the mini-player is drawn away from the reader (M14 step 6b): the app's pages give one; the reader does not. */
  miniSlot: HTMLElement | null;
  /** It has played (so it goes on when the reader is left). */
  onStarted: () => void;
  /** Started on Home (M14 step 6b): the Listen data, fetched before the tap. It plays as it mounts. */
  prepared?: Info;
  /** Where the session puts its Play for the provider's resume (Home's Listen from here for this book). */
  playRef?: { current: (() => void) | null };
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const [info, setInfo] = useState<Info | null>(prepared ?? null);
  const [voice, setVoice] = useState<string>(() => (prepared ? firstVoice(prepared) : ""));
  // The speed chosen last on this device (M14 step 6b), applied after every new source.
  const [speed, setSpeed] = useState(loadSpeed);
  /** The speed now, for audio started after a wait (a speed chosen while it was being prepared must hold). */
  const speedNow = useRef(speed);
  const [playing, setPlaying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [passageCfi, setPassageCfi] = useState("");
  /** The paragraph being read, for a page that comes back while it plays. */
  const passage = useRef("");
  const [loading, setLoading] = useState(false);
  const loadingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastWord = useRef(-1);
  const [at] = useState(startCfi);
  /**
   * Where the audiobook is: the paragraph (index into its list), the file in
   * the audio element (-1: none), whether it has played, and whether its
   * start time is still to be set (the file is loading).
   */
  const book = useRef({ index: 0, file: -1, played: false, settling: false });
  /** The paragraph whose page was last turned to (it can be turned to before its first word). */
  const shown = useRef(-1);
  /** Changes with every change of voice, so audio still being fetched for the old voice is dropped. */
  const generation = useRef(0);
  /** Asking for the audiobook's next part: not twice at once, nor again too soon after a failure. */
  const asking = useRef({ now: false, retryAt: 0 });
  /**
   * The generation whose back skip is waiting for the part of the audiobook before the paragraphs loaded
   * (lookBack): other skips of that generation wait (at most LOOK_BACK_MS); -1: none. A change of voice ends the
   * wait at once, since the answer is dropped when it comes.
   */
  const lookingBack = useRef(-1);
  const [bookEnded, setBookEnded] = useState(false);
  /** The audiobook has played in this session (so the note no longer says where it begins). */
  const [bookStarted, setBookStarted] = useState(false);
  /**
   * A made voice's spending in this listen (Samuel, 2026-10-09): the running total the bar shows, what has been
   * paid since Play or the last "Keep reading" (reading on asks first once that reaches ASK_AGAIN_USD), the
   * question while it waits (what the next paragraph costs), and the paragraph paid for most recently.
   */
  const [made, setMade] = useState<Made>(NOTHING_MADE);
  const sinceOk = useRef(0);
  const [ask, setAsk] = useState<number | null>(null);
  /** The same as `ask !== null`, set in the Play click before React re-renders, so looking ahead is not blocked by the question just answered. */
  const askingNow = useRef(false);
  askingNow.current = ask !== null;
  const [justMade, setJustMade] = useState("");
  const [localProgress, setLocalProgress] = useState<number | null>(null);
  const isBook = !!info?.audiobook && voice === info.audiobook.voice;

  /** The page showing the book, if any (the reader, while it is open). */
  const pageRef = useRef<PlayerPage | null>(null);
  const onWord = (passageCfi: string, from: number, to: number, inPage?: [number, number] | null) => pageRef.current?.onWord(passageCfi, from, to, inPage) ?? null;
  const onPassage = (passageCfi: string, opts?: { resume?: boolean }) => pageRef.current?.onPassage(passageCfi, opts);
  const reading = (cfi: string) => {
    passage.current = cfi;
    setPassageCfi(cfi);
  };
  /**
   * Away from the page (M14 step 6b): the paragraph being read, its chapter,
   * and the word being said in it (`from`/`to`, offsets into `text`; -1:
   * none yet), worked out from the word times alone, for the mini-player.
   */
  const [heard, setHeard] = useState<{ text: string; chapter: string; from: number; to: number } | null>(null);
  /** Minutes left in the audiobook's file (at this speed), for the mini-player; null for a made voice. */
  const [left, setLeft] = useState<number | null>(null);
  const leftShown = useRef<number | null>(null);
  const howLong = (el: HTMLAudioElement) => {
    const m = Number.isFinite(el.duration) && el.duration > 0 ? Math.max(0, Math.ceil((el.duration - el.currentTime) / (el.playbackRate || 1) / 60)) : null;
    if (m !== leftShown.current) {
      leftShown.current = m;
      setLeft(m);
    }
  };
  /** Listening away from the reader, the reading position follows the voice, paragraph by paragraph. */
  const savedAt = useRef("");
  const savePlace = (sectionId: string) => {
    if (pageRef.current || savedAt.current === sectionId) return;
    savedAt.current = sectionId;
    void fetch(`/api/books/${bookId}/position`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sectionId }),
      keepalive: true,
    }).catch(() => {});
  };
  /**
   * Leaving the page: the mini-player starts from where the audio is now,
   * paused or playing (its paragraph, the word at that moment, the minutes
   * left), not from where Listen was opened.
   */
  const showWhereItIs = () => {
    const el = audio.current;
    const ab = info?.audiobook;
    if (!el || !info) return;
    if (isBook && ab?.paragraphs.length) {
      const p = ab.paragraphs[Math.min(book.current.index, ab.paragraphs.length - 1)];
      const w = book.current.file === p.file && el.readyState >= 1 ? wordAt(p.words, el.currentTime * 1000) : -1;
      setHeard({ text: p.text, chapter: ab.chapters[p.chapterIndex] ?? "", from: w >= 0 ? p.words[w][2] : -1, to: w >= 0 ? p.words[w][3] : -1 });
      if (el.readyState >= 1) howLong(el);
    } else if (info.track) {
      const w = el.readyState >= 1 ? wordAt(info.track.words, el.currentTime * 1000) : -1;
      setHeard({ text: info.passage.text, chapter: info.passage.chapter, from: w >= 0 ? info.track.words[w][2] : -1, to: w >= 0 ? info.track.words[w][3] : -1 });
    }
  };
  const whereItIs = useRef(showWhereItIs);
  whereItIs.current = showWhereItIs;
  useEffect(() => {
    pageRef.current = page;
    // Away from the page: the mini-player shows where the audio is, and the word being said from the next frame on.
    if (!page) {
      lastWord.current = -1;
      whereItIs.current();
      return;
    }
    // Back on the book while it reads aloud: show where it is; the word is lit again on the next frame.
    if (!passage.current) return;
    lastWord.current = -1;
    shown.current = book.current.index;
    page.onPassage(passage.current, { resume: true });
  }, [page]);

  // The paragraph at the reading position, the voices, any stored audio, and the book's own audiobook.
  useEffect(() => {
    if (prepared) return;
    let live = true;
    voiceFetch(`/api/books/${bookId}/audio?${new URLSearchParams({ cfi: at })}`)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!live) return;
        if (!res.ok) setError(body.error ?? "Nothing to read aloud here.");
        else {
          const b = body as Info;
          setInfo(b);
          setVoice(firstVoice(b));
        }
      })
      .catch(() => live && setError(offline() ? OFFLINE : "Reading aloud could not start."));
    return () => {
      live = false;
    };
  }, [bookId, at, prepared]);

  /** Remaining sentence chunks for a long paragraph being spoken by browser-local Kokoro. */
  const localChunksRef = useRef<{ sectionId: string; voice: string; chunks: TextChunk[]; index: number; passage: Passage } | null>(null);

  /** The stored track for a paragraph in the chosen voice, made now if needed (or synthesized locally via Kokoro). */
  const trackFor = async (sectionId: string, v: string, opts?: { ahead?: boolean; text?: string; chunkIndex?: number }): Promise<Track & { audioUrl: string }> => {
    if (isLocalVoice(v)) {
      const text = opts?.text ?? info?.passage.text ?? "";
      const chunks = splitLocalChunks(text);
      if (!chunks.length) throw new Error("Nothing to read aloud in this paragraph.");
      const idx = Math.min(Math.max(0, opts?.chunkIndex ?? 0), chunks.length - 1);
      const chunk = chunks[idx];
      const local = await synthesizeLocal(chunk.text, v, opts?.ahead ? undefined : setLocalProgress, chunk.start);
      return {
        id: `local:${sectionId}:${v}:${idx}`,
        sectionId,
        voice: v,
        source: "tts",
        provider: "kokoro-local",
        model: "kokoro-82m",
        audioKey: "",
        mime: "audio/wav",
        durationMs: local.durationMs,
        words: local.words,
        characters: chunk.text.length,
        costUsd: 0,
        createdAt: new Date().toISOString(),
        audioStartMs: null,
        audioEndMs: null,
        importId: null,
        audioUrl: local.audioUrl,
      };
    }
    const res = await voiceFetch(`/api/books/${bookId}/audio`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sectionId, voice: v }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? "This paragraph could not be read aloud.");
    const track = body.track as Track & { audioUrl: string };
    // Made now, and paid for (not saved audio found again): it counts towards the total and the next question.
    // One made ahead counts the same way. It is not "made just now" on the bar: the paragraph playing is.
    if (!body.reused) {
      setMade((m) => ({ count: m.count + 1, usd: m.usd + track.costUsd }));
      sinceOk.current += track.costUsd;
      if (!opts?.ahead) setJustMade(track.sectionId);
    }
    return track;
  };

  /**
   * The next PDF paragraph, looked up while this one plays (Part B). Held until
   * this one ends, so the page turn plays it instead of starting the make.
   * A failure stays quiet while this page plays; the turn tries again and
   * reports the error then.
   */
  type AheadReady = { passage: Passage; track: Track & { audioUrl: string } };
  const aheadRef = useRef<{ sectionId: string; voice: string; generation: number; promise: Promise<AheadReady | null> } | null>(null);
  const maybeAhead = (passage: Passage) => {
    const nextId = passage.nextId;
    const v = voice;
    const g = generation.current;
    const held = aheadRef.current;
    const already = !!nextId && !!held && held.sectionId === nextId && held.voice === v && held.generation === g;
    const madeVoice = !(info?.audiobook && v === info.audiobook.voice);
    const local = isLocalVoice(v);
    if (!nextId) return;
    if (local) {
      if (already) return;
    } else if (!mayLookAhead({ fileType: info?.fileType ?? "epub", madeVoice, nextId, already, asking: askingNow.current })) {
      return;
    }
    const sectionId = nextId;
    const promise = (async (): Promise<AheadReady | null> => {
      try {
        const res = await voiceFetch(`/api/books/${bookId}/audio?${new URLSearchParams({ section: sectionId, voice: v })}`);
        const body = (await res.json().catch(() => null)) as Info | null;
        if (!res.ok || !body?.passage || generation.current !== g) return null;
        if (local) {
          prefetchLocal(body.passage.text, v);
          const track = await trackFor(body.passage.id, v, { ahead: true, text: body.passage.text });
          if (generation.current !== g) return null;
          return { passage: body.passage, track };
        }
        if (body.track) return { passage: body.passage, track: body.track };
        // The $1 check again, at the moment of paying: this paragraph's own cost may have landed since Play.
        if (!shouldMakeAhead(false, sinceOk.current)) return null;
        const track = await trackFor(body.passage.id, v, { ahead: true, text: body.passage.text });
        if (generation.current !== g) return null;
        return { passage: body.passage, track };
      } catch {
        return null;
      }
    })();
    aheadRef.current = { sectionId, voice: v, generation: g, promise };
  };
  /** The paragraph prepared for `sectionId`, if this session started it and the voice has not changed. */
  const takeAhead = async (sectionId: string): Promise<AheadReady | null> => {
    const held = aheadRef.current;
    if (!held || held.sectionId !== sectionId || held.voice !== voice || held.generation !== generation.current) return null;
    aheadRef.current = null;
    return held.promise;
  };

  const playTrack = async (passage: Passage, track: Track & { audioUrl: string }, startMs = 0, resume = true, chunkIndex = 0) => {
    const el = audio.current!;
    setInfo((i) => (i ? { ...i, passage, track } : i));
    lastWord.current = -1;
    reading(passage.cfi);
    setHeard({ text: passage.text, chapter: passage.chapter, from: -1, to: -1 });
    savePlace(passage.id);
    onPassage(passage.cfi);
    el.src = track.audioUrl;
    // Back 15 s into the paragraph before: its time is set as soon as its length is known, before any
    // of it is heard (WebKit on Linux stalls on a time set earlier than that, as playAudiobookFrom says).
    if (startMs > 0) {
      const src = el.src;
      el.addEventListener("loadedmetadata", () => el.src === src && (el.currentTime = startMs / 1000), { once: true });
    }
    el.defaultPlaybackRate = speedNow.current;
    el.playbackRate = speedNow.current;
    if (isLocalVoice(track.voice)) {
      const chunks = splitLocalChunks(passage.text);
      localChunksRef.current = chunks.length > 1 ? { sectionId: passage.id, voice: track.voice, chunks, index: chunkIndex, passage } : null;
      if (resume) await el.play();
      if (resume) {
        if (chunkIndex + 1 < chunks.length) prefetchLocal(chunks[chunkIndex + 1].text, track.voice);
        else maybeAhead(passage);
      }
      return;
    }
    localChunksRef.current = null;
    // A skip made while paused moves without playing. While it plays, a PDF's next paragraph starts being made.
    if (resume) await el.play();
    if (resume) maybeAhead(passage);
  };

  const play = async () => {
    if (!info) return;
    const el = audio.current!;
    // A press of Play (or Keep reading) is the reader's go-ahead: reading on asks again after ASK_AGAIN_USD more.
    sinceOk.current = 0;
    askingNow.current = false;
    setAsk(null);
    if (info.track && el.src && !el.ended && !el.error) {
      // Paused part-way: bring the page back if the reader turned away, and go on.
      lastWord.current = -1;
      onPassage(info.passage.cfi, { resume: true });
      await el.play();
      // The first Play already looked ahead. A Play after a pause, or after a skip that landed while paused, does
      // too: maybeAhead does nothing when that next paragraph is already being prepared.
      maybeAhead(info.passage);
      return;
    }
    const g = generation.current;
    // After a failed load (onAudioError), load it again from where it stopped.
    const from = el.error && info.track ? Math.round(el.currentTime * 1000) : 0;
    setBusy(true);
    setError(null);
    try {
      const track = info.track && info.track.voice === voice ? info.track : await trackFor(info.passage.id, voice, { text: info.passage.text });
      if (generation.current !== g) return;
      await playTrack(info.passage, track, from);
    } catch (e) {
      if (generation.current === g) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /**
   * When a paragraph ends, read on (`resume`: playing; a skip made while paused moves without playing).
   * `auto`: reading on by itself (not a skip the reader tapped): a paragraph with no saved audio is not paid
   * for once ASK_AGAIN_USD has been paid since the last go-ahead; the bar asks "Keep reading?" instead.
   */
  const next = async (resume = true, auto = false) => {
    if (!info?.passage.nextId) {
      setPlaying(false);
      return;
    }
    const g = generation.current;
    setBusy(true);
    try {
      // Prepared while this paragraph played (a PDF): play it. Already paid, or saved, so it does not ask again.
      const ready = await takeAhead(info.passage.nextId);
      if (generation.current !== g) return;
      if (ready) {
        setAsk(null);
        await playTrack(ready.passage, ready.track, 0, resume);
        return;
      }
      const res = await voiceFetch(`/api/books/${bookId}/audio?${new URLSearchParams({ section: info.passage.nextId, voice })}`);
      const body = (await res.json().catch(() => null)) as Info | null;
      if (!res.ok || !body) throw new Error("The next paragraph could not be found.");
      if (auto && !isLocalVoice(voice) && !body.track && mustAsk(sinceOk.current)) {
        if (generation.current !== g) return;
        // Show the next paragraph's cost and wait: Keep reading (the Play button) makes it.
        setInfo((i) => (i ? { ...i, passage: body.passage, track: null, estimate: body.estimate } : i));
        setAsk(body.estimate ?? 0);
        setPlaying(false);
        return;
      }
      setAsk(null);
      const track = body.track ?? (await trackFor(body.passage.id, voice, { text: body.passage.text }));
      // The voice was changed meanwhile: this audio is no longer wanted.
      if (generation.current !== g) return;
      await playTrack(body.passage, track, 0, resume);
    } catch (e) {
      if (generation.current !== g) return;
      setPlaying(false);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** A play() that did not start: say so, unless a newer load, a pause, or the audio's own error report took its place. */
  const playFailed = (e: unknown) => {
    if ((e as Error)?.name === "AbortError" || audio.current?.error) return;
    setPlaying(false);
    setError(
      (e as Error)?.name === "NotAllowedError" ? "Your browser stopped the audiobook from going on by itself: press Play to go on." : "Your audiobook could not be played.",
    );
  };

  /**
   * Plays the audiobook from paragraph `i`'s first word, or, reading on into
   * a new file, from the file's beginning (its chapter title), unless a long
   * stretch comes first. play() is called at once, inside the click when
   * there is one: Safari lets audio start only from a tap or click, and a
   * wait in between loses it. A file still loading gets its time as soon as
   * its length is known (before any of it is heard): WebKit on Linux stalls
   * on a time set earlier than that, far into a file (seen on CI).
   */
  /**
   * Plays the audiobook from paragraph `i`: from its start, from where playing starts its file (`fromFileStart`),
   * or from `startMs` (a skip into another file). `resume` false: load it there and stay paused.
   */
  const playAudiobookFrom = (i: number, fromFileStart = false, startMs?: number, resume = true) => {
    const el = audio.current!;
    const ab = info!.audiobook!;
    const p = ab.paragraphs[i];
    const at = (startMs ?? (fromFileStart ? fileStart(p) : p.startMs)) / 1000;
    if (book.current.file !== p.file) el.src = ab.files[p.file].url;
    const settling = el.readyState < 1 && at > 0;
    if (!settling) el.currentTime = at;
    else {
      const src = el.src;
      el.addEventListener(
        "loadedmetadata",
        () => {
          if (el.src !== src) return;
          el.currentTime = at;
          book.current.settling = false;
        },
        { once: true },
      );
    }
    // A new file resets the speed to the default one.
    el.defaultPlaybackRate = speedNow.current;
    el.playbackRate = speedNow.current;
    book.current = { index: i, file: p.file, played: true, settling };
    setBookStarted(true);
    lastWord.current = -1;
    reading(p.cfi);
    // Away from the page, the mini-player shows this paragraph at once: following only notices a change of
    // paragraph, and this one is set here (a skip may land where no word is being said).
    if (!pageRef.current) setHeard({ text: p.text, chapter: ab.chapters[p.chapterIndex] ?? "", from: -1, to: -1 });
    shown.current = i;
    onPassage(p.cfi);
    return resume ? el.play() : Promise.resolve();
  };

  const playAudiobook = () => {
    const el = audio.current!;
    const ab = info!.audiobook!;
    setError(null);
    setBookEnded(false);
    const p = ab.paragraphs[book.current.index];
    if (book.current.file === p.file && el.src && !el.ended) {
      // Paused part-way: bring its page back if the reader turned away, and go on from there.
      lastWord.current = -1;
      shown.current = book.current.index;
      onPassage(p.cfi, { resume: true });
      el.play().catch(playFailed);
      return;
    }
    playAudiobookFrom(book.current.index).catch(playFailed);
  };

  /** Asks for the next part of the audiobook's paragraphs, and adds it to the list the session has. */
  const askMore = async () => {
    const ab = info?.audiobook;
    if (!ab || ab.more === null || asking.current.now || Date.now() < asking.current.retryAt) return;
    asking.current.now = true;
    try {
      const res = await fetch(`${ab.partsUrl}?${new URLSearchParams({ from: String(ab.more) })}`);
      if (!res.ok) throw new Error(`part ${res.status}`);
      const part = (await res.json()) as ReadingPart;
      setInfo((i) =>
        i?.audiobook && i.audiobook.importId === ab.importId && i.audiobook.more === ab.more
          ? { ...i, audiobook: withPart(i.audiobook, part) }
          : i,
      );
    } catch {
      asking.current.retryAt = Date.now() + ASK_AGAIN_MS;
    } finally {
      asking.current.now = false;
    }
  };

  /** Where the audiobook is, on every frame: turn to its paragraph, light up its word, skip or change files when the plan says. */
  const followBook = () => {
    const el = audio.current;
    const ab = info?.audiobook;
    if (!el || !ab?.paragraphs.length || book.current.file < 0) return;
    // Not while a file loads, its start time is still to be set, or a seek runs: the time is not settled yet.
    if (el.readyState < 1 || book.current.settling || el.seeking) return;
    const s = followAudiobook(ab.paragraphs, book.current.index, book.current.file, el.currentTime * 1000);
    if (s.kind === "load") {
      // On into the next file; paused (a seek moved it here), it stays paused.
      playAudiobookFrom(s.index, true, undefined, !el.paused).catch(playFailed);
      return;
    }
    if (s.index !== book.current.index) {
      book.current.index = s.index;
      lastWord.current = -1;
      reading(ab.paragraphs[s.index].cfi);
      if (!pageRef.current) {
        const p = ab.paragraphs[s.index];
        setHeard({ text: p.text, chapter: ab.chapters[p.chapterIndex] ?? "", from: -1, to: -1 });
        savePlace(p.sectionId);
      }
      if (shown.current !== s.index) {
        shown.current = s.index;
        onPassage(ab.paragraphs[s.index].cfi);
      }
    }
    if (s.kind === "seek") {
      el.currentTime = s.toMs / 1000;
      return;
    }
    // This paragraph is over: open the next one's page (a new chapter loads meanwhile).
    if (s.ahead !== null && shown.current !== s.ahead) {
      shown.current = s.ahead;
      onPassage(ab.paragraphs[s.ahead].cfi);
    }
    if (ab.more !== null && s.index >= ab.paragraphs.length - ASK_MORE_AT) void askMore();
    if (!pageRef.current) howLong(el);
    if (s.word < 0 || s.word === lastWord.current) return;
    const p = ab.paragraphs[s.index];
    const [, , from, to] = p.words[s.word];
    // Away from the page: the word comes from its times and the paragraph's text; nothing waits for a page.
    if (!pageRef.current) {
      setHeard({ text: p.text, chapter: ab.chapters[p.chapterIndex] ?? "", from, to });
      savePlace(p.sectionId);
      lastWord.current = s.word;
      return;
    }
    const text = onWord(p.cfi, from, to, p.inPage?.[s.word]);
    // Not on the page yet (a chapter or PDF page still opening): try again on the next frame.
    if (text === null) {
      mark("nl:word-wait", { i: s.word });
      return;
    }
    lastWord.current = s.word;
  };

  const followTrack = () => {
    const el = audio.current;
    const t = info?.track;
    // Not the audio loaded now: a new paragraph was just loaded (its "timeupdate" back to 0 can come before
    // the next render), and this one's words would light its first word in the paragraph before.
    if (!el || !t || !info || el.getAttribute("src") !== t.audioUrl) return;
    const i = wordAt(t.words, el.currentTime * 1000);
    if (i < 0 || i === lastWord.current) return;
    const [, , from, to] = t.words[i];
    // Away from the page: the word comes from its times and the paragraph's text.
    if (!pageRef.current) {
      setHeard({ text: info.passage.text, chapter: info.passage.chapter, from, to });
      lastWord.current = i;
      return;
    }
    // In a PDF the word is found on its page by its place there (t.inPage); null until that page is shown.
    if (onWord(info.passage.cfi, from, to, t.inPage?.[i]) === null) return;
    lastWord.current = i;
  };

  const follow = () => (isBook ? followBook() : followTrack());

  // "timeupdate" fires only about every quarter second, while many words are
  // shorter than that, so while playing, follow the clock on every frame
  // (each time the screen is redrawn, about 60 times a second). A failure in
  // one frame (a chapter half-opened, say) must not stop the frames after it.
  const followRef = useRef(follow);
  followRef.current = follow;
  useEffect(() => {
    if (!playing) return;
    let frame = requestAnimationFrame(function tick() {
      try {
        followRef.current();
      } catch (e) {
        console.error(e);
      }
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const onEnded = () => {
    if (!isBook) {
      const lc = localChunksRef.current;
      if (lc && lc.sectionId === info?.passage.id && lc.voice === voice && lc.index + 1 < lc.chunks.length) {
        const nextIndex = lc.index + 1;
        const g = generation.current;
        void (async () => {
          setBusy(true);
          try {
            const track = await trackFor(lc.passage.id, voice, { text: lc.passage.text, chunkIndex: nextIndex });
            if (generation.current !== g) return;
            await playTrack(lc.passage, track, 0, true, nextIndex);
          } catch (e) {
            if (generation.current === g) {
              setPlaying(false);
              setError((e as Error).message);
            }
          } finally {
            setBusy(false);
          }
        })();
        return;
      }
      void next(true, true);
      return;
    }
    const el = audio.current;
    const ab = info?.audiobook;
    // A load of the next file may already have replaced the one that ended.
    if (!el?.ended || !ab) return;
    const i = afterEnded(ab.paragraphs, book.current.index, book.current.file);
    if (i !== null) {
      playAudiobookFrom(i, true).catch(playFailed);
      return;
    }
    setPlaying(false);
    // More of the audiobook is still to come, but its paragraphs never arrived.
    if (ab.more !== null) setError("The next part of your audiobook could not be fetched. Close Listen and open it again to go on.");
    else setBookEnded(true);
  };

  const waiting = () => {
    if (!loadingTimer.current) loadingTimer.current = setTimeout(() => setLoading(true), LOADING_AFTER_MS);
  };
  const doneWaiting = () => {
    if (loadingTimer.current) clearTimeout(loadingTimer.current);
    loadingTimer.current = null;
    setLoading(false);
  };
  useEffect(() => {
    const timer = loadingTimer;
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const onAudioError = () => {
    doneWaiting();
    if (!isBook) {
      // A made paragraph that could not be played (the network, or its file): show Play and say so, not a Pause
      // that plays nothing while the word being read stands still. Play loads it again where it stopped.
      const el = audio.current;
      if (!el?.error || !info?.track || el.getAttribute("src") !== info.track.audioUrl) return;
      setPlaying(false);
      setError(offline() ? OFFLINE : "This paragraph could not be played. Press Play to try again.");
      return;
    }
    setPlaying(false);
    // The next Play loads the file again.
    book.current.file = -1;
    book.current.settling = false;
    setError(offline() ? OFFLINE : "Your audiobook could not be played. Reload the page and try again.");
  };

  const changeVoice = (v: string) => {
    // Some browsers report one choice twice; the second must not undo the first's hand-over.
    if (v === voice) return;
    const el = audio.current;
    const ab = info?.audiobook;
    // Hand the place over: a made voice reads on from where the audiobook got to (worked
    // out from the audio's own time, which may be a frame ahead of the last follow), and back.
    let fromBook = null;
    if (isBook && ab?.paragraphs.length && book.current.played) {
      const loaded = el && book.current.file >= 0 && el.readyState >= 1;
      const index = loaded ? followAudiobook(ab.paragraphs, book.current.index, book.current.file, el.currentTime * 1000).index : book.current.index;
      fromBook = ab.paragraphs[index];
    }
    el?.pause();
    el?.removeAttribute("src");
    book.current.file = -1;
    book.current.settling = false;
    localChunksRef.current = null;
    generation.current += 1;
    doneWaiting();
    // Show "Play" at once: the audio's own pause event comes a moment later.
    setPlaying(false);
    setBookEnded(false);
    setError(null);
    setAsk(null);
    setVoice(v);
    if (v.startsWith("upload:")) {
      // The audiobook is already here: from the first of its paragraphs at or after where the made voice was.
      const k = ab && info ? ab.paragraphs.findIndex((p) => p.position >= info.passage.position) : -1;
      if (k >= 0 && !isBook) book.current.index = k;
      return;
    }
    const id = fromBook?.sectionId ?? info?.passage.id;
    if (!id) return;
    setInfo((i) => (i ? { ...i, track: !fromBook && i.track?.voice === v ? i.track : null } : i));
    // The paragraph to read in this voice, and any audio saved for it earlier (it plays for free).
    const g = generation.current;
    if (fromBook) setBusy(true);
    void voiceFetch(`/api/books/${bookId}/audio?${new URLSearchParams({ section: id, voice: v })}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((b: Info | null) => {
        if (!b || generation.current !== g) return;
        setInfo((i) => (i ? { ...i, passage: b.passage, track: b.track, estimate: b.estimate } : i));
      })
      .catch(() => {})
      .finally(() => {
        if (fromBook) setBusy(false);
      });
  };

  /** A made voice, back past the start of this paragraph: the one before, `fromEndMs` before its end (made now if needed). */
  const readBack = async (sectionId: string, fromEndMs: number, resume: boolean) => {
    const g = generation.current;
    setAsk(null);
    setBusy(true);
    try {
      const res = await voiceFetch(`/api/books/${bookId}/audio?${new URLSearchParams({ section: sectionId, voice })}`);
      const body = (await res.json().catch(() => null)) as Info | null;
      if (!res.ok || !body) throw new Error("The paragraph before could not be found.");
      const track = body.track ?? (await trackFor(body.passage.id, voice, { text: body.passage.text }));
      if (generation.current !== g) return;
      await playTrack(body.passage, track, Math.max(0, track.durationMs - fromEndMs), resume);
    } catch (e) {
      if (generation.current !== g) return;
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** Carries out an audiobook skip (lib/player/skip.ts): to a time in the file loaded, or into another file. */
  const land = (s: SkipStep) => {
    const el = audio.current;
    const ab = info?.audiobook;
    if (!el || !ab) return;
    if (s.kind === "seek") {
      el.currentTime = s.toMs / 1000;
      return;
    }
    // Into the next file or the one before (M14 step 6b, part 2b): loaded there, playing on only if it was;
    // away from the reader, the reading position follows.
    playAudiobookFrom(s.index, false, s.toMs, !el.paused).catch(playFailed);
    savePlace(ab.paragraphs[s.index].sectionId);
  };
  /** `land` as of the latest render: after the list of paragraphs grows at the front, the one that knows it. */
  const landNow = useRef(land);
  landNow.current = land;

  /** Lands a skip of `deltaMs` counted from where the audio is now, within the paragraphs loaded (nothing asked for). */
  const skipLoaded = (deltaMs: number) => {
    const el = audio.current;
    const ab = info?.audiobook;
    if (!el?.src || el.readyState < 1 || !ab || book.current.file < 0 || book.current.settling) return;
    const t = el.currentTime * 1000;
    const endMs = Number.isFinite(el.duration) ? el.duration * 1000 : t + Math.abs(deltaMs) + 1;
    land(skipAcross(ab.paragraphs, book.current.index, book.current.file, t, deltaMs, endMs));
  };
  const skipLoadedNow = useRef(skipLoaded);
  skipLoadedNow.current = skipLoaded;

  /**
   * Back past the first paragraph loaded, with more of the audiobook before it (the reading began further
   * on): asks for the part before, adds it at the front, then lands where the same skip lands with it
   * loaded, counted from where the audio was when Back was pressed; playing on only if it is playing then.
   * Not fetched within LOOK_BACK_MS (the request failed, or is given up): the same skip counted from where the
   * audio is by then, stopping where what is loaded begins (as before), so a late failure never lands further
   * back than the skip asked for.
   */
  const lookBack = async (from: { index: number; file: number; t: number; deltaMs: number; endMs: number }) => {
    const ab = info!.audiobook!;
    const g = generation.current;
    lookingBack.current = g;
    const giveUp = new AbortController();
    const limit = setTimeout(() => giveUp.abort(), LOOK_BACK_MS);
    try {
      let part: EarlierPart | null = null;
      try {
        const res = await fetch(`${ab.partsUrl}?${new URLSearchParams({ before: String(ab.earlier) })}`, { signal: giveUp.signal });
        if (!res.ok) throw new Error(`part ${res.status}`);
        part = (await res.json()) as EarlierPart;
      } catch {
        // Failed, or over the time limit: the skip is worked out again below, from where the audio is now.
      }
      // The voice was changed, or the audio failed, meanwhile: this skip is no longer wanted.
      if (generation.current !== g || book.current.file < 0) return;
      if (!part) {
        skipLoadedNow.current(from.deltaMs);
        return;
      }
      const added = part.paragraphs.length;
      const ps = [...part.paragraphs, ...ab.paragraphs];
      const asked = skipAcross(ps, from.index + added, from.file, from.t, from.deltaMs, from.endMs, part.earlier !== null);
      // A part holds far more than 15 s; should it still not reach, back stops where what is loaded begins.
      const s = asked.kind === "earlier" ? skipAcross(ps, from.index + added, from.file, from.t, from.deltaMs, from.endMs) : asked;
      if (added || part.earlier !== ab.earlier) {
        // The list grows at the front: every index into it moves on by as many, in the same step (no frame between).
        flushSync(() => setInfo((i) => (i?.audiobook ? { ...i, audiobook: withEarlier(i.audiobook, part) } : i)));
        book.current.index += added;
        if (shown.current >= 0) shown.current += added;
      }
      // Moved on into another file meanwhile: a time in the one it left no longer applies.
      if (s.kind === "seek" && book.current.file !== from.file) return;
      landNow.current(s);
    } finally {
      clearTimeout(limit);
      if (lookingBack.current === g) lookingBack.current = -1;
    }
  };

  /**
   * Back or forward 15 s (M14 step 6b). An audiobook moves within the file
   * playing, counting only what plays (lib/player/skip.ts), or into the file
   * before or after, first asking for the part before when back goes past the
   * paragraphs loaded; a made voice moves within its paragraph, or on to the
   * one before or after.
   */
  const skip = (seconds: number) => {
    const el = audio.current;
    if (!el?.src || el.readyState < 1 || (isBook && (book.current.settling || lookingBack.current === generation.current)) || !info) return;
    const t = el.currentTime * 1000;
    const endMs = Number.isFinite(el.duration) ? el.duration * 1000 : t + Math.abs(seconds) * 1000 + 1;
    lastWord.current = -1;
    if (isBook && info.audiobook) {
      const from = { index: book.current.index, file: book.current.file, t, deltaMs: seconds * 1000, endMs };
      const s = skipAcross(info.audiobook.paragraphs, from.index, from.file, t, from.deltaMs, endMs, info.audiobook.earlier !== null);
      if (s.kind === "earlier") void lookBack(from);
      else land(s);
      return;
    }
    const s = skipInClip(t, seconds * 1000, endMs, { prev: !!info.passage.prevId, next: !!info.passage.nextId });
    if (s.kind === "seek") {
      el.currentTime = s.toMs / 1000;
      return;
    }
    // Into the paragraph before or after: this clip stops first (else its own end would read on as well).
    const resume = !el.paused;
    el.pause();
    if (s.kind === "next") void next(resume);
    else void readBack(info.passage.prevId!, s.fromEndMs, resume);
  };

  const prevParagraph = () => {
    if (!info || busy) return;
    const resume = playing;
    if (isBook && info.audiobook) {
      if (book.current.index <= 0) return;
      lastWord.current = -1;
      playAudiobookFrom(book.current.index - 1, false, 0, resume).catch(playFailed);
      return;
    }
    if (!info.passage.prevId) return;
    audio.current?.pause();
    lastWord.current = -1;
    void readBack(info.passage.prevId, Number.MAX_SAFE_INTEGER, resume);
  };

  const nextParagraph = () => {
    if (!info || busy) return;
    const resume = playing;
    if (isBook && info.audiobook) {
      if (book.current.index >= info.audiobook.paragraphs.length - 1) return;
      lastWord.current = -1;
      playAudiobookFrom(book.current.index + 1, false, 0, resume).catch(playFailed);
      return;
    }
    if (!info.passage.nextId) return;
    audio.current?.pause();
    lastWord.current = -1;
    void next(resume);
  };

  const disabled = !info || busy || (isBook ? !info.audiobook!.paragraphs.length : !isLocalVoice(voice) && info.estimate === null && !info.track);
  const view: ListenView = {
    passageCfi,
    playing,
    busy,
    disabled,
    asking: !isBook && ask !== null,
    hasError: Boolean(error) || bookEnded,
    canSkip: !disabled && (isBook ? Boolean(info?.audiobook?.paragraphs.length) : Boolean(info?.track)),
    canPrev: !busy && (isBook ? book.current.index > 0 : Boolean(info?.passage.prevId)),
    canNext: !busy && (isBook ? Boolean(info?.audiobook && book.current.index < info.audiobook.paragraphs.length - 1) : Boolean(info?.passage.nextId)),
    voices: info?.voices ?? [],
    voice,
    speed,
    note: noteFor({ error, info, isBook, voice, bookEnded, loading, bookStarted, made, ask: isBook ? null : ask, justMade: !!info?.track && info.passage.id === justMade, localProgress }),
    toggle: () => (playing ? audio.current?.pause() : isBook ? playAudiobook() : void play()),
    back: () => skip(-15),
    forward: () => skip(15),
    prevParagraph,
    nextParagraph,
    changeVoice,
    setSpeed: (s) => {
      setSpeed(s);
      speedNow.current = s;
      saveSpeed(s);
      if (audio.current) {
        audio.current.defaultPlaybackRate = s;
        audio.current.playbackRate = s;
        // Away from the page, the minutes left follow the new speed (no frame runs while paused).
        if (!pageRef.current && isBook) howLong(audio.current);
      }
    },
  };

  // The mini-player (M14 step 6b): the sentence being read with its word lit, the book, where and how long.
  const firstText = isBook ? info?.audiobook?.paragraphs[0]?.text : info?.passage.text;
  const shownText = heard?.text ?? firstText ?? "";
  const lit = heard && heard.from >= 0 ? heard : null;
  const around = sentenceAt(shownText, lit ? lit.from : 0);
  const firstChapter = isBook ? (info?.audiobook?.chapters[info.audiobook.paragraphs[0]?.chapterIndex ?? -1] ?? "") : (info?.passage.chapter ?? "");
  const mini: MiniView = {
    title: info?.book.title ?? "",
    // What went wrong, or that the audiobook is loading (the reader's bar says the rest; the design has no line for it).
    status: error ?? (!isBook && ask !== null ? view.note : isBook && loading ? "Loading your audiobook…" : ""),
    sentence: shownText.slice(around.start, around.end),
    lit: lit ? [lit.from - around.start, lit.to - around.start] : null,
    chapter: shortChapter(heard ? heard.chapter : firstChapter),
    left: isBook && left !== null ? `${left} min left` : "",
    atSpeed: speed === 1 ? "" : ` at ${speedLabel(speed)}`,
    playing,
    busy,
    disabled: view.disabled,
    asking: view.asking,
    speed,
    toggle: view.toggle,
    back: () => skip(-15),
    forward: () => skip(15),
    setSpeed: view.setSpeed,
    pageHref: `/books/${bookId}/read?at=${encodeURIComponent(passageCfi || at)}`,
    // Think aloud (M14 step 6c): the reading pauses; the voice note goes to the paragraph being read, and quotes
    // the sentence shown.
    thinkAloud: () => {
      const el = audio.current;
      const wasPlaying = !!el && !el.paused;
      el?.pause();
      const ab = info?.audiobook;
      const cfi = isBook && ab?.paragraphs.length ? ab.paragraphs[Math.min(book.current.index, ab.paragraphs.length - 1)].cfi : (info?.passage.cfi ?? at);
      return { wasPlaying, cfi, quote: shownText.slice(around.start, around.end) };
    },
    saveThought: async (recording, durationMs, place) => {
      const form = new FormData();
      form.set("audio", recording, "voice-note");
      form.set("cfi", place.cfi);
      form.set("quote", JSON.stringify({ exact: place.quote }));
      form.set("durationMs", String(Math.round(durationMs)));
      const res = await voiceFetch(`/api/books/${bookId}/voice-notes`, { method: "POST", body: form });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "The voice note was not saved.");
    },
  };

  // Started on Home: Play is pressed as the session mounts, while the tap that started it is still being
  // handled (a layout effect runs inside the provider's flushSync), so Safari lets it play.
  const pressPlay = useRef(!!prepared);
  useLayoutEffect(() => {
    if (!pressPlay.current) return;
    pressPlay.current = false;
    // Only as the button could be pressed (Home checks first: lib/player/session.ts, playsHere).
    if (!view.disabled) view.toggle();
  });
  // Play for the provider's resume: only when paused, and only as the button could be pressed.
  useLayoutEffect(() => {
    if (!playRef) return;
    const go = () => {
      if (!playing && !view.disabled) view.toggle();
    };
    playRef.current = go;
    return () => {
      if (playRef.current === go) playRef.current = null;
    };
  });

  return (
    <>
      <audio
        ref={audio}
        onPlay={() => {
          setPlaying(true);
          onStarted();
        }}
        onPause={() => {
          setPlaying(false);
          doneWaiting();
        }}
        onWaiting={waiting}
        onPlaying={doneWaiting}
        onTimeUpdate={follow}
        onSeeked={follow}
        onEnded={onEnded}
        onError={onAudioError}
      />
      {page ? createPortal(page.renderBar(view), page.slot) : miniSlot ? createPortal(<MiniPlayer view={mini} />, miniSlot) : null}
    </>
  );
}
