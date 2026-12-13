import { useEffect, useMemo, useState } from "react";
import { trpc } from "@/utils/trpc";
import { cn } from "@/lib/utils";
import { formatTimeSecs } from "@/client/helpers";
import { PlayGlyph, useLinePlayer } from "./CheckLines";

/**
 * Which speech model hears talk best, decided by ear and blind.
 *
 * One line at a time: hear it, then tap the version that matches what was
 * said. Versions come in a random order with no model names, so nothing but
 * the audio decides. The tap that picks is also the tap that plays the next
 * line (iOS only starts audio inside a tap). "None are right" and "Can't
 * tell" sit below, out of the way of the thumb's usual path. Model names
 * appear only on the results, once every line is answered.
 */

type Pick = number | "none" | "unsure";
const LETTERS = "ABCDEFG";

export function CompareLines({ set, onDone }: { set: string; onDone: () => void }) {
  const utils = trpc.useUtils();
  const data = trpc["admin.compareSet"].useQuery({ set }, { refetchOnWindowFocus: false });
  const save = trpc["admin.saveComparePick"].useMutation({
    onSettled: () => utils["admin.compareResults"].invalidate({ set }),
  });
  const items = useMemo(() => data.data?.items ?? [], [data.data]);
  const [local, setLocal] = useState<Map<string, Pick>>(new Map());
  const [index, setIndex] = useState<number | null>(null);

  const picks = useMemo(() => {
    const m = new Map<string, Pick>();
    for (const i of items) if (i.pick !== null) m.set(i.id, i.pick);
    for (const [k, v] of local) m.set(k, v);
    return m;
  }, [items, local]);

  // Pick up at the first line not yet answered.
  useEffect(() => {
    if (index !== null || !data.data) return;
    const first = items.findIndex((i) => !picks.has(i.id));
    setIndex(first === -1 ? items.length : first);
  }, [data.data, items, picks, index]);

  const item = index != null ? items[index] : undefined;
  const done = index != null && items.length > 0 && index >= items.length;
  const player = useLinePlayer(item?.episodeId ?? items.at(-1)?.episodeId);
  const answered = items.filter((i) => picks.has(i.id)).length;

  function answer(pick: Pick) {
    if (!item || index == null) return;
    setLocal((m) => new Map(m).set(item.id, pick));
    save.mutate({ id: item.id, pick });
    const next = items[index + 1];
    setIndex(index + 1);
    // Inside the tap, so iOS lets it play — when the next line is from the
    // same episode; a new episode's audio needs its own first tap.
    if (next && next.episodeId === item.episodeId) player.playLine(next);
    else player.stop();
  }

  function back() {
    if (!index) return;
    setIndex(index - 1);
    if (items[index - 1].episodeId === item?.episodeId) player.playLine(items[index - 1]);
  }

  return (
    <div className="flex min-h-[100dvh] flex-col bg-white text-gray-900">
      {player.element}
      <header className="sticky top-0 z-10 border-b border-gray-100 bg-white/90 pt-safe-top backdrop-blur">
        <div className="mx-auto flex h-12 max-w-xl items-center justify-between px-2">
          <button
            onClick={() => {
              player.stop();
              onDone();
            }}
            className="flex h-11 min-w-11 items-center px-3 text-[17px] text-gray-600 active:text-gray-900"
          >
            Done
          </button>
          <div className="text-[15px] font-semibold tabular-nums">
            {done ? "Results" : items.length ? `${Math.min((index ?? 0) + 1, items.length)} of ${items.length}` : ""}
          </div>
          <div className="min-w-11 px-3" />
        </div>
        <div className="h-[3px] bg-gray-100">
          <div
            className="h-full bg-gray-900 transition-[width] duration-300"
            style={{ width: items.length ? `${(answered / items.length) * 100}%` : "0%" }}
          />
        </div>
      </header>

      {data.isPending ? (
        <div className="flex flex-1 items-center justify-center text-gray-400">Loading…</div>
      ) : data.isError ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-rose-600">{data.error.message}</div>
      ) : done ? (
        <Results set={set} onDone={onDone} />
      ) : item ? (
        <>
          <main className="mx-auto w-full max-w-xl flex-1 px-5 py-6">
            <div className="text-[13px] font-medium uppercase tracking-wide text-gray-400">
              {item.episodeName.replace(/^Soulection Radio Show #?/, "#").replace(/ ft\..*$/, "")} · {formatTimeSecs(item.start)}
            </div>
            <div className="mt-4 flex items-center gap-3">
              <button
                onClick={() => (player.playing ? player.stop() : player.playLine(item))}
                disabled={!player.ready}
                aria-label={player.playing ? "Pause" : "Play this line"}
                className={cn(
                  "flex h-14 w-14 shrink-0 items-center justify-center rounded-full transition-transform active:scale-95 disabled:opacity-30",
                  player.playing ? "bg-gray-100 text-gray-900" : "bg-gray-900 text-white",
                )}
              >
                <PlayGlyph playing={player.playing} />
              </button>
              <span className="text-[15px] text-gray-500">
                {player.failed
                  ? "Couldn't load the audio"
                  : !player.ready
                    ? "Loading audio…"
                    : player.playing
                      ? "Listening"
                      : "Listen, then tap what was said"}
              </span>
            </div>

            <ul className="mt-6 flex flex-col gap-3">
              {item.options.map((o, k) => (
                <li key={k}>
                  <button
                    onClick={() => answer(k)}
                    className={cn(
                      "flex w-full items-start gap-3 rounded-2xl border p-4 text-left transition-transform active:scale-[0.99]",
                      picks.get(item.id) === k ? "border-gray-900 bg-gray-50" : "border-gray-200 active:bg-gray-50",
                    )}
                  >
                    <span className="mt-0.5 w-4 shrink-0 text-[13px] font-semibold text-gray-400">{LETTERS[k]}</span>
                    <span className="text-[17px] leading-snug">{o.text || <em className="text-gray-400">(nothing)</em>}</span>
                  </button>
                </li>
              ))}
            </ul>
          </main>

          <footer className="sticky bottom-0 border-t border-gray-100 bg-white pb-safe-bottom">
            <div className="mx-auto flex max-w-xl items-center justify-between px-4 py-2">
              <div className="flex items-center gap-1">
                <button onClick={back} disabled={!index} className="h-11 px-2 text-[15px] text-gray-500 disabled:opacity-0">
                  ‹ Back
                </button>
                {/* Long versions push the big button off screen; replay stays in reach. */}
                <button
                  onClick={() => (player.playing ? player.stop() : player.playLine(item))}
                  disabled={!player.ready}
                  aria-label={player.playing ? "Pause" : "Play again"}
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-gray-100 text-gray-900 active:bg-gray-200 disabled:opacity-30"
                >
                  <span className="scale-75">
                    <PlayGlyph playing={player.playing} />
                  </span>
                </button>
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => answer("unsure")}
                  className="h-11 rounded-xl px-3 text-[15px] text-gray-500 active:bg-gray-100"
                >
                  Can&apos;t tell
                </button>
                <button
                  onClick={() => answer("none")}
                  className="h-11 rounded-xl bg-rose-50 px-3 text-[15px] font-medium text-rose-700 active:bg-rose-100"
                >
                  None are right
                </button>
              </div>
            </div>
          </footer>
        </>
      ) : (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-gray-500">Nothing to compare.</div>
      )}
    </div>
  );
}

