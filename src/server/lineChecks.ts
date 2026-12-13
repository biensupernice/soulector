import { Db, ObjectId } from "mongodb";
import { editRequestsCollection, segmentKey } from "@/server/editRequests";
import type { TranscriptSegment } from "@/server/transcripts";
import { LOW_CONFIDENCE_LOGPROB } from "@/lib/transcriptConfidence";
import { staleDraftSummary } from "@/server/transcriptDrafts";

/**
 * A person listening to a line and saying whether the machine got it right.
 *
 * This is how a transcript's confidence gets earned rather than assumed.
 * Whisper scores every line, but a score is only useful once we know what it
 * predicts: how often a line it was sure of is wrong anyway, and how often a
 * line it doubted was fine. Those two numbers decide where the gate that
 * publishes transcripts on its own should sit, and the only way to get them is
 * to ask someone who can hear the difference.
 *
 * So a check is a small, blind sample. The reviewer is not told which lines
 * whisper doubted — knowing would colour what they hear — and the sample is
 * spread across the whole range of scores, not drawn from the worst tenth,
 * because a gate needs to know about the confident end too.
 *
 * Each verdict keeps a copy of the line as it was heard (its text and score):
 * the proposal can be edited afterwards, and a verdict on words that have
 * since changed would quietly become a verdict on different words.
 */

export type LineVerdict = "right" | "wrong" | "unsure";

export type DBLineCheck = {
  _id: ObjectId;
  requestId: ObjectId;
  episodeId: ObjectId;
  key: string;
  start: number;
  end: number;
  text: string;
  logprob: number | null;
  words: number;
  verdict: LineVerdict;
  /** What was actually said, when the reviewer typed it. */
  fix?: string;
  /** On a spot check of a song block: the song whose published lyrics the line is. */
  song?: string;
  /** ...and whether whisper never heard it, the song's timings having placed it. */
  filled?: boolean;
  /** On a sample of one kind of line (see lineSamples.ts): the kind it was. */
  sampleKind?: string;
  /** Which model and pipeline made the line — the thing being judged. */
  model: string;
  pipeline: string;
  checkedAt: Date;
};

const COLLECTION = "transcriptLineChecks";

export function lineChecksCollection(db: Db) {
  return db.collection<DBLineCheck>(COLLECTION);
}

/** How many lines a first check asks about: about five minutes of listening. */
export const CHECK_SIZE = 30;

/** Lines shorter than this are "yeah", "uh" and "thank you": nothing to judge. */
const MIN_WORDS = 3;

type KeyedSegment = TranscriptSegment & { key: string };

function keyedSegments(segments: TranscriptSegment[]): KeyedSegment[] {
  const seen = new Map<number, number>();
  return segments.map((s) => {
    const n = seen.get(s.start) ?? 0;
    seen.set(s.start, n + 1);
    return { ...s, key: segmentKey(s.start, n) };
  });
}

function wordCount(text: string) {
  return text.split(/\s+/).filter(Boolean).length;
}

/**
 * Which lines to ask about.
 *
 * Half from the lines whisper doubted and half from the ones it was sure of,
 * each half spread evenly through its own range of scores. An even spread over
 * all lines would mirror the transcript — nine in ten lines are "sure" — and
 * leave three doubted lines to compare against, which says nothing.
 *
 * Deterministic, so the same request always yields the same set and a check
 * survives a reload; lines already judged always stay in, so asking for more
 * extends the set instead of reshuffling it. Returned in the order they were
 * said, because a check is listened to, and jumping about in time is
 * disorienting.
 */
