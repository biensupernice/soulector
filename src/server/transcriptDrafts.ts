import { Db, ObjectId } from "mongodb";
import type { TranscriptSegment } from "@/server/transcripts";
import { lineChecksCollection, type LineVerdict } from "@/server/lineChecks";

/**
 * Transcripts in progress: every episode's machine transcript, kept where
 * checks can add evidence to it line by line, long before it is published.
 *
 * Publishing a transcript is a decision about trust, and trust has to be
 * earned line by line: whisper's own score, a person listening, the published
 * lyrics of the song playing, a second model agreeing. Each of those is a
 * check, and each check only ever adds evidence to lines. A draft's scorecard
 * is what the evidence adds up to — how much of it something vouches for, how
 * much nothing does yet, and where something says it is wrong. Whether a
 * transcript may go out is a line drawn on that scorecard later, once the
 * checks have earned it.
 *
 * Drafts are written by the pipeline machine (its bin/drafts.mjs), which keeps
 * the wording before the vocabulary pass on any line it changed.
 */

export type DraftSegment = TranscriptSegment & {
  key: string;
  /** The words as whisper wrote them, when the vocabulary pass changed them. */
  original?: string;
  /** Set on a line that comes from a song block rather than from whisper. */
  song?: string;
  /** A song line whisper never heard, placed by the song's synced timings. */
  filled?: boolean;
};

/**
 * A stretch of the transcript where a record with published lyrics was
 * playing, written as the song's own lines (see the pipeline's lyrics check).
 * It stands in for the whisper lines it lists, and only while those still
 * read as they did — so the draft underneath is never lost or overwritten.
 */
export type DBSongBlock = {
  _id: ObjectId;
  episodeId: ObjectId;
  start: number;
  end: number;
  source: {
    artist: string;
    title: string;
    lrclibId: number | null;
    tracklist: { artist: string; name: string };
  };
  synced: boolean;
  replaces: { key: string; text: string }[];
  lines: (TranscriptSegment & { key: string; filled?: boolean })[];
};

export type DraftSummary = {
  version: number;
  lines: number;
  confirmed: number;
  likely: number;
  fixable: number;
  unconfirmed: number;
  disputed: number;
  heard: number;
  /** Counted lines of each kind (see lineKind): what sampling by ear measures. */
  kinds: Partial<Record<LineKind, number>>;
};

export type DBTranscriptDraft = {
  _id: ObjectId;
  episodeName: string;
  durationS: number;
  model: string;
  pipeline: string;
  segments: DraftSegment[];
  vocabularyFixes: number;
  importedAt: Date;
  summary?: DraftSummary;
};

export function draftsCollection(db: Db) {
  return db.collection<DBTranscriptDraft>("transcriptDrafts");
}

/**
 * Bump when the rules below change, so every stored scorecard is worked out
 * again rather than left saying what the old rules said.
 */
const SUMMARY_VERSION = 5;

/**
 * Where whisper's own score starts to mean something.
 *
 * From the first 96 lines checked by ear (2026-12-05): no line scoring above
 * this was wrong except two mishearings of the show's name, which the
 * vocabulary pass now fixes. Weak evidence — a score is the model grading its
 * own work — so it makes a line "likely", never "confirmed".
 */
const SURE_LOGPROB = -0.3;

/** What one check says about one line. */
export type Evidence = {
  check: "whisper" | "ear" | "vocabulary" | "lyrics" | "agreement";
  says: "right" | "wrong" | "changed";
  /** Strong evidence settles a line; weak evidence only leans. */
  strength: "strong" | "weak";
  note: string;
  /** What the line should probably say, when a check knows. */
  suggestion?: string;
};

export type LineStatus = "confirmed" | "likely" | "fixable" | "unconfirmed" | "disputed";

/**
 * Strong wrong beats everything; then strong right. Below that, a weak "wrong"
 * that comes with a fix (lyrics that nearly match) outranks whisper merely
 * being sure: the lyric is specific, the score is the model grading itself.
 */
