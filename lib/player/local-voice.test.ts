import { describe, expect, it } from "vitest";
import { estimateWordTimings, isLocalVoice, LOCAL_VOICES, localVoiceKey, splitLocalChunks } from "./local-voice";

describe("local-voice helpers", () => {
  it("recognizes local: voices and extracts the Kokoro voice key", () => {
    expect(isLocalVoice("local:af_heart")).toBe(true);
    expect(isLocalVoice("upload:123")).toBe(false);
    expect(isLocalVoice("JBFqnCBsd6RMkjVDRZzb")).toBe(false);
    expect(localVoiceKey("local:af_heart")).toBe("af_heart");
    expect(localVoiceKey("local:bm_george")).toBe("bm_george");
    expect(LOCAL_VOICES.length).toBeGreaterThanOrEqual(3);
  });

  it("estimates monotonic word timings spanning the full audio duration", () => {
    const text = "Hello world. This is a test!";
    const timings = estimateWordTimings(text, 3000);
    expect(timings).toHaveLength(6);
    expect(timings[0][0]).toBe(0);
    expect(timings.at(-1)![1]).toBe(3000);
    for (let i = 0; i < timings.length; i++) {
      const [start, end, from, to] = timings[i];
      expect(end).toBeGreaterThan(start);
      expect(text.slice(from, to)).toBe(text.split(" ")[i]);
      if (i > 0) expect(start).toBeGreaterThanOrEqual(timings[i - 1][0]);
    }
  });

  it("shifts estimated word timings by charOffset for sentence-chunked playback", () => {
    const full = "Figure 3. Mechanisms of SINE regulation in mammals.";
    const chunk = "Mechanisms of SINE regulation in mammals.";
    const offset = full.indexOf(chunk);
    const timings = estimateWordTimings(chunk, 2000, offset);
    expect(timings.length).toBe(6);
    for (const [, , from, to] of timings) {
      expect(full.slice(from, to)).toBe(chunk.slice(from - offset, to - offset));
    }
  });

  it("splits long paragraphs into natural sentence chunks with exact offsets while keeping short ones intact", () => {
    const short = "One short sentence.";
    expect(splitLocalChunks(short)).toEqual([{ text: short, start: 0, end: short.length }]);
    expect(splitLocalChunks("   ")).toEqual([]);

    const long =
      "Figure 3. Mechanisms of SINE regulation and downstream cellular functions are complex and tightly controlled. " +
      "Inducible SINE transcription under various stimulatory settings is mediated by binding of activating and repressing factors. " +
      "Other factors can interact with SINE sequence and interfere with activating factors to stabilize poly-adenylation. " +
      "Finally, SINE RNA activates cellular double-stranded RNA sensors and downstream inflammatory signalling pathways.";
    const chunks = splitLocalChunks(long, 200);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) {
      expect(long.slice(c.start, c.end)).toBe(c.text);
      expect(c.text.length).toBeGreaterThan(40);
    }
    expect(chunks[0].start).toBe(0);
    expect(chunks.at(-1)!.end).toBe(long.length);
  });

  it("returns empty timings for blank text or zero duration", () => {
    expect(estimateWordTimings("   ", 2000)).toEqual([]);
    expect(estimateWordTimings("Hello", 0)).toEqual([]);
  });
});
