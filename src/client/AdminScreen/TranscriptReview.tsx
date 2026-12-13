import { CSSProperties, ReactNode, useMemo, useRef, useState } from "react";
import { trpc } from "@/utils/trpc";
import { cn } from "@/lib/utils";
import {
  CheckKind,
  KIND_LABELS,
  MOMENTS,
  MOMENT_LABELS,
  Moment,
  SHOWN_KINDS,
  TranscriptChecks,
  UNCLEAR_KINDS,
  addChecks,
  momentShares,
  resample,
  summariseChecks,
  timeline,
} from "@/lib/transcriptChecks";
import { formatTimeSecs } from "../helpers";
import { EpisodeTranscriptList, SCROLL_FADE } from "../EpisodesScreen/EpisodeTranscript";
import { useEpisodeTracks } from "../EpisodesScreen/EpisodeModalSheet";
import { useEpisodeAccent } from "../EpisodesScreen/useEpisodeAlbumArtColors";
import { AdminPage, Empty } from "./AdminChrome";

/**
 * Publishing transcripts: the queue, and one episode at a time.
 *
 * The question here is not "are these words right?" — the pipeline answered
 * that line by line before sending, by showing words only where the published
 * lyrics or a second model back them and marking everything else unclear. The
 * question is whether that rule held for this episode, and how the result
 * reads. So both screens lead with what backs the words, and the editor,
 * which is for the rare line worth fixing by hand, is one tap further in.
 */

const MOMENT_CLASS: Record<Moment, string> = {
  L: "bg-gray-900",
  M: "bg-gray-500",
  U: "bg-amber-600",
  S: "bg-gray-300",
  N: "bg-gray-100",
};

const pct = (x: number) => `${Math.round(x * 100)}%`;
const count = (n: number) => n.toLocaleString("en-US");

function hasChecks(c: TranscriptChecks | null | undefined): c is TranscriptChecks {
  return !!c && Object.keys(c.lines).length > 0;
}

/** Where in the episode the words hold up, one cell per slice. */
function MomentStrip({
  line,
  height = "h-2",
  onPick,
  label,
}: {
  line: string;
  height?: string;
  /** Tapping a slice: its position, 0–1 along the episode. */
  onPick?: (at: number) => void;
  label: string;
}) {
  const cells = line.split("") as Moment[];
  return (
    <div
      role={onPick ? undefined : "img"}
      aria-label={label}
      className={cn("flex w-full gap-px", height)}
    >
      {cells.map((m, i) =>
        onPick ? (
          <button
            key={i}
            onClick={() => onPick(i / cells.length)}
            aria-label={`${MOMENT_LABELS[m]} at ${pct(i / cells.length)} of the episode`}
            className={cn("flex-1 rounded-[1px] hover:opacity-70", MOMENT_CLASS[m])}
          />
        ) : (
          <div key={i} className={cn("flex-1 rounded-[1px]", MOMENT_CLASS[m])} />
        ),
      )}
    </div>
  );
}

function Swatch({ m }: { m: Moment }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block h-2.5 w-2.5 shrink-0 rounded-sm",
        MOMENT_CLASS[m],
        m === "N" && "ring-1 ring-inset ring-gray-300",
      )}
    />
  );
}

function Caps({ children }: { children: ReactNode }) {
  return (
    <p className="mb-2.5 text-[11px] font-bold uppercase tracking-[0.06em] text-gray-500">
      {children}
    </p>
  );
}

function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <section className={cn("rounded-xl border border-gray-200 bg-white p-4", className)}>
      {children}
    </section>
  );
}