export function lineStatus(evidence: Evidence[]): LineStatus {
  if (evidence.some((e) => e.says === "wrong" && e.strength === "strong")) return "disputed";
  if (evidence.some((e) => e.says === "right" && e.strength === "strong")) return "confirmed";
  if (evidence.some((e) => e.says === "wrong" && e.suggestion)) return "fixable";
  // A weak doubt cancels a weak lean: where a second model heard something
  // else, whisper being sure of itself no longer makes the line likely (of
  // the lines checked by ear, 29% of those were wrong, against ~0% otherwise).
  if (evidence.some((e) => e.says === "wrong")) return "unconfirmed";
  if (evidence.some((e) => e.says === "right")) return "likely";
  return "unconfirmed";
}

/**
 * What kind of evidence a line rests on, for sampling: a few lines of each
 * kind, heard by ear, say how often lines of that kind are wrong, and that
 * rate stands for every line of the kind. Lines already heard are settled and
 * have no kind.
 */
export type LineKind = "lyrics" | "placed" | "agree" | "close" | "mixed" | "differ" | "alone";
export const LINE_KINDS: LineKind[] = ["lyrics", "placed", "agree", "close", "mixed", "differ", "alone"];

export function lineKind(s: DraftSegment, evidence: Evidence[]): LineKind | null {
  if (evidence.some((e) => e.check === "ear")) return null;
  if (s.song) return s.filled ? "placed" : "lyrics";
  const listeners = evidence.filter((e) => e.check === "agreement");
  if (listeners.some((e) => e.says === "right" && e.strength === "strong")) return "agree";
  const right = listeners.some((e) => e.says === "right");
  const wrong = listeners.some((e) => e.says === "wrong");
  if (right && wrong) return "mixed";
  if (right) return "close";
  if (wrong) return "differ";
  return "alone";
}

function wordCount(text: string) {
  return text.split(/\s+/).filter(Boolean).length;
}

// ---------------------------------------------------------------------------
// the checks — each reads a draft and says something about some of its lines
// ---------------------------------------------------------------------------

function whisperCheck(segments: DraftSegment[]) {
  const out = new Map<string, Evidence[]>();
  for (const s of segments) {
    if (s.logprob == null || s.logprob < SURE_LOGPROB) continue;
    out.set(s.key, [
      { check: "whisper", says: "right", strength: "weak", note: `whisper was sure (${s.logprob.toFixed(2)})` },
    ]);
  }
  return out;
}

function vocabularyCheck(segments: DraftSegment[]) {
  const out = new Map<string, Evidence[]>();
  for (const s of segments) {
    if (s.original == null) continue;
    out.set(s.key, [
      { check: "vocabulary", says: "changed", strength: "weak", note: `was “${s.original}”` },
    ]);
  }
  return out;
}

/**
 * Lines someone listened to. A verdict counts only while the line still reads
 * as it did when it was heard: once the words change, it was a verdict on
 * different words.
 */
async function earCheck(db: Db, episodeId: ObjectId, segments: DraftSegment[]) {
  const checks = await lineChecksCollection(db).find({ episodeId }).toArray();
  const byKey = new Map(segments.map((s) => [s.key, s]));
  const out = new Map<string, Evidence[]>();
  for (const c of checks) {
    const s = byKey.get(c.key);
    if (!s || s.text !== c.text || c.verdict === "unsure") continue;
    const evidence: Evidence =
      c.verdict === "right"
        ? { check: "ear", says: "right", strength: "strong", note: "you heard it as right" }
        : { check: "ear", says: "wrong", strength: "strong", note: c.fix ? `you heard “${c.fix}”` : "you heard it as wrong" };
    out.set(c.key, [...(out.get(c.key) ?? []), evidence]);
  }
  return out;
}

/**
 * Evidence written by checks that run on the pipeline machine (lyrics today):
 * one row per line, carrying the text it was judged on, so like a verdict by
 * ear it lapses when the line's words change.
 */
type DBStoredEvidence = Evidence & { episodeId: ObjectId; key: string; text: string };

