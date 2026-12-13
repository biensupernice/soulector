import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { trpc } from "@/utils/trpc";
import { cn } from "@/lib/utils";
import { LOW_CONFIDENCE_LOGPROB } from "@/lib/transcriptConfidence";
import { wordStarts, wordsSpokenBy } from "@/lib/transcriptWords";
import type { WordTimings } from "@/lib/transcriptWords";
import { formatTimeSecs } from "@/client/helpers";

/**
 * Checking a transcript by ear, one line at a time, on a phone.
 *
 * The question this answers is not "is this transcript good?" but "how far
 * can whisper's own confidence be trusted?" — the number that decides when a
 * transcript may go live without anyone reading it. So the screen asks about
 * a blind sample: thirty lines spread from whisper's most doubtful to its most
 * certain, with no hint of which is which, because a reviewer who knows the
 * machine doubted a line hears it differently.
 *
 * Built to Apple's guidance for one-handed use. Each answer is one tap on a
 * 56pt button in the bottom third of the screen, where a thumb rests. Wrong is
 * on the left and Right on the right, as in an iOS alert, where the
 * affirmative action sits trailing. The tap that answers also plays the next
 * line — iOS only lets audio start inside a tap, so the hand that answers is
 * the hand that listens. Typing a correction is never in the way of the next
 * answer: it waits on the results screen, for the lines that were wrong.
 */

type Verdict = "right" | "wrong" | "unsure";

type CheckLine = {
  key: string;
  start: number;
  end: number;
  text: string;
  words?: WordTimings;
  before: string | null;
  after: string | null;
  /** On a spot check of song lines: whose lyrics these are. */
  song?: string | null;
};

/**
 * What is being checked: a change's machine transcript (a blind sample, to
 * calibrate whisper's confidence), or a draft's song lines (a spot check of
 * lines the published lyrics already vouch for), or a sample of one kind of
 * line across all drafts (id is the kind; see lineSamples.ts).
 */
export type CheckKind = "change" | "draft" | "sample";

type Tally = { right: number; wrong: number; unsure: number };

type SaveInput = { key: string; verdict: Verdict; fix?: string | null };

/** The set and its save, for either kind — hooks can't be called conditionally. */
function useCheckSet(kind: CheckKind, id: string, size: number | undefined, batch: string | undefined) {
  const utils = trpc.useUtils();
  const opts = { refetchOnWindowFocus: false, placeholderData: <T,>(prev: T) => prev } as const;
  const change = trpc["admin.lineCheckSet"].useQuery({ id, size }, { ...opts, enabled: kind === "change" });
  const draft = trpc["admin.spotCheckSet"].useQuery({ id, size }, { ...opts, enabled: kind === "draft" });
  const sampleKind = id as "lyrics";
  const sample = trpc["admin.sampleSet"].useQuery(
    { kind: sampleKind, episodeId: batch },
    { ...opts, enabled: kind === "sample" },
  );
  const saveSample = trpc["admin.saveSampleCheck"].useMutation({
    onSettled: () => {
      void utils["admin.sampleSet"].invalidate({ kind: sampleKind, episodeId: batch });
      void utils["admin.sampleOverview"].invalidate();
      void utils["admin.drafts"].invalidate();
    },
  });
  const saveChange = trpc["admin.saveLineCheck"].useMutation({
    onSettled: () => utils["admin.lineCheckSet"].invalidate({ id }),
  });
  const saveDraft = trpc["admin.saveSpotCheck"].useMutation({
    onSettled: () => {
      void utils["admin.spotCheckSet"].invalidate({ id });
      void utils["admin.draft"].invalidate({ id });
      void utils["admin.drafts"].invalidate();
    },
  });
  const save = (input: SaveInput) => {
    if (kind === "sample") {
      const episodeId = sample.data?.episodeId;
      if (episodeId) saveSample.mutate({ kind: sampleKind, episodeId, ...input });
    } else if (kind === "draft") saveDraft.mutate({ id, ...input });
    else saveChange.mutate({ id, ...input });
  };
  // The three sets share a shape; a sample adds the kind's running tally.
  const set = kind === "sample" ? sample : kind === "draft" ? draft : change;
  return { set: set as typeof change & { data?: { tally?: Tally; label?: string } }, save };
}

/** A little either side, so a line is heard with its first and last word whole. */
const LEAD_IN_S = 0.3;
const TAIL_S = 0.5;

