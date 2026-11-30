import React, { useEffect, useRef } from "react";
import type Hls from "hls.js";

export interface AudioPlayerProps {
  mp3StreamUrl: string | null;
  playing: boolean;
  volume?: number;
  onReady: (audioDuration: number) => void;
  onPlayProgressChange: (position: number) => void;
  onPause: () => void;
  onPlay: () => void;
  onEnded?: () => void;
  cuePosition?: number;
  /**
   * Hands over the underlying element, so a caller that needs to drive it
   * directly — seeking to a line while it is already loaded, say — can,
   * instead of this component growing a prop for every such operation.
   */
  ref?: React.Ref<HTMLAudioElement>;
}

function isHlsUrl(url: string) {
  return /\.m3u8($|\?)/i.test(url);
}

/**
 * Safari (and every iOS browser) plays HLS off a plain `src`, and does it
 * better than we can — hardware decoding, correct behaviour in the background.
 * Everywhere else the element rejects an .m3u8 outright and we have to feed it
 * segments through Media Source Extensions instead.
 */
function canPlayHlsNatively(audio: HTMLAudioElement) {
  return audio.canPlayType("application/vnd.apple.mpegurl") !== "";
}

export function AudioPlayer({
  mp3StreamUrl,
  onReady,
  playing,
  onPlayProgressChange,
  onPause,
  onPlay,
  onEnded,
  volume = 100,
  cuePosition,
  ref: externalRef,
}: AudioPlayerProps) {
  const ref = useRef<HTMLAudioElement>(null);

  // Both refs end up on the one element: ours for the playback effects above,
  // the caller's for whatever it drives directly.
  function setElement(el: HTMLAudioElement | null) {
    ref.current = el;
    if (typeof externalRef === "function") externalRef(el);
    else if (externalRef) externalRef.current = el;
  }

  // Duration is known as soon as metadata arrives, well before enough audio
  // has buffered to fire canplaythrough. Reporting ready here lets the UI
  // (and any initial track seek) settle while the audio is still buffering.
  function onLoadedMetadata() {
    const durationSecs = ref.current?.duration ?? 0;
    onReady(durationSecs * 1000);
  }

  useEffect(() => {
    const audio = ref.current;
    if (!audio || !mp3StreamUrl) {
      return;
    }

    audio.preload = "auto";

    // play() waits for enough data on its own, so playback starts the moment
    // the browser can, instead of waiting for the canplaythrough estimate.
    const startPlaying = () =>
      audio.play().catch((err) => console.error(`audio play failed: ${err}`));

    let hls: Hls | null = null;
    let cancelled = false;

    // hls.js is a few hundred kilobytes and is dead weight on Safari and on
    // every progressive episode, so it is only fetched once a browser that
    // needs it actually plays an HLS stream.
    const playViaHlsJs = () => {
      import("hls.js").then(({ default: HlsCtor }) => {
        // The episode changed (or the player unmounted) while the chunk was in
        // flight; anything we attach now attaches to a dead element.
        if (cancelled) {
          return;
        }
        if (!HlsCtor.isSupported()) {
          console.error("HLS playback is not supported in this browser");
          return;
        }

        hls = new HlsCtor();
        hls.loadSource(mp3StreamUrl);
        hls.attachMedia(audio);
        hls.on(HlsCtor.Events.MANIFEST_PARSED, startPlaying);
        hls.on(HlsCtor.Events.ERROR, (_event, data) => {
          if (data.fatal) {
            console.error(`hls fatal error: ${data.type} / ${data.details}`);
          }
        });
      });
    };

    const isHls = isHlsUrl(mp3StreamUrl);

    // Not every source is HLS: Mixcloud archives, the local source and the
    // test stream are all still plain progressive MP3, and handing those to
    // hls.js would only break them.
    if (!isHls || canPlayHlsNatively(audio)) {
      // canPlayType is a guess, not a promise, and for HLS it is a guess
      // browsers get wrong: Chrome answers "maybe" for
      // application/vnd.apple.mpegurl whether or not it can actually decode
      // one. Recent versions can; the many older installs still out there
      // cannot, and they fail by going quiet — the same shape as the outage
      // this whole change exists to fix. So take the browser at its word, and
      // hand off to hls.js if the word turns out to be worthless.
      let fellBackToHlsJs = false;
      const onNativeError = () => {
        if (!isHls || fellBackToHlsJs || cancelled) {
          return;
        }
        fellBackToHlsJs = true;
        console.warn(
          "native HLS playback failed despite canPlayType; falling back to hls.js",
        );
        audio.removeAttribute("src");
        audio.load();
        playViaHlsJs();
      };

      audio.addEventListener("error", onNativeError);
      audio.src = mp3StreamUrl;
      audio.load();
      startPlaying();

      return () => {
        cancelled = true;
        audio.removeEventListener("error", onNativeError);
        audio.pause();
        hls?.destroy();
        hls = null;
      };
    }

    playViaHlsJs();

    return () => {
      cancelled = true;
      audio.pause();
      // Without this the old instance keeps pulling segments in the
      // background and holds its source buffers, so switching episodes leaks
      // a download and a few tens of megabytes each time.
      hls?.destroy();
      hls = null;
    };
  }, [mp3StreamUrl]);

  useEffect(() => {
    const audio = ref.current;
    // Never seek an element without a source: it would throw away the seek
    // and, worse, a stale cuePosition must not touch a tearing-down player.
    if (audio && audio.currentSrc) {
      const cuePosMillis = cuePosition ?? 0;
      audio.currentTime = cuePosMillis / 1000;
    }
  }, [cuePosition]);

  useEffect(() => {
    const audio = ref.current;
    if (audio && audio.currentSrc) {
      if (playing) {
        audio.play().catch((err) => console.error(`audio play failed: ${err}`));
      } else {
        audio.pause();
      }
    }
  }, [playing]);

  useEffect(() => {
    if (ref.current) {
      ref.current.volume = volume / 100;
    }
  }, [volume]);

  return (
    <audio
      className="block h-px scale-y-0"
      ref={setElement}
      onPlay={onPlay}
      onPause={onPause}
      onEnded={onEnded}
      onLoadedMetadata={onLoadedMetadata}
      onTimeUpdate={() => {
        if (ref.current) {
          const currentTime = ref.current.currentTime;
          onPlayProgressChange(currentTime * 1000);
        }
      }}
    ></audio>
  );
}
