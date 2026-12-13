/**
 * Writes every cross-checked draft as the transcript a reader would get, for
 * the pipeline to send for review: shown lines with what backs them, every
 * run of lines nothing backs as one unclear stretch, and the counts and ear
 * checks the review screen leads with.
 *
 * Reads the drafts from the database the pipeline works in, never production.
 * Episodes without a tracklist are skipped: their sung lines were never
 * checked against lyrics, and publishing waits for a tracklist anyway.
 *
 * Usage (from the app folder):
 *   MONGO_CONNECTION_STRING=... npx tsx scripts/export-reader-transcripts.mts <out-dir>
 */
import fs from "fs";
import path from "path";
import { MongoClient, ObjectId } from "mongodb";
import {
  compose,
  isCounted,
  listDrafts,
  loadDraft,
  readerSegments,
} from "../src/server/transcriptDrafts";
import { sampleOverview } from "../src/server/lineSamples";
import type { TranscriptChecks } from "../src/lib/transcriptChecks";

const out = process.argv[2];
const url = process.env.MONGO_CONNECTION_STRING;
if (!out || !url) {
  console.error("Usage: MONGO_CONNECTION_STRING=... npx tsx scripts/export-reader-transcripts.mts <out-dir>");
  process.exit(1);
}
fs.mkdirSync(out, { recursive: true });

const client = await MongoClient.connect(url);
try {
  const db = client.db("soulector");
  const overview = await sampleOverview(db);
  const byEar: TranscriptChecks["byEar"] = Object.fromEntries(
    overview.kinds.map((k) => [k.kind, { right: k.right, wrong: k.wrong, unsure: k.unsure }]),
  );

  let wrote = 0;
  let noTracks = 0;
  for (const d of await listDrafts(db)) {
    const episode = await db
      .collection("tracksOld")
      .findOne({ _id: new ObjectId(d.id) }, { projection: { tracks: { $slice: 1 } } });
    if (!episode?.tracks?.length) {
      noTracks++;
      continue;
    }
    const draft = await loadDraft(db, d.id);
    const { segments } = await compose(db, draft);
    const checks: TranscriptChecks = {
      lines: { ...d.summary.kinds, short: segments.filter((s) => !isCounted(s)).length },
      byEar,
    };
    fs.writeFileSync(
      path.join(out, `${d.id}.json`),
      JSON.stringify({
        format: "reader",
        episode: d.episodeName,
        duration_s: d.durationS,
        model: d.model,
        pipeline: "cross-checked draft (listeners + lyrics), unclear marked",
        segments: await readerSegments(db, d.id),
        checks,
      }),
    );
    wrote++;
  }
  console.log(`${wrote} written, ${noTracks} skipped for having no tracklist`);
} finally {
  await client.close();
}