async function storedChecks(db: Db, episodeId: ObjectId, segments: DraftSegment[]) {
  const rows = await db
    .collection<DBStoredEvidence>("transcriptEvidence")
    .find({ episodeId })
    .toArray();
  const byKey = new Map(segments.map((s) => [s.key, s]));
  const out = new Map<string, Evidence[]>();
  for (const r of rows) {
    if (byKey.get(r.key)?.text !== r.text) continue;
    const e: Evidence = { check: r.check, says: r.says, strength: r.strength, note: r.note };
    if (r.suggestion) e.suggestion = r.suggestion;
    out.set(r.key, [...(out.get(r.key) ?? []), e]);
  }
  return out;
}

/**
 * The draft as it now reads: whisper's lines, with each song block that still
 * applies laid over the lines it replaces. A song line is evidence in itself —
 * its words are the published lyrics — strong where whisper heard it, weak
 * where only the song's timings put it there.
 */
export async function compose(db: Db, draft: DBTranscriptDraft) {
  const blocks = await db
    .collection<DBSongBlock>("transcriptBlocks")
    .find({ episodeId: draft._id })
    .toArray();
  const text = new Map(draft.segments.map((s) => [s.key, s.text]));
  const replaced = new Set<string>();
  const songLines: DraftSegment[] = [];
  const songEvidence = new Map<string, Evidence[]>();
  for (const b of blocks) {
    if (!b.replaces.every((r) => text.get(r.key) === r.text)) continue;
    for (const r of b.replaces) replaced.add(r.key);
    const source = `${b.source.artist} – ${b.source.title}`;
    for (const l of b.lines) {
      songLines.push({ ...l, song: source });
      songEvidence.set(l.key, [
        l.filled
          ? { check: "lyrics", says: "right", strength: "weak", note: `from the lyrics of ${source}; placed by its timings, the transcriber didn't catch it` }
          : { check: "lyrics", says: "right", strength: "strong", note: `from the published lyrics of ${source}` },
      ]);
    }
  }
  const segments = [...draft.segments.filter((s) => !replaced.has(s.key)), ...songLines].sort(
    (a, b) => a.start - b.start,
  );
  const evidence = await evidenceFor(db, { ...draft, segments });
  for (const [k, es] of songEvidence) evidence.set(k, [...(evidence.get(k) ?? []), ...es]);
  const spans = blocks
    .filter((b) => b.replaces.every((r) => text.get(r.key) === r.text))
    .map((b) => ({ start: b.start, end: b.end }));
  return { segments, evidence, songs: blocks.length, spans };
}

async function evidenceFor(db: Db, draft: DBTranscriptDraft) {
  const all = [
    whisperCheck(draft.segments.filter((s) => !s.song)),
    vocabularyCheck(draft.segments),
    await earCheck(db, draft._id, draft.segments),
    await storedChecks(db, draft._id, draft.segments),
  ];
  const merged = new Map<string, Evidence[]>();
  for (const m of all) {
    for (const [k, es] of m) merged.set(k, [...(merged.get(k) ?? []), ...es]);
  }
  return merged;
}

/** Lines too short to judge ("yeah", "uh") are left out of every count. */
export const isCounted = (s: DraftSegment) => wordCount(s.text) >= 3;

function summarise(segments: DraftSegment[], evidence: Map<string, Evidence[]>): DraftSummary {
  const summary: DraftSummary = {
    version: SUMMARY_VERSION,
    lines: 0,
    confirmed: 0,
    likely: 0,
    fixable: 0,
    unconfirmed: 0,
    disputed: 0,
    heard: 0,
    kinds: {},
  };
  for (const s of segments) {
    if (!isCounted(s)) continue;
    const es = evidence.get(s.key) ?? [];
    summary.lines++;
    summary[lineStatus(es)]++;
    if (es.some((e) => e.check === "ear")) summary.heard++;
    const kind = lineKind(s, es);
    if (kind) summary.kinds[kind] = (summary.kinds[kind] ?? 0) + 1;
  }
  return summary;
}

/** Called when evidence for an episode changes, so its scorecard is redone. */
export async function staleDraftSummary(db: Db, episodeId: ObjectId) {
  await draftsCollection(db).updateOne({ _id: episodeId }, { $unset: { summary: "" } });
}

