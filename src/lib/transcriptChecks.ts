/**
 * What stands behind a transcript, in the terms a reviewer decides on.
 *
 * The pipeline cross-checks every line before it is sent: against the
 * published lyrics of the songs the tracklist names, and against what two
 * other speech models heard. A line something backs is shown as words; a line
 * nothing backs is shown as "[unclear]". That rule is the whole case for
 * publishing, so the review screen leads with it, and these are the numbers it
 * is made of.
 *
 * Two kinds of fact travel with a submitted transcript:
 *
 * - on each shown segment, `backed`: what vouched for it ("lyrics" or
 *   "model"). Where in the episode each kind falls is computed from these, so
 *   it stays true after a reviewer edits lines;
 * - in the request's evidence, `checks`: how many lines of each kind there
 *   were before unclear runs were merged, and what listening to a sample of
 *   each kind found, across every episode, when it was sent.
 */

/** "ear": a person listened to the line and agreed with it. */
export type Backing = "lyrics" | "model" | "ear";

export type CheckKind =
  | "lyrics"
  | "placed"
  | "agree"
  | "close"
  | "mixed"
  | "differ"
  | "alone";

export type EarTally = { right: number; wrong: number; unsure: number };

export type TranscriptChecks = {
  /** Lines of each kind, plus those too short to judge ("yeah", "uh"). */
  lines: Partial<Record<CheckKind | "short", number>>;
  /** What sampling by ear found for each kind, across every episode. */
  byEar: Partial<Record<CheckKind, EarTally>>;
  /**
   * The episode in slices, one letter each (see Moment): what mostly backs
   * that stretch. Written on submit, so the queue can draw every episode
   * without loading every line.
   */
  timeline?: string;
};

/** Kinds shown as words, and kinds shown as "[unclear]". */
export const SHOWN_KINDS: CheckKind[] = ["lyrics", "placed", "agree", "close"];
export const UNCLEAR_KINDS: CheckKind[] = ["mixed", "differ", "alone"];

export const KIND_LABELS: Record<CheckKind, string> = {
  lyrics: "Matches the published lyrics",
  placed: "Placed from the lyrics by timing",
  agree: "A second model heard the same",
  close: "A second model heard nearly the same",
  mixed: "The models split",
  differ: "Other models heard something else",
  alone: "Only the transcriber heard it",
};

/**
 * What one moment of an episode is: lyrics (L), a second model (M), unclear
 * (U), a line too short to judge (S), or nobody speaking or singing at all (N)
 * — beats, blends, the gaps between lines.
 */
export type Moment = "L" | "M" | "U" | "S" | "N";
export const MOMENTS: Moment[] = ["L", "M", "U", "S", "N"];

export const MOMENT_LABELS: Record<Moment, string> = {
  L: "Lyrics match",
  M: "Second model",
  U: "Unclear",
  S: "Too short",
  N: "No voice",
};

type Seg = { start: number; end: number; unclear?: true; backed?: Backing };

export function momentOf(s: Seg): Moment {
  if (s.unclear) return "U";
  if (s.backed === "lyrics") return "L";
  // Lines a person heard and agreed with are a handful in thousands; they sit
  // with the second model's as "checked another way" rather than get a colour.
  if (s.backed === "model" || s.backed === "ear") return "M";
  return "S";
}

/** How much of [from, to) each kind of moment covers, as shares of it. */
export function momentShares(segments: Seg[], from: number, to: number) {
  const out: Record<Moment, number> = { L: 0, M: 0, U: 0, S: 0, N: 0 };
  const length = to - from;
  if (length <= 0) return out;
  for (const s of segments) {
    if (s.end <= from) continue;
    if (s.start >= to) break;
    out[momentOf(s)] += Math.min(to, s.end) - Math.max(from, s.start);
  }
  const voiced = out.L + out.M + out.U + out.S;
  out.N = Math.max(0, length - voiced);
  for (const m of MOMENTS) out[m] /= length;
  return out;
}

/** The episode in `slots` slices, each the moment that covers most of it. */
export function timeline(segments: Seg[], durationS: number, slots: number) {
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  let out = "";
  for (let i = 0; i < slots; i++) {
    const shares = momentShares(sorted, (i * durationS) / slots, ((i + 1) * durationS) / slots);
    out += MOMENTS.reduce((best, m) => (shares[m] > shares[best] ? m : best), "N" as Moment);
  }
  return out;
}

/** A coarser timeline from a finer one: each slot the most common letter. */
export function resample(line: string, slots: number) {
  if (line.length <= slots) return line;
  let out = "";
  for (let i = 0; i < slots; i++) {
    const part = line.slice(
      Math.floor((i * line.length) / slots),
      Math.floor(((i + 1) * line.length) / slots),
    );
    const counts = new Map<string, number>();
    for (const c of part) counts.set(c, (counts.get(c) ?? 0) + 1);
    out += [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  return out;
}

/**
 * The upper end of the 95% Wilson interval for a rate: with `wrong` of `n`
 * heard wrong, the true rate is very likely below this. Wilson rather than
 * the textbook interval because the samples are small and the counts sit at
 * zero, where the textbook one claims a certainty of exactly 0%.
 */
export function wilsonUpper(wrong: number, n: number, z = 1.96) {
  if (n === 0) return 1;
  const p = wrong / n;
  const z2 = z * z;
  const centre = p + z2 / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return Math.min(1, (centre + spread) / (1 + z2 / n));
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** The three numbers a reviewer decides on, and what they are made of. */
export function summariseChecks(checks: Pick<TranscriptChecks, "lines" | "byEar">) {
  const count = (k: CheckKind | "short") => checks.lines[k] ?? 0;
  const shown = sum(SHOWN_KINDS.map(count));
  const unclear = sum(UNCLEAR_KINDS.map(count));
  const judged = shown + unclear;
  const ear = SHOWN_KINDS.map((k) => checks.byEar[k] ?? { right: 0, wrong: 0, unsure: 0 });
  const heard = sum(ear.map((t) => t.right + t.wrong));
  const wrong = sum(ear.map((t) => t.wrong));
  return {
    judged,
    shown,
    unclear,
    short: count("short"),
    shownShare: judged ? shown / judged : 0,
    unclearShare: judged ? unclear / judged : 0,
    heard,
    wrong,
    unsure: sum(ear.map((t) => t.unsure)),
    /** Likely wrong among the lines shown as words, at most. */
    wrongUpTo: wilsonUpper(wrong, heard),
  };
}

/** Add one episode's checks to a running total (sampling is shared, so kept). */
export function addChecks(
  total: Pick<TranscriptChecks, "lines" | "byEar">,
  next: Pick<TranscriptChecks, "lines" | "byEar">,
) {
  const lines = { ...total.lines };
  for (const [k, n] of Object.entries(next.lines) as [CheckKind | "short", number][]) {
    lines[k] = (lines[k] ?? 0) + n;
  }
  return { lines, byEar: Object.keys(next.byEar).length ? next.byEar : total.byEar };
}