/** The three numbers the decision rests on. */
function ThreeNumbers({
  checks,
  compact,
}: {
  checks: Pick<TranscriptChecks, "lines" | "byEar">;
  compact?: boolean;
}) {
  const s = summariseChecks(checks);
  const big = compact ? "text-[26px] leading-[30px]" : "text-4xl";
  const items = [
    {
      value: pct(s.shownShare),
      caption: compact ? "of lines shown as words" : "Shown as words",
      detail: `${count(s.shown)} of ${count(s.judged)} judged lines, each backed by lyrics or a second model`,
      tone: "",
    },
    {
      value: s.heard ? `under ${pct(s.wrongUpTo)}` : "not heard",
      caption: compact ? "likely wrong in those" : "Likely wrong in what's shown",
      detail: s.heard
        ? `${count(s.heard)} lines like these heard by ear across every episode, ${s.wrong ? count(s.wrong) : "none"} wrong. More listening narrows this.`
        : "Nothing like these has been heard by ear yet.",
      tone: "",
    },
    {
      value: compact ? pct(s.unclearShare) : count(s.unclear),
      caption: compact ? "marked unclear" : "Marked unclear",
      detail: `lines nobody else backs, ${pct(s.unclearShare)} of those judged. Never shown as words.`,
      tone: "text-amber-700",
    },
  ];
  if (compact) {
    return (
      <div className="grid grid-cols-3 gap-3">
        {items.map((it) => (
          <div key={it.caption}>
            <div className={cn("font-bold tabular-nums", big, it.tone)}>
              {it.value.replace("under ", "<")}
            </div>
            <div className="text-xs leading-4 text-gray-500">{it.caption}</div>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-5">
      {items.map((it) => (
        <div key={it.caption}>
          <Caps>{it.caption}</Caps>
          <div className={cn("font-bold tabular-nums tracking-tight", big, it.tone)}>
            {it.value}
          </div>
          <div className="mt-1 text-[13px] leading-snug text-gray-500">{it.detail}</div>
        </div>
      ))}
    </div>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1.5">
      {(["L", "M", "U", "N"] as Moment[]).map((m) => (
        <span key={m} className="inline-flex items-center gap-1.5 text-[11px] text-gray-500">
          <Swatch m={m} />
          {MOMENT_LABELS[m]}
        </span>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// the queue
// ---------------------------------------------------------------------------

/** How many requests one publish call takes: well inside a serverless timeout. */
const PUBLISH_STEP = 4;

export function TranscriptQueue({
  onBack,
  onOpen,
}: {
  onBack: () => void;
  onOpen: (id: string) => void;
}) {
  const utils = trpc.useUtils();
  const queue = trpc["admin.transcriptQueue"].useQuery(undefined, {
    refetchOnWindowFocus: false,
  });
  const apply = trpc["admin.applyEditRequests"].useMutation();
  const [progress, setProgress] = useState<{ done: number; total: number; failed: number } | null>(
    null,
  );
  const [filter, setFilter] = useState<"all" | "held">("all");

  const rows = queue.data ?? [];
  const ready = rows.filter((r) => !r.held);
  const held = rows.filter((r) => r.held);
  const shown = filter === "held" ? held : rows;

  const total = useMemo(
    () =>
      rows
        .map((r) => r.checks)
        .filter(hasChecks)
        .reduce((acc, c) => addChecks(acc, c), { lines: {}, byEar: {} } as Pick<
          TranscriptChecks,
          "lines" | "byEar"
        >),
    [rows],
  );
  const s = summariseChecks(total);

  const publishAll = async () => {
    const ids = ready.map((r) => r.id);
    let failed = 0;
    setProgress({ done: 0, total: ids.length, failed });
    for (let i = 0; i < ids.length; i += PUBLISH_STEP) {
      const result = await apply.mutateAsync({ ids: ids.slice(i, i + PUBLISH_STEP) });
      failed += result.failed.length;
      setProgress({ done: Math.min(ids.length, i + PUBLISH_STEP), total: ids.length, failed });
    }
    await utils["admin.transcriptQueue"].invalidate();
    utils["admin.syncStatus"].invalidate();
  };
  const publishing = !!progress && progress.done < progress.total;

  return (
    <AdminPage
      title="Transcripts"
      subtitle={
        queue.isLoading
          ? "Loading…"
          : rows.length
            ? `${ready.length} ready to publish${held.length ? ` · ${held.length} held` : ""}`
            : "Nothing waiting"
      }
      back={{ label: "Admin", onClick: onBack }}
    >
      {rows.length === 0 && !queue.isLoading ? (
        <Panel>
          <Empty>No transcripts are waiting. The pipeline sends them here when they're ready.</Empty>
        </Panel>
      ) : null}

      {s.judged > 0 ? (
        <Panel>
          <Caps>Across {rows.length === 1 ? "this one" : `all ${rows.length}`}</Caps>
          <ThreeNumbers checks={total} compact />
          <div className="mt-3 flex h-2.5 gap-0.5" aria-hidden>
            <div className="rounded-l-sm bg-gray-900" style={{ flex: lines(total, ["lyrics", "placed"]) }} />
            <div className="bg-gray-500" style={{ flex: lines(total, ["agree", "close"]) }} />
            <div className="rounded-r-sm bg-amber-600" style={{ flex: lines(total, UNCLEAR_KINDS) }} />
          </div>
          <ul className="mt-3 space-y-1.5 border-t border-gray-100 pt-3 text-[13px] leading-snug text-gray-700">
            <li className="flex gap-2"><Tick />Words show only where the lyrics or a second model back them</li>
            <li className="flex gap-2"><Tick />Every one has its tracklist; transcripts without one aren't sent</li>
          </ul>
        </Panel>
      ) : null}

      {rows.length > 0 ? (
        <>
          <div className="flex flex-col gap-2.5">
            <div className="flex gap-1.5">
              <FilterPill on={filter === "all"} onClick={() => setFilter("all")}>
                All {rows.length}
              </FilterPill>
              {held.length ? (
                <FilterPill on={filter === "held"} onClick={() => setFilter("held")}>
                  Held {held.length}
                </FilterPill>
              ) : null}
            </div>
            <Legend />
          </div>
          <div className="-mx-4 overflow-hidden border-y border-gray-200 bg-white sm:mx-0 sm:rounded-xl sm:border">
            {shown.map((r) => {
              const c = hasChecks(r.checks) ? summariseChecks(r.checks) : null;
              return (
                <button
                  key={r.id}
                  onClick={() => onOpen(r.id)}
                  className="flex w-full items-center gap-3 border-b border-gray-100 px-4 py-3 text-left last:border-b-0 hover:bg-gray-50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold">{r.episodeName}</div>
                    <div className="mt-0.5 text-xs text-gray-500">
                      {formatTimeSecs(r.durationS)}
                      {c ? ` · ${pct(c.shownShare)} shown · ${count(c.unclear)} unclear` : " · not cross-checked"}
                      {r.held ? " · held" : ""}
                      {r.replacesLive ? " · replaces live" : ""}
                    </div>
                    {r.checks?.timeline ? (
                      <div className="mt-2">
                        <MomentStrip
                          line={resample(r.checks.timeline, 40)}
                          label={`Where ${r.episodeName} has words`}
                        />
                      </div>
                    ) : null}
                  </div>
                  <svg aria-hidden width="8" height="13" viewBox="0 0 8 13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-gray-300"><path d="M1.5 1.5 6.5 6.5l-5 5" /></svg>
                </button>
              );
            })}
          </div>
        </>
      ) : null}

      {ready.length > 0 || publishing ? (
        <BottomBar>
          <button
            onClick={publishAll}
            disabled={publishing}
            className="h-[50px] w-full rounded-xl bg-gray-900 text-base font-bold text-white disabled:opacity-60"
          >
            {publishing
              ? `Publishing… ${progress!.done} of ${progress!.total}`
              : `Publish all ${ready.length}`}
          </button>
          <p className="mt-2 text-center text-xs text-gray-500">
            {progress && !publishing
              ? `Published ${progress.total - progress.failed}${progress.failed ? `, ${progress.failed} failed` : ""}.`
              : "Goes live on the site and in the iPhone app."}
          </p>
        </BottomBar>
      ) : null}
    </AdminPage>
  );
}

function lines(c: Pick<TranscriptChecks, "lines">, kinds: CheckKind[]) {
  return kinds.reduce((n, k) => n + (c.lines[k] ?? 0), 0);
}

function Tick() {
  return (
    <svg aria-hidden width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className="mt-px shrink-0 text-gray-900">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

function FilterPill({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={on}
      className={cn(
        "min-h-[36px] whitespace-nowrap rounded-full px-3.5 text-[13px]",
        on ? "bg-gray-200 font-semibold text-gray-900" : "bg-gray-100 font-medium text-gray-600",
      )}
    >
      {children}
    </button>
  );
}

/** Pinned to the bottom, where a thumb is: the one decision each screen asks for. */
function BottomBar({ children }: { children: ReactNode }) {
  return (
    <div className="h-28">
      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-gray-200 bg-white/90 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur">
        <div className="mx-auto max-w-5xl">{children}</div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// one episode
// ---------------------------------------------------------------------------

type Tab = "time" | "kind" | "tracks";

export function TranscriptReviewScreen({
  id,
  onBack,
  onEdit,
}: {
  id: string;
  onBack: () => void;
  onEdit: () => void;
}) {
  const utils = trpc.useUtils();
  const request = trpc["admin.editRequest"].useQuery({ id }, { refetchOnWindowFocus: false });
  const r = request.data;
  const episodeId = r?.episodeId ?? "";
  const tracks = useEpisodeTracks(episodeId, !!r);
  const accent = useEpisodeAccent(episodeId);
  const [tab, setTab] = useState<Tab>("time");
  const [at, setAt] = useState(-1);
  const previewRef = useRef<HTMLDivElement | null>(null);

  const refresh = () => {
    utils["admin.editRequest"].invalidate({ id });
    utils["admin.transcriptQueue"].invalidate();
    utils["admin.syncStatus"].invalidate();
  };
  const apply = trpc["admin.applyEditRequest"].useMutation({ onSuccess: refresh });
  const hold = trpc["admin.holdEditRequest"].useMutation({ onSuccess: refresh });
  const queue = trpc["admin.transcriptQueue"].useQuery(undefined, { refetchOnWindowFocus: false });
  const held = queue.data?.find((q) => q.id === id)?.held ?? false;

  const segments = r?.proposal.segments ?? [];
  const durationS = r?.proposal.durationS ?? 0;
  const line = useMemo(() => timeline(segments, durationS, 96), [segments, durationS]);
  const shares = useMemo(() => momentShares([...segments].sort((a, b) => a.start - b.start), 0, durationS), [segments, durationS]);
  const trackList = (tracks.data ?? []).filter((t) => t.timestamp != null);
  const checks = r?.evidence.checks;

  if (request.isLoading) {
    return (
      <AdminPage title="Loading…" back={{ label: "Transcripts", onClick: onBack }}>
        <span />
      </AdminPage>
    );
  }
  if (!r) {
    return (
      <AdminPage title="Not found" back={{ label: "Transcripts", onClick: onBack }}>
        <Panel><Empty>This change no longer exists. A newer one may have replaced it.</Empty></Panel>
      </AdminPage>
    );
  }

  const jumpTo = (frac: number) => {
    setAt(frac * durationS);
    previewRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const isOpen = r.status === "open";

  return (
    <AdminPage
      title={r.episodeName}
      subtitle={[
        formatTimeSecs(durationS),
        tracks.data ? `${tracks.data.length} tracks` : null,
        r.status === "applied" ? "published" : r.status === "rejected" ? "rejected" : held ? "held" : "ready to publish",
        r.edited ? "edited" : null,
      ]
        .filter(Boolean)
        .join(" · ")}
      back={{ label: "Transcripts", onClick: onBack }}
    >
      {hasChecks(checks) ? (
        <Panel>
          <ThreeNumbers checks={checks} />
        </Panel>
      ) : (
        <Panel>
          <Empty>
            This one wasn't cross-checked, so there is nothing to say what backs its words. Read it in
            the editor before publishing.
          </Empty>
        </Panel>
      )}

      <Panel>
        <div className="flex items-baseline justify-between">
          <Caps>What backs each moment</Caps>
          <span className="text-[11px] text-gray-400">Tap to read there</span>
        </div>
        <MomentStrip line={line} height="h-9" onPick={jumpTo} label="What backs each moment" />
        <div className="mt-1.5 flex justify-between text-xs tabular-nums text-gray-500">
          <span>0:00</span>
          <span>{formatTimeSecs(durationS / 2)}</span>
          <span>{formatTimeSecs(durationS)}</span>
        </div>
      </Panel>

      <div className="flex gap-1.5" role="group" aria-label="Details">
        {([
          ["time", "Over time"],
          ["kind", "By kind"],
          ["tracks", "By track"],
        ] as [Tab, string][]).map(([t, label]) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            aria-pressed={tab === t}
            className={cn(
              "min-h-[36px] rounded-full px-3.5 text-[13px]",
              tab === t ? "bg-gray-900 font-semibold text-white" : "bg-gray-100 font-medium text-gray-700",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <Panel>
        {tab === "time" ? (
          <div className="flex flex-col gap-2">
            {MOMENTS.map((m) => (
              <div key={m} className="flex items-center gap-2 text-[13px]">
                <Swatch m={m} />
                <span className="flex-1">{MOMENT_TIME_LABELS[m]}</span>
                <span className="font-semibold tabular-nums">{pct(shares[m])}</span>
              </div>
            ))}
            <p className="mt-2 text-xs leading-4 text-gray-500">
              Share of the episode&apos;s {formatTimeSecs(durationS)}. Dark stretches are words a listener will see.
            </p>
          </div>
        ) : tab === "kind" ? (
          hasChecks(checks) ? (
            <KindLedger checks={checks} />
          ) : (
            <Empty>Not cross-checked.</Empty>
          )
        ) : trackList.length ? (
          <TrackBreakdown
            segments={segments}
            durationS={durationS}
            tracks={trackList as { name: string; artist: string; timestamp: number }[]}
            onPick={(secs) => jumpTo(secs / durationS)}
          />
        ) : (
          <Empty>{tracks.data ? "The tracklist has no times to split by." : "Loading tracklist…"}</Empty>
        )}
      </Panel>

      <div ref={previewRef} className="scroll-mt-28">
        <Caps>As listeners will see it</Caps>
        <div
          className="rounded-2xl bg-accent p-3 transition-colors duration-500"
          style={accent ? ({ "--accent": accent } as CSSProperties) : undefined}
        >
          <div className={cn("h-[60vh] overflow-y-auto rounded-lg bg-black/20", SCROLL_FADE)}>
            <EpisodeTranscriptList
              episodeId={episodeId}
              trackStarts={trackList.map((t) => t.timestamp!)}
              preview={{ segments, atSecs: at, onSeek: setAt }}
            />
          </div>
        </div>
        <div className="mt-2 flex items-center justify-between">
          <button onClick={onEdit} className="min-h-[44px] text-sm font-semibold text-gray-900">
            Fix a line in the editor ›
          </button>
          {at >= 0 ? (
            <span className="text-xs tabular-nums text-gray-500">Reading at {formatTimeSecs(at)}</span>
          ) : null}
        </div>
      </div>

      {isOpen ? (
        <BottomBar>
          <div className="flex gap-2.5">
            <button
              onClick={() => hold.mutate({ id, held: !held })}
              disabled={hold.isPending}
              className="h-[50px] flex-1 rounded-xl border-2 border-gray-900 bg-white text-base font-semibold text-gray-900 disabled:opacity-60"
            >
              {held ? "Unhold" : "Hold"}
            </button>
            <button
              onClick={() => apply.mutate({ id })}
              disabled={apply.isPending}
              className="h-[50px] flex-[2] rounded-xl bg-gray-900 text-base font-bold text-white disabled:opacity-60"
            >
              {apply.isPending ? "Publishing…" : "Publish"}
            </button>
          </div>
          {apply.error ? (
            <p className="mt-2 text-center text-xs text-rose-700">{apply.error.message}</p>
          ) : held ? (
            <p className="mt-2 text-center text-xs text-gray-500">Held: left out of “Publish all”.</p>
          ) : null}
        </BottomBar>
      ) : r.status === "applied" ? (
        <BottomBar>
          <p className="py-3 text-center text-sm font-semibold text-emerald-800">Published</p>
        </BottomBar>
      ) : null}
    </AdminPage>
  );
}

const MOMENT_TIME_LABELS: Record<Moment, string> = {
  L: "Matches the published lyrics",
  M: "A second model heard the same",
  U: "Nobody else backs it → [unclear]",
  S: "Too short to judge (“yeah”)",
  N: "No voice: beats, blends, pauses",
};

function KindLedger({ checks }: { checks: TranscriptChecks }) {
  const kinds = [...SHOWN_KINDS, ...UNCLEAR_KINDS].filter((k) => (checks.lines[k] ?? 0) > 0);
  const judged = kinds.reduce((n, k) => n + (checks.lines[k] ?? 0), 0);
  return (
    <div>
      <Caps>Lines by what backs them</Caps>
      {kinds.map((k) => {
        const n = checks.lines[k] ?? 0;
        const ear = checks.byEar[k];
        const heard = ear ? ear.right + ear.wrong : 0;
        const shown = SHOWN_KINDS.includes(k);
        const m: Moment = shown ? (k === "lyrics" || k === "placed" ? "L" : "M") : "U";
        return (
          <div key={k} className="border-t border-gray-100 py-2.5 first:border-t-0">
            <div className="flex items-center gap-2">
              <Swatch m={m} />
              <span className="flex-1 text-sm font-semibold">{KIND_LABELS[k]}</span>
              <span className="text-sm font-semibold tabular-nums">{count(n)}</span>
            </div>
            <div className="ml-[18px] mt-1.5 h-1 rounded-full bg-gray-100">
              <div className={cn("h-1 rounded-full", MOMENT_CLASS[m])} style={{ width: pct(n / judged) }} />
            </div>
            <div className="ml-[18px] mt-1.5 flex justify-between text-xs text-gray-500">
              <span>
                {heard
                  ? `By ear: ${ear!.wrong ? `${ear!.wrong} of ${heard} judged wrong` : `${heard} heard, none wrong`}`
                  : "By ear: not heard yet"}
              </span>
              <span>{shown ? "Shows as words" : "Shows [unclear]"}</span>
            </div>
          </div>
        );
      })}
      <p className="mt-2 text-xs leading-4 text-gray-500">
        Ear checks are samples across every episode, not this one alone.
      </p>
    </div>
  );
}

function TrackBreakdown({
  segments,
  durationS,
  tracks,
  onPick,
}: {
  segments: { start: number; end: number; unclear?: true; backed?: "lyrics" | "model" | "ear" }[];
  durationS: number;
  tracks: { name: string; artist: string; timestamp: number }[];
  onPick: (secs: number) => void;
}) {
  const sorted = useMemo(() => [...segments].sort((a, b) => a.start - b.start), [segments]);
  const ordered = [...tracks].sort((a, b) => a.timestamp - b.timestamp);
  return (
    <div>
      <Caps>Track by track</Caps>
      {ordered.map((t, i) => {
        const end = ordered[i + 1]?.timestamp ?? durationS;
        const sh = momentShares(sorted, t.timestamp, end);
        return (
          <button
            key={`${t.timestamp}-${i}`}
            onClick={() => onPick(t.timestamp)}
            className="block w-full border-t border-gray-100 py-2 text-left first:border-t-0 hover:bg-gray-50"
          >
            <div className="flex items-baseline gap-2.5">
              <span className="w-12 shrink-0 text-xs tabular-nums text-gray-500">
                {formatTimeSecs(t.timestamp)}
              </span>
              <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">{t.name}</span>
            </div>
            <div className="ml-[58px] mt-1.5 flex h-1.5 overflow-hidden rounded-sm ring-1 ring-inset ring-gray-200">
              {MOMENTS.map((m) => (
                <div key={m} className={MOMENT_CLASS[m]} style={{ flex: sh[m] }} />
              ))}
            </div>
          </button>
        );
      })}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {MOMENTS.map((m) => (
          <span key={m} className="inline-flex items-center gap-1.5 rounded-full border border-gray-200 bg-gray-50 py-1 pl-1.5 pr-2.5 text-xs font-medium text-gray-700">
            <span aria-hidden className={cn("h-2 w-4 rounded-sm", MOMENT_CLASS[m], m === "N" && "ring-1 ring-inset ring-gray-300")} />
            {MOMENT_LABELS[m]}
          </span>
        ))}
      </div>
      <div className="mt-3 flex items-center gap-2.5 rounded-lg bg-amber-50 p-2.5">
        <div aria-hidden className="flex h-2 w-16 shrink-0 overflow-hidden rounded-sm">
          <div className="flex-[36] bg-gray-500" />
          <div className="flex-[33] bg-amber-600" />
          <div className="flex-[31] bg-gray-100" />
        </div>
        <span className="text-xs leading-4 text-amber-900">
          No black means a blend or remix: lyrics don&apos;t line up, so a second model has to vouch.
        </span>
      </div>
    </div>
  );
}