/** Every draft with its scorecard, working out any that are missing or old. */
export async function listDrafts(db: Db) {
  const drafts = draftsCollection(db);
  const stale = await drafts
    .find({ $or: [{ summary: { $exists: false } }, { "summary.version": { $ne: SUMMARY_VERSION } }] })
    .toArray();
  for (const d of stale) {
    const { segments, evidence } = await compose(db, d);
    const summary = summarise(segments, evidence);
    await drafts.updateOne({ _id: d._id }, { $set: { summary } });
  }
  const rows = await drafts
    .find({}, { projection: { segments: 0 } })
    .toArray();
  return rows.map((d) => ({
    id: d._id.toString(),
    episodeName: d.episodeName,
    durationS: d.durationS,
    model: d.model,
    vocabularyFixes: d.vocabularyFixes,
    summary: d.summary!,
  }));
}

/** One draft, every line with its status and what each check said about it. */
export async function getDraft(db: Db, id: string) {
  const draft = await loadDraft(db, id);
  const { segments, evidence, songs } = await compose(db, draft);
  const spot = await lineChecksCollection(db).find({ requestId: draft._id, sampleKind: { $exists: false } }).toArray();
  return {
    songs,
    spot: {
      checked: spot.length,
      wrong: spot.filter((c) => c.verdict === "wrong").length,
      unsure: spot.filter((c) => c.verdict === "unsure").length,
    },
    id,
    episodeName: draft.episodeName,
    durationS: draft.durationS,
    model: draft.model,
    pipeline: draft.pipeline,
    vocabularyFixes: draft.vocabularyFixes,
    summary: summarise(segments, evidence),
    lines: segments.map((s) => {
      const es = evidence.get(s.key) ?? [];
      return {
        key: s.key,
        start: s.start,
        end: s.end,
        text: s.text,
        counted: isCounted(s),
        song: s.song ?? null,
        filled: !!s.filled,
        status: lineStatus(es),
        evidence: es,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// spot checks — listening to a sample of song lines
// ---------------------------------------------------------------------------

/**
 * Song lines get "confirmed" because the transcriber's words line up with the
 * published lyrics, not because anyone listened. A spot check is a person
 * listening to a few of them, to find out whether that rule earns the word.
 *
 * The sample is a stable shuffle of the episode's song lines (ordered by a
 * hash of each key), so a reload asks about the same lines and "10 more"
 * extends the set rather than reshuffling it. Lines placed by timings alone
 * come up as often as they occur. Verdicts are stored as line checks with the
 * draft's id as their set, so they count as evidence like any other by ear.
 */
export const SPOT_SIZE = 10;

export function keyHash(key: string) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return h >>> 0;
}

export async function loadDraft(db: Db, id: string) {
  if (!ObjectId.isValid(id)) throw new Error("No such draft");
  const draft = await draftsCollection(db).findOne({ _id: new ObjectId(id) });
  if (!draft) throw new Error("No such draft");
  return draft;
}

export async function getSpotCheckSet(db: Db, id: string, size = SPOT_SIZE) {
  const draft = await loadDraft(db, id);
  const { segments } = await compose(db, draft);
  const checks = await lineChecksCollection(db)
    .find({ requestId: draft._id, sampleKind: { $exists: false } })
    .toArray();
  const checked = new Set(checks.map((c) => c.key));

  const candidates = segments.filter((s) => s.song && isCounted(s));
  const picked = new Set(candidates.filter((s) => checked.has(s.key)).map((s) => s.key));
  for (const s of [...candidates].sort((a, b) => keyHash(a.key) - keyHash(b.key))) {
    if (picked.size >= size) break;
    picked.add(s.key);
  }

  const lines = segments.flatMap((s, i) =>
    picked.has(s.key)
      ? [
          {
            key: s.key,
            start: s.start,
            end: s.end,
            text: s.text,
            words: s.words,
            song: s.song ?? null,
            filled: !!s.filled,
            before: i > 0 ? segments[i - 1].text : null,
            after: i < segments.length - 1 ? segments[i + 1].text : null,
          },
        ]
      : [],
  );

  return {
    requestId: id,
    episodeId: id,
    episodeName: draft.episodeName,
    lines,
    checks: checks.map((c) => ({
      key: c.key,
      verdict: c.verdict,
      fix: c.fix ?? null,
      logprob: c.logprob,
      filled: !!c.filled,
      text: c.text,
      start: c.start,
      end: c.end,
    })),
    possible: candidates.length,
  };
}

export async function saveSpotCheck(
  db: Db,
  id: string,
  input: { key: string; verdict: LineVerdict; fix?: string | null },
) {
  const draft = await loadDraft(db, id);
  const { segments } = await compose(db, draft);
  const line = segments.find((s) => s.key === input.key && s.song);
  if (!line) throw new Error("That song line is no longer in the draft");

  const fix = input.fix?.trim() || undefined;
  await lineChecksCollection(db).updateOne(
    { requestId: draft._id, key: input.key },
    {
      $set: {
        episodeId: draft._id,
        start: line.start,
        end: line.end,
        text: line.text,
        logprob: null,
        words: wordCount(line.text),
        verdict: input.verdict,
        song: line.song,
        filled: !!line.filled,
        model: "published lyrics",
        pipeline: draft.pipeline,
        checkedAt: new Date(),
        ...(fix ? { fix } : {}),
      },
      ...(fix ? {} : { $unset: { fix: "" as const } }),
    },
    { upsert: true },
  );
  await staleDraftSummary(db, draft._id);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// what a reader would see
// ---------------------------------------------------------------------------

/**
 * Kinds whose lines are too often wrong to show as words. Sampled by ear
 * (2026-12-10): about a quarter of "differ" and "alone" lines were wrong,
 * against none of the others; "mixed" is unmeasured and assumed in between.
 * Song lines themselves are never among them.
 */
const UNCLEAR_KINDS = new Set<LineKind>(["mixed", "differ", "alone"]);

function isUnclear(s: DraftSegment, es: Evidence[]) {
  // A line someone heard is settled by what they heard.
  if (es.some((e) => e.check === "ear")) return lineStatus(es) === "disputed";
  const kind = lineKind(s, es);
  return kind != null && UNCLEAR_KINDS.has(kind);
}

/**
 * A draft as a published transcript would carry it: every line the checks
 * stand behind as words, and every run of lines they don't as one unclear
 * stretch with no words. Consecutive unclear lines merge, because a reader
 * gains nothing from five "unclear" rows in a row, only a longer gap.
 * Inside a matched song nothing is marked (see below).
 */
export async function readerSegments(db: Db, id: string): Promise<TranscriptSegment[]> {
  const draft = await loadDraft(db, id);
  const { segments, evidence, spans } = await compose(db, draft);

  // A shaky line in the middle of a matched song — an ad-lib, the other half
  // of a blend — is left out altogether rather than marked: the song's own
  // lyrics already carry that stretch, and an "unclear" row breaking up a
  // verse reads as the song being wrong. Talk between two songs is outside
  // both and still gets marked.
  const inSong = (s: DraftSegment) => spans.some((b) => s.start >= b.start && s.end <= b.end);

  const out: TranscriptSegment[] = [];
  for (const s of segments) {
    if (isUnclear(s, evidence.get(s.key) ?? [])) {
      if (inSong(s)) continue;
      const last = out[out.length - 1];
      if (last?.unclear) last.end = Math.max(last.end, s.end);
      else out.push({ start: s.start, end: s.end, text: "", unclear: true });
      continue;
    }
    const seg: TranscriptSegment = { start: s.start, end: s.end, text: s.text };
    const es = evidence.get(s.key) ?? [];
    const kind = lineKind(s, es);
    if (kind === "lyrics" || kind === "placed") seg.backed = "lyrics";
    else if (kind === "agree" || kind === "close") seg.backed = "model";
    else if (es.some((e) => e.check === "ear")) seg.backed = "ear";
    if (s.lang) seg.lang = s.lang;
    if (s.words) seg.words = s.words;
    out.push(seg);
  }
  return out;
}
