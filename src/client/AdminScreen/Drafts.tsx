import { useMemo, useState } from "react";
import { trpc } from "@/utils/trpc";
import { cn } from "@/lib/utils";
import { formatTimeSecs } from "@/client/helpers";
import { AdminPage, Card, Empty } from "./AdminChrome";

/**
 * Transcripts in progress, and how far the evidence has carried each one.
 *
 * Every line of a draft is in one of four states: confirmed (something strong
 * vouches for it — a person heard it), likely (only weak evidence, like
 * whisper being sure of itself), unconfirmed (nothing says anything yet), or
 * disputed (something says it is wrong). The screen is built around the one
 * bar that shows those four side by side, because the work is to move lines
 * rightward along it, and each new check is worth exactly as much as it moves.
 */

type Summary = {
  lines: number;
  confirmed: number;
  likely: number;
  fixable: number;
  unconfirmed: number;
  disputed: number;
  heard: number;
};

type Status = "confirmed" | "likely" | "fixable" | "unconfirmed" | "disputed";

const STATUS: Record<Status, { label: string; bar: string; dot: string; text: string }> = {
  confirmed: { label: "Confirmed", bar: "bg-emerald-600", dot: "bg-emerald-600", text: "text-emerald-700" },
  likely: { label: "Likely", bar: "bg-emerald-200", dot: "bg-emerald-300", text: "text-emerald-700" },
  fixable: { label: "Has a fix", bar: "bg-amber-400", dot: "bg-amber-400", text: "text-amber-700" },
  unconfirmed: { label: "No evidence", bar: "bg-gray-200", dot: "bg-gray-300", text: "text-gray-500" },
  disputed: { label: "Disputed", bar: "bg-rose-500", dot: "bg-rose-500", text: "text-rose-700" },
};

const ORDER: Status[] = ["confirmed", "likely", "fixable", "unconfirmed", "disputed"];

const backed = (s: Summary) => (s.lines ? (s.confirmed + s.likely) / s.lines : 0);
const pct = (x: number) => `${Math.round(x * 100)}%`;

function EvidenceBar({ summary, tall }: { summary: Summary; tall?: boolean }) {
  return (
    <div className={cn("flex w-full overflow-hidden rounded-full bg-gray-100", tall ? "h-3" : "h-1.5")}>
      {ORDER.map((k) =>
        summary[k] ? (
          <div key={k} className={STATUS[k].bar} style={{ width: `${(summary[k] / summary.lines) * 100}%` }} />
        ) : null,
      )}
    </div>
  );
}

function Legend({ summary }: { summary: Summary }) {
  return (
    <ul className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm sm:grid-cols-5">
      {/* A state no line is in yet is not worth a row. */}
      {ORDER.filter((k) => summary[k] > 0).map((k) => (
        <li key={k} className="flex items-center gap-2">
          <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", STATUS[k].dot)} />
          <span className="text-gray-600">{STATUS[k].label}</span>
          <span className="ml-auto tabular-nums text-gray-900 sm:ml-0">{summary[k].toLocaleString()}</span>
        </li>
      ))}
    </ul>
  );
}

