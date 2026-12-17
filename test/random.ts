// A small seeded random source for property tests, so a failure names a seed
// that reproduces it. No dependency: mulberry32 is enough for test inputs.

export interface Rand {
  /** A float in [0, 1). */
  next(): number;
  /** An integer in [lo, hi], both included. */
  int(lo: number, hi: number): number;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
  shuffle<T>(items: readonly T[]): T[];
}

export function rand(seed: number): Rand {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return {
    next,
    int,
    pick: (items) => items[int(0, items.length - 1)]!,
    chance: (p) => next() < p,
    shuffle: (items) => {
      const out = [...items];
      for (let i = out.length - 1; i > 0; i--) {
        const j = int(0, i);
        [out[i], out[j]] = [out[j]!, out[i]!];
      }
      return out;
    },
  };
}

/** Run `body` once per seed; a failure reports the seed so it can be replayed. */
export function forSeeds(count: number, body: (r: Rand, seed: number) => void, first = 1): void {
  for (let seed = first; seed < first + count; seed++) {
    try {
      body(rand(seed), seed);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      throw new Error(`seed ${seed}: ${message}`, { cause: e });
    }
  }
}
