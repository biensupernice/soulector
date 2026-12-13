import { Context } from "@/server/context";
import { createSoundCloudApiClient } from "@/server/crosscutting/soundCloudApiClient";
import { ObjectId, WithId } from "mongodb";
import { string, z } from "zod";
import path from "path";
import axios from "axios";
import fs from "fs";
import { asyncResult } from "@expo/results";
import Vibrant from "node-vibrant";
import { initTRPC, TRPCError } from "@trpc/server";
import { HIDDEN_COLLECTIVES } from "@/lib/collectives";
import { runEpisodesSync } from "@/server/sync-episodes";
import {
  DEFAULT_BATCH_LIMIT,
  DEFAULT_START_EPISODE,
  extractShowNumber,
  findSoulectionEpisodesMissingTracks,
  syncSoulectionEpisodeTracks,
} from "@/server/sync-episode-tracks";
import {
  getLastSyncRun,
  getRecentSyncRuns,
  recordSyncRun,
} from "@/server/sync-runs";
import {
  searchTranscripts,
  transcriptProjection,
  transcriptsCollection,
} from "@/server/transcripts";
import {
  applyBatch,
  applyRequests,
  listTranscriptQueue,
  setHeld,
  applyEditRequest,
  editRequestHint,
  editRequestsCollection,
  getEditRequest,
  listBatches,
  listEditRequests,
  submitEditRequests,
  updateEditRequest,
} from "@/server/editRequests";
import { CHECK_SIZE, getCheckSet, saveLineCheck } from "@/server/lineChecks";
import { compareResults, getCompareSet, saveComparePick } from "@/server/modelCompare";
import { LINE_KINDS, SPOT_SIZE, getDraft, getSpotCheckSet, listDrafts, saveSpotCheck, type LineKind } from "@/server/transcriptDrafts";
import { getSampleSet, sampleOverview, saveSampleCheck } from "@/server/lineSamples";

const ENABLE_LOCAL_SOURCE = process.env.ENABLE_LOCAL_SOURCE
  ? process.env.ENABLE_LOCAL_SOURCE.toLowerCase() === "true"
  : false;

export type EpisodeTrack = {
  order: number;
  episode_id: ObjectId;
  name: string;
  artist: string;
  timestamp?: number;
  links: string[];
};

export type EpisodeTrackProjection = ReturnType<typeof episodeTrackProjection>;
export function episodeTrackProjection(t: EpisodeTrack) {
  return {
    order: t.order,
    name: t.name,
    artist: t.artist,
    ...(t.timestamp ? { timestamp: t.timestamp } : null),
  } as const;
}

export type DBEpisode = {
  source: "SOUNDCLOUD" | "MIXCLOUD";
  duration: number;
  created_time: Date;
  release_date?: Date;
  key: number | string;
  name: string;
  url: string;
  picture_large: string;
  collective_slug:
    "soulection" | "sasha-marie-radio" | "the-love-below-hour" | "local";
  tracks?: EpisodeTrack[];
  archive_url?: string;
};

export type EpisodeProjection = ReturnType<typeof episodeProjectionFromDb>;
export type EpisodeCollectiveSlugProjection = DBEpisode["collective_slug"];
export function episodeProjectionFromDb(e: WithId<DBEpisode>) {
  return {
    id: e._id.toString(),
    source: e.source,
    duration: e.duration,
    releasedAt: e.release_date
      ? e.release_date.toISOString()
      : e.created_time.toISOString(),
    createadAt: e.created_time.toISOString(),
    embedPlayerKey: e.key,
    name: e.name,
    permalinkUrl: e.url,
    collectiveSlug: e.collective_slug,
    artworkUrl: e.picture_large,
    // MIXCLOUD episodes are only playable through their archive mirror, so
    // without one getStreamUrl has nothing to return. Radio mode uses this to
    // keep unplayable episodes out of the broadcast schedule.
    hasStreamableAudio: e.source !== "MIXCLOUD" || !!e.archive_url,
    // Lets a list offer the tracklist only where there is one, without a
    // query per row. Callers that don't need it project only the first track.
    hasTracks: (e.tracks?.length ?? 0) > 0,
  } as const;
}

export type EpisodeSearchProjection = ReturnType<
  typeof episodeSearchProjectionFromDb