export function DraftList({
  onOpen,
  onKinds,
  onBack,
}: {
  onOpen: (id: string) => void;
  onKinds: () => void;
  onBack: () => void;
}) {
  const drafts = trpc["admin.drafts"].useQuery(undefined, { refetchOnWindowFocus: false });
  const rows = useMemo(
    // Closest to the line first: those are the ones a little more evidence finishes.
    () => [...(drafts.data ?? [])].sort((a, b) => backed(b.summary) - backed(a.summary)),
    [drafts.data],
  );
  const total = rows.reduce<Summary>(
    (t, r) => {
      for (const k of Object.keys(t) as (keyof Summary)[]) t[k] += r.summary[k];
      return t;
    },
    { lines: 0, confirmed: 0, likely: 0, fixable: 0, unconfirmed: 0, disputed: 0, heard: 0 },
  );

  return (
    <AdminPage
      title="Transcripts in progress"
      subtitle={rows.length ? `${rows.length} episodes · ${pct(backed(total))} of lines backed by a check` : undefined}
      back={{ label: "Admin", onClick: onBack }}
    >
      {drafts.isPending ? (
        <Empty>Loading…</Empty>
      ) : drafts.isError ? (
        <Card>
          <p className="text-sm text-rose-600">{drafts.error.message}</p>
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <Empty>No drafts yet. They are loaded from the pipeline machine.</Empty>
        </Card>
      ) : (
        <>
          <Card>
            <EvidenceBar summary={total} tall />
            <Legend summary={total} />
            <p className="mt-3 text-sm leading-snug text-gray-500">
              Checks so far: other models hearing the same words (Parakeet, Whisper), the show-name fixes, published
              lyrics of the record playing (a match is strong; a near miss suggests a fix), and the {total.heard} lines
              you checked by ear (strong). Every new check moves lines along this bar.
            </p>
          </Card>

          <Card padded={false}>
            <button
              onClick={onKinds}
              className="flex w-full items-center gap-3 px-4 py-3.5 text-left active:bg-gray-50"
            >
              <div className="min-w-0 flex-1">
                <p className="font-medium">How often is each kind wrong?</p>
                <p className="mt-0.5 text-sm text-gray-500">Hear 10 lines of a kind instead of settling them all.</p>
              </div>
              <span className="text-xl text-gray-300">›</span>
            </button>
          </Card>

          <Card padded={false}>
            <ul className="divide-y divide-gray-100">
              {rows.map((r) => (
                <li key={r.id}>
                  <button
                    onClick={() => onOpen(r.id)}
                    className="block w-full px-4 py-3 text-left hover:bg-gray-50 active:bg-gray-100"
                  >
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="truncate font-medium">{r.episodeName}</span>
                      <span className="shrink-0 text-sm font-semibold tabular-nums">{pct(backed(r.summary))}</span>
                    </div>
                    <div className="mt-2">
                      <EvidenceBar summary={r.summary} />
                    </div>
                    <div className="mt-1.5 flex gap-3 text-xs text-gray-500">
                      <span>{r.summary.lines} lines</span>
                      {r.summary.heard ? <span>{r.summary.heard} heard</span> : null}
                      {r.summary.disputed ? (
                        <span className="text-rose-600">{r.summary.disputed} disputed</span>
                      ) : null}
                      {r.model.includes("mlx") ? <span>made locally</span> : null}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
    </AdminPage>
  );
}

type Filter = "all" | "open" | "disputed";

type DraftLine = {
  key: string;
  start: number;
  text: string;
  status: Status;
  song: string | null;
  filled: boolean;
  evidence: { check: string; says: string; strength: string; note: string }[];
};

/** Consecutive lines from the same song, read as one block under its name. */
function groupBySong(lines: DraftLine[]) {
  const out: { song: string | null; lines: DraftLine[] }[] = [];
  for (const l of lines) {
    const last = out.at(-1);
    if (last && last.song === l.song) last.lines.push(l);
    else out.push({ song: l.song, lines: [l] });
  }
  return out;
}

export function DraftView({
  id,
  onBack,
  onSpotCheck,
}: {
  id: string;
  onBack: () => void;
  onSpotCheck: () => void;
}) {
  const draft = trpc["admin.draft"].useQuery({ id }, { refetchOnWindowFocus: false });
  // The transcript as it now reads is the default: it is what the checks
  // have made of it, and what it would look like if it went out today.
  const [filter, setFilter] = useState<Filter>("all");

  const lines = (draft.data?.lines ?? []).filter((l) => l.counted || l.song);
  const shown = lines.filter((l) =>
    filter === "all" ? true : filter === "disputed" ? l.status === "disputed" : l.status === "unconfirmed",
  );

  return (
    <AdminPage
      title={draft.data?.episodeName ?? "Draft"}
      subtitle={draft.data ? `${pct(backed(draft.data.summary))} of lines backed by a check` : undefined}
      back={{ label: "In progress", onClick: onBack }}
    >
      {draft.isPending ? (
        <Empty>Loading…</Empty>
      ) : draft.isError ? (
        <Card>
          <p className="text-sm text-rose-600">{draft.error.message}</p>
        </Card>
      ) : (
        <>
          <Card>
            <EvidenceBar summary={draft.data.summary} tall />
            <Legend summary={draft.data.summary} />
            {draft.data.vocabularyFixes || draft.data.songs ? (
              <p className="mt-3 text-sm text-gray-500">
                {draft.data.songs ? `${draft.data.songs} ${draft.data.songs === 1 ? "song" : "songs"} written from published lyrics. ` : ""}
                {draft.data.vocabularyFixes} show-name {draft.data.vocabularyFixes === 1 ? "fix" : "fixes"} applied.
              </p>
            ) : null}
          </Card>

          {draft.data.songs ? (
            <Card>
              <button onClick={onSpotCheck} className="flex w-full items-center gap-3 text-left">
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold">
                    {draft.data.spot.checked ? "Listen to more song lines" : "Listen to 10 song lines"}
                  </span>
                  <span className="mt-0.5 block text-sm text-gray-500">
                    {draft.data.spot.checked
                      ? `${draft.data.spot.checked} heard so far, ${draft.data.spot.wrong} wrong.`
                      : "A random few, to see if matched lyrics really are what's sung."}
                  </span>
                </span>
                <span aria-hidden className="text-xl text-gray-300">›</span>
              </button>
            </Card>
          ) : null}

          <div role="radiogroup" className="grid grid-cols-3 gap-1 rounded-xl bg-gray-100 p-1">
            {(
              [
                ["all", "Transcript"],
                ["open", "No evidence"],
                ["disputed", "Disputed"],
              ] as [Filter, string][]
            ).map(([v, label]) => (
              <button
                key={v}
                role="radio"
                aria-checked={filter === v}
                onClick={() => setFilter(v)}
                className={cn(
                  "h-11 rounded-lg text-sm font-medium sm:h-9",
                  filter === v ? "bg-white text-gray-900 shadow-sm" : "text-gray-500",
                )}
              >
                {label}
              </button>
            ))}
          </div>

          {shown.length === 0 ? (
            <Card>
              <Empty>Nothing here.</Empty>
            </Card>
          ) : (
            groupBySong(shown).map((g) =>
              g.song ? (
                <section key={g.lines[0].key} className="overflow-hidden rounded-xl border border-emerald-200 bg-white">
                  <div className="flex items-baseline gap-2 border-b border-emerald-100 bg-emerald-50/60 px-4 py-2">
                    <span aria-hidden className="text-emerald-700">♪</span>
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold">{g.song}</span>
                    <span className="shrink-0 text-xs text-emerald-700">published lyrics</span>
                  </div>
                  <ul className="px-4 py-2">
                    {g.lines.map((l) => (
                      <li key={l.key} className="flex items-baseline gap-2 py-0.5">
                        <span className="w-14 shrink-0 text-xs tabular-nums text-gray-400">{formatTimeSecs(l.start)}</span>
                        <span className={cn("text-[15px] leading-snug", l.filled && "text-gray-500")}>
                          {l.text}
                          {l.filled ? <span className="ml-2 text-xs text-gray-400">not heard by the transcriber</span> : null}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : (
                <Card key={g.lines[0].key} padded={false}>
                  <ul className="divide-y divide-gray-100">
                    {g.lines.map((l) => {
                      // In a reading view, "whisper was sure" on every line is
                      // noise; what's worth a note is a change or a doubt.
                      const notes = l.evidence.filter((e) => e.says !== "right" || e.check === "ear");
                      return (
                        <li key={l.key} className="flex gap-3 px-4 py-2.5">
                          <span className={cn("mt-1 w-1 shrink-0 self-stretch rounded-full", STATUS[l.status].bar)} />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-baseline gap-2">
                              <span className="w-14 shrink-0 text-xs tabular-nums text-gray-400">
                                {formatTimeSecs(l.start)}
                              </span>
                              <span className="text-[15px] leading-snug">{l.text}</span>
                            </div>
                            {notes.length ? (
                              <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 pl-16 text-xs">
                                {notes.map((e, i) => (
                                  <li
                                    key={i}
                                    className={cn(
                                      e.says === "wrong"
                                        ? e.strength === "strong"
                                          ? "text-rose-600"
                                          : "text-amber-700"
                                        : e.says === "changed"
                                          ? "text-sky-700"
                                          : "text-gray-500",
                                    )}
                                  >
                                    {e.note}
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </Card>
              ),
            )
          )}
        </>
      )}
    </AdminPage>
  );
}