const NAMES: Record<string, string> = {
  "pipeline-luna": "Current pipeline (Whisper, voice separated)",
  "pipeline-modal": "Original pipeline on Modal",
  "whisper-v3.mix": "Whisper large-v3, full mix",
  "whisper-v3.vocals": "Whisper large-v3, voice only",
  "whisper-turbo.mix": "Whisper turbo, full mix",
  "whisper-turbo.vocals": "Whisper turbo, voice only",
  "parakeet.mix": "Parakeet, full mix",
  "parakeet.vocals": "Parakeet, voice only",
  "cohere.mix": "Cohere Transcribe 2, full mix",
  "cohere.vocals": "Cohere Transcribe 2, voice only",
  "cohere-nano.mix": "Transcribe 2 Nano, full mix",
  "cohere-nano.vocals": "Transcribe 2 Nano, voice only",
};

function Results({ set, onDone }: { set: string; onDone: () => void }) {
  const r = trpc["admin.compareResults"].useQuery({ set });
  if (!r.data) return <div className="flex flex-1 items-center justify-center text-gray-400">Loading…</div>;
  const judged = r.data.answered - r.data.unsure;
  return (
    <main className="mx-auto w-full max-w-xl flex-1 px-5 py-8 pb-safe-bottom">
      <h2 className="text-[28px] font-bold leading-tight tracking-tight">Which model heard it right</h2>
      <p className="mt-1 text-[15px] text-gray-500">
        Of {judged} lines you could judge{r.data.unsure ? ` (${r.data.unsure} you couldn't)` : ""}, how often each model
        wrote the version you picked. {r.data.none ? `${r.data.none} had no right version.` : ""}
      </p>
      <ul className="mt-6 flex flex-col gap-4">
        {r.data.systems.map((s) => {
          const share = s.shown ? s.picked / s.shown : 0;
          return (
            <li key={s.system}>
              <div className="flex items-baseline justify-between gap-3 text-[15px]">
                <span className="min-w-0">{NAMES[s.system] ?? s.system}</span>
                <span className="shrink-0 tabular-nums text-gray-500">
                  {s.picked} of {s.shown}
                </span>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-gray-200">
                <div className="h-full rounded-full bg-emerald-600" style={{ width: `${share * 100}%` }} />
              </div>
              {s.only ? <p className="mt-1 text-[13px] text-gray-500">{s.only} times the only one to get it right</p> : null}
            </li>
          );
        })}
      </ul>
      <button
        onClick={onDone}
        className="mt-10 h-14 w-full rounded-2xl bg-gray-900 text-[17px] font-semibold text-white active:bg-gray-700"
      >
        Done
      </button>
    </main>
  );
}
