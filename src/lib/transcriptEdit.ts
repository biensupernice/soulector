/**
 * Splitting and joining transcript lines in the reviewer.
 *
 * Pure on purpose: the editor in /admin calls these on its draft, and the
 * round-trip script that checks the invariants over real transcripts runs them
 * under plain node. Every operation asserts the invariants that keep the word
 * highlight honest — parallel word arrays, word times that survive the edit
 * unchanged, no empty lines — rather than hoping the caller does.
 */

import { wordStarts, type WordTimings } from "./transcriptWords";

/** A line of a transcript, as the reviewer edits it. Matches the server's segment. */
export type TranscriptLine = {
  start: number;
  end: number;
  text: string;
  lang?: string;
  logprob?: number;
  words?: WordTimings;
  /** A stretch the checks couldn't vouch for: no words, shown as "[unclear]". */
  unclear?: true;
};

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`transcript invariant broken: ${what}`);
}

/** Word times are centisecond floats; compare them as centiseconds. */
function sameTimes(a: number[], b: number[]): boolean {
  return (
    a.length === b.length &&
    a.every((t, i) => Math.round(t * 100) === Math.round(b[i] * 100))
  );
}

/**
 * Where each word begins in the line's text, as a character offset.
 *
 * `text` is not always the words joined with spaces: a reviewer's corrections
 * are applied to the text and not the timings, so case can differ
 * ("selection" heard, "Soulection" corrected) and a corrected name can be a
 * different number of words than whisper heard ("joe k" corrected to
 * "Joe Kay"). The walk therefore reads the text as whitespace-separated runs
 * and matches each word against the next run that contains letters — so an
 * apostrophe inside a word ("I've") rides along rather than splitting it —
 * comparing only letters and digits, case-insensitively. A correction that
 * made the run longer than what was heard still matches, and its timing
 * belongs to the run's start. When the two genuinely disagree — a correction
 * that merged or split words — it gives up and returns null, and the caller
 * falls back to an estimated split.
 */
export function wordCharOffsets(text: string, words: WordTimings): number[] | null {
  // Runs of text with where each begins.
  const runs: { at: number; bare: string }[] = [];
  const re = /\S+/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    runs.push({ at: m.index, bare: bare(m[0]) });
  }

  const offsets: number[] = [];
  let r = 0;
  for (const heard of words.w) {
    const word = bare(heard);
    // Runs stripped down to nothing are punctuation sitting between words;
    // a word owns no characters there and the previous position stands.
    while (r < runs.length && runs[r].bare === "" && word !== "") r++;
    if (r >= runs.length) return null;
    const run = runs[r].bare;
    if (word === "") {
      offsets.push(runs[r].at);
      continue;
    }
    if (run === word || run.startsWith(word) || word.startsWith(run)) {
      offsets.push(runs[r].at);
      r++;
    } else {
      return null;
    }
  }
  return offsets;
}

