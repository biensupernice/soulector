import { trpc } from "@/utils/trpc";
import { usePlayerStore } from "./PlayerStore";
import { useEffect } from "react";

export function useEpisodeAlbumArtColors() {
  const currentEpisodeId = usePlayerStore((state) => state.currentEpisodeId);

  const { data } = trpc["episode.getAccentColor"].useQuery(
    { episodeId: currentEpisodeId },
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      enabled: currentEpisodeId !== undefined,
    }
  );

  useEffect(() => {
    if (data) {
      const [h, s, l] = data.hsl;
      const hslString = `${h * 360} ${s * 100}% ${l * 100}%`;

      document.documentElement.style.setProperty("--accent", hslString);
    }
  }, [data]);
}

/**
 * One episode's accent, as a value for the `--accent` variable, for a surface
 * that belongs to that episode rather than to whatever is playing.
 */
export function useEpisodeAccent(episodeId: string) {
  const { data } = trpc["episode.getAccentColor"].useQuery(
    { episodeId },
    { refetchOnWindowFocus: false, refetchOnReconnect: false },
  );
  if (!data) return undefined;
  const [h, s, l] = data.hsl;
  return `${h * 360} ${s * 100}% ${l * 100}%`;
}
