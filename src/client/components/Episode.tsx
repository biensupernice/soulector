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
  PanelTabs,
  useEpisodeTracks,
} from "../EpisodesScreen/EpisodeModalSheet";
import {
  EpisodeTranscriptList,
  useHasTranscript,
} from "../EpisodesScreen/EpisodeTranscript";
import { AnimatePresence, motion } from "motion/react";
import { useMedia } from "../infra/useMedia";
import { useEpisodeAccent } from "../EpisodesScreen/useEpisodeAlbumArtColors";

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
              <PanelToggle
                episodeId={episode.id}
                selected={selected}
                open={showPanel}
                onToggle={() => setShowPanel((open) => !open)}
              />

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
        {showPanel && <EpisodePanel episodeId={episode.id} />}
      </AnimatePresence>
    </>
  );
}

/**
 * The button that opens a set's panel — its cue sheet, its transcript, or
 * both — under its row, whether or not the set is playing.
 *
 * Asking whether a set has tracks is a query, and a query per row would be
 * 785 live subscriptions for answers nobody looks at. So only the playing
 * row asks up front (and hides the button when there is nothing to show);
 * every other row offers it on hover and asks when it is opened.
 */
function PanelToggle({
  episodeId,
  selected,
  open,
  onToggle,
}: {
  episodeId: string;
  selected: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  if (selected) {
    return (
      <SelectedPanelToggle episodeId={episodeId} open={open} onToggle={onToggle} />
    );
  }
  return (
    <PanelToggleButton
      open={open}
      title={open ? "Close panel" : "View tracks"}
      onToggle={onToggle}
    />
  );
}

function SelectedPanelToggle({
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

  // An open panel keeps its button, so it can always be closed.
  if (!hasTracks && !hasTranscript && !open) {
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

  return <PanelToggleButton open={open} title={title} onToggle={onToggle} />;
}

function PanelToggleButton({
  open,
  title,
  onToggle,
}: {
  open: boolean;
  title: string;
  onToggle: () => void;
}) {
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
  const { hasTracks, loaded } = useEpisodeTracks(episodeId);
  const hasTranscript = useHasTranscript(episodeId);
  // The panel can be open on a set that isn't playing, so it takes its colour
  // from its own artwork, not from the page's accent, which follows the player.
  const accent = useEpisodeAccent(episodeId);

  const [panel, setPanel] = useState<"tracks" | "transcript">("tracks");
  // No reset-on-episode-change effect, unlike the sheet: the sheet is one
  // component reused across episodes, but each row owns its own panel and
  // only the selected row renders one, so a different episode means this
  // component mounting fresh rather than living on with a stale choice.

  // What is actually shown, which is not always what was picked: an episode
  // may have only one of the two, or neither.
  const shown =
    panel === "transcript" && hasTranscript
      ? "transcript"
      : hasTracks
        ? "tracks"
        : hasTranscript
          ? "transcript"
          : null;

  if (!isWideScreen) {
    return null;
  }

  if (!loaded) {
    return null;
  }

  const style = accent
    ? ({ "--accent": accent } as React.CSSProperties)
    : undefined;

  if (!shown) {
    return (
      <motion.div
        transition={{ type: "spring", mass: 0.15, duration: 0.02 }}
        initial={{ height: 0 }}
        animate={{ height: "auto" }}
        exit={{ height: 0 }}
        style={style}
        className="origin-top overflow-hidden rounded-lg bg-accent"
      >
        <div className="px-4 py-4 text-sm text-white/80">
          No tracklist for this episode yet.
        </div>
      </motion.div>
    );
  }

  return (
    <motion.div
      transition={{ type: "spring", mass: 0.15, duration: 0.02 }}
      initial={{ height: 0 }}
      animate={{ height: "auto" }}
      exit={{ height: 0 }}
      style={style}
      className="relative flex max-h-[calc(100vh*0.6)] flex-col origin-top overflow-hidden rounded-lg bg-accent"
    >
      {hasTracks && hasTranscript && (
        /* px-4 to line the control up with the list beneath it, matching the
           sheet — the two surfaces should read as the same control. */
        <div className="relative shrink-0 px-4 pb-1 pt-3">
          <PanelTabs
            value={shown}
            onChange={setPanel}
            options={[
              { value: "tracks", label: "Tracks" },
              { value: "transcript", label: "Transcript" },
            ]}
          />
        </div>
      )}
      {/* The tabs sit outside the scroll region rather than in it: a
          transcript runs to a few thousand lines and would carry them out of
          reach. The region is keyed by what is shown, so switching panels
          starts the other list at the top instead of wherever this one was
          scrolled. */}
      <div key={shown} className="relative min-h-0 flex-1 overflow-y-auto">
        {shown === "tracks" ? (
          <EpisodeTracksList key={episodeId} episodeId={episodeId} />
        ) : (
          <EpisodeTranscriptList key={episodeId} episodeId={episodeId} />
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
