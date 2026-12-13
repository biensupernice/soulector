import { Db, ObjectId, WithId } from "mongodb";
import type { Backing } from "@/lib/transcriptChecks";
import { HIDDEN_COLLECTIVES } from "@/lib/collectives";
import type { WordTimings } from "@/lib/transcriptWords";

/**
 * Machine-made transcripts of episodes, once a human has passed them.
 *
 * The audio goes through demucs (vocals only) and then whisper, which happens
 * offline on another machine — nothing here transcribes anything. What lands
 * in this collection is the reviewed result: a transcript is written by the
 * publish path below and by nothing else, so anything the app reads has been
 * looked at by someone.
 *
 * One document per episode, keyed by the episode's own _id. A transcript is
 * meaningless without its episode, and there is only ever one current version,
 * so a separate id would buy nothing but a join.
 */

export type TranscriptSegment = {
  /** Seconds from the start of the episode. */
  start: number;
  end: number;
  text: string;
  /** Detected per segment, not per episode — these shows are multilingual. */
  lang?: string;
  /**
   * The segment's average token log-probability from whisper — how unsure the
   * model was of what it heard. Absent on transcripts made before the number
   * was carried through, and on lines a reviewer typed by hand.
   */
  logprob?: number;
  /**
   * Word timings, as two parallel arrays: the words, and each word's start as
   * a delta in centiseconds from the previous one.
   *
   * Whisper gives every word a start and an end, which is roughly four times
   * the size of the line text once it reaches the wire. Two things make it
   * affordable. Ends are dropped — the current word is simply the last one to
   * have started, and a line split takes the new word's start — so half the
   * numbers were never needed. And starts are deltas at centisecond
   * resolution, which turns a column of six-figure floats into mostly two-digit
   * integers. Together that is 66 KB gzipped for a two-hour episode against
   * 118 KB stored plainly, on top of 30 KB for the lines alone.
   *
   * Absent on transcripts published before word timings were carried through,
   * and on lines a reviewer typed by hand, so every reader must cope without.
   */
  words?: WordTimings;
  /**
   * A stretch the checks could not vouch for: the transcriber and the other
   * listeners disagreed, or only one of them heard anything. Its words are
   * left out rather than shown, because a wrong line looks exactly like a
   * right one to someone reading along — so a reader sees that something is
   * said here, and can tap to hear it, without being told something false.
   * Consecutive unclear lines arrive as one segment covering them all, with
   * empty text.
   */
  unclear?: true;
  /**
   * What vouched for a shown line: the published lyrics, or a second model
   * that heard the same words. Carried while a transcript is under review,
   * where it is the case for publishing it; left out of what is published.
   */
  backed?: Backing;
};

export type DBEpisodeTranscript = {
  _id: ObjectId;
  /**
   * Every segment's text run together. Segments are what you read; this is
   * what the text index searches, because Mongo cannot index inside an array
   * of subdocuments as one continuous stretch of prose — and a phrase that
   * straddles two segments is exactly the phrase someone half-remembers.
   */
  text: string;
  segments: TranscriptSegment[];
  durationS: number;
  /** Denormalised so search can answer without touching the episodes. */
  episodeName: string;
  collectiveSlug: string;
  /** Which languages actually appear, most-used first. */
  langs: string[];
  model: string;
  pipeline: string;
  publishedAt: Date;
  /** Bumped on every republish, so a client can tell a change from a re-read. */
  revision: number;
};

export const TRANSCRIPTS_COLLECTION = "episodeTranscripts";

export function transcriptsCollection(db: Db) {
  return db.collection<DBEpisodeTranscript>(TRANSCRIPTS_COLLECTION);
}

export type TranscriptProjection = ReturnType<typeof transcriptProjection>;
export function transcriptProjection(t: WithId<DBEpisodeTranscript>) {
  return {
    episodeId: t._id.toString(),
    episodeName: t.episodeName,
    durationS: t.durationS,
    langs: t.langs,
    revision: t.revision,
    publishedAt: t.publishedAt.toISOString(),
    segments: t.segments,
  } as const;
}

/**
 * The text index the search below needs. Creating an index that already exists
 * is a no-op in Mongo, so this is safe to call on every search rather than
 * asking someone to remember a migration.
 */
let indexEnsured: Promise<unknown> | null = null;
export function ensureTranscriptIndexes(db: Db) {
  indexEnsured ??= transcriptsCollection(db)
    .createIndex({ text: "text" }, { name: "transcript_text", default_language: "english" })
    .catch((err) => {
      // A failed index must not become a permanently poisoned promise, or the
      // first bad deploy would disable search until the process restarts.
      indexEnsured = null;
      throw err;
    });
  return indexEnsured;
}

export type TranscriptHit = {
  episodeId: string;
  episodeName: string;
  collectiveSlug: string;
  /** Seconds into the episode — enough to start playing at the line. */
  at: number;
  text: string;
  lang?: string;
};

const HITS_PER_EPISODE = 3;