/** A word for comparing against text: letters and digits only, lowercased. */
function bare(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export type SplitLine = {
  first: TranscriptLine;
  second: TranscriptLine;
  /**
   * True when the second line's start is interpolated across the line rather
   * than read from a word timing — the UI says so, because a guessed
   * timestamp that looks exact is worse than one that admits to guessing.
   */
  estimated: boolean;
};

/**
 * Split a line in two at the word boundary nearest `cursor`.
 *
 * With word timings the seam lands exactly on a word's start, and every word
 * keeps the time it had. Without them — or when the text and the words
 * disagree too much to walk — the line is cut at the cursor and the new
 * line's start is interpolated by characters, with the timings dropped
 * entirely: half a line of timings would have the player light the first
 * half word by word and then stop.
 *
 * Returns null when there is nothing to split into (a one-word line, or a
 * one-character text cut at either end).
 */
export function splitLine(line: TranscriptLine, cursor: number): SplitLine | null {
  const words = line.words;
  if (words && words.w.length >= 2) {
    const starts = wordStarts(line.start, words);
    const offsets = wordCharOffsets(line.text, words);
    if (offsets && starts.length === words.w.length) {
      // The word whose start sits nearest the cursor owns the split.
      let k = 0;
      let best = Infinity;
      for (let i = 0; i < offsets.length; i++) {
        const d = Math.abs(cursor - offsets[i]);
        if (d < best) {
          best = d;
          k = i;
        }
      }
      // Neither half may be empty, so the seam is clamped between the first
      // and last word.
      k = Math.min(Math.max(k, 1), words.w.length - 1);

      const seamCs = Math.round(starts[k] * 100);
      // A word start outside its own line means the timings are broken; the
      // estimated split below is more honest than propagating that.
      if (seamCs >= Math.round(line.start * 100) && seamCs <= Math.round(line.end * 100)) {
        const boundary = offsets[k];
        const firstText = line.text.slice(0, boundary).trimEnd();
        const secondText = line.text.slice(boundary).trimStart();
        check(firstText.length > 0 && secondText.length > 0, "split halves are non-empty");

        const first: TranscriptLine = {
          ...line,
          text: firstText,
          end: seamCs / 100,
          words: { w: words.w.slice(0, k), o: words.o.slice(0, k) },
        };
        // The second half keeps the tail of the offsets, but its first word
        // now starts the line, so its offset is measured from itself: zero.
        const second: TranscriptLine = {
          ...line,
          start: seamCs / 100,
          text: secondText,
          words: { w: words.w.slice(k), o: [0, ...words.o.slice(k + 1)] },
        };

        check(
          first.words!.w.length === first.words!.o.length &&
            second.words!.w.length === second.words!.o.length,
          "split keeps word and offset arrays parallel",
        );
        check(
          sameTimes(wordStarts(first.start, first.words), starts.slice(0, k)) &&
            sameTimes(wordStarts(second.start, second.words), starts.slice(k)),
          "split preserves every word's absolute time",
        );
        return { first, second, estimated: false };
      }
    }
  }

  // Estimated split: cut the text at the cursor and spread the line's time
  // across it by characters. Both halves lose the timings, if any.
  const len = line.text.length;
  if (len < 2 || !line.text.trim()) return null;
  const cut = Math.min(Math.max(cursor, 1), len - 1);
  const firstText = line.text.slice(0, cut).trimEnd();
  const secondText = line.text.slice(cut).trimStart();
  if (!firstText || !secondText) return null;

  const seam = Math.round((line.start + (line.end - line.start) * (cut / len)) * 100) / 100;
  return {
    first: { ...line, text: firstText, end: seam, words: undefined },
    second: { ...line, start: seam, text: secondText, words: undefined },
    estimated: true,
  };
}

/**
 * Join a line onto the one before it.
 *
 * The confidence keeps the lower of the two: the joined line now contains
 * whatever whisper was unsure of, and the low-confidence filter has to still
 * find it. Words concatenate with the seam word's offset recomputed as the
 * real gap between the two lines' words; if either line has no timings, the
 * result has none.
 */
export function joinLines(prev: TranscriptLine, line: TranscriptLine): TranscriptLine {
  check(prev.text.trim().length > 0 && line.text.trim().length > 0, "joined line is non-empty");
  const text = `${prev.text.trimEnd()} ${line.text.trimStart()}`;
  const joined: TranscriptLine = {
    start: prev.start,
    end: line.end,
    text,
    lang: prev.lang ?? line.lang,
    // A line a reviewer typed has no logprob; whatever number exists is the
    // one worth keeping.
    logprob:
      prev.logprob != null && line.logprob != null
        ? Math.min(prev.logprob, line.logprob)
        : (prev.logprob ?? line.logprob),
  };

  const prevWords = prev.words;
  const lineWords = line.words;
  if (
    !prevWords ||
    !lineWords ||
    prevWords.w.length === 0 ||
    lineWords.w.length === 0
  ) {
    return joined;
  }

  const prevStarts = wordStarts(prev.start, prevWords);
  const lineStarts = wordStarts(line.start, lineWords);
  // The second line's first word used to be measured from its own line
  // start; joined, it is measured from the last word of the first line.
  const gapCs =
    Math.round(lineStarts[0] * 100) -
    Math.round(prevStarts[prevStarts.length - 1] * 100);
  joined.words = {
    w: [...prevWords.w, ...lineWords.w],
    // Everything up to the last word of the first line is unchanged; the
    // second line's first offset (measured from its own line start) is
    // replaced by the real gap across the seam.
    o: [...prevWords.o, gapCs, ...lineWords.o.slice(1)],
  };

  check(
    joined.words.w.length === joined.words.o.length,
    "join keeps word and offset arrays parallel",
  );
  check(
    sameTimes(wordStarts(joined.start, joined.words), [...prevStarts, ...lineStarts]),
    "join preserves every word's absolute time",
  );
  return joined;
}

/**
 * What a saved draft must look like, checked before it is allowed into
 * state. A mismatch here is silent downstream — the server rejects it, or
 * worse, the transcript highlights the wrong word — so it is loud here.
 */
export function assertSegmentsInvariants(segments: TranscriptLine[]): void {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    check(s.text.trim().length > 0, `line ${i} is not empty`);
    if (s.words) {
      check(
        s.words.w.length === s.words.o.length,
        `line ${i} has one offset per word`,
      );
      const starts = wordStarts(s.start, s.words);
      for (let j = 1; j < starts.length; j++) {
        check(starts[j] >= starts[j - 1], `line ${i} word times do not go backwards`);
      }
    }
    if (i > 0) {
      check(s.start >= segments[i - 1].start, `line ${i} keeps the lines sorted by start`);
    }
  }
}
