import { Db } from "mongodb";
import { lineChecksCollection, type LineVerdict } from "@/server/lineChecks";
import {
  LINE_KINDS,
  compose,
  draftsCollection,
  isCounted,
  keyHash,
  lineKind,
  listDrafts,
  loadDraft,
  staleDraftSummary,
  type LineKind,
} from "@/server/transcriptDrafts";

/**
 * Sampling by ear: how often is each kind of line wrong?
 *
 * Nobody can listen to a hundred and fifty thousand lines, and nobody needs
 * to. Every line rests on some kind of evidence (published lyrics, another
 * model writing the same words, models disagreeing, nothing at all), and lines
 * of one kind tend to be wrong about as often as each other. So a person hears
 * a few lines of a kind, blind to which kind it is, and the share they find
 * wrong stands for every line of that kind. That share is what decides whether
 * a kind is good enough to publish as it is.
 *
 * Lines are heard ten at a time, all from one episode, so the audio loads once
 * and each answer can play the next line inside the same tap. Successive
 * batches go round the episodes in a fixed shuffled order per kind, so the
 * rate comes from many episodes, not one. Verdicts are ordinary line checks
 * (they confirm or dispute the line they were given on) that also remember
 * the kind the line was when it was heard.
 */

export const SAMPLE_SIZE = 10;

export const KIND_INFO: Record<LineKind, { label: string; about: string }> = {
  lyrics: {
    label: "Song lines matched to lyrics",
    about: "The transcriber heard them, and its words lined up with the published lyrics.",
  },
  placed: {
    label: "Song lines placed by timing",
    about: "Taken from the published lyrics and put where the song's timings say; the transcriber didn't catch them.",
  },
  agree: {
    label: "Another model heard the same",
    about: "Parakeet or Whisper wrote the same words.",
  },
  close: {
    label: "Another model heard nearly the same",
    about: "A word or two apart, and no model heard something else.",
  },
  mixed: {
    label: "Models split",
    about: "One model nearly agrees, another heard something else.",
  },
  differ: {
    label: "Other models heard something else",
    about: "Neither Parakeet nor Whisper wrote these words.",
  },
  alone: {
    label: "Only the transcriber heard words",
    about: "Neither other model wrote anything here. Often singing with no published lyrics.",
  },
};

async function tallies(db: Db) {
  const rows = await lineChecksCollection(db)
    .aggregate<{ _id: { kind: string; verdict: LineVerdict }; n: number }>([
      { $match: { sampleKind: { $exists: true } } },
      { $group: { _id: { kind: "$sampleKind", verdict: "$verdict" }, n: { $sum: 1 } } },
    ])
    .toArray();
  const out = new Map<string, { right: number; wrong: number; unsure: number }>();
  for (const r of rows) {
    const t = out.get(r._id.kind) ?? { right: 0, wrong: 0, unsure: 0 };
    t[r._id.verdict] += r.n;
    out.set(r._id.kind, t);
  }
  return out;
}

/** Every kind: how many lines are of it, and what sampling has found so far. */
export async function sampleOverview(db: Db) {
  const drafts = await listDrafts(db);
  const t = await tallies(db);
  const lines = drafts.reduce((n, d) => n + d.summary.lines, 0);
  return {
    lines,
    kinds: LINE_KINDS.map((kind) => ({
      kind,
      ...KIND_INFO[kind],
      lines: drafts.reduce((n, d) => n + (d.summary.kinds?.[kind] ?? 0), 0),
      ...(t.get(kind) ?? { right: 0, wrong: 0, unsure: 0 }),
    })),
  };
}

/**
 * The batch to hear: the given episode's, or else the first episode (in this
 * kind's order) whose batch isn't finished. A batch is the lines already heard
 * for this kind in that episode, topped up by a stable shuffle of the rest.
 */
async function findBatch(db: Db, kind: LineKind, episodeId?: string) {
  const ids = episodeId
    ? [episodeId]
    : (await draftsCollection(db).find({}, { projection: { _id: 1 } }).toArray())
        .map((d) => d._id.toString())
        .sort((a, b) => keyHash(kind + a) - keyHash(kind + b));
  for (const id of ids) {
    const draft = await loadDraft(db, id);
    const checks = await lineChecksCollection(db).find({ requestId: draft._id, sampleKind: kind }).toArray();
    const { segments, evidence } = await compose(db, draft);
    const heard = new Set(checks.map((c) => c.key));
    const candidates = segments.filter(
      (s) => isCounted(s) && (heard.has(s.key) || lineKind(s, evidence.get(s.key) ?? []) === kind),
    );
    const target = Math.min(SAMPLE_SIZE, candidates.length);
    if (!episodeId && (target === 0 || checks.length >= target)) continue;
    const picked = new Set(candidates.filter((s) => heard.has(s.key)).map((s) => s.key));
    for (const s of [...candidates].sort((a, b) => keyHash(a.key) - keyHash(b.key))) {
      if (picked.size >= target) break;
      picked.add(s.key);
    }
    return { draft, segments, picked, checks };
  }
  return null;
}

export async function getSampleSet(db: Db, kind: LineKind, episodeId?: string) {
  const batch = await findBatch(db, kind, episodeId);
  const t = (await tallies(db)).get(kind) ?? { right: 0, wrong: 0, unsure: 0 };
  const info = { kind, ...KIND_INFO[kind], tally: t };
  if (!batch) {
    return { ...info, requestId: kind, episodeId: null, episodeName: KIND_INFO[kind].label, lines: [], checks: [], possible: 0 };
  }
  const { draft, segments, picked, checks } = batch;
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
    ...info,
    requestId: kind,
    episodeId: draft._id.toString(),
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
    // There is always another episode to go on to, until a kind runs out.
    possible: lines.length + 1,
  };
}

export async function saveSampleCheck(
  db: Db,
  input: { kind: LineKind; episodeId: string; key: string; verdict: LineVerdict; fix?: string | null },
) {
  const draft = await loadDraft(db, input.episodeId);
  const { segments } = await compose(db, draft);
  const line = segments.find((s) => s.key === input.key);
  if (!line) throw new Error("That line is no longer in the draft");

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
        words: line.text.split(/\s+/).filter(Boolean).length,
        verdict: input.verdict,
        sampleKind: input.kind,
        ...(line.song ? { song: line.song, filled: !!line.filled } : {}),
        model: draft.model,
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

