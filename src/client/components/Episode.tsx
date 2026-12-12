import React, { useState } from "react";
import cx from "classnames";
import { formatDate, formatTimeSecs } from "../helpers";
import {
  BarsArrowDown,
  BarsArrowUp,
  HeartFilled,
  HeartOutline,
  IconDotsHorizontal,
  IconSpeaker,
} from "./Icons";
import { usePlayEpisodeMutation } from "../EpisodesScreen/useEpisodesScreenState";
import { usePlayerPlaying } from "../EpisodesScreen/PlayerStore";
import { EpisodeProjection } from "@/server/router";
import {
  EpisodeTracksList,
  trackStartSecs,
  useEpisodeTracks,
} from "../EpisodesScreen/EpisodeModalSheet";
import { Cross2Icon } from "@radix-ui/react-icons";
import { cn } from "@/lib/utils";
import {
  EpisodeTranscriptList,
  SCROLL_FADE,
  useHasTranscript,
} from "../EpisodesScreen/EpisodeTranscript";
import { AnimatePresence, motion } from "motion/react";
import { useMedia } from "../infra/useMedia";

export type EpisodeProps = {
  episode: EpisodeProjection;
  selected?: boolean;
  favorite?: boolean;
  onFavoriteClick?: () => void;
  onOptionsClick?: () => void;
} & React.HTMLAttributes<HTMLDivElement>;

/**
 * Selecting an episode changes state the whole list subscribes to, which used
 * to re-render all ~785 rows and block the main thread for most of a second —
 * long enough that the sheet appeared to hang before animating in.
 *
 * Only two rows ever actually change: the one being left and the one being
 * picked. The handlers are excluded from the comparison because they're new
 * closures on every parent render; what they close over is stores and query
 * data that are stable for the life of a row.
 */
export const Episode = React.memo(
  EpisodeRow,
  (prev, next) =>
    prev.episode === next.episode &&
    prev.selected === next.selected &&
    prev.favorite === next.favorite,
);

function EpisodeRow(props: EpisodeProps) {
  const [showPanel, setShowPanel] = useState(false);

  const {
    episode: episode,
    selected: selected = false,
    onClick,
    favorite = false,
    onFavoriteClick = () => {},
    onOptionsClick = () => {},
  } = props;

  return (
    <>
      <div
        data-episode-id={episode.id}
        className="episode-row flex h-full w-full items-stretch"
      >
        <div
          onClick={onClick}
          className={cx(
            "flex w-full cursor-pointer items-center justify-between border border-transparent p-3 text-left md:rounded-lg",
            "active:bg-slate-50 md:hover:border md:hover:border-gray-100 md:hover:bg-slate-50",
            "group transition-colors duration-75 focus:outline-none",
          )}
        >
          <div className="flex items-center justify-start text-left">
            <div className="flex w-full items-center">
              <div className="relative h-16 w-16 flex-shrink-0 overflow-hidden rounded-lg">
                <img
                  loading={"lazy"}
                  className="h-full w-full bg-gray-200"
                  src={episode.artworkUrl}
                  alt={episode.name}
                />
                {selected && <AlbumArtOverlay />}
              </div>
              <div className="ml-2 md:flex md:flex-col-reverse">
                <div className="text-sm text-gray-700 md:text-base">
                  <span>{formatDate(episode.releasedAt)}</span>
                  <span className="mx-1 inline-block md:hidden">&bull;</span>
                  <span className="inline-block md:hidden">
                    {formatTimeSecs(episode.duration)}
                  </span>
                </div>
                <div
                  className={cx(
                    "flex items-start space-x-[4px]",
                    "md:text-lg",
                    {
                      "text-accent": selected,
                    },
                  )}
                >
                  {selected && (
                    <div className="shrink-0">
                      <PlayingAnimation />
                    </div>
                  )}
                  <div className="font-bold leading-tight">{episode.name}</div>
                </div>
              </div>
            </div>
          </div>
          <div className="hidden items-center justify-end space-x-8 md:flex">
            <div className="w-full flex space-x-3">
              {selected && (
                <PanelToggle
                  episodeId={episode.id}
                  open={showPanel}
                  onToggle={() => setShowPanel((open) => !open)}
                />
              )}

              <button
                className={cx(
                  "inline-block rounded-full p-2",
                  "transition-all duration-200 ease-in-out",
                  "hover:bg-gray-200",
                  "focus:outline-none",
                  "opacity-0 group-hover:opacity-100",
                  favorite && "text-accent opacity-100",
                )}
                title={favorite ? "Remove from favorites" : "Add to favorites"}
                onClick={(e) => {
                  e.stopPropagation();
                  onFavoriteClick();
                }}
              >
                {favorite ? (
                  <HeartFilled className="h-5 w-5 fill-current" />
                ) : (
                  <HeartOutline className="h-5 w-5 stroke-current" />
                )}
              </button>
            </div>

            <span className="ml-">{formatTimeSecs(episode.duration)}</span>
          </div>
        </div>
        <div className="flex md:hidden">
          <button
            className={cx(
              "flex h-full w-full items-center pl-2 pr-3",
              "active:bg-slate-50",
              "focus:outline-none",
            )}
            onClick={() => onOptionsClick()}
          >
            <IconDotsHorizontal className="h-5 w-5 stroke-current " />
          </button>
        </div>
      </div>
      <AnimatePresence>
        {selected && showPanel && <EpisodePanel episodeId={episode.id} />}
      </AnimatePresence>
    </>
  );
}

