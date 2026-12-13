import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/router";
import { trpc } from "@/utils/trpc";
import { cn } from "@/lib/utils";
import {
  LOW_CONFIDENCE_LOGPROB,
  LOW_CONFIDENCE_MIN_WORDS,
} from "@/lib/transcriptConfidence";
import {
  assertSegmentsInvariants,
  joinLines,
  splitLine,
  type TranscriptLine,
} from "@/lib/transcriptEdit";
import { wordStarts, wordsSpokenBy } from "@/lib/transcriptWords";
import type { WordTimings } from "@/lib/transcriptWords";
import { clamp, formatTimeSecs } from "@/client/helpers";
import { AudioPlayer } from "../components/AudioPlayer";
import {
  AdminPage,
  Button,
  Card,
  Empty,
  Pill,
  Tone,
  timeAgo,
} from "./AdminChrome";
import { CheckLines } from "./CheckLines";

/**
 * Reviewing proposed changes to episodes.
 *
 * The shape is borrowed from a pull request, and only the shape: a batch of
 * related changes arrives together, you skim what each one would do, open the
 * ones that need attention, fix them in place, and apply the batch. There is
 * no branching, no merging and no conflict — episodes are independent, and a
 * proposal either becomes the episode's data or it doesn't.
 *
 * Each of the three levels is a whole page. A transcript is two hours of
 * speech and the evidence panel is a second column beside it; that does not
 * belong in a card on a dashboard, and cramming it into one was the difference
 * between a screen you can work in and a screen you tolerate.
 */

const STATUS_TONE: Record<string, Tone> = {
  open: "attention",
  applied: "good",
  rejected: "neutral",
};

/**
 * The stored status and the word for it differ on purpose. "open" is what the
 * database has held since the first of these was written and renaming it would
 * be a migration for no gain; "waiting" is what it actually means to whoever
 * has to do something about it.
 */
function statusWord(status: string) {
  return status === "open" ? "waiting" : status;
}

export function EditRequestsScreen() {
  const router = useRouter();
  const batchId = typeof router.query.batch === "string" ? router.query.batch : null;
  // `request` is the old name for the same thing; links to it still exist.
  const changeId =
    typeof router.query.change === "string"
      ? router.query.change
      : typeof router.query.request === "string"
        ? router.query.request
        : null;

  /**
   * Where you are lives in the URL, not in component state.
   *
   * Reviewing is done in long sittings, often on a phone, and anything that
   * remounts this — a reload, a dropped connection, the back button — would
   * otherwise drop you at the top of the list having lost the change you were
   * three hundred lines into. Shallow, because this is one screen rather than
   * several pages.
   */
  const go = (query: Record<string, string>) =>
    router.push({ pathname: router.pathname, query }, undefined, { shallow: true });

  if (changeId && router.query.check === "1") {
    const back: Record<string, string> = batchId
      ? { batch: batchId, change: changeId }
      : { change: changeId };
    return <CheckLines id={changeId} onDone={() => go(back)} />;
  }
  if (changeId) {
    return (
      <ChangeView
        onCheck={() =>
          go(batchId ? { batch: batchId, change: changeId, check: "1" } : { change: changeId, check: "1" })
        }
        id={changeId}
        backLabel={batchId ? "Batch" : "All changes"}
        onBack={() => go(batchId ? { batch: batchId } : { review: "1" })}
      />
    );
  }
  return (
    <ChangeList
      batchId={batchId}
      onBack={() => go({})}
      onOpen={(id) => go(batchId ? { batch: batchId, change: id } : { change: id })}
      onClearBatch={() => go({ review: "1" })}
    />
  );
}

/**
 * Every change, in one list.
 *
 * It used to take three screens to reach a change: batches, then the batch,
 * then the change. Six of seven batches hold exactly one change, so two of
 * those screens existed to show you a list of one and make you click it. The
 * batch is still how a set of changes arrived and is still worth seeing, but
 * it belongs on the row as a label you can filter by, not as a floor of the
 * building you have to walk through.
 */