>;
export function episodeSearchProjectionFromDb(e: WithId<DBEpisode>) {
  return {
    ...episodeProjectionFromDb(e),
    tracks: (e.tracks ?? []).map(episodeTrackProjection),
  } as const;
}

export function episodeProjectionFromFromObj(
  e: DBEpisode & { id: string },
): EpisodeProjection {
  return {
    id: e.id,
    source: e.source,
    duration: e.duration,
    releasedAt: e.release_date
      ? e.release_date.toISOString()
      : e.created_time.toISOString(),
    createadAt: e.created_time.toISOString(),
    embedPlayerKey: e.key,
    name: e.name,
    permalinkUrl: e.url,
    collectiveSlug: e.collective_slug,
    artworkUrl: e.picture_large,
    hasStreamableAudio: true,
    hasTracks: false,
  } as const;
}

const localEpisodesCollection = [
  {
    id: "jda-current-rotation-001",
    collective_slug: "local",
    created_time: new Date("Nov 7, 2024 5:14:10 PM EST"),
    release_date: new Date("Nov 7, 2024 5:14:10 PM EST"),
    duration: 7229,
    key: "jda-current-rotation-001",
    name: "JDA's Current Rotation | 001",
    picture_large:
      "https://clrdbin-assets.jalvarado.dev/current_rotation_001_art.png",
    source: "SOUNDCLOUD",
    url: "https://clrdbin-assets.jalvarado.dev/current_rotation_001.mp3",
  },
] satisfies Array<DBEpisode & { id: string }>;

async function downloadImageFromUrl(
  url: string,
  name: string,
  basePath = "/tmp/",
) {
  try {
    const response = await axios.get(url, {
      responseType: "arraybuffer",
    });
    const fileName = path.basename(name);
    const filePath = path.join(basePath, fileName);

    fs.writeFileSync(filePath, response.data);

    return { fileName, filePath };
  } catch (error) {
    throw new Error(`Failed to download image from URL: ${name}`);
  }
}

const t = initTRPC.context<Context>().create();

// Base router and procedure helpers
const router = t.router;
const publicProcedure = t.procedure;

// Protected procedure for internal operations - requires basic auth via INTERNAL_AUTH_USERNAME/INTERNAL_AUTH_PASSWORD env vars
const authenticatedProcedure = t.procedure.use(async ({ ctx, next }) => {
  if (!ctx.isAuthenticated) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: ctx.authProblem ?? "Authentication required for internal procedures",
    });
  }
  return next({
    ctx: {
      ...ctx,
      isAuthenticated: true as const,
    },
  });
});

/**
 * The wire shape of `episode.getStreamUrl`: one URL, whatever the source.
 *
 * This used to carry four keys named after SoundCloud transcodings
 * (`http_mp3_128_url` and friends), every one of them holding the same string,
 * and three of them naming transcodings SoundCloud has since stopped producing
 * entirely. What a client wants here is the one URL to play, so that is what it
 * gets. The format varies — an HLS playlist for SoundCloud, a plain MP3 for
 * Mixcloud archives and the local source — so the name deliberately says
 * nothing about it; players detect from the URL.
 */
type StreamUrlsResponse = {
  stream_url: string;
};

/**
 * Word timings on the wire: the words, and each start as a centisecond delta.
 *
 * The two arrays are checked to be the same length here rather than trusted,
 * because a mismatch is silent everywhere downstream — the reader simply stops
 * early or reads past the end, and the symptom is a transcript that highlights
 * the wrong word rather than anything that looks like a bad request.
 */
const checkKind = z.enum(["lyrics", "placed", "agree", "close", "mixed", "differ", "alone"]);
const transcriptChecks = z.object({
  lines: z.record(z.union([checkKind, z.literal("short")]), z.number().int().nonnegative()),
  byEar: z.record(
    checkKind,
    z.object({ right: z.number().int(), wrong: z.number().int(), unsure: z.number().int() }),
  ),
});

const wordTimings = z
  .object({
    w: z.array(z.string()),
    o: z.array(z.number().int()),
  })
  .refine((v) => v.w.length === v.o.length, {
    message: "words and offsets must be the same length",
  })
  .optional();