/**
 * The chevron that opens a set's panel — its cue sheet, its transcript, or
 * both — under its row.
 *
 * Only the playing row renders one, because asking whether a set has tracks
 * is a query, and a query per row is 785 live subscriptions to the cache for
 * an answer 784 of them never show. Whether a transcript exists comes from
 * one catalogue-wide list, so that half of the question is free.
 */
function PanelToggle({
  episodeId,
  open,
  onToggle,
}: {
  episodeId: string;
  open: boolean;
  onToggle: () => void;
}) {
  // The same two hooks the panel asks, so the two conditions cannot drift
  // apart and leave a toggle that opens nothing, or a panel that cannot be
  // opened.
  const { hasTracks, loaded } = useEpisodeTracks(episodeId);
  const hasTranscript = useHasTranscript(episodeId);

  // The transcript list is one catalogue-wide query that settles early, so
  // rendering on it alone would claim "View transcript" for a few frames on
  // an episode that turns out to have both.
  if (!loaded) {
    return null;
  }

  if (!hasTracks && !hasTranscript) {
    return null;
  }

  // Says what opening will actually get, rather than "tracks" for an episode
  // whose panel is a transcript.
  const title = open
    ? "Close panel"
    : hasTracks && hasTranscript
      ? "View tracks and transcript"
      : hasTracks
        ? "View tracks"
        : "View transcript";

  return (
    <button
      className={cx(
        "inline-block rounded-full p-2",
        "transition-all duration-200 ease-in-out opacity-0",
        "focus:outline-none hover:bg-gray-200 group-hover:opacity-100",
        open && "!opacity-100",
      )}
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      {open ? (
        <BarsArrowUp className="h-5 w-5 fill-current" />
      ) : (
        <BarsArrowDown className="h-5 w-5 stroke-current" />
      )}
    </button>
  );
}

/**
 * The set's cue sheet or transcript, laid out under the row it belongs to.
 *
 * Desktop only — on a phone both are already in the sheet. It used to be
 * hidden with a class, which still built the whole ~600-node tracklist a
 * second time on every tap, so it asks the viewport instead. The question is
 * asked here rather than in the row because only the open row should be
 * holding a media query listener; asking in the row would mean 785 of them.
 */