function ChangeList({
  batchId,
  onBack,
  onOpen,
  onClearBatch,
}: {
  batchId: string | null;
  onBack: () => void;
  onOpen: (id: string) => void;
  onClearBatch: () => void;
}) {
  const utils = trpc.useUtils();
  const [showDecided, setShowDecided] = useState(false);

  const changes = trpc["admin.editRequests"].useQuery(
    batchId ? { batchId } : {},
    { refetchOnWindowFocus: false },
  );
  const applyAll = trpc["admin.applyEditRequestBatch"].useMutation({
    onSettled: () => {
      utils["admin.editRequests"].invalidate();
      utils["admin.editRequestBatches"].invalidate();
      utils["admin.syncStatus"].invalidate();
    },
  });

  const rows = changes.data ?? [];
  const waiting = rows.filter((r) => r.status === "open");
  const decided = rows.filter((r) => r.status !== "open");
  // Decided changes are history: useful to look up, noise to scroll past.
  const shown = showDecided ? rows : waiting;
  const batchLabel = batchId ? rows[0]?.batchLabel : null;

  return (
    <AdminPage
      title={batchLabel ?? "Changes"}
      subtitle={
        rows.length === 0
          ? undefined
          : `${waiting.length} waiting${decided.length ? ` · ${decided.length} decided` : ""}`
      }
      back={
        batchId
          ? { label: "All changes", onClick: onClearBatch }
          : { label: "Admin", onClick: onBack }
      }
      actions={
        batchId && waiting.length > 1 ? (
          <Button
            onClick={() => {
              if (confirm(`Apply ${waiting.length} changes to the live episodes?`)) {
                applyAll.mutate({ batchId });
              }
            }}
            disabled={applyAll.isPending}
          >
            {applyAll.isPending ? "Applying…" : `Apply all ${waiting.length}`}
          </Button>
        ) : null
      }
    >
      {applyAll.data && applyAll.data.failed.length > 0 ? (
        <Card>
          <p className="text-sm text-rose-600">
            {applyAll.data.applied} applied, {applyAll.data.failed.length} failed:{" "}
            {applyAll.data.failed[0].error}
          </p>
        </Card>
      ) : null}

      <Card padded={false}>
        {decided.length > 0 ? (
          <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-4 py-2">
            <span className="text-sm text-gray-500">
              {showDecided
                ? `${rows.length} changes`
                : `${waiting.length} waiting · ${decided.length} hidden`}
            </span>
            <Button variant="quiet" onClick={() => setShowDecided((v) => !v)}>
              {showDecided ? "Hide decided" : "Show decided"}
            </Button>
          </div>
        ) : null}

        {changes.isPending ? (
          <div className="p-4">
            <Empty>Loading…</Empty>
          </div>
        ) : shown.length === 0 ? (
          <div className="p-4">
            <Empty>
              {rows.length === 0
                ? "Nothing submitted yet. Changes are prepared and sent from the pipeline."
                : "Nothing waiting. Everything here has been decided."}
            </Empty>
          </div>
        ) : (
          <ul className="divide-y divide-gray-100">
            {shown.map((r) => (
              <li key={r.id}>
                <button
                  onClick={() => onOpen(r.id)}
                  className="w-full px-4 py-3 text-left hover:bg-gray-50"
                >
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="truncate font-medium">{r.episodeName}</span>
                    <Pill tone={STATUS_TONE[r.status]}>{statusWord(r.status)}</Pill>
                  </div>
                  <div className="mt-0.5 text-sm text-gray-500">
                    {changeSummary(r)}
                    {r.edited ? " · edited here" : ""}
                  </div>
                  <div className="mt-0.5 text-xs text-gray-400">
                    from {r.batchLabel} · {timeAgo(r.submittedAt)}
                  </div>
                  {r.note ? (
                    <div className="mt-1 text-sm italic text-gray-500">{r.note}</div>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </AdminPage>
  );
}

/** What this change would do, in a line you can read without opening it. */
function changeSummary(r: {
  status: "open" | "applied" | "rejected";
  appliedRevision: number | null;
  replaces: { revision: number; lines: number } | null;
  changes: { added: number; removed: number; changed: number } | null;
  lines: number;
  durationS: number;
  langs: string[];
}) {
  // Once applied, the proposal and what is live are the same thing, so
  // describing the difference between them would only ever say "none".
  if (r.status === "applied") {
    return `Applied · ${r.lines} lines${
      r.appliedRevision ? ` · now revision ${r.appliedRevision}` : ""
    }`;
  }
  if (r.status === "rejected") return `Rejected · ${r.lines} lines, not published`;

  if (!r.replaces) {
    return `Adds a transcript · ${r.lines} lines · ${formatTimeSecs(r.durationS)}${
      r.langs.length > 1 ? ` · ${r.langs.slice(0, 3).join(", ")}` : ""
    }`;
  }
  const c = r.changes;
  if (!c || (c.added === 0 && c.removed === 0 && c.changed === 0)) {
    return "No change from the transcript already published";
  }
  const parts = [];
  if (c.added) parts.push(`${c.added} new`);
  if (c.removed) parts.push(`${c.removed} gone`);
  if (c.changed) parts.push(`${c.changed} reworded`);
  return `Replaces the current transcript · ${parts.join(", ")}`;
}

function BatchView({
  batchId,
  onBack,
  onOpen,
}: {
  batchId: string;
  onBack: () => void;
  onOpen: (id: string) => void;
}) {
  const utils = trpc.useUtils();
  const requests = trpc["admin.editRequests"].useQuery(
    { batchId },
    { refetchOnWindowFocus: false },
  );
  const applyAll = trpc["admin.applyEditRequestBatch"].useMutation({
    onSettled: () => {
      utils["admin.editRequests"].invalidate();
      utils["admin.editRequestBatches"].invalidate();
      utils["admin.syncStatus"].invalidate();
    },
  });

  const rows = requests.data ?? [];
  const openCount = rows.filter((r) => r.status === "open").length;

  return (
    <AdminPage
      title={rows[0]?.batchLabel ?? "Batch"}
      subtitle={
        rows.length
          ? `${rows.length} ${rows.length === 1 ? "change" : "changes"}${openCount ? ` · ${openCount} waiting` : " · all decided"}`
          : undefined
      }
      back={{ label: "Edit requests", onClick: onBack }}
      actions={
        openCount > 0 ? (
          <Button
            onClick={() => {
              if (
                confirm(
                  `Apply ${openCount} ${openCount === 1 ? "change" : "changes"} to the live episodes?`,
                )
              ) {
                applyAll.mutate({ batchId });
              }
            }}
            disabled={applyAll.isPending}
          >
            {applyAll.isPending ? "Applying…" : `Apply all ${openCount}`}
          </Button>
        ) : null
      }
    >
      {applyAll.data && applyAll.data.failed.length > 0 ? (
        <Card>
          <p className="text-sm text-rose-600">
            {applyAll.data.applied} applied, {applyAll.data.failed.length} failed:{" "}
            {applyAll.data.failed[0].error}
          </p>
        </Card>
      ) : null}

      <Card padded={false}>
        {requests.isPending ? (
          <div className="p-4">
            <Empty>Loading…</Empty>
          </div>
        ) : rows.length === 0 ? (
          <div className="p-4">
            <Empty>This batch is empty.</Empty>
          </div>
        ) : (
          <ul className="divide-y divide-gray-100">
            {rows.map((r) => (
              <li key={r.id}>
                <button
                  onClick={() => onOpen(r.id)}
                  className="w-full px-4 py-3 text-left hover:bg-gray-50"
                >
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="truncate font-medium">{r.episodeName}</span>
                    <Pill tone={STATUS_TONE[r.status]}>{r.status}</Pill>
                  </div>
                  <div className="mt-0.5 text-sm text-gray-500">
                    {changeSummary(r)}
                    {r.edited ? " · edited here" : ""}
                  </div>
                  {r.note ? (
                    <div className="mt-1 text-sm italic text-gray-500">
                      {r.note}
                    </div>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </AdminPage>
  );
}

// ---------------------------------------------------------------------------

type Line = TranscriptLine;

/**
 * The same identity the server's diff uses: start time, plus which one it is
 * when several lines share it. Whisper does repeat a timestamp now and then,
 * and everything here — the React key, the edit, the cut, the diff lookup —
 * would otherwise apply to the wrong line, or to several at once.
 */
function withKeys(lines: Line[]) {
  const seen = new Map<number, number>();
  return lines.map((line) => {
    const n = seen.get(line.start) ?? 0;
    seen.set(line.start, n + 1);
    return { ...line, key: `${line.start}:${n}` };
  });
}

const PAGE = 250;

/** Draft lines are stored without keys; keys are derived again at render. */
function withoutKeys(lines: (Line & { key?: string })[]): Line[] {
  return lines.map(({ key: _k, ...line }) => line);
}

// ---------------------------------------------------------------------------

/**
 * Episode audio for the reviewer.
 *
 * Fixing a mishearing means knowing what was actually said, so the request
 * view carries a small transport and a play control per line. The stream URL
 * is deliberately not a query that runs on mount: `episode.getStreamUrl`
 * calls SoundCloud, which is rate-limited, so it is fetched on the first
 * press of play and never before.
 */
function useReviewAudio(episodeId: string | undefined, requestId: string) {
  const utils = trpc.useUtils();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [loadingStream, setLoadingStream] = useState(false);
  const [streamFailed, setStreamFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [atMs, setAtMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);
  // A seek asked for before the element has metadata — the first play, or a
  // line clicked while the stream is still loading — is applied on ready.
  const pendingSeekMs = useRef<number | null>(null);

  // Switching requests re-renders this view rather than remounting it (the id
  // is a query parameter), and the old episode must go silent the moment the
  // reviewer moves on. Clearing the stream URL unmounts the <audio> element,
  // whose cleanup pauses it; a fetch in flight is discarded by its guard.
  const requestIdRef = useRef(requestId);
  useEffect(() => {
    requestIdRef.current = requestId;
    setPlaying(false);
    setStreamUrl(null);
    setStreamFailed(false);
    setAtMs(0);
    setDurationMs(0);
    pendingSeekMs.current = null;
  }, [requestId]);

  async function fetchStreamUrl(): Promise<string | null> {
    if (!episodeId) return null;
    setLoadingStream(true);
    try {
      // Stream URLs from SoundCloud are signed and short-lived, so this is
      // fetched fresh each time rather than served from the query cache.
      const res = await utils["episode.getStreamUrl"].fetch(
        { episodeId },
        { staleTime: 0 },
      );
      // The reviewer may have moved to another request while SoundCloud was
      // thinking; a stale URL belongs to neither this view nor its audio.
      if (requestIdRef.current !== requestId) return null;
      if (!res) {
        setStreamFailed(true);
        return null;
      }
      setStreamUrl(res.stream_url);
      return res.stream_url;
    } catch {
      setStreamFailed(true);
      return null;
    } finally {
      setLoadingStream(false);
    }
  }

  /** Play, seeking to `startSecs` first when the audio is already loaded. */
  async function playFrom(startSecs: number) {
    setStreamFailed(false);
    if (!streamUrl && !(await fetchStreamUrl())) return;

    const seekMs = Math.round(startSecs * 1000);
    const el = audioRef.current;
    if (el && el.currentSrc) {
      el.currentTime = seekMs / 1000;
      pendingSeekMs.current = null;
    } else {
      pendingSeekMs.current = seekMs;
    }
    setPlaying(true);
  }

  function togglePlay() {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (streamUrl) {
      setPlaying(true);
    } else {
      void playFrom(0);
    }
  }

  function skip(secs: number) {
    const el = audioRef.current;
    if (!el || !el.currentSrc) return;
    // timeupdate does not fire while paused, so `atMs` is the last known
    // position; skipping from it keeps the buttons honest in either state.
    const target = clamp(atMs / 1000 + secs, 0, el.duration || Infinity);
    el.currentTime = target;
    setAtMs(target * 1000);
  }

  // Space plays and pauses — but Enter and Backspace already mean split and
  // join inside a line's editor, so the shortcut must never fire while the
  // reviewer is typing, or on a focused button (where space already means
  // "press this"). The refs keep the listener from resubscribing on every
  // progress tick.
  const toggleRef = useRef(togglePlay);
  toggleRef.current = togglePlay;
  const skipRef = useRef(skip);
  skipRef.current = skip;

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.code !== "Space" || e.repeat) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(
            target.tagName,
          ))
      ) {
        return;
      }
      e.preventDefault();
      toggleRef.current();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return {
    audioRef,
    streamUrl,
    loadingStream,
    streamFailed,
    playing,
    atMs,
    durationMs,
    togglePlay,
    skip,
    playFrom,
    // The element reports its own life back: ended tracks and episodes pause
    // it, and a play() we did not initiate (autoplay policies, media keys)
    // still shows as playing rather than as a lie on the transport.
    element: streamUrl
      ? {
          ref: audioRef,
          mp3StreamUrl: streamUrl,
          playing,
          onReady(duration: number) {
            setDurationMs(duration);
            const el = audioRef.current;
            if (el && pendingSeekMs.current != null) {
              el.currentTime = pendingSeekMs.current / 1000;
              pendingSeekMs.current = null;
            }
          },
          onPlayProgressChange: (ms: number) => setAtMs(ms),
          onPause: () => setPlaying(false),
          onPlay: () => setPlaying(true),
          onEnded: () => setPlaying(false),
        }
      : null,
  };
}

/**
 * The current line, with the words said so far lit and the rest still dim —
 * the same reading experience as the listening view's SpokenWords, in the
 * review screen's light theme rather than the player's dark one. Only the
 * playing line is broken into words; every other line stays a single span.
 */
function SpokenWords({
  line,
  atSecs,
}: {
  line: { start: number; text: string; words?: WordTimings };
  atSecs: number;
}) {
  const starts = useMemo(
    () => wordStarts(line.start, line.words),
    [line.start, line.words],
  );

  if (!line.words || starts.length === 0) return <>{line.text}</>;

  const spoken = wordsSpokenBy(starts, atSecs);

  return (
    <>
      {line.words.w.map((word, i) => (
        <span
          key={i}
          className={cn(
            "transition-colors duration-300",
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

const TRANSPORT_BUTTON =
  "min-h-11 min-w-11 rounded-lg border border-gray-200 bg-white px-1.5 py-1 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-40 sm:min-h-0 sm:min-w-0";

/**
 * Play, pause, where the audio is, and a few seconds either way. It lives in
 * the sticky header's action slot — reachable while scrolling a two-hour
 * transcript, without a second fixed bar competing with the page's own.
 */
function Transport({
  playing,
  loading,
  failed,
  ready,
  atMs,
  durationMs,
  onToggle,
  onSkip,
}: {
  playing: boolean;
  loading: boolean;
  failed: boolean;
  ready: boolean;
  atMs: number;
  durationMs: number;
  onToggle: () => void;
  onSkip: (secs: number) => void;
}) {
  // Blurring on click is what lets space take over afterwards: a button left
  // focused would swallow it as "press this" instead of play/pause.
  const blur = (e: React.MouseEvent<HTMLButtonElement>) =>
    e.currentTarget.blur();

  return (
    <div className="flex items-center gap-1">
      {failed ? (
        <span className="text-xs text-rose-600" title="The episode's audio could not be loaded">
          no audio
        </span>
      ) : null}
      <button onClick={(e) => { blur(e); onSkip(-5); }} disabled={!ready} className={TRANSPORT_BUTTON} title="Back 5 seconds">
        −5s
      </button>
      <button
        onClick={(e) => { blur(e); onToggle(); }}
        disabled={loading}
        className={cn(TRANSPORT_BUTTON, "px-2")}
        title={ready ? "Play or pause (space)" : "Load the episode's audio and play"}
      >
        {loading ? "…" : playing ? "⏸" : "▶"}
      </button>
      <button onClick={(e) => { blur(e); onSkip(5); }} disabled={!ready} className={TRANSPORT_BUTTON} title="Forward 5 seconds">
        +5s
      </button>
      <span className="ml-1 whitespace-nowrap text-xs tabular-nums text-gray-500">
        {formatTimeSecs(atMs / 1000)}
        {durationMs ? ` / ${formatTimeSecs(durationMs / 1000)}` : ""}
      </span>
    </div>
  );
}

function ChangeView({
  id,
  onBack,
  backLabel,
  onCheck,
}: {
  id: string;
  onBack: () => void;
  backLabel: string;
  onCheck: () => void;
}) {
  const utils = trpc.useUtils();
  const request = trpc["admin.editRequest"].useQuery(
    { id },
    { refetchOnWindowFocus: false },
  );

  const [draft, setDraft] = useState<Line[] | null>(null);
  const [cut, setCut] = useState<Set<string>>(new Set());
  // Lines whose start came out of a split without word timings to read it
  // from — marked in place, so a guessed time is never mistaken for a real
  // one. Cleared with the rest of the draft on save or discard.
  const [estimated, setEstimated] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  // The editor commits on blur; split and join unmount it instead, so blur
  // would re-run the commit against a draft that no longer has that line.
  // Set on the paths that unmount, cleared when a fresh editor opens.
  const skipBlurCommit = useRef(false);
  const editRef = useRef<HTMLInputElement | null>(null);
  const [filter, setFilter] = useState("");
  // When there is a previous version, what you came to see is what differs;
  // the unchanged 500 lines are context you can ask for. A first transcript
  // has no diff at all, so there is nothing to narrow to.
  const [changesOnly, setChangesOnly] = useState(false);
  const [defaultedFilter, setDefaultedFilter] = useState(false);
  const [lowConfOnly, setLowConfOnly] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const [note, setNote] = useState<string | null>(null);

  const audio = useReviewAudio(request.data?.episodeId, id);

  const refresh = () => {
    utils["admin.editRequest"].invalidate({ id });
    utils["admin.editRequests"].invalidate();
    utils["admin.editRequestBatches"].invalidate();
    utils["admin.syncStatus"].invalidate();
  };

  const save = trpc["admin.updateEditRequest"].useMutation({
    onSuccess: () => {
      setDraft(null);
      setCut(new Set());
      setEstimated(new Set());
      refresh();
    },
  });
  const apply = trpc["admin.applyEditRequest"].useMutation({ onSettled: refresh });

  const data = request.data;
  const lines = useMemo(
    () => withKeys(draft ?? data?.proposal.segments ?? []),
    [draft, data?.proposal.segments],
  );

  /** Which lines the diff calls new or reworded, for marking and filtering. */
  const changedLines = useMemo(() => {
    const map = new Map<string, "added" | "changed">();
    for (const row of data?.diff ?? []) {
      if (row.change === "added" || row.change === "changed") {
        map.set(row.key, row.change);
      }
    }
    return map;
  }, [data?.diff]);

  const previousText = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of data?.diff ?? []) {
      if (row.change === "changed" && row.before) map.set(row.key, row.before);
    }
    return map;
  }, [data?.diff]);

  /**
   * Which lines whisper itself was unsure of. The model reports an average
   * log-probability per segment, and the worst tenth of lines — the mishears,
   * the lyrics transcribed as speech — sit below it. Very short lines are
   * left out on purpose: their score is noise, and they were drowning the
   * filter in "Thank you." (see transcriptConfidence for the numbers).
   * Requests made before the number was carried through have none, and their
   * reviewers see nothing new.
   */
  const lowConfLines = useMemo(() => {
    const keys = new Set<string>();
    for (const l of lines) {
      if (
        l.logprob != null &&
        l.logprob < LOW_CONFIDENCE_LOGPROB &&
        l.text.split(/\s+/).filter(Boolean).length >= LOW_CONFIDENCE_MIN_WORDS
      ) {
        keys.add(l.key);
      }
    }
    return keys;
  }, [lines]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return lines.filter((l) => {
      if (changesOnly && !changedLines.has(l.key)) return false;
      if (lowConfOnly && !lowConfLines.has(l.key)) return false;
      if (needle && !l.text.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [lines, filter, changesOnly, lowConfOnly, changedLines, lowConfLines]);

  /**
   * Which line the audio is in, so it can be marked and its words lit.
   *
   * Same binary search the listening view runs, over the draft's lines. The
   * list deliberately does not follow the playhead — a reviewer is reading and
   * editing a specific line, and a page that moves under the cursor mid-edit
   * is far worse here than in a player.
   */
  const playingIndex = useMemo(() => {
    if (audio.atMs === 0 && !audio.playing) return -1;
    const atSecs = audio.atMs / 1000;
    let lo = 0;
    let hi = lines.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].start <= atSecs) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }, [lines, audio.atMs, audio.playing]);

  const lineIndexByKey = useMemo(
    () => new Map(lines.map((l, i) => [l.key, i])),
    [lines],
  );

  useEffect(() => {
    if (defaultedFilter || !data) return;
    setDefaultedFilter(true);
    if (data.diff && data.diff.some((row) => row.change !== "same")) setChangesOnly(true);
  }, [data, defaultedFilter]);

  const dirty = draft !== null || cut.size > 0;

  function editLine(key: string, text: string) {
    // An empty line would break the "no line is empty" invariant the server
    // and the word highlight both count on; cutting the line is how a line
    // goes away.
    if (!text.trim()) return;
    setDraft(lines.map(({ key: k, ...line }) => (k === key ? { ...line, text } : line)));
  }

  /**
   * Split the line at a character offset of its text.
   *
   * `text` is whatever is in the editor at the moment — typing then hitting
   * Enter must split the typed words, not the ones it opened with.
   */
  function splitLineAt(key: string, cursor: number, text?: string) {
    const idx = lines.findIndex((l) => l.key === key);
    if (idx < 0) return;
    const line = text !== undefined ? { ...lines[idx], text } : lines[idx];
    const result = splitLine(line, cursor);
    if (!result) {
      if (text !== undefined) editLine(key, text);
      return;
    }
    const next = withoutKeys([
      ...lines.slice(0, idx),
      result.first,
      result.second,
      ...lines.slice(idx + 1),
    ]);
    assertSegmentsInvariants(next);
    setDraft(next);
    if (result.estimated) {
      // Keys come from the start time, so re-derive the new line's the same
      // way the list will when it renders.
      const secondKey = withKeys(next)[idx + 1].key;
      setEstimated((current) => new Set(current).add(secondKey));
    }
    setEditing(null);
  }

  /** Fold the line into the one above it. */
  function joinWithPrevious(key: string, text?: string) {
    const idx = lines.findIndex((l) => l.key === key);
    if (idx <= 0) return;
    const line = text !== undefined ? { ...lines[idx], text } : lines[idx];
    const joined = joinLines(lines[idx - 1], line);
    const next = withoutKeys([
      ...lines.slice(0, idx - 1),
      joined,
      ...lines.slice(idx + 1),
    ]);
    assertSegmentsInvariants(next);
    setDraft(next);
    setEditing(null);
  }

  function toggleCut(key: string) {
    setCut((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function onSave() {
    const kept = lines.filter((l) => !cut.has(l.key)).map(({ key, ...line }) => line);
    save.mutate({ id, segments: kept });
  }

  if (request.isPending) {
    return (
      <AdminPage title="Loading…" back={{ label: "Back", onClick: onBack }}>
        <Empty>Loading the change…</Empty>
      </AdminPage>
    );
  }
  if (!data) {
    return (
      <AdminPage title="Not found" back={{ label: "Back", onClick: onBack }}>
        <Empty>That edit request no longer exists.</Empty>
      </AdminPage>
    );
  }

  const selectedLine = lines.find((l) => l.key === selected) ?? null;

  return (
    <AdminPage
      title={data.episodeName}
      subtitle={
        changeSummary(data) +
        (lowConfLines.size > 0
          ? ` · ${lowConfLines.size} ${lowConfLines.size === 1 ? "line" : "lines"} to check`
          : "")
      }
      back={{ label: backLabel, onClick: onBack }}
      actions={
        <>
          <Transport
            playing={audio.playing}
            loading={audio.loadingStream}
            failed={audio.streamFailed}
            ready={audio.streamUrl !== null}
            atMs={audio.atMs}
            durationMs={audio.durationMs}
            onToggle={audio.togglePlay}
            onSkip={audio.skip}
          />
          <Pill tone={STATUS_TONE[data.status]}>{statusWord(data.status)}</Pill>
          {data.status === "open" ? (
            <Button
              variant="danger"
              onClick={() => {
                if (dirty) {
                  alert("Save your edits first — applying publishes what is saved.");
                  return;
                }
                if (confirm("Apply this change to the live episode?")) {
                  apply.mutate({ id });
                }
              }}
              disabled={apply.isPending}
            >
              {apply.isPending ? "Applying…" : "Apply"}
            </Button>
          ) : null}
        </>
      }
    >
      {/* Nothing until the first play: the stream URL behind this element is
          a rate-limited call to SoundCloud, so it must not run on page open. */}
      {audio.element ? <AudioPlayer {...audio.element} /> : null}

      {data.proposal.kind === "transcript" ? <CheckEntry id={id} onCheck={onCheck} /> : null}

      <Card>
        {/* The first thing to settle is what this would do to the episode as
            it stands, because "adds" and "replaces" want completely different
            attention: one is read for quality, the other for what moved. */}
        <p className="text-sm text-gray-700">
          {data.current ? (
            <>
              This episode already has a transcript — revision{" "}
              {data.current.revision}, {data.current.lines} lines, published{" "}
              {timeAgo(data.current.publishedAt)}. Applying replaces it.
            </>
          ) : (
            <>
              This episode has no transcript yet. Applying publishes this as its
              first, and nothing is overwritten.
            </>
          )}
        </p>
        <p className="mt-1 text-sm text-gray-500">
          From {data.source} · submitted {timeAgo(data.submittedAt)}
          {data.appliedRevision ? ` · now revision ${data.appliedRevision}` : ""}
        </p>

        <textarea
          value={note ?? data.note}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => {
            if (note !== null && note !== data.note) save.mutate({ id, note });
          }}
          placeholder="Note — what you changed, what still needs checking"
          className="mt-3 w-full rounded-lg border border-gray-200 p-2 text-sm"
          rows={2}
        />

        {/* Save and Discard only exist once there is something to save. Four
            buttons of equal weight, two of them permanently greyed, made it
            unclear which one was the point of the screen — Apply is. */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {dirty ? (
            <>
              <Button onClick={onSave} disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save edits"}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  if (!confirm("Discard your unsaved edits?")) return;
                  setDraft(null);
                  setCut(new Set());
                  setEstimated(new Set());
                }}
              >
                Discard
              </Button>
              <span className="text-sm font-medium text-amber-700">
                unsaved edits
              </span>
            </>
          ) : (
            <span className="text-sm text-gray-400">
              Click any line to edit it · Enter splits at the cursor ·
              Backspace at the start joins to the line above
            </span>
          )}
          <span className="flex-1" />
          {data.status === "open" ? (
            <Button
              variant="quiet"
              onClick={() => {
                if (confirm("Reject this change? It will not be published.")) {
                  save.mutate({ id, status: "rejected" });
                }
              }}
            >
              Reject
            </Button>
          ) : null}
        </div>

        {apply.isError ? (
          <p className="mt-2 text-sm text-rose-600">{apply.error.message}</p>
        ) : null}
        {save.isError ? (
          <p className="mt-2 text-sm text-rose-600">{save.error.message}</p>
        ) : null}
      </Card>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start">
        <Card padded={false}>
          <div className="flex flex-wrap items-center gap-2 border-b border-gray-100 p-3">
            <input
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setShown(PAGE);
              }}
              placeholder="Find a line…"
              className="min-w-0 flex-1 rounded-lg border border-gray-200 px-2 py-1.5 text-sm"
            />
            {changedLines.size > 0 ? (
              <Button
                variant={changesOnly ? "primary" : "secondary"}
                onClick={() => {
                  setChangesOnly((v) => !v);
                  setShown(PAGE);
                }}
              >
                Changes only
              </Button>
            ) : null}
            {lowConfLines.size > 0 ? (
              <Button
                variant={lowConfOnly ? "primary" : "secondary"}
                onClick={() => {
                  setLowConfOnly((v) => !v);
                  setShown(PAGE);
                }}
              >
                Low confidence
              </Button>
            ) : null}
          </div>

          <ul className="divide-y divide-gray-50">
            {visible.slice(0, shown).map((line) => {
              const isCut = cut.has(line.key);
              const change = changedLines.get(line.key);
              const isPlayingLine = lineIndexByKey.get(line.key) === playingIndex;
              return (
                <li
                  key={line.key}
                  className={cn(
                    "px-3 py-1.5",
                    isCut && "opacity-40",
                    // Where the audio is outranks where you last clicked: the
                    // playing line is the thing being listened to.
                    isPlayingLine && "bg-sky-50",
                    selected === line.key && !isPlayingLine && "bg-gray-50",
                  )}
                >
                  <div className="flex items-start gap-2">
                    <button
                      onClick={() =>
                        setSelected(selected === line.key ? null : line.key)
                      }
                      className={cn(
                        "w-14 shrink-0 pt-0.5 text-right text-xs tabular-nums",
                        selected === line.key
                          ? "font-semibold text-gray-900"
                          : "text-gray-400 hover:text-gray-700",
                      )}
                      title={
                        estimated.has(line.key)
                          ? "What was playing here — start is an estimate: this line was split without word timings"
                          : "What was playing here"
                      }
                    >
                      {estimated.has(line.key) ? "≈" : ""}
                      {formatTimeSecs(line.start)}
                    </button>

                    {change ? (
                      <span
                        className={cn(
                          "w-3 shrink-0 pt-0.5 text-center text-xs font-bold",
                          change === "added"
                            ? "text-emerald-600"
                            : "text-amber-600",
                        )}
                        title={change === "added" ? "new line" : "reworded"}
                      >
                        {change === "added" ? "+" : "~"}
                      </span>
                    ) : (
                      <span className="w-3 shrink-0" />
                    )}

                    {line.unclear ? (
                      // No words to edit: the checks couldn't agree on them,
                      // and readers see "[unclear]" here. Play it, or cut it.
                      <span className="min-w-0 flex-1 text-sm italic leading-relaxed text-gray-400">
                        [unclear]
                      </span>
                    ) : editing === line.key ? (
                      <div className="min-w-0 flex-1">
                        <input
                          ref={editRef}
                          autoFocus
                          defaultValue={line.text}
                          onBlur={(e) => {
                            if (skipBlurCommit.current) {
                              skipBlurCommit.current = false;
                              return;
                            }
                            editLine(line.key, e.target.value);
                            setEditing(null);
                          }}
                          onKeyDown={(e) => {
                            const el = e.currentTarget;
                            if (e.key === "Enter") {
                              e.preventDefault();
                              skipBlurCommit.current = true;
                              splitLineAt(line.key, el.selectionStart ?? 0, el.value);
                            } else if (e.key === "Escape") {
                              skipBlurCommit.current = true;
                              setEditing(null);
                            } else if (
                              e.key === "Backspace" &&
                              el.selectionStart === 0 &&
                              el.selectionEnd === 0
                            ) {
                              e.preventDefault();
                              skipBlurCommit.current = true;
                              joinWithPrevious(line.key, el.value);
                            }
                          }}
                          className="w-full rounded border border-gray-900 px-1.5 py-0.5 text-sm"
                        />
                        {/* Touch needs a way in that is not a chord. These
                            live under the editor, so only the line being
                            edited carries them — no second row on every
                            line. */}
                        <div className="mt-1 flex gap-2 text-xs">
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              skipBlurCommit.current = true;
                              splitLineAt(
                                line.key,
                                editRef.current?.selectionStart ?? 0,
                                editRef.current?.value ?? line.text,
                              );
                            }}
                            className="rounded border border-gray-200 px-1.5 py-0.5 text-gray-600 hover:bg-gray-50"
                            title={
                              line.words
                                ? "Split at the cursor, at the nearest word's time"
                                : "Split at the cursor — this line has no word timings, so the new start is an estimate"
                            }
                          >
                            ⏎ Split here
                          </button>
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              skipBlurCommit.current = true;
                              joinWithPrevious(
                                line.key,
                                editRef.current?.value ?? line.text,
                              );
                            }}
                            className="rounded border border-gray-200 px-1.5 py-0.5 text-gray-600 hover:bg-gray-50"
                            title="Join this line into the one above it"
                          >
                            ⌫ Join above
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        onClick={() => {
                          skipBlurCommit.current = false;
                          setEditing(line.key);
                        }}
                        className={cn(
                          "min-w-0 flex-1 text-left text-sm leading-relaxed",
                          isCut && "line-through",
                        )}
                      >
                        {isPlayingLine ? (
                          <SpokenWords line={line} atSecs={audio.atMs / 1000} />
                        ) : (
                          line.text
                        )}
                      </button>
                    )}

                    {/* Play from this line, for hearing what the words are.
                        Deliberately not the timestamp — that one opens the
                        evidence panel, a different question about the same
                        moment — and kept small, between the text and the
                        low/cut end of the row, so it does not crowd either. */}
                    <button
                      onClick={(e) => {
                        e.currentTarget.blur();
                        void audio.playFrom(line.start);
                      }}
                      className={cn(
                        // 44pt on a phone, as Apple asks of anything tapped;
                        // the pointer-sized original on a desk.
                        "-my-2 flex h-11 w-9 shrink-0 items-center justify-center self-center text-xs sm:my-0 sm:h-auto sm:w-auto sm:px-0.5",
                        isPlayingLine
                          ? "text-sky-600"
                          : "text-gray-300 hover:text-gray-900",
                      )}
                      title={`Play from ${formatTimeSecs(line.start)}`}
                    >
                      ▶
                    </button>

                    {lowConfLines.has(line.key) ? (
                      <span
                        className="shrink-0 self-center rounded-full bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500"
                        title={`Whisper was unsure of this line and may have misheard it (confidence ${line.logprob?.toFixed(2)})`}
                      >
                        low
                      </span>
                    ) : null}

                    <button
                      onClick={() => toggleCut(line.key)}
                      className="-my-2 flex h-11 w-9 shrink-0 items-center justify-center text-sm text-gray-300 hover:text-rose-600 sm:my-0 sm:h-auto sm:w-auto sm:px-1"
                      title={isCut ? "keep this line" : "cut this line"}
                    >
                      {isCut ? "↩" : "×"}
                    </button>
                  </div>

                  {previousText.has(line.key) ? (
                    <div className="ml-16 mt-0.5 text-xs text-gray-400 line-through">
                      {previousText.get(line.key)}
                    </div>
                  ) : null}

                  {/* On a phone there is no second column, so the evidence
                      appears under the line you picked. Both instances share
                      one query, so this costs nothing but markup. */}
                  {selected === line.key ? (
                    <div className="ml-16 mt-2 lg:hidden">
                      <LineTools id={id} at={line.start} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>

          {visible.length > shown ? (
            <div className="border-t border-gray-100 p-3">
              <button
                onClick={() => setShown((n) => n + PAGE)}
                className="w-full rounded-lg border border-gray-200 py-2 text-sm font-semibold hover:bg-gray-50"
              >
                Show more · {shown} of {visible.length}
              </button>
            </div>
          ) : (
            <div className="border-t border-gray-100 px-3 py-2 text-sm text-gray-400">
              {visible.length} of {lines.length} lines
            </div>
          )}
        </Card>

        <div className="hidden lg:sticky lg:top-24 lg:block">
          {selectedLine ? (
            <LineTools id={id} at={selectedLine.start} />
          ) : (
            <Card>
              <p className="text-sm text-gray-500">
                Pick a timestamp to see what was playing there, and where else
                those words turn up.
              </p>
            </Card>
          )}
        </div>
      </div>
    </AdminPage>
  );
}

/**
 * The way into checking a transcript by ear, and what the check found so far.
 *
 * First on the page, because on a phone it is the thing to do here: the line
 * editor below is for fixing, and a fix is only worth making once the ear has
 * said the machine got something wrong.
 */
function CheckEntry({ id, onCheck }: { id: string; onCheck: () => void }) {
  const set = trpc["admin.lineCheckSet"].useQuery({ id }, { refetchOnWindowFocus: false });
  const total = set.data?.lines.length ?? 0;
  const checks = set.data?.checks ?? [];
  const wrong = checks.filter((c) => c.verdict === "wrong").length;
  const done = total > 0 && checks.length >= total;

  return (
    <Card>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-[17px] font-semibold">Check by ear</h2>
          <p className="mt-0.5 text-sm text-gray-500">
            {done
              ? `${wrong} of ${checks.length} lines were wrong.`
              : checks.length
                ? `${checks.length} of ${total} lines checked.`
                : `Listen to ${total || 30} lines and say if each is right. About five minutes.`}
          </p>
        </div>
        <button
          onClick={onCheck}
          disabled={set.isPending || total === 0}
          className="h-11 shrink-0 rounded-xl bg-gray-900 px-5 text-[15px] font-semibold text-white active:bg-gray-700 disabled:opacity-40"
        >
          {done ? "See results" : checks.length ? "Continue" : "Start checking"}
        </button>
      </div>
    </Card>
  );
}

/**
 * Everything known about one moment.
 *
 * The hard part of reviewing one of these is not typos, it is the stretches
 * where a record was transcribed as if it were speech. Naming the record is
 * what makes the transcript worth reading, and there are three ways at it:
 * this episode's tracklist, an episode sharing the same audio whose tracklist
 * does name it, and other transcripts where the same lyric was misheard the
 * same way. None is authoritative; together they are usually enough.
 */
function LineTools({ id, at }: { id: string; at: number }) {
  const hint = trpc["admin.editRequestHint"].useQuery(
    { id, at },
    { refetchOnWindowFocus: false, staleTime: 5 * 60 * 1000 },
  );

  if (hint.isPending) {
    return (
      <Card>
        <p className="text-sm text-gray-400">Looking it up…</p>
      </Card>
    );
  }
  const data = hint.data;
  if (!data) return null;

  return (
    <Card>
      <div className="text-xs font-semibold uppercase tracking-wider text-gray-500">
        {formatTimeSecs(data.at)} · what was playing
      </div>
      {data.text ? (
        <p className="mt-1 text-sm italic text-gray-500">“{data.text}”</p>
      ) : null}

      {data.guesses.length === 0 ? (
        <p className="mt-2 text-sm text-gray-500">Nothing names this moment.</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {data.guesses.map((g, i) => (
            <li key={i} className="rounded-lg bg-gray-50 p-2 text-sm">
              <span className="font-semibold">{g.artist}</span> — {g.name}
              <span className="mt-0.5 block text-xs text-gray-500">{g.via}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-4 text-xs font-semibold uppercase tracking-wider text-gray-500">
        Same words elsewhere
      </div>
      {data.echoes.length === 0 ? (
        <p className="mt-1 text-sm text-gray-500">No other episode says this.</p>
      ) : (
        <ul className="mt-1 space-y-2">
          {data.echoes.slice(0, 6).map((e, i) => (
            <li key={i} className="text-sm text-gray-700">
              {e.text}
              <span className="mt-0.5 block text-xs text-gray-500">
                {e.episodeName} · {formatTimeSecs(e.at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
