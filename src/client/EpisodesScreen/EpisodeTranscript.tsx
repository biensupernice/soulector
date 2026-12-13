import { useEffect, useMemo, useRef, useState } from "react";
import { trpc } from "@/utils/trpc";
import { cn } from "@/lib/utils";
import { formatTimeSecs } from "../helpers";
import { useEpisodePlayhead } from "./useEpisodesScreenState";
import { getScrollParent } from "./scrollParent";
import { wordStarts, wordsSpokenBy } from "@/lib/transcriptWords";
import type { WordTimings } from "@/lib/transcriptWords";
import type { TranscriptSegment } from "@/server/transcripts";

/**
 * The current line, with the words that have been said so far lit and the rest
 * still dim.
 *
 * Only the line being spoken is broken into words. Every other line is a
 * single span, because a two-hour episode is ten thousand words and rendering
 * one element each would be ten thousand nodes to hand a phone for a
 * distinction nobody can see — a line that has already passed is uniformly
 * behind the playhead, and one still to come is uniformly ahead.
 *
 * Each word carries its own colour transition, so the lighting sweeps along
 * the line as it is spoken instead of the whole line switching at once.
 */
function SpokenWords({
  segment,
  atSecs,
}: {
  segment: { start: number; text: string; words?: WordTimings };
  atSecs: number;
}) {
  const starts = useMemo(
    () => wordStarts(segment.start, segment.words),
    [segment.start, segment.words],
  );

  // Transcripts published before word timings were carried through have none,
  // and a line typed by a reviewer never will. They light all at once, which is
  // what this did for every line until now.
  if (!segment.words || starts.length === 0) return <>{segment.text}</>;

  // The timings belong to the words as the transcriber heard them, and the
  // line may since have been corrected ("Joe K." to "Joe Kay."). Show the
  // corrected words with the heard timings when they still line up one for
  // one; when a fix changed the word count they don't, so light the line
  // whole rather than show it reverting to the uncorrected words.
  const shown = segment.text.split(/\s+/).filter(Boolean);
  if (shown.length !== segment.words.w.length) return <>{segment.text}</>;

  const spoken = wordsSpokenBy(starts, atSecs);

  return (
    <>
      {shown.map((word, i) => (
        <span
          key={i}
          className={cn(
            "transition-colors duration-300",
            i < spoken ? "text-white" : "text-white/40",
          )}
        >
          {word}
          {i < shown.length - 1 ? " " : ""}
        </span>
      ))}
    </>
  );
}

/**
 * A stretch whose words the checks couldn't stand behind.
 *
 * Kept in place rather than left out, so the timeline keeps its shape: reading
 * along never jumps, and a tap still plays what was said.
 *
 * A short one is a line we can't vouch for, and says so the way closed
 * captions do: "[unclear]". A long one inside the tracklist is a song with no
 * lyrics to check against, and reads as music: three notes that fill as it
 * plays, so you can see how far through it you are without it looking like
 * something loading.
 */
const MUSIC_FROM_S = 10;

function isMusicStretch(
  segment: { start: number; end: number },
  firstTrackStart: number | undefined,
) {
  return (
    firstTrackStart !== undefined &&
    segment.start >= firstTrackStart &&
    segment.end - segment.start >= MUSIC_FROM_S
  );
}

function UnclearStretch({
  segment,
  isCurrent,
  isPast,
  isMusic,
  atSecs,
  big,
}: {
  segment: { start: number; end: number };
  isCurrent: boolean;
  isPast: boolean;
  isMusic: boolean;
  atSecs: number;
  big: boolean;
}) {
  const tone = isCurrent
    ? "text-white/80"
    : isPast
      ? "text-white/50"
      : "text-white/35";

  if (!isMusic) {
    return (
      <span
        className={cn(
          "font-semibold transition-colors duration-500",
          big ? "text-lg" : "text-[15px]",
          tone,
        )}
      >
        [unclear]
      </span>
    );
  }

  const played = isPast
    ? 1
    : isCurrent
      ? Math.min(1, Math.max(0, (atSecs - segment.start) / (segment.end - segment.start)))
      : 0;
  return (
    <span
      aria-hidden
      className={cn(
        "flex gap-3 py-0.5 leading-none transition-colors duration-500",
        big ? "text-[26px]" : "text-[22px]",
        tone,
      )}
    >
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="transition-opacity duration-300"
          // Each note fills over its own third of the stretch.
          style={{ opacity: 0.3 + 0.7 * Math.min(1, Math.max(0, played * 3 - i)) }}
        >
          ♪
        </span>
      ))}
    </span>
  );
}

function formatStretchLength(secs: number) {
  if (secs < 90) return `${Math.round(secs / 5) * 5} seconds`;
  return `${Math.round(secs / 60)} minutes`;
}

/**
 * Reading along with an episode.
 *
 * These are two-hour DJ sets, and what gets said between the records — who is
 * guesting, where a record came from, what it is called — has until now only
 * existed as audio. The transcript makes it text you can read, scroll back
 * through, and tap to jump to.
 *
 * Machine-made and then reviewed by hand before publishing, which is why a
 * transcript exists for some episodes and not others: nothing appears here
 * until someone has passed it.
 */