function EpisodePanel({ episodeId }: { episodeId: string }) {
  const isWideScreen = useMedia("(min-width: 768px)");
  const { data: tracks, hasTracks } = useEpisodeTracks(episodeId);
  const hasTranscript = useHasTranscript(episodeId);

  // The tracklist is the panel, as it always was; the transcript is a card
  // that slides in beside it when asked for, and goes away again with its own
  // close. No switch: on a wide screen there is room for both at once.
  // No reset-on-episode-change effect, unlike the sheet: each row owns its own
  // panel and only the selected row renders one.
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  // An episode with a transcript and no tracklist has nothing else to show.
  const showTranscript = hasTranscript && (transcriptOpen || !hasTracks);

  if (!isWideScreen) {
    return null;
  }

  if (!hasTracks && !hasTranscript) {
    return null;
  }

  return (
    <motion.div
      transition={{ type: "spring", mass: 0.15, duration: 0.02 }}
      initial={{ height: 0 }}
      animate={{ height: "auto" }}
      exit={{ height: 0 }}
      className="relative flex max-h-[calc(100vh*0.6)] flex-col origin-top overflow-hidden rounded-lg bg-accent"
    >
      <div
        className={cn(
          "grid min-h-0 flex-1",
          showTranscript && "h-[calc(100vh*0.6)] gap-1.5 pr-3",
        )}
        style={{
          gridTemplateColumns: !hasTracks
            ? "minmax(0,1fr)"
            : showTranscript
              ? "minmax(0,1fr) minmax(0,1.7fr)"
              : "minmax(0,1fr) 0fr",
        }}
      >
        {hasTracks && (
          <div className="relative min-h-0 overflow-y-auto">
            <EpisodeTracksList
              key={episodeId}
              episodeId={episodeId}
              headerAction={
                hasTranscript && !showTranscript ? (
                  <button
                    onClick={() => setTranscriptOpen(true)}
                    className="-my-1 rounded-md px-2 py-1 text-[13px] font-semibold text-white/65 hover:bg-white/10 hover:text-white focus:outline-none"
                  >
                    Transcript ›
                  </button>
                ) : null
              }
            />
          </div>
        )}
        {showTranscript && (
          <div className="my-3 flex min-h-0 flex-col rounded-lg bg-white/15 animate-in fade-in slide-in-from-right-4 duration-300">
            <div className="flex shrink-0 items-center justify-between pb-1 pl-7 pr-2 pt-2">
              <div className="text-[15px] font-bold text-white">Transcript</div>
              {hasTracks && (
                <button
                  onClick={() => setTranscriptOpen(false)}
                  aria-label="Close transcript"
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-black/25 text-white hover:bg-black/40 focus:outline-none"
                >
                  <Cross2Icon />
                </button>
              )}
            </div>
            <div className={cn("relative min-h-0 flex-1 overflow-y-auto", SCROLL_FADE)}>
              <EpisodeTranscriptList
                key={episodeId}
                episodeId={episodeId}
                size="lg"
                trackStarts={trackStartSecs(tracks)}
              />
            </div>
          </div>
        )}
      </div>
    </motion.div>
  );
}

export function PlayingAnimation() {
  const isPlaying = usePlayerPlaying();

  return (
    <div className="grid h-[16px] w-[11px] grid-cols-3 items-end gap-px pt-1 md:h-[17px] md:w-[14px] md:grid-cols-5 md:pt-0">
      {isPlaying ? (
        <>
          <div className="current-track-animation h-5/6 origin-bottom bg-accent transition-colors"></div>
          <div className="current-track-animation h-full origin-bottom bg-accent transition-colors [animation-delay:-70ms] [animation-duration:420ms_!important]"></div>
          <div className="current-track-animation-1 h-full origin-bottom bg-accent transition-colors [animation-delay:-200ms] [animation-duration:580ms_!important]"></div>
          <div className="current-track-animation hidden h-4/5 origin-bottom bg-accent transition-colors [animation-delay:100ms] md:block"></div>
          <div className="current-track-animation-1 hidden h-3/4 origin-bottom bg-accent transition-colors [animation-delay:-70ms] [animation-duration:420ms_!important] md:block"></div>
        </>
      ) : (
        <>
          <div className="h-1/6 origin-bottom bg-accent transition-colors"></div>
          <div className="h-1/6 origin-bottom bg-accent transition-colors [animation-delay:-70ms] [animation-duration:420ms_!important]"></div>
          <div className="h-1/6 origin-bottom bg-accent transition-colors [animation-delay:-200ms] [animation-duration:580ms_!important]"></div>
          <div className="hidden h-1/6 origin-bottom bg-accent transition-colors [animation-delay:100ms] md:block"></div>
          <div className="hidden h-1/6 origin-bottom bg-accent transition-colors [animation-delay:-70ms] [animation-duration:420ms_!important] md:block"></div>
        </>
      )}
    </div>
  );
}

function AlbumArtOverlay() {
  const { isPending } = usePlayEpisodeMutation();

  return (
    <div className="absolute inset-0 flex items-center justify-center">
      <div className="absolute inset-0 bg-accent opacity-75" />
      <div className="relative rounded-full bg-white p-1 leading-none text-accent hover:shadow-sm">
        {isPending ? (
          <svg
            viewBox="0 0 20 20"
            xmlns="http://www.w3.org/2000/svg"
            className="h-8 w-8 animate-ping p-1"
          >
            <circle cx="10" cy="10" r="9" fill="currentColor" />
          </svg>
        ) : (
          <IconSpeaker className="relative block h-6 w-6 fill-current" />
        )}
        {/* <PauseIcon className="fill-current w-6 h-6" /> */}
      </div>
    </div>
  );
}