/**
 * Search every published transcript for a phrase.
 *
 * Two steps, for two different jobs. Mongo's text index finds *which* episodes
 * say it — fast, and across the whole catalogue. Then the segments of only
 * those episodes are scanned to find *where*, because a timestamp is the point:
 * a hit you cannot jump to is a hit you cannot use.
 */
export async function searchTranscripts(
  db: Db,
  query: string,
  { episodeLimit = 20 }: { episodeLimit?: number } = {},
): Promise<TranscriptHit[]> {
  const q = query.trim();
  if (q.length < 3) return [];

  await ensureTranscriptIndexes(db);

  // Quoted, so this is a phrase and not a bag of words. Someone searching
  // "before I let go" wants that line, not every episode containing "let".
  const phrase = `"${q.replace(/"/g, " ")}"`;

  const docs = await transcriptsCollection(db)
    .find(
      {
        $text: { $search: phrase },
        collectiveSlug: { $nin: HIDDEN_COLLECTIVES as readonly string[] },
      },
      {
        projection: { segments: 1, episodeName: 1, collectiveSlug: 1, score: { $meta: "textScore" } },
        sort: { score: { $meta: "textScore" } },
        limit: episodeLimit,
      },
    )
    .toArray();

  const needle = q.toLowerCase();
  const hits: TranscriptHit[] = [];

  for (const doc of docs) {
    let found = 0;
    for (const seg of doc.segments) {
      if (!seg.text.toLowerCase().includes(needle)) continue;
      hits.push({
        episodeId: doc._id.toString(),
        episodeName: doc.episodeName,
        collectiveSlug: doc.collectiveSlug,
        at: seg.start,
        text: seg.text,
        lang: seg.lang,
      });
      if (++found >= HITS_PER_EPISODE) break;
    }
    // The phrase matched the running text but no single segment holds it: it
    // straddles a segment boundary. Point at the first segment that carries
    // any of it rather than dropping the episode from the results.
    if (found === 0) {
      const firstWord = needle.split(/\s+/)[0];
      const seg = doc.segments.find((s) => s.text.toLowerCase().includes(firstWord));
      if (seg) {
        hits.push({
          episodeId: doc._id.toString(),
          episodeName: doc.episodeName,
          collectiveSlug: doc.collectiveSlug,
          at: seg.start,
          text: seg.text,
          lang: seg.lang,
        });
      }
    }
  }

  return hits;
}

export type PublishTranscriptInput = {
  episodeId: string;
  segments: TranscriptSegment[];
  durationS: number;
  model: string;
  pipeline: string;
};

/**
 * Write a reviewed transcript, replacing whatever was there.
 *
 * The episode is read rather than trusted from the caller: the name and the
 * collective are denormalised into the transcript, and denormalised data that
 * came from the client is data that can disagree with its source.
 */
export async function publishTranscript(db: Db, input: PublishTranscriptInput) {
  const episodeId = new ObjectId(input.episodeId);
  const episode = await db
    .collection<{ name: string; collective_slug: string; duration: number; tracks?: unknown[] }>("tracksOld")
    .findOne(
      { _id: episodeId },
      { projection: { name: 1, collective_slug: 1, duration: 1, tracks: { $slice: 1 } } },
    );

  if (!episode) throw new Error(`no episode ${input.episodeId}`);
  // Sung lines are only checked against the lyrics of the songs the tracklist
  // names. Without one, every sung line is judged like talk and most of the
  // music turns into holes, so a transcript waits until its tracklist exists.
  if (!episode.tracks?.length) {
    throw new Error(`${episode.name} has no tracklist yet, so its transcript can't be published`);
  }

  const segments = input.segments
    .filter((s) => s.unclear || s.text.trim().length > 0)
    .sort((a, b) => a.start - b.start)
    .map(({ backed: _backed, ...s }) => s);

  const langCounts = new Map<string, number>();
  for (const s of segments) if (s.lang) langCounts.set(s.lang, (langCounts.get(s.lang) ?? 0) + 1);
  const langs = [...langCounts.entries()].sort((a, b) => b[1] - a[1]).map(([l]) => l);

  const existing = await transcriptsCollection(db).findOne(
    { _id: episodeId },
    { projection: { revision: 1 } },
  );

  const doc: DBEpisodeTranscript = {
    _id: episodeId,
    // Unclear stretches carry no words, so search can never land on one.
    text: segments.filter((s) => !s.unclear).map((s) => s.text.trim()).join(" "),
    segments,
    durationS: input.durationS || episode.duration,
    episodeName: episode.name,
    collectiveSlug: episode.collective_slug,
    langs,
    model: input.model,
    pipeline: input.pipeline,
    publishedAt: new Date(),
    revision: (existing?.revision ?? 0) + 1,
  };

  await transcriptsCollection(db).replaceOne({ _id: episodeId }, doc, { upsert: true });
  await ensureTranscriptIndexes(db).catch(() => {});

  return {
    episodeId: input.episodeId,
    episodeName: episode.name,
    segments: segments.length,
    revision: doc.revision,
  };
}
