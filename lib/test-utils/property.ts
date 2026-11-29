/**
 * Minimal, zero-dependency deterministic property-based testing harness.
 * Uses mulberry32 PRNG so every failure is 100% reproducible from its seed.
 */
export type Rng = {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number;
  /** Random boolean with probability p (default 0.5). */
  bool(p?: number): boolean;
  /** Pick a random element from a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Random string of length in [minLen, maxLen] from alphabet. */
  str(minLen: number, maxLen: number, alphabet?: string): string;
};

const DEFAULT_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-./:#'’éñ";

export function makeRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const bool = (p = 0.5) => next() < p;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)];
  const str = (minLen: number, maxLen: number, alphabet = DEFAULT_ALPHABET) => {
    const len = int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i++) out += alphabet[int(0, alphabet.length - 1)];
    return out;
  };
  return { next, int, bool, pick, str };
}

/**
 * Runs `trials` randomized inputs generated from `seed` and asserts `predicate` holds for all of them.
 * On failure, throws an error showing the exact seed, trial index, and failing input.
 */
export function forAll<T>(
  name: string,
  opts: { seed: number; trials: number },
  gen: (rng: Rng) => T,
  predicate: (value: T) => void,
): void {
  const rng = makeRng(opts.seed);
  for (let i = 0; i < opts.trials; i++) {
    const input = gen(rng);
    try {
      predicate(input);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Property "${name}" failed on trial ${i}/${opts.trials} (seed=${opts.seed})\nInput: ${JSON.stringify(input)}\nError: ${msg}`);
    }
  }
}
