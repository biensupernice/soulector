import {
  IconSoundcloud,
  HeartFilled,
  HeartOutline,
  IconChevron,
  IconDotsHorizontal,
} from "@/client/components/Icons";
import { formatDate, formatTimeSecs } from "@/client/helpers";
import classNames from "classnames";
import { useFavorites, useIsFavorite } from "../FavoritesStore";
import { MobilePlayerControls } from "../Player/MobilePlayerControls";
import {
  usePlayerPlaying,
  usePlayerVolume,
  usePlayerMuted,
  usePlayerProgress,
  usePlayerEpisodeDuration,
  usePlayerLoadingStatus,
  usePlayerActions,
  usePlayerCuePosition,
} from "../PlayerStore";
import { useGetEpisode } from "../useEpisodeHooks";
import { Drawer } from "vaul";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { motion } from "motion/react";
import { create } from "zustand";
import { trpc } from "@/utils/trpc";
import { cn } from "@/lib/utils";
import { EpisodeTrackProjection } from "@/server/router";
import {
  useEpisodePlayhead,
  useEpisodesScreenState,
} from "../useEpisodesScreenState";
import { useEpisodeOptionsStore } from "../EpisodeOptionsModal";
import { getScrollParent } from "../scrollParent";
import {
  EpisodeTranscriptList,
  useHasTranscript,
  SCROLL_FADE,
} from "../EpisodeTranscript";

interface EpisodeModalSheetStore {
  isOpen: boolean;
  actions: {
    open: () => void;
    close: () => void;
  };
}
export const useEpisodeModalSheetStore = create<EpisodeModalSheetStore>()(
  (set) => ({
    isOpen: false,
    actions: {
      open: () => set({ isOpen: true }),
      close: () => set({ isOpen: false }),
    },
  }),
);

export const useEpisodeModalSheetActions = () =>
  useEpisodeModalSheetStore((s) => s.actions);

interface EpisodeModalSheetProps {
  showEpisodeModal: boolean;
  onCloseModal: () => void;
  episodeId?: string;
}
/**
 * The episode sheet, on vaul.
 *
 * Chosen over the library this app used to have after feeling all three on a
 * phone: react-modal-sheet v5 animates on a fixed tween, so a hard flick and a
 * slow drag settle at the same speed. Vaul is built to behave like an iOS
 * sheet — rubber-band resistance, dismissal on velocity, and the page behind
 * scaling away as the card comes up.
 */