/**
 * One <audio> element that plays a single line and stops at its end.
 *
 * A short window of a two-hour stream: seek, play, and pause when the
 * playhead passes the line's end. Polled on animation frames rather than on
 * timeupdate, which fires four times a second at best — a quarter second late
 * is the next singer's first word.
 */
export function useLinePlayer(episodeId: string | undefined) {
  const utils = trpc.useUtils();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [atSecs, setAtSecs] = useState(0);
  // iOS refuses play() outside a tap until the element has played once.
  const [unlocked, setUnlocked] = useState(false);
  const stopAt = useRef<number | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const frame = useRef<number | null>(null);

  const loadUrl = useCallback(async () => {
    if (!episodeId) return null;
    try {
      const res = await utils["episode.getStreamUrl"].fetch(
        { episodeId },
        { staleTime: 0 },
      );
      if (!res) {
        setFailed(true);
        return null;
      }
      setFailed(false);
      setSrc(res.stream_url);
      return res.stream_url;
    } catch {
      setFailed(true);
      return null;
    }
  }, [episodeId, utils]);

  // Opening a check is the decision to listen, so the stream is asked for
  // up front — the first tap can then play at once, inside the gesture.
  useEffect(() => {
    void loadUrl();
  }, [loadUrl]);

  const tick = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    setAtSecs(el.currentTime);
    if (stopAt.current != null && el.currentTime >= stopAt.current) {
      el.pause();
      stopAt.current = null;
      return;
    }
    if (!el.paused) frame.current = requestAnimationFrame(tick);
  }, []);

  useEffect(() => () => {
    if (frame.current) cancelAnimationFrame(frame.current);
    audioRef.current?.pause();
  }, []);

  /** Must be called from inside a tap the first time; any time after. */
  const playLine = useCallback(
    (line: { start: number; end: number }) => {
      const el = audioRef.current;
      if (!el || !src) return;
      const from = Math.max(0, line.start - LEAD_IN_S);
      stopAt.current = line.end + TAIL_S;
      if (el.readyState >= 1) el.currentTime = from;
      else pendingSeek.current = from;
      setAtSecs(from);
      el.play().then(
        () => setUnlocked(true),
        () => setPlaying(false),
      );
    },
    [src],
  );

  const stop = useCallback(() => {
    audioRef.current?.pause();
    stopAt.current = null;
  }, []);

  const element = src ? (
    <audio
      ref={audioRef}
      src={src}
      preload="auto"
      playsInline
      onLoadedMetadata={(e) => {
        if (pendingSeek.current != null) {
          e.currentTarget.currentTime = pendingSeek.current;
          pendingSeek.current = null;
        }
      }}
      onPlay={() => {
        setPlaying(true);
        if (frame.current) cancelAnimationFrame(frame.current);
        frame.current = requestAnimationFrame(tick);
      }}
      onPause={() => setPlaying(false)}
      onEnded={() => setPlaying(false)}
      // Signed stream URLs expire; a fresh one is a tap away.
      onError={() => {
        setPlaying(false);
        setUnlocked(false);
        void loadUrl();
      }}
    />
  ) : null;

  return { element, ready: !!src, failed, playing, atSecs, unlocked, playLine, stop };
}

function LineWords({
  line,
  atSecs,
  lit,
}: {
  line: CheckLine;
  atSecs: number;
  lit: boolean;
}) {
  const starts = useMemo(() => wordStarts(line.start, line.words), [line]);
  if (!lit || !line.words || starts.length === 0) return <>{line.text}</>;
  const spoken = wordsSpokenBy(starts, atSecs);
  return (
    <>
      {line.words.w.map((word, i) => (
        <span
          key={i}
          className={cn(
            "transition-colors duration-200",
            i < spoken ? "text-gray-900" : "text-gray-300",
          )}
        >
          {word}
          {i < line.words!.w.length - 1 ? " " : ""}
        </span>
      ))}
    </>
  );
}

export function PlayGlyph({ playing }: { playing: boolean }) {
  return playing ? (
    <svg viewBox="0 0 24 24" className="h-7 w-7" aria-hidden>
      <rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" />
      <rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" className="ml-1 h-7 w-7" aria-hidden>
      <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5Z" fill="currentColor" />
    </svg>
  );
}