export const episodeRouter = router({
  "internal.episodesSync": publicProcedure.query(async ({ ctx }) => {
    // Recorded under the "api" trigger so whatever schedule calls this shows
    // up in the admin screen next to the runs started by hand.
    const summary = await runEpisodesSync(ctx.db, "api");

    return {
      msg: "Successfully Fetched New Tracks",
      retrievedTracks: summary.insertedNames,
    };
  }),
  "internal.backfillCollectives": authenticatedProcedure.query(({ ctx }) => {
    const trackCollection = ctx.db.collection<DBEpisode>("tracksOld");

    trackCollection.updateMany(
      {},
      {
        $set: {
          collective_slug: "soulection",
        },
      },
    );
  }),
  "internal.importEpisodeTrackInfo": authenticatedProcedure
    .input(
      z.object({
        streaming_urls: z.object({
          soundcloud_url: z.string().url(),
        }),
        tracks: z.array(
          z.object({
            track_number: z.number(),
            song: z.string(),
            artist: z.string(),
            timestamp: z.string().optional(),
          }),
        ),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { streaming_urls, tracks } = input;
      const { soundcloud_url: soundcloudUrl } = streaming_urls;

      // TODO: Clean up URLs in database to remove query parameters
      // MongoDB query to fix this:
      // db.tracksOld.find({ url: { $regex: /\?utm_/ } }).forEach(function(doc) {
      //   var cleanUrl = doc.url.split('?')[0];
      //   db.tracksOld.updateOne({ _id: doc._id }, { $set: { url: cleanUrl } });
      // });

      // Validate that the episode exists
      const trackCollection = ctx.db.collection<DBEpisode>("tracksOld");

      // Strip query parameters from the input URL for matching
      const cleanSoundcloudUrl = soundcloudUrl.split("?")[0];

      // Match on URLs that start with the clean URL (handles URLs with query params in DB)
      const episode = await trackCollection.findOne({
        url: {
          $regex: `^${cleanSoundcloudUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
        },
      });

      if (!episode) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Episode with URL ${soundcloudUrl} not found`,
        });
      }

      const episodeId = episode._id;

      // Helper function to convert timestamp string to seconds
      const timestampToSeconds = (timestamp?: string): number | undefined => {
        if (!timestamp || timestamp === "00:00:00") {
          return undefined;
        }

        const parts = timestamp.split(":");
        if (parts.length !== 3) {
          return undefined;
        }

        const hours = parseInt(parts[0], 10);
        const minutes = parseInt(parts[1], 10);
        const seconds = parseInt(parts[2], 10);

        return hours * 3600 + minutes * 60 + seconds;
      };

      // Transform the input tracks to match our EpisodeTrack type
      const episodeTracks: EpisodeTrack[] = tracks.map((track) => ({
        order: track.track_number,
        episode_id: episodeId,
        name: track.song,
        artist: track.artist,
        timestamp: timestampToSeconds(track.timestamp),
        links: [],
      }));

      // Update the episode with the new track information
      const updateResult = await trackCollection.updateOne(
        { _id: episodeId },
        { $set: { tracks: episodeTracks } },
      );

      if (updateResult.matchedCount === 0) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Failed to update episode with URL ${soundcloudUrl}`,
        });
      }

      return {
        success: true,
        message: `Successfully imported ${tracks.length} tracks for episode ${soundcloudUrl}`,
        episodeId: episodeId.toString(),
        tracksCount: tracks.length,
      };
    }),
  "internal.testAuth": authenticatedProcedure.query(async ({ ctx }) => {
    return {
      success: true,
      message: "Authentication successful!",
      timestamp: new Date().toISOString(),
    };
  }),
  "internal.bulkSetArchiveUrls": authenticatedProcedure
    .input(
      z.object({
        episodes: z.array(
          z.object({
            episodeId: z.string(),
            archiveUrl: z.string().url(),
          }),
        ),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const trackCollection = ctx.db.collection<DBEpisode>("tracksOld");
      const result = await trackCollection.bulkWrite(
        input.episodes.map(({ episodeId, archiveUrl }) => ({
          updateOne: {
            filter: { _id: new ObjectId(episodeId) },
            update: { $set: { archive_url: archiveUrl } },
          },
        })),
      );
      return {
        matched: result.matchedCount,
        modified: result.modifiedCount,
      };
    }),
  "admin.syncStatus": authenticatedProcedure
    .input(z.object({ startEpisode: z.number().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const startEpisode = input?.startEpisode ?? DEFAULT_START_EPISODE;
      const trackCollection = ctx.db.collection<DBEpisode>("tracksOld");

      const hasTracks = {
        $gt: [{ $size: { $ifNull: ["$tracks", []] } }, 0],
      };

      const collectiveRows = await trackCollection
        .aggregate<{
          _id: DBEpisode["collective_slug"];
          episodeCount: number;
          withTracksCount: number;
          latestName: string;
          latestCreatedTime: Date;
          latestReleaseDate?: Date;
        }>([
          { $sort: { created_time: -1 } },
          {
            $group: {
              _id: "$collective_slug",
              episodeCount: { $sum: 1 },
              withTracksCount: { $sum: { $cond: [hasTracks, 1, 0] } },
              latestName: { $first: "$name" },
              latestCreatedTime: { $first: "$created_time" },
              latestReleaseDate: { $first: "$release_date" },
            },
          },
          { $sort: { episodeCount: -1 } },
        ])
        .toArray();

      // Tracklist coverage is only meaningful for the numbered Soulection
      // shows, since that's the only collective with a tracklist source.
      const soulectionEpisodes = await trackCollection
        .aggregate<{ name: string; hasTracks: boolean }>([
          { $match: { collective_slug: "soulection" } },
          { $project: { name: 1, hasTracks } },
        ])
        .toArray();

      const inRange = soulectionEpisodes.filter((e) => {
        const showNumber = extractShowNumber(e.name);
        return showNumber !== null && showNumber >= startEpisode;
      });

      const missing = await findSoulectionEpisodesMissingTracks(
        ctx.db,
        startEpisode,
      );

      const [lastEpisodesRun, lastEpisodeTracksRun, transcriptRows, openRequests] =
        await Promise.all([
          getLastSyncRun(ctx.db, "episodes"),
          getLastSyncRun(ctx.db, "episode-tracks"),
          // Transcripts carry their collective, so coverage per collective is
          // one grouping here rather than a join against the episodes.
          transcriptsCollection(ctx.db)
            .aggregate<{ _id: string; count: number }>([
              { $group: { _id: "$collectiveSlug", count: { $sum: 1 } } },
            ])
            .toArray(),
          editRequestsCollection(ctx.db)
            .find({ status: "open" }, { projection: { batchId: 1 } })
            .toArray(),
        ]);

      const transcriptsByCollective = new Map(
        transcriptRows.map((r) => [r._id, r.count]),
      );

      return {
        editRequests: {
          open: openRequests.length,
          batches: new Set(openRequests.map((r) => r.batchId)).size,
        },
        collectives: collectiveRows.map((row) => ({
          collectiveSlug: row._id,
          episodeCount: row.episodeCount,
          withTracksCount: row.withTracksCount,
          withTranscriptsCount: transcriptsByCollective.get(row._id) ?? 0,
          latestEpisode: row.latestName
            ? {
                name: row.latestName,
                releasedAt: (
                  row.latestReleaseDate ?? row.latestCreatedTime
                ).toISOString(),
              }
            : null,
        })),
        episodeTracks: {
          startEpisode,
          batchLimit: DEFAULT_BATCH_LIMIT,
          inRangeCount: inRange.length,
          withTracksCount: inRange.filter((e) => e.hasTracks).length,
          missingCount: missing.length,
          missingEpisodes: missing
            .slice(0, 10)
            .map(({ episode, showNumber }) => ({
              id: episode._id.toString(),
              name: episode.name,
              showNumber,
              releasedAt: (
                episode.release_date ?? episode.created_time
              ).toISOString(),
            })),
        },
        lastRuns: {
          episodes: lastEpisodesRun,
          episodeTracks: lastEpisodeTracksRun,
        },
      };
    }),
  "admin.recentRuns": authenticatedProcedure
    .input(
      z.object({ limit: z.number().min(1).max(100).optional() }).optional(),
    )
    .query(async ({ ctx, input }) => {
      return getRecentSyncRuns(ctx.db, input?.limit ?? 20);
    }),
  "admin.runEpisodesSync": authenticatedProcedure.mutation(async ({ ctx }) => {
    return runEpisodesSync(ctx.db, "admin");
  }),
  "admin.runEpisodeTracksSync": authenticatedProcedure
    .input(
      z
        .object({
          startEpisode: z.number().optional(),
          limit: z.number().min(1).max(200).optional(),
        })
        .optional(),
    )
    .mutation(async ({ ctx, input }) => {
      return recordSyncRun(ctx.db, "episode-tracks", "admin", () =>
        syncSoulectionEpisodeTracks(ctx.db, {
          startEpisode: input?.startEpisode,
          limit: input?.limit,
        }),
      );
    }),
  "episodes.all": publicProcedure
    .input(
      z.optional(
        z.object({
          collective: z.enum([
            "all",
            "soulection",
            "sasha-marie-radio",
            "local",
          ]),
        }),
      ),
    )
    .query(async ({ ctx, input }) => {
      const collective = input?.collective ?? "soulection";

      const isLocalEnabled = ENABLE_LOCAL_SOURCE;
      const localTracks = isLocalEnabled
        ? localEpisodesCollection.map(episodeProjectionFromFromObj)
        : [];

      // Hidden collectives are excluded here rather than in the client,
      // because the client asks for "all" and filters locally — so anything
      // left in the response still reaches search, radio and shuffle even
      // when no list is showing it.
      let dbTracksFilter =
        collective === "all" || collective === "local"
          ? { collective_slug: { $nin: HIDDEN_COLLECTIVES } }
          : { collective_slug: collective };

      const trackCollection = ctx.db.collection<DBEpisode>("tracksOld");
      let allDbTracks = await trackCollection
        .find(dbTracksFilter, {
          projection: {
            source: 1,
            duration: 1,
            created_time: 1,
            release_date: 1,
            key: 1,
            name: 1,
            url: 1,
            picture_large: 1,
            collective_slug: 1,
            archive_url: 1,
            // Just enough to say whether there is a tracklist.
            tracks: { $slice: 1 },
          },
        })
        .sort({
          created_time: -1,
        })
        .toArray();

      const dbTrackProjections = allDbTracks.map(episodeProjectionFromDb);

      const allTracks = [...localTracks, ...dbTrackProjections];
      return allTracks.sort(
        (a, b) =>
          new Date(b.releasedAt).getTime() - new Date(a.releasedAt).getTime(),
      );
    }),
  "episodes.searchIndex": publicProcedure.query(async ({ ctx }) => {
    // Returns every episode across all collectives along with a lightweight
    // projection of its tracks. The client caches this snapshot (IndexedDB) and
    // builds a fuzzy search index from it, refreshing in the background as the
    // API syncs new episodes/tracks.
    const isLocalEnabled = ENABLE_LOCAL_SOURCE;
    const localTracks = isLocalEnabled
      ? localEpisodesCollection.map(episodeProjectionFromFromObj).map((e) => ({
          ...e,
          tracks: [] as EpisodeTrackProjection[],
        }))
      : [];

    const trackCollection = ctx.db.collection<DBEpisode>("tracksOld");
    const allDbTracks = await trackCollection
      .find(
        { collective_slug: { $nin: HIDDEN_COLLECTIVES } },
        {
          projection: {
            source: 1,
            duration: 1,
            created_time: 1,
            release_date: 1,
            key: 1,
            name: 1,
            url: 1,
            picture_large: 1,
            collective_slug: 1,
            archive_url: 1,
            "tracks.order": 1,
            "tracks.name": 1,
            "tracks.artist": 1,
            "tracks.timestamp": 1,
          },
        },
      )
      .sort({ created_time: -1 })
      .toArray();

    const dbProjections = allDbTracks.map(episodeSearchProjectionFromDb);

    return [...localTracks, ...dbProjections].sort(
      (a, b) =>
        new Date(b.releasedAt).getTime() - new Date(a.releasedAt).getTime(),
    );
  }),
  "episode.getStreamUrl": publicProcedure
    .input(
      z.object({
        episodeId: z.string(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const { episodeId } = input;

      const isLocalEnabled = ENABLE_LOCAL_SOURCE;
      const localEpisode = isLocalEnabled
        ? localEpisodesCollection.find((e) => e.id === episodeId)
        : null;

      if (localEpisode) {
        return {
          stream_url: localEpisode.url,
        } satisfies StreamUrlsResponse;
      }

      const trackCollection = ctx.db.collection<DBEpisode>("tracksOld");
      const episode = await trackCollection.findOne({
        _id: new ObjectId(episodeId),
      });

      if (!episode) {
        return null;
      }

      if (episode.source === "MIXCLOUD") {
        if (!episode.archive_url) return null;
        return {
          stream_url: episode.archive_url,
        } satisfies StreamUrlsResponse;
      }

      const scTrackId = `${episode.key}`;
      const scClient = await createSoundCloudApiClient();
      const streamUrlsDetail = await scClient.getStreamUrlDetail(scTrackId);

      return {
        stream_url: streamUrlsDetail,
      } satisfies StreamUrlsResponse;
    }),
  "episode.getAccentColor": publicProcedure
    .input(
      z.object({
        episodeId: z.string().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const { episodeId } = input;

      const defaultAccentColor = {
        rgb: [0, 0, 0],
        hsl: [0, 0, 0], // TODO Fix default from rgb 24 24 27
        bodyTexColor: "black",
        titleTextColor: "black",
        palette: [] as { name: string; rgb: number[]; hsl: number[] }[],
      };

      if (!episodeId) {
        return defaultAccentColor;
      }

      const localEpisode = localEpisodesCollection.find(
        (e) => e.id === episodeId,
      );

      const trackCollection = ctx.db.collection<DBEpisode>("tracksOld");
      const dbEpisode = !!localEpisode
        ? null
        : await trackCollection.findOne({
            _id: new ObjectId(episodeId),
          });

      const episode = !!localEpisode ? localEpisode : dbEpisode;
      if (!episode) {
        return defaultAccentColor;
      }

      const albumArtUrl = episode.picture_large;
      const downloadAlbumArtResult = await asyncResult(
        downloadImageFromUrl(albumArtUrl, episode.url, "/tmp"),
      );

      if (!downloadAlbumArtResult.ok) {
        console.error(downloadAlbumArtResult.reason);
        throw downloadAlbumArtResult.reason;
      }

      const { filePath } = downloadAlbumArtResult.value;
      const palette = await Vibrant.from(filePath).getPalette();

      const swatch =
        palette.DarkVibrant || palette.Vibrant || palette.DarkMuted;

      // Every swatch the extraction produced, so clients can offer
      // alternatives to the default pick above.
      const paletteProjection = (
        [
          "Vibrant",
          "DarkVibrant",
          "LightVibrant",
          "Muted",
          "DarkMuted",
          "LightMuted",
        ] as const
      ).flatMap((name) => {
        const s = palette[name];
        return s
          ? [{ name, rgb: s.rgb, hsl: [s.hsl[0], s.hsl[1], s.hsl[2]] }]
          : [];
      });

      if (!swatch) {
        return { ...defaultAccentColor, palette: paletteProjection };
      }

      const darkVibrantResult = {
        rgb: swatch.rgb,
        hsl: [swatch.hsl[0], swatch.hsl[1], swatch.hsl[2]],
        bodyTexColor: swatch.getBodyTextColor(),
        titleTextColor: swatch.getTitleTextColor(),
        palette: paletteProjection,
      };

      return darkVibrantResult;
    }),
  "episode.getTracks": publicProcedure
    .input(
      z.object({
        episodeId: z.string(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const trackCollection = ctx.db.collection<DBEpisode>("tracksOld");
      const episode = await trackCollection.findOne({
        _id: new ObjectId(input.episodeId),
      });

      const tracks = episode?.tracks ?? [];
      return tracks.map(episodeTrackProjection);
    }),
  /**
   * Take in a batch of proposed changes from the pipeline that produces them.
   *
   * This is the only way episode data gets in from outside, and it does not
   * change anything: it files proposals for a person to review in /admin.
   */
  "internal.submitEditRequests": authenticatedProcedure
    .input(
      z.object({
        batchLabel: z.string().min(1).max(120),
        source: z.string().min(1).max(120),
        requests: z
          .array(
            z.object({
              episodeId: z.string(),
              note: z.string().max(2000).optional(),
              proposal: z.object({
                kind: z.literal("transcript"),
                durationS: z.number().nonnegative(),
                model: z.string(),
                pipeline: z.string(),
                segments: z
                  .array(
                    z.object({
                      start: z.number().nonnegative(),
                      end: z.number().nonnegative(),
                      text: z.string(),
                      lang: z.string().optional(),
                      logprob: z.number().optional(),
                      words: wordTimings,
                      unclear: z.literal(true).optional(),
                      backed: z.enum(["lyrics", "model", "ear"]).optional(),
                    }),
                  )
                  .min(1),
              }),
              evidence: z
                .object({
                  sharedAudio: z
                    .array(
                      z.object({
                        otherEpisodeId: z.string(),
                        otherEpisodeName: z.string(),
                        from: z.number(),
                        to: z.number(),
                        otherFrom: z.number(),
                        otherTo: z.number(),
                        tempo: z.number(),
                        semitones: z.number(),
                        votes: z.number(),
                      }),
                    )
                    .optional(),
                  checks: transcriptChecks.optional(),
                })
                .optional(),
            }),
          )
          .min(1)
          .max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return submitEditRequests(ctx.db, {
        batchLabel: input.batchLabel,
        source: input.source,
        requests: input.requests.map((r) => ({
          episodeId: r.episodeId,
          kind: "transcript" as const,
          proposal: r.proposal,
          evidence: r.evidence,
          note: r.note,
        })),
      });
    }),
  /**
   * What the submitting side needs in order not to send the same work twice:
   * which episodes already have a transcript here, and which already have a
   * proposal waiting.
   */
  "internal.transcriptStatus": authenticatedProcedure.query(async ({ ctx }) => {
    const [published, open] = await Promise.all([
      transcriptsCollection(ctx.db)
        .find({}, { projection: { revision: 1 } })
        .toArray(),
      editRequestsCollection(ctx.db)
        .find({ status: "open", kind: "transcript" }, { projection: { episodeId: 1 } })
        .toArray(),
    ]);
    return {
      published: published.map((t) => ({
        episodeId: t._id.toString(),
        revision: t.revision,
      })),
      openRequests: open.map((r) => r.episodeId.toString()),
    };
  }),
  "admin.editRequestBatches": authenticatedProcedure.query(async ({ ctx }) => {
    return listBatches(ctx.db);
  }),
  "admin.editRequests": authenticatedProcedure
    .input(
      z
        .object({
          batchId: z.string().optional(),
          status: z.enum(["open", "applied", "rejected"]).optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      return listEditRequests(ctx.db, input ?? {});
    }),
  "admin.editRequest": authenticatedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      return getEditRequest(ctx.db, input.id);
    }),
  "admin.updateEditRequest": authenticatedProcedure
    .input(
      z.object({
        id: z.string(),
        note: z.string().max(2000).optional(),
        status: z.enum(["open", "rejected"]).optional(),
        segments: z
          .array(
            z.object({
              start: z.number().nonnegative(),
              end: z.number().nonnegative(),
              text: z.string(),
              lang: z.string().optional(),
              logprob: z.number().optional(),
              words: wordTimings,
              unclear: z.literal(true).optional(),
              backed: z.enum(["lyrics", "model", "ear"]).optional(),
            }),
          )
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...patch } = input;
      return updateEditRequest(ctx.db, id, patch);
    }),
  /** What was playing at one moment — the tools panel beside the transcript. */
  "admin.editRequestHint": authenticatedProcedure
    .input(z.object({ id: z.string(), at: z.number().nonnegative() }))
    .query(async ({ ctx, input }) => {
      return editRequestHint(ctx.db, input.id, input.at);
    }),
  /** A blind sample of a transcript's lines to listen to, and the verdicts so far. */
  "admin.lineCheckSet": authenticatedProcedure
    .input(z.object({ id: z.string(), size: z.number().int().min(1).max(200).optional() }))
    .query(async ({ ctx, input }) => {
      return getCheckSet(ctx.db, input.id, input.size ?? CHECK_SIZE);
    }),
  /** Right, wrong or not sure, for one line someone listened to. */
  "admin.saveLineCheck": authenticatedProcedure
    .input(
      z.object({
        id: z.string(),
        key: z.string(),
        verdict: z.enum(["right", "wrong", "unsure"]),
        fix: z.string().max(2000).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...check } = input;
      return saveLineCheck(ctx.db, id, check);
    }),
  /** Transcripts in progress, each with what the checks so far add up to. */
  "admin.drafts": authenticatedProcedure.query(async ({ ctx }) => listDrafts(ctx.db)),
  "admin.draft": authenticatedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => getDraft(ctx.db, input.id)),
  /** A few song lines from a draft to listen to, and the verdicts so far. */
  "admin.spotCheckSet": authenticatedProcedure
    .input(z.object({ id: z.string(), size: z.number().int().min(1).max(200).optional() }))
    .query(async ({ ctx, input }) => getSpotCheckSet(ctx.db, input.id, input.size ?? SPOT_SIZE)),
  "admin.saveSpotCheck": authenticatedProcedure
    .input(
      z.object({
        id: z.string(),
        key: z.string(),
        verdict: z.enum(["right", "wrong", "unsure"]),
        fix: z.string().max(2000).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...check } = input;
      return saveSpotCheck(ctx.db, id, check);
    }),
  /** Each kind of line, how many there are, and how often sampling found them wrong. */
  "admin.sampleOverview": authenticatedProcedure.query(async ({ ctx }) => sampleOverview(ctx.db)),
  "admin.sampleSet": authenticatedProcedure
    .input(z.object({ kind: z.enum(LINE_KINDS as [LineKind, ...LineKind[]]), episodeId: z.string().optional() }))
    .query(async ({ ctx, input }) => getSampleSet(ctx.db, input.kind, input.episodeId)),
  "admin.saveSampleCheck": authenticatedProcedure
    .input(
      z.object({
        kind: z.enum(LINE_KINDS as [LineKind, ...LineKind[]]),
        episodeId: z.string(),
        key: z.string(),
        verdict: z.enum(["right", "wrong", "unsure"]),
        fix: z.string().max(2000).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => saveSampleCheck(ctx.db, input)),
  /** A blind, by-ear comparison of speech models: the items and the picks so far. */
  "admin.compareSet": authenticatedProcedure
    .input(z.object({ set: z.string() }))
    .query(async ({ ctx, input }) => getCompareSet(ctx.db, input.set)),
  "admin.compareResults": authenticatedProcedure
    .input(z.object({ set: z.string() }))
    .query(async ({ ctx, input }) => compareResults(ctx.db, input.set)),
  "admin.saveComparePick": authenticatedProcedure
    .input(z.object({ id: z.string(), pick: z.union([z.number().int().min(0), z.enum(["none", "unsure"])]) }))
    .mutation(async ({ ctx, input }) => saveComparePick(ctx.db, input.id, input.pick)),
  "admin.applyEditRequest": authenticatedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      return applyEditRequest(ctx.db, input.id);
    }),
  /** Transcripts waiting to go live, with what backs each one. */
  "admin.transcriptQueue": authenticatedProcedure.query(async ({ ctx }) =>
    listTranscriptQueue(ctx.db),
  ),
  "admin.holdEditRequest": authenticatedProcedure
    .input(z.object({ id: z.string(), held: z.boolean() }))
    .mutation(async ({ ctx, input }) => setHeld(ctx.db, input.id, input.held)),
  "admin.applyEditRequests": authenticatedProcedure
    .input(z.object({ ids: z.array(z.string()).min(1).max(10) }))
    .mutation(async ({ ctx, input }) => applyRequests(ctx.db, input.ids)),
  "admin.applyEditRequestBatch": authenticatedProcedure
    .input(z.object({ batchId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      return applyBatch(ctx.db, input.batchId);
    }),
  "episode.getTranscript": publicProcedure
    .input(z.object({ episodeId: z.string() }))
    .query(async ({ ctx, input }) => {
      if (!ObjectId.isValid(input.episodeId)) return null;
      const doc = await transcriptsCollection(ctx.db).findOne({
        _id: new ObjectId(input.episodeId),
      });
      return doc ? transcriptProjection(doc) : null;
    }),
  /**
   * Which episodes have a transcript at all. Small enough to fetch once and
   * cache, which is what lets the list mark them without a request per row.
   */
  "transcripts.available": publicProcedure.query(async ({ ctx }) => {
    const rows = await transcriptsCollection(ctx.db)
      .find({}, { projection: { _id: 1 } })
      .toArray();
    return rows.map((r) => r._id.toString());
  }),
  /**
   * Lines matching a phrase, across every published transcript. Server-side
   * on purpose: the episode search index is cached in the browser, but the
   * transcripts are two orders of magnitude bigger and never will be.
   */
  "transcripts.search": publicProcedure
    .input(z.object({ q: z.string() }))
    .query(async ({ ctx, input }) => {
      return searchTranscripts(ctx.db, input.q);
    }),
  "episode.getFakeStreamUrl": publicProcedure
    .input(
      z.object({
        episodeId: z.string(),
      }),
    )
    .query(async ({ input }) => {
      const { episodeId } = input;

      const timeStr = new Date().getTime();

      console.log({ episodeId });

      const fakeEpisodeUrls = {
        stream_url: `/_test/iL2cZd7Gy8Ol.128.mp3?rand=${timeStr}`,
      };

      return fakeEpisodeUrls;
    }),
});

export type EpisodeRouter = typeof episodeRouter;
