/**
 * Word timings, and how to read them back.
 *
 * Lives in lib rather than beside the transcript's database types because the
 * player needs it in the browser, and importing the server module would drag
 * the Mongo driver into the bundle with it.
 */

export type WordTimings = {
  /** One entry per word, in order. */
  w: string[];
  /** Centiseconds since the previous word's start; the first is from the line's own start. */
  o: number[];
};

/**
 * Absolute start time, in seconds, of every word in a line.
 *
 * Only starts are stored. A word's end is the next word's start for every
 * purpose we have — highlighting what has been said, and splitting a line at a
 * word — and dropping it halved what has to travel.
 */
export function wordStarts(lineStart: number, words: WordTimings | undefined): number[] {
  if (!words) return [];
  const out: number[] = [];
  let cs = Math.round(lineStart * 100);
  for (const delta of words.o) {
    cs += delta;
    out.push(cs / 100);
  }
  return out;
}

/**
 * How many words of a line have begun by `atSecs`.
 *
 * Returns 0 before the first word and the full count once the last has
 * started, so it doubles as "highlight this many" without a special case at
 * either end.
 */
export function wordsSpokenBy(starts: number[], atSecs: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= atSecs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