export function CheckLines({
  id,
  onDone,
  kind = "change",
}: {
  id: string;
  onDone: () => void;
  kind?: CheckKind;
}) {
  const utils = trpc.useUtils();
  const [size, setSize] = useState<number | undefined>(undefined);
  // A sample is heard one episode's batch at a time; this pins the batch, so
  // finishing it doesn't swap the next one in under the results.
  const [batch, setBatch] = useState<string | undefined>(undefined);
  const { set, save } = useCheckSet(kind, id, size, batch);
  useEffect(() => {
    if (kind === "sample" && !batch && set.data?.episodeId && !set.isPlaceholderData) setBatch(set.data.episodeId);
  }, [kind, batch, set.data?.episodeId, set.isPlaceholderData]);

  // Verdicts given on this screen, ahead of the server echoing them back.
  const [local, setLocal] = useState<Map<string, Verdict>>(new Map());
  const [index, setIndex] = useState<number | null>(null);
  const player = useLinePlayer(set.data?.episodeId);

  const lines: CheckLine[] = set.data?.lines ?? [];
  const verdicts = useMemo(() => {
    const m = new Map<string, Verdict>();
    for (const c of set.data?.checks ?? []) m.set(c.key, c.verdict);
    for (const [k, v] of local) m.set(k, v);
    return m;
  }, [set.data?.checks, local]);

  // A typed correction survives anything but a change away from "wrong".
  const fixOf = (key: string) => set.data?.checks.find((c) => c.key === key)?.fix ?? undefined;

  // Pick up where the last sitting stopped: the first line with no answer.
  useEffect(() => {
    // Not on placeholder data: after "Check 10 more" the old, shorter set is
    // still showing, and an index found in it points at the wrong line.
    if (index !== null || !set.data || set.isPlaceholderData) return;
    const first = set.data.lines.findIndex((l) => !verdicts.has(l.key));
    setIndex(first === -1 ? set.data.lines.length : first);
  }, [set.data, set.isPlaceholderData, verdicts, index]);

  const line = index != null ? lines[index] : undefined;
  const done = index != null && index >= lines.length && lines.length > 0;
  const answered = lines.filter((l) => verdicts.has(l.key)).length;

  function answer(verdict: Verdict) {
    if (!line || index == null) return;
    setLocal((m) => new Map(m).set(line.key, verdict));
    save({
      key: line.key,
      verdict,
      fix: verdict === "wrong" ? fixOf(line.key) : undefined,
    });
    const next = index + 1;
    setIndex(next);
    // Inside the tap, so iOS lets it play.
    if (lines[next]) player.playLine(lines[next]);
    else player.stop();
  }

  function back() {
    if (index == null || index === 0) return;
    const prev = index - 1;
    setIndex(prev);
    player.playLine(lines[prev]);
  }

  function replay() {
    if (!line) return;
    if (player.playing) player.stop();
    else player.playLine(line);
  }

  // A keyboard, when there is one: arrows answer, space listens.
  const keys = useRef({ answer, back, replay });
  keys.current = { answer, back, replay };
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.target instanceof HTMLElement && ["INPUT", "TEXTAREA"].includes(e.target.tagName)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = keys.current;
      if (e.key === "ArrowLeft") k.answer("wrong");
      else if (e.key === "ArrowRight") k.answer("right");
      else if (e.key === "ArrowDown") k.answer("unsure");
      else if (e.key === "Backspace") k.back();
      else if (e.key === " ") k.replay();
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const lit =
    !!line &&
    player.playing &&
    player.atSecs >= line.start - LEAD_IN_S - 0.05 &&
    player.atSecs <= line.end + TAIL_S;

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
            {done ? "Results" : lines.length ? `${Math.min((index ?? 0) + 1, lines.length)} of ${lines.length}` : ""}
          </div>
          <div className="min-w-11 px-3" />
        </div>
        <div className="h-[3px] bg-gray-100">
          <div
            className="h-full bg-gray-900 transition-[width] duration-300"
            style={{ width: lines.length ? `${(answered / lines.length) * 100}%` : "0%" }}
          />
        </div>
      </header>

      {set.isPending ? (
        <div className="flex flex-1 items-center justify-center text-gray-400">Loading…</div>
      ) : set.isError ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-rose-600">
          {set.error.message}
        </div>
      ) : done ? (
        <Results
          kind={kind}
          save={save}
          name={set.data!.episodeName}
          checks={set.data!.checks}
          canAddMore={set.data!.possible > lines.length}
          tally={set.data!.tally}
          kindLabel={set.data!.label}
          onMore={() => {
            if (kind !== "sample") {
              setSize(lines.length + 10);
              setIndex(null);
              return;
            }
            // Ask afresh which episode is next: the cached answer is the batch just finished.
            void utils["admin.sampleSet"].fetch({ kind: id as "lyrics" }, { staleTime: 0 }).then((next) => {
              setLocal(new Map());
              setBatch(next.episodeId ?? undefined);
              setIndex(null);
            });
          }}
          onDone={onDone}
          playLine={player.playLine}
          stop={player.stop}
        />
      ) : line ? (
        <>
          <main className="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center px-6 py-6">
            {line.song ? (
              <div className="mb-1 truncate text-[13px] font-medium text-emerald-700">♪ {line.song}</div>
            ) : null}
            <div className="text-[13px] font-medium uppercase tracking-wide text-gray-400">
              {formatTimeSecs(line.start)}
              {verdicts.get(line.key) ? ` · you said ${verdictWord(verdicts.get(line.key)!)}` : ""}
            </div>
            {line.before ? (
              <p className="mt-4 line-clamp-2 text-[17px] leading-snug text-gray-400">{line.before}</p>
            ) : null}
            <p className="mt-3 text-[26px] font-semibold leading-tight tracking-tight">
              <LineWords line={line} atSecs={player.atSecs} lit={lit} />
            </p>
            {line.after ? (
              <p className="mt-3 line-clamp-2 text-[17px] leading-snug text-gray-400">{line.after}</p>
            ) : null}

            <div className="mt-6 flex items-center gap-3">
              <button
                onClick={replay}
                disabled={!player.ready}
                aria-label={player.playing ? "Pause" : "Play this line"}
                className={cn(
                  "flex h-14 w-14 shrink-0 items-center justify-center rounded-full transition-transform active:scale-95 disabled:opacity-30",
                  player.unlocked ? "bg-gray-100 text-gray-900" : "bg-gray-900 text-white",
                )}
              >
                <PlayGlyph playing={player.playing} />
              </button>
              <span className="text-[15px] text-gray-500">
                {player.failed
                  ? "Couldn't load the audio"
                  : !player.ready
                    ? "Loading audio…"
                    : player.unlocked
                      ? player.playing ? "Listening" : "Play again"
                      : "Tap to listen"}
              </span>
            </div>

          </main>

          <footer className="sticky bottom-0 border-t border-gray-100 bg-white pb-safe-bottom">
            <div className="mx-auto max-w-xl px-4 pt-3">
              <div className="grid grid-cols-2 gap-3">
                <button
                  onClick={() => answer("wrong")}
                  className="h-14 rounded-2xl bg-rose-50 text-[17px] font-semibold text-rose-700 transition-transform active:scale-[0.98] active:bg-rose-100"
                >
                  Wrong
                </button>
                <button
                  onClick={() => answer("right")}
                  className="h-14 rounded-2xl bg-emerald-600 text-[17px] font-semibold text-white transition-transform active:scale-[0.98] active:bg-emerald-700"
                >
                  Right
                </button>
              </div>
              <div className="flex items-center justify-between pb-2 pt-1">
                <button
                  onClick={back}
                  disabled={!index}
                  className="h-11 px-2 text-[15px] text-gray-500 disabled:opacity-0"
                >
                  ‹ Back
                </button>
                <button
                  onClick={() => answer("unsure")}
                  className="h-11 px-2 text-[15px] text-gray-500 active:text-gray-900"
                >
                  Not sure
                </button>
              </div>
            </div>
          </footer>
        </>
      ) : (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-gray-500">
          This transcript has no lines long enough to check.
        </div>
      )}
    </div>
  );
}