/**
 * Which episodes have a transcript at all.
 *
 * One list of ids for the whole catalogue, so a row can show the badge without
 * a request of its own. Held for the session — publishing happens in batches,
 * by hand, and a new one appearing three seconds sooner is worth nothing
 * against a request per episode.
 */
export function useTranscriptAvailability() {
  const { data } = trpc["transcripts.available"].useQuery(undefined, {
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  return useMemo(() => new Set(data ?? []), [data]);
}

export function useHasTranscript(episodeId: string) {
  return useTranscriptAvailability().has(episodeId);
}

export function useEpisodeTranscript(episodeId: string, enabled = true) {
  const { data, status } = trpc["episode.getTranscript"].useQuery(
    { episodeId },
    {
      enabled,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  );

  return {
    data,
    loaded: status === "success",
    hasTranscript: status === "success" && !!data && data.segments.length > 0,
  };
}

/**
 * Search every published transcript for a phrase.
 *
 * Unlike the episode and tracklist search, this one is a request. The episode
 * index is a couple of megabytes and lives in the browser; the transcripts are
 * a hundred times that and always will, so the searching happens where they
 * are. Which makes the debounce load-bearing rather than a nicety.
 */
const TRANSCRIPT_SEARCH_DEBOUNCE_MS = 300;
const MIN_TRANSCRIPT_QUERY = 3;

export function useTranscriptSearch(query: string) {
  const trimmed = query.trim();
  const [debounced, setDebounced] = useState("");

  useEffect(() => {
    const id = setTimeout(() => setDebounced(trimmed), TRANSCRIPT_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [trimmed]);

  const enabled = debounced.length >= MIN_TRANSCRIPT_QUERY;
  const { data, isFetching } = trpc["transcripts.search"].useQuery(
    { q: debounced },
    {
      enabled,
      staleTime: 5 * 60 * 1000,
      // Keep the previous hits on screen while the next query lands, so
      // typing does not empty the list between keystrokes.
      placeholderData: (previous) => previous,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  );

  return {
    hits: enabled ? (data ?? []) : [],
    // Only while there is nothing to show — a spinner over stale results that
    // are about to be replaced by near-identical ones just flickers.
    loading: enabled && isFetching && !data,
  };
}

/**
 * A soft edge where a scrolling list meets something that stays put.
 *
 * Text that scrolls up to a fixed control and is cut off flat reads as a
 * mistake; fading it out over the last stretch says "there is more, it went
 * under here", the way Spotify's lyrics card does at both ends. Put on the
 * scroll container itself, so the fade stays at the edges as the list moves.
 */
export const SCROLL_FADE =
  "[mask-image:linear-gradient(to_bottom,transparent,#000_24px,#000_calc(100%-32px),transparent)]";

/**
 * Where each song starts, as the index of the first line said after it.
 *
 * The only mark a new song gets is a little extra space above that line:
 * the tracklist already says what it is, and anything louder in the middle
 * of the words read as noise.
 */
function songStartLines(
  segments: { start: number }[],
  trackStarts: number[],
) {
  const out = new Set<number>();
  const starts = [...trackStarts].sort((a, b) => a - b);
  let i = 0;
  for (const t of starts) {
    while (i < segments.length && segments[i].start < t) i++;
    // A track starting before the first line needs no space above it.
    if (i > 0 && i < segments.length) out.add(i);
  }
  return out;
}

/**
 * The transcript, following the playhead.
 *
 * Binary search rather than a scan: a two-hour episode is a few thousand
 * lines and this re-runs on every progress tick, several times a second.
 */
function currentLineIndex(segments: { start: number }[], atSecs: number) {
  let lo = 0;
  let hi = segments.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].start <= atSecs) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

export function EpisodeTranscriptList({
  episodeId,
  size = "md",
  trackStarts = [],
  preview,
}: {
  episodeId: string;
  /** "lg" on a wide screen, where there is room for bigger lines. */
  size?: "md" | "lg";
  /** Seconds at which each track starts, to leave a gap where songs change. */
  trackStarts?: number[];
  /**
   * A transcript that isn't published yet, shown exactly as it will be: the
   * review screen's preview. It brings its own lines and its own playhead,
   * because there is nothing to fetch and nothing playing.
   */
  preview?: {
    segments: TranscriptSegment[];
    atSecs: number;
    onSeek: (secs: number) => void;
  };
}) {
  // Follows only its own episode: on desktop a panel can be open on a set
  // that isn't playing, and that one shouldn't light up someone else's lines.
  const playhead = useEpisodePlayhead(episodeId);
  const atSecs = preview
    ? preview.atSecs
    : playhead.progressMs === null
      ? -1
      : playhead.progressMs / 1000;
  const seekTo = preview ? preview.onSeek : playhead.seekTo;
  const fetched = useEpisodeTranscript(episodeId, !preview);
  const loaded = preview ? true : fetched.loaded;
  const data = preview ? { segments: preview.segments } : fetched.data;

  const segments = loaded && data ? data.segments : [];
  const songStarts = useMemo(
    () => songStartLines(segments, trackStarts),
    // trackStarts is a fresh array each render; its contents are what count.
    [segments, trackStarts.join(",")],
  );
  const firstTrackStart = trackStarts.length ? Math.min(...trackStarts) : undefined;
  const currentIndex = useMemo(
    () => currentLineIndex(segments, atSecs),
    [segments, atSecs],
  );

  const currentRef = useRef<HTMLButtonElement | null>(null);
  const hasCenteredRef = useRef(false);
  const scrolledAtRef = useRef(0);

  /**
   * Reading along means the current line stays put and the text moves past it,
   * so it is centred on every change rather than only when it falls off the
   * edge. That fights anyone who scrolls back to re-read something, so a touch
   * of the scrollbar buys a few seconds of being left alone.
   */
  useEffect(() => {
    const el = currentRef.current;
    if (currentIndex < 0 || !el) return;
    const container = getScrollParent(el);
    if (!container) return;

    const onScroll = () => { scrolledAtRef.current = Date.now(); };
    container.addEventListener("wheel", onScroll, { passive: true });
    container.addEventListener("touchmove", onScroll, { passive: true });
    return () => {
      container.removeEventListener("wheel", onScroll);
      container.removeEventListener("touchmove", onScroll);
    };
  }, [currentIndex]);

  useEffect(() => {
    if (currentIndex < 0) return;
    if (Date.now() - scrolledAtRef.current < 6000) return;

    const el = currentRef.current;
    if (!el) return;
    const container = getScrollParent(el);
    if (!container) return;

    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const delta =
      elRect.top - containerRect.top - (container.clientHeight - elRect.height) / 2;
    // Under a couple of pixels is the line already being where it should be;
    // asking for that scroll only interrupts a smooth one already running.
    if (Math.abs(delta) < 2) return;

    const isFirst = !hasCenteredRef.current;
    hasCenteredRef.current = true;
    container.scrollTo({
      top: container.scrollTop + delta,
      behavior: isFirst ? "auto" : "smooth",
    });
  }, [currentIndex]);

  if (!loaded) {
    return (
      <div className="px-4 py-6 text-sm text-white/60">Loading transcript…</div>
    );
  }
  if (segments.length === 0) return null;

  const big = size === "lg";

  return (
    <div className={cn("relative w-full text-white", big ? "py-6" : "py-3")}>
      {segments.map((segment, i) => {
        const isCurrent = i === currentIndex;
        const isPast = i < currentIndex;
        const isMusic = !!segment.unclear && isMusicStretch(segment, firstTrackStart);
        return (
          <button
            key={`${segment.start}-${i}`}
            ref={isCurrent ? currentRef : undefined}
            onClick={() => seekTo(segment.start)}
            className={cn(
              "block w-full text-left focus:outline-none",
              // What has been said is near-white, what is still to come is
              // dim white, and the line being said is the brightest thing on
              // the card. Not Spotify's dark text: every accent the artwork
              // gives is deep, and black on it all but disappears.
              "font-bold tracking-[-0.01em] transition-colors duration-500",
              big
                ? "max-w-[40rem] px-7 py-[7px] text-2xl leading-[1.22]"
                : "px-4 py-1.5 text-[19px] leading-[1.22]",
              songStarts.has(i) && (big ? "mt-7" : "mt-6"),
              isCurrent
                ? "text-white"
                : isPast
                  ? "text-white/90 hover:text-white"
                  : "text-white/45 hover:text-white/70",
            )}
            title={`Play from ${formatTimeSecs(segment.start)}`}
            aria-label={
              !segment.unclear
                ? undefined
                : isMusic
                  ? `Music, ${formatStretchLength(segment.end - segment.start)}, ${formatTimeSecs(segment.start)}. Play from here`
                  : `Unclear, ${formatTimeSecs(segment.start)}. Play from here`
            }
          >
            {segment.unclear ? (
              <UnclearStretch
                segment={segment}
                isCurrent={isCurrent}
                isPast={isPast}
                isMusic={isMusic}
                atSecs={atSecs}
                big={big}
              />
            ) : isCurrent ? (
              <SpokenWords segment={segment} atSecs={atSecs} />
            ) : (
              segment.text
            )}
          </button>
        );
      })}

      {/* Said plainly, because a transcript that reads oddly should look like
          a machine's work rather than something the show got wrong. */}
      <p
        className={cn(
          "mt-6 text-[11px] leading-relaxed text-white/50",
          big ? "max-w-[40rem] px-7" : "px-4",
        )}
      >
        {segments.some((s) => s.unclear)
          ? "Transcribed automatically and cross-checked. Where the checks couldn’t agree on the words, the line is marked unclear — tap it to listen."
          : "Transcribed automatically and checked by hand. Lyrics and names may still be wrong."}
      </p>
    </div>
  );
}