export function pickCheckLines(
  segments: TranscriptSegment[],
  size: number,
  alreadyChecked: Set<string>,
): KeyedSegment[] {
  const candidates = keyedSegments(segments).filter(
    (s) => s.logprob != null && wordCount(s.text) >= MIN_WORDS,
  );
  const ranked = [...candidates].sort((a, b) => a.logprob! - b.logprob!);
  const doubted = ranked.filter((s) => s.logprob! < LOW_CONFIDENCE_LOGPROB);
  const sure = ranked.filter((s) => s.logprob! >= LOW_CONFIDENCE_LOGPROB);

  const picked = new Map<string, KeyedSegment>();
  for (const s of ranked) if (alreadyChecked.has(s.key)) picked.set(s.key, s);

  const want = Math.min(Math.max(size, picked.size), ranked.length);
  const already = (pool: KeyedSegment[]) => pool.filter((s) => picked.has(s.key)).length;
  // Aim for half and half, but never ask fewer of a kind than were already
  // answered, and never more of a kind than there are.
  let doubtedTarget = Math.min(doubted.length, Math.ceil(want / 2));
  const sureTarget = Math.min(sure.length, Math.max(want - doubtedTarget, already(sure)));
  doubtedTarget = Math.min(doubted.length, Math.max(want - sureTarget, already(doubted)));
  const targets: [KeyedSegment[], number][] = [
    [doubted, doubtedTarget],
    [sure, sureTarget],
  ];
  for (const [pool, target] of targets) {
    const inPool = () => pool.filter((s) => picked.has(s.key)).length;
    // Widen the stride until enough new lines fall out; with lines already
    // checked, some quantile points land on them and are not new.
    for (let n = target; inPool() < target && n <= pool.length * 2; n++) {
      for (let i = 0; i < n && inPool() < target; i++) {
        const s = pool[Math.round(((i + 0.5) / n) * (pool.length - 1))];
        if (!picked.has(s.key)) picked.set(s.key, s);
      }
    }
  }
  return [...picked.values()].sort((a, b) => a.start - b.start);
}

async function openRequest(db: Db, requestId: string) {
  if (!ObjectId.isValid(requestId)) throw new Error("No such change");
  const request = await editRequestsCollection(db).findOne({
    _id: new ObjectId(requestId),
  });
  if (!request || request.proposal.kind !== "transcript") {
    throw new Error("No such transcript change");
  }
  return request;
}

/** The lines to check for one change, each with its neighbours, and the verdicts so far. */
export async function getCheckSet(db: Db, requestId: string, size = CHECK_SIZE) {
  const request = await openRequest(db, requestId);
  const checks = await lineChecksCollection(db)
    .find({ requestId: request._id })
    .toArray();
  const checked = new Set(checks.map((c) => c.key));

  const all = keyedSegments(request.proposal.segments);
  const index = new Map(all.map((s, i) => [s.key, i]));
  const lines = pickCheckLines(request.proposal.segments, size, checked).map((s) => {
    const i = index.get(s.key)!;
    return {
      key: s.key,
      start: s.start,
      end: s.end,
      text: s.text,
      words: s.words,
      // Context, so a line that starts mid-sentence can still be judged.
      before: i > 0 ? all[i - 1].text : null,
      after: i < all.length - 1 ? all[i + 1].text : null,
    };
  });

  return {
    requestId,
    episodeId: request.episodeId.toString(),
    episodeName: request.episodeName,
    lines,
    // Scores only come back with verdicts, for the summary; the lines being
    // asked about carry none, so the screen cannot show them by accident.
    checks: checks.map((c) => ({
      key: c.key,
      verdict: c.verdict,
      fix: c.fix ?? null,
      logprob: c.logprob,
      text: c.text,
      start: c.start,
      end: c.end,
    })),
    possible: all.filter((s) => s.logprob != null && wordCount(s.text) >= MIN_WORDS).length,
  };
}

export async function saveLineCheck(
  db: Db,
  requestId: string,
  input: { key: string; verdict: LineVerdict; fix?: string | null },
) {
  const request = await openRequest(db, requestId);
  const line = keyedSegments(request.proposal.segments).find((s) => s.key === input.key);
  if (!line) throw new Error("That line is no longer in the transcript");

  const fix = input.fix?.trim() || undefined;
  await lineChecksCollection(db).updateOne(
    { requestId: request._id, key: input.key },
    {
      $set: {
        episodeId: request.episodeId,
        start: line.start,
        end: line.end,
        text: line.text,
        logprob: line.logprob ?? null,
        words: wordCount(line.text),
        verdict: input.verdict,
        model: request.proposal.model,
        pipeline: request.proposal.pipeline,
        checkedAt: new Date(),
        ...(fix ? { fix } : {}),
      },
      // Changing a "wrong" to "right" takes its typed correction with it.
      ...(fix ? {} : { $unset: { fix: "" as const } }),
    },
    { upsert: true },
  );
  // A new verdict is new evidence for the episode's draft.
  await staleDraftSummary(db, request.episodeId);
  return { ok: true };
}