function verdictWord(v: Verdict) {
  return v === "right" ? "right" : v === "wrong" ? "wrong" : "not sure";
}

type Check = {
  key: string;
  verdict: Verdict;
  fix: string | null;
  logprob: number | null;
  filled?: boolean;
  text: string;
  start: number;
  end: number;
};

/**
 * What the answers say about whisper's confidence.
 *
 * The one comparison that matters for the gate: of the lines whisper doubted,
 * how many were wrong, against the lines it was sure of. If doubt predicts
 * wrongness, the score can gate publishing; if the sure lines are wrong about
 * as often, it can't, and another check has to carry the weight.
 */
function Results({
  kind,
  save,
  name,
  checks,
  canAddMore,
  tally,
  kindLabel,
  onMore,
  onDone,
  playLine,
  stop,
}: {
  tally?: Tally;
  kindLabel?: string;
  kind: CheckKind;
  save: (input: SaveInput) => void;
  name: string;
  checks: Check[];
  canAddMore: boolean;
  onMore: () => void;
  onDone: () => void;
  playLine: (l: { start: number; end: number }) => void;
  stop: () => void;
}) {
  const judged = checks.filter((c) => c.verdict !== "unsure");
  const wrong = checks.filter((c) => c.verdict === "wrong");
  const unsure = checks.length - judged.length;
  const doubted = judged.filter((c) => c.logprob != null && c.logprob < LOW_CONFIDENCE_LOGPROB);
  const sure = judged.filter((c) => !(c.logprob != null && c.logprob < LOW_CONFIDENCE_LOGPROB));
  const wrongIn = (cs: Check[]) => cs.filter((c) => c.verdict === "wrong").length;

  return (
    <main className="mx-auto w-full max-w-xl flex-1 px-5 pb-safe-bottom py-8">
      <p className="text-[13px] font-medium uppercase tracking-wide text-gray-400">{name}</p>
      <h2 className="mt-2 text-[28px] font-bold leading-tight tracking-tight">
        {wrong.length === 0
          ? `All ${judged.length} lines were right`
          : `${wrong.length} of ${judged.length} lines were wrong`}
      </h2>
      {unsure ? (
        <p className="mt-1 text-[15px] text-gray-500">
          Plus {unsure} you weren't sure about, left out of the counts.
        </p>
      ) : null}

      {kind === "sample" && tally ? (
        <KindRate label={kindLabel ?? ""} tally={tally} />
      ) : kind === "draft" ? (
        <section className="mt-8 rounded-2xl bg-gray-50 p-4">
          <h3 className="text-[15px] font-semibold">Can matched lyrics be trusted?</h3>
          <p className="mt-1 text-[13px] leading-snug text-gray-500">
            These lines count as confirmed because the transcriber&apos;s words lined up with the published lyrics.
            Here&apos;s how that holds up against what you heard.
          </p>
          <Bar
            label="Lines the transcriber heard too"
            wrong={wrongIn(judged.filter((c) => !c.filled))}
            total={judged.filter((c) => !c.filled).length}
          />
          <Bar
            label="Lines placed by the song's timing"
            wrong={wrongIn(judged.filter((c) => c.filled))}
            total={judged.filter((c) => c.filled).length}
          />
        </section>
      ) : (
        <section className="mt-8 rounded-2xl bg-gray-50 p-4">
          <h3 className="text-[15px] font-semibold">Does whisper know when it's wrong?</h3>
          <p className="mt-1 text-[13px] leading-snug text-gray-500">
            You weren't shown its confidence while listening. Here's how it lines up with what you heard.
          </p>
          <Bar label="Lines whisper doubted" wrong={wrongIn(doubted)} total={doubted.length} />
          <Bar label="Lines whisper was sure of" wrong={wrongIn(sure)} total={sure.length} />
        </section>
      )}

      {wrong.length ? (
        <section className="mt-8">
          <h3 className="text-[15px] font-semibold">Wrong lines</h3>
          <p className="mt-1 text-[13px] text-gray-500">
            Optional: type what was actually said. It helps later checks.
          </p>
          <ul className="mt-3 divide-y divide-gray-100">
            {wrong
              .slice()
              .sort((a, b) => a.start - b.start)
              .map((c) => (
                <WrongLine key={c.key} save={save} check={c} playLine={playLine} />
              ))}
          </ul>
        </section>
      ) : null}

      <div className="mt-10 flex flex-col gap-3">
        <button
          onClick={() => {
            stop();
            onDone();
          }}
          className="h-14 rounded-2xl bg-gray-900 text-[17px] font-semibold text-white active:bg-gray-700"
        >
          Done
        </button>
        {canAddMore ? (
          <button onClick={onMore} className="h-11 text-[15px] font-medium text-gray-600 active:text-gray-900">
            {kind === "sample" ? "Hear 10 more, from another episode" : "Check 10 more lines"}
          </button>
        ) : null}
      </div>
    </main>
  );
}