export function EpisodeModalSheet({
  showEpisodeModal,
  onCloseModal,
  episodeId,
}: EpisodeModalSheetProps) {
  return (
    <Drawer.Root
      open={showEpisodeModal}
      onOpenChange={(open) => {
        if (!open) onCloseModal();
      }}
      shouldScaleBackground
    >
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-40 bg-black/50" />
        <Drawer.Content
          className={cn(
            "fixed inset-x-0 bottom-0 z-50 mx-auto flex w-full max-w-2xl flex-col",
            // 96%, not full height: iOS's large detent stops short of the top
            // so the page it scaled away stays visible behind the card.
            "h-[96%] rounded-t-2xl bg-accent outline-none",
          )}
        >
          <Drawer.Title className="sr-only">Episode</Drawer.Title>
          <div className="absolute inset-0 rounded-t-2xl bg-gradient-to-t from-gray-700/30 to-white/5" />
          <div className="relative min-h-0 flex-1 overflow-hidden pb-safe-bottom">
            {episodeId ? <EpisodeSheetContent episodeId={episodeId} /> : null}
          </div>
          {/* Laid over the content rather than above it, so it stays put while
              the set scrolls under — and so it doubles as the area vaul can
              drag from, which a scrolling region can't. */}
          <EpisodeSheetTopBar
            episodeId={episodeId}
            onClose={onCloseModal}
            className="absolute inset-x-0 top-0 z-10"
          />
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}

/**
 * Close, grab handle, and "more", balanced across the top of the sheet — the
 * iOS app's arrangement, where the two corners answer each other instead of
 * leaving one lonely kebab.
 */
function EpisodeSheetTopBar({
  episodeId,
  onClose,
  className,
}: {
  episodeId?: string;
  onClose: () => void;
  className?: string;
}) {
  const setOptionsEpisode = useEpisodeOptionsStore((s) => s.setEpisode);
  const episode = useGetEpisode(episodeId ?? "");

  return (
    <div
      className={cn("flex items-center justify-between px-2 pt-1.5", className)}
    >
      <button
        onClick={onClose}
        aria-label="Close"
        // 44px, the tap target iOS gives these.
        className="flex h-11 w-11 items-center justify-center text-white/80 focus:outline-none"
      >
        <IconChevron className="h-4 w-4 stroke-current" />
      </button>

      <div className="h-1 w-10 rounded-full bg-white/30" />

      <button
        onClick={() => episode && setOptionsEpisode(episode)}
        aria-label="More"
        className="flex h-11 w-11 items-center justify-center text-white/80 focus:outline-none"
      >
        <IconDotsHorizontal className="h-5 w-5 stroke-current" />
      </button>
    </div>
  );
}

function EpisodeSheetContent({ episodeId }: { episodeId: string }) {
  const episode = useGetEpisode(episodeId);
  const { data: tracks, hasTracks } = useEpisodeTracks(episodeId);
  const hasTranscript = useHasTranscript(episodeId);
  const trackStarts = trackStartSecs(tracks);

  const [panel, setPanel] = useState<"tracks" | "transcript">("tracks");
  // The sheet is reused across episodes rather than remounted, so a choice
  // made on one would otherwise carry to the next — where it may not exist.
  useEffect(() => setPanel("tracks"), [episodeId]);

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

  return (
    <div className="relative flex h-full w-full flex-col items-center justify-between space-y-3 overflow-auto pb-safe-top">
      {/* Clears the fixed top bar, the same 52px iOS leaves for it. */}
      <div className="w-full flex-col space-y-3 px-4 md:px-6 pt-[52px]">
        <img
          className="min-h-40 min-w-40 mx-auto w-full max-w-sm rounded-lg object-fill"
          src={episode.artworkUrl}
          alt={episode.name}
        />
        <div className="flex w-full flex-col text-center">
          <div className="font-bold text-white">{episode.name}</div>
          <div className="text-sm text-white/80">
            {formatDate(episode.releasedAt)}
          </div>
        </div>
      </div>
      <div className="w-full px-6">
        <EpisodeSheetPlayer episodeId={episodeId} />
      </div>
      <div className="grid w-full grid-cols-2 gap-x-2 px-4">
        <a
          href={episode.permalinkUrl}
          className="inline-flex w-full flex-1 items-center justify-center space-x-1 rounded-md border-2 border-white bg-transparent px-2 py-1 text-center text-xs font-semibold text-white"
        >
          <span
            className={classNames("inline-block rounded-full p-1")}
            title="Open in SoundCloud"
          >
            <IconSoundcloud className="h-4 w-4 fill-current" />
          </span>
          <span>Open in SoundCloud</span>
        </a>
        <EpisodeSheetFavoriteToggle episodeId={episodeId} />
      </div>
      {shown && (
        <div className="relative mx-3 flex h-1/2 min-h-[14rem] shrink-0 flex-col self-stretch rounded-lg">
          <div className="absolute rounded-lg inset-0 bg-black/20"></div>
          {hasTracks && hasTranscript && (
            /* px-4 lines the control up with the list beneath it, which is the
               difference between a control that belongs to the panel and one
               floating in its corner. The count rides beside the switch
               instead of as a heading under it, so it costs no height; it is
               the tracklist's count, so it goes when the transcript shows. */
            <div className="relative flex shrink-0 items-center justify-between px-4 pb-2 pt-3">
              <PanelTabs
                value={shown}
                onChange={setPanel}
                options={[
                  { value: "tracks", label: "Tracks" },
                  { value: "transcript", label: "Transcript" },
                ]}
              />
              <span
                className={cn(
                  "whitespace-nowrap text-xs tabular-nums text-white/70",
                  shown !== "tracks" && "invisible",
                )}
              >
                {tracks?.length} tracks
              </span>
            </div>
          )}
          <div className={cn("relative min-h-0 overflow-y-auto", SCROLL_FADE)}>
            {shown === "tracks" ? (
              <EpisodeTracksList
                key={episodeId}
                episodeId={episodeId}
                hideHeading={hasTranscript}
              />
            ) : (
              <EpisodeTranscriptList
                key={episodeId}
                episodeId={episodeId}
                trackStarts={trackStarts}
              />
            )}
          </div>
        </div>
      )}
      <br />
    </div>
  );
}

export function trackStartSecs(
  tracks: { timestamp?: number | null }[] | undefined,
) {
  return (tracks ?? []).flatMap((t) => (t.timestamp ? [t.timestamp] : []));
}

/**
 * The switch between an episode's tracklist and its transcript.
 *
 * Two separate pills with a gap, like the All Episodes / Favorites pills on
 * the episode list, so the app has one kind of switch rather than two that
 * almost match. Here they sit on the episode's colour rather than on white:
 * the options are dark pills, the chosen one is white with accent text, and
 * the white slides from one to the other on the list's spring.
 *
 * Dark at low opacity rather than a fixed colour because this sits on the
 * episode's own accent, pulled from its artwork — a different hue for every
 * episode, and darkening whatever is behind is the only treatment that holds
 * on all of them.
 */
export function PanelTabs<T extends string>({
  value,
  onChange,
  options,
  className,
}: {
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string }[];
  className?: string;
}) {
  // One per switch, so two on screen at once don't trade the white pill.
  const layoutId = useId();
  return (
    <div className={cn("inline-flex gap-1", className)} role="group">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            onClick={() => onChange(option.value)}
            aria-pressed={active}
            className={cn(
              // Tall enough to be a comfortable tap target on a phone.
              "relative rounded-full px-3.5 py-[5px] text-[13px] font-semibold transition-colors",
              active
                ? "text-accent"
                : "bg-black/30 text-white/75 hover:text-white",
            )}
          >
            {active && (
              <motion.span
                layoutId={layoutId}
                className="absolute inset-0 rounded-full bg-white"
                transition={{ type: "spring", bounce: 0.2, duration: 0.6 }}
              />
            )}
            <span className="relative">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function useEpisodeTracks(episodeId: string, enabled: boolean = true) {
  const { data, status } = trpc["episode.getTracks"].useQuery(
    {
      episodeId,
    },
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      enabled,
    },
  );

  return {
    data,
    loaded: status === "success",
    hasTracks: status === "success" && data.length > 0,
  };
}

export function EpisodeTracksList({
  episodeId,
  hideHeading = false,
  headerAction,
}: {
  episodeId: string;
  /** When a control beside the switch already says how many tracks. */
  hideHeading?: boolean;
  /** Something at the end of the "N Tracks" heading, like opening the transcript. */
  headerAction?: ReactNode;
}) {
  const { progressMs, seekTo } = useEpisodePlayhead(episodeId);
  // -1 rather than 0 when this isn't the episode playing, so even a track
  // stamped 00:00 isn't marked as current.
  const progressSecs = progressMs === null ? -1 : progressMs / 1000;

  const { data, loaded } = useEpisodeTracks(episodeId);
  const loadedData = loaded ? (data ?? []) : [];

  const possibleTracks = loadedData.filter((t) =>
    t.timestamp ? progressSecs >= t.timestamp : false,
  );

  const currentTrack = possibleTracks.at(-1);
  const currentTrackOrder = currentTrack?.order;

  const currentTrackRef = useRef<HTMLButtonElement | null>(null);
  const hasCenteredRef = useRef(false);

  useEffect(() => {
    if (currentTrackOrder == null) {
      return;
    }

    function centerCurrentTrack(behavior: ScrollBehavior) {
      const el = currentTrackRef.current;
      if (!el) return;
      const container = getScrollParent(el);
      if (!container) return;
      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      // Already fully visible: leave it be, so we don't fight the user's
      // scroll position or yank a short list that fits without scrolling.
      if (
        elRect.top >= containerRect.top &&
        elRect.bottom <= containerRect.bottom
      ) {
        return;
      }
      const delta =
        elRect.top -
        containerRect.top -
        (container.clientHeight - elRect.height) / 2;
      container.scrollTo({
        top: container.scrollTop + delta,
        behavior,
      });
    }

    const isFirstCenter = !hasCenteredRef.current;
    hasCenteredRef.current = true;
    centerCurrentTrack(isFirstCenter ? "auto" : "smooth");

    // on desktop the tracks panel animates open, so the container may not
    // have its final height yet on first render; re-center once it settles
    let timeout: number | undefined;
    if (isFirstCenter) {
      timeout = window.setTimeout(() => centerCurrentTrack("auto"), 350);
    }
    return () => window.clearTimeout(timeout);
  }, [currentTrackOrder]);

  function onTrackClick(t: EpisodeTrackProjection) {
    if (t.timestamp) {
      seekTo(t.timestamp);
    }
  }

  return loaded && loadedData.length > 0 ? (
    <div className="xs:slide-in-from-bottom-3 md:fade-in xs:animate-in duration-600 relative w-full">
      <div className="py-1" />
      <div className="py-4 rounded-lg text-white relative border-accent">
        {/* <div className="absolute rounded-lg inset-0 bg-black/20"></div> */}
        {!hideHeading && (
          <div className="relative mb-4 flex items-center justify-between px-4 text-lg font-bold text-white">
            <span>{loadedData.length} Tracks</span>
            {headerAction}
          </div>
        )}
        <div className="relative space-y">
          {loadedData.map((t) => {
            const isCurrent = currentTrack?.order === t.order;
            return (
              <div
                key={t.order}
                className={cn(
                  "w-full relative flex items-center hover:bg-white/10",
                )}
              >
                <div
                  data-current-track={isCurrent}
                  className={cn(
                    "absolute w-[2px] md:w-[4px] inset-y-0 bg-white opacity-0 fade-in-100 data-[current-track=true]:opacity-100 data-[current-track=true]:animate-in",
                  )}
                ></div>
                <button
                  ref={isCurrent ? currentTrackRef : undefined}
                  onClick={() => onTrackClick(t)}
                  className="space-x-5 relative flex min-w-0 w-full justify-between items-center px-4 md:px-4 py-2 text-left"
                >
                  <div className="flex text-left items-center space-x-3 relative w-full">
                    <div
                      className={cn(
                        "text-xs h-5 w-5 inline-flex p-1 items-center justify-center relative",
                        isCurrent && "bg-white text-accent rounded-full",
                      )}
                    >
                      {isCurrent && (
                        <div className="bg-white animate-ping [animation-duration:1500ms] absolute rounded-full origin-center p-2"></div>
                      )}
                      <div className="relative">{t.order}</div>
                    </div>
                    <div>
                      <div
                        className={cn(
                          "font-medium text-sm",
                          isCurrent && "!font-bold md:!font-black",
                        )}
                      >
                        {t.name}
                      </div>
                      <div
                        className={cn(
                          "text-white/80 text-sm",
                          isCurrent && "text-white/100",
                        )}
                      >
                        {t.artist}
                      </div>
                    </div>
                  </div>
                  {t.timestamp ? (
                    <div className="text-xs">{formatTimeSecs(t.timestamp)}</div>
                  ) : (
                    <></>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  ) : null;
}

export interface EpisodeSheetFavoriteToggleProps {
  episodeId: string;
}
export function EpisodeSheetFavoriteToggle({
  episodeId,
}: EpisodeSheetFavoriteToggleProps) {
  const { addFavorite, removeFavorite } = useFavorites();
  const isFavorited = useIsFavorite(episodeId);

  return (
    <button
      onClick={(e) => {
        e.preventDefault();
        if (isFavorited) {
          removeFavorite(episodeId);
        } else {
          addFavorite(episodeId);
        }
      }}
      className="inline-flex w-full items-center justify-center space-x-2 rounded-md border-2 border-white bg-transparent px-3 py-1 text-xs font-bold text-white"
    >
      {isFavorited ? (
        <>
          <HeartFilled className="h-3 w-3 fill-current text-white" />
          <div>Remove Favorite</div>
        </>
      ) : (
        <>
          <HeartOutline className="h-3 w-3 stroke-current text-white" />
          <div>Add Favorite</div>
        </>
      )}
    </button>
  );
}

export interface EpisodeSheetPlayerProps {
  episodeId: string;
}
export function EpisodeSheetPlayer({ episodeId }: EpisodeSheetPlayerProps) {
  const playing = usePlayerPlaying();
  const volume = usePlayerVolume();
  const muted = usePlayerMuted();
  const progress = usePlayerProgress();
  const episodeDuration = usePlayerEpisodeDuration();
  const loadingStatus = usePlayerLoadingStatus();
  const currentEpisode = useGetEpisode(episodeId);

  const playerActions = usePlayerActions();

  return (
    <MobilePlayerControls
      volume={volume}
      onVolumeChange={playerActions.setVolume}
      onPause={playerActions.pause}
      onResume={playerActions.resume}
      episode={currentEpisode}
      playing={playing}
      muted={muted}
      onMute={playerActions.mute}
      onUnmute={playerActions.unmute}
      progress={progress}
      onCuePositionChange={playerActions.setCuePosition}
      onForward={playerActions.forward}
      onRewind={playerActions.rewind}
      episodeDuration={episodeDuration}
      loading={loadingStatus === "loading"}
    />
  );
}