/**
 * A share found wrong in a sample, and the range it could really be in:
 * a Wilson 95% interval, which stays sensible at 0 of 10.
 */
export function wilson(wrong: number, n: number) {
  if (!n) return null;
  const z = 1.96, p = wrong / n, z2 = z * z;
  const mid = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return { p, lo: Math.max(0, mid - half), hi: Math.min(1, mid + half) };
}

export function rateText(wrong: number, n: number) {
  const w = wilson(wrong, n);
  if (!w) return "Not heard yet";
  const pc = (x: number) => `${Math.round(x * 100)}%`;
  return `${pc(w.p)} wrong · could be ${pc(w.lo)}–${pc(w.hi)}`;
}

function KindRate({ label, tally }: { label: string; tally: Tally }) {
  const n = tally.right + tally.wrong;
  return (
    <section className="mt-8 rounded-2xl bg-gray-50 p-4">
      <h3 className="text-[15px] font-semibold">{label}</h3>
      <p className="mt-1 text-[13px] leading-snug text-gray-500">
        Every line of this kind you&apos;ve heard so far: {n} judged{tally.unsure ? `, ${tally.unsure} you couldn't tell` : ""}.
      </p>
      <p className="mt-3 text-[17px] font-semibold tabular-nums">{rateText(tally.wrong, n)}</p>
      <p className="mt-1 text-[13px] text-gray-500">The range narrows with every batch.</p>
    </section>
  );
}

function Bar({ label, wrong, total }: { label: string; wrong: number; total: number }) {
  const share = total ? wrong / total : 0;
  return (
    <div className="mt-4">
      <div className="flex items-baseline justify-between text-[15px]">
        <span>{label}</span>
        <span className="tabular-nums text-gray-500">
          {total ? `${wrong} of ${total} wrong` : "none checked"}
        </span>
      </div>
      <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-gray-200">
        <div className="h-full rounded-full bg-rose-500" style={{ width: `${share * 100}%` }} />
      </div>
    </div>
  );
}

function WrongLine({
  save,
  check,
  playLine,
}: {
  save: (input: SaveInput) => void;
  check: Check;
  playLine: (l: { start: number; end: number }) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(check.fix ?? "");
  const replay = () => playLine(check);

  return (
    <li className="py-3">
      <div className="flex items-start gap-3">
        <button
          onClick={replay}
          aria-label="Play this line"
          className="-ml-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-gray-500 active:bg-gray-100"
        >
          <svg viewBox="0 0 24 24" className="ml-0.5 h-5 w-5" aria-hidden>
            <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5Z" fill="currentColor" />
          </svg>
        </button>
        <div className="min-w-0 flex-1 pt-2.5">
          <p className="text-[15px] leading-snug text-gray-500 line-through decoration-rose-300">{check.text}</p>
          {check.fix && !editing ? (
            <p className="mt-1 text-[15px] leading-snug text-gray-900">{check.fix}</p>
          ) : null}
          {editing ? (
            <form
              className="mt-2"
              onSubmit={(e) => {
                e.preventDefault();
                save({ key: check.key, verdict: "wrong", fix: value });
                setEditing(false);
              }}
            >
              <textarea
                autoFocus
                value={value}
                onChange={(e) => setValue(e.target.value)}
                rows={2}
                placeholder="What was said"
                // 16px or more, or iOS zooms the page when the field takes focus.
                className="w-full rounded-xl border border-gray-300 p-3 text-[16px] leading-snug focus:border-gray-900 focus:outline-none"
              />
              <div className="mt-2 flex justify-end gap-2">
                <button type="button" onClick={() => setEditing(false)} className="h-11 px-3 text-[15px] text-gray-500">
                  Cancel
                </button>
                <button type="submit" className="h-11 rounded-xl bg-gray-900 px-4 text-[15px] font-semibold text-white">
                  Save
                </button>
              </div>
            </form>
          ) : (
            <button
              onClick={() => {
                setValue(check.fix ?? check.text);
                setEditing(true);
              }}
              className="mt-1 h-11 text-[15px] font-medium text-sky-600 active:text-sky-800"
            >
              {check.fix ? "Edit what was said" : "Add what was said"}
            </button>
          )}
        </div>
      </div>
      <span className="sr-only">{formatTimeSecs(check.start)}</span>
    </li>
  );
}
