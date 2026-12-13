import { trpc } from "@/utils/trpc";
import { AdminPage, Card, Empty } from "./AdminChrome";
import { rateText, wilson } from "./CheckLines";

/**
 * How often is each kind of line wrong?
 *
 * The answer to "do I have to settle 50,000 lines?" is no: lines rest on a
 * handful of kinds of evidence, and ten lines heard blind from a kind say
 * roughly how often all of that kind is wrong. Each kind is a row with its
 * size, what the ear has found so far (with the range it could really be in,
 * which narrows batch by batch), and one button to hear ten more.
 */
export function LineKinds({ onHear, onBack }: { onHear: (kind: string) => void; onBack: () => void }) {
  const data = trpc["admin.sampleOverview"].useQuery(undefined, { refetchOnWindowFocus: false });
  const pc = (x: number) => `${Math.round(x * 100)}%`;
  const measured = (data.data?.kinds ?? []).filter((k) => k.right + k.wrong > 0);
  const estWrong = measured.reduce((n, k) => n + k.lines * (k.wrong / (k.right + k.wrong)), 0);
  const measuredLines = measured.reduce((n, k) => n + k.lines, 0);

  return (
    <AdminPage
      title="How often is each kind wrong?"
      subtitle="Hear 10 lines of a kind; what you find wrong stands for all of them."
      back={{ label: "Transcripts", onClick: onBack }}
    >
      {data.isPending ? (
        <Empty>Loading…</Empty>
      ) : data.isError ? (
        <Card>
          <p className="text-sm text-rose-600">{data.error.message}</p>
        </Card>
      ) : (
        <>
          {measured.length ? (
            <Card>
              <p className="text-[13px] font-medium uppercase tracking-wide text-gray-400">So far</p>
              <p className="mt-1 text-[22px] font-bold leading-tight tracking-tight tabular-nums">
                About {Math.round(estWrong).toLocaleString()} wrong lines
              </p>
              <p className="mt-1 text-sm text-gray-500">
                Of the {measuredLines.toLocaleString()} lines in the {measured.length} kind
                {measured.length === 1 ? "" : "s"} you&apos;ve heard ({pc(measuredLines / data.data.lines)} of all lines).
              </p>
            </Card>
          ) : null}

          <Card padded={false}>
            <ul className="divide-y divide-gray-100">
              {data.data.kinds.map((k) => {
                const n = k.right + k.wrong;
                const w = wilson(k.wrong, n);
                return (
                  <li key={k.kind} className="flex items-center gap-3 px-4 py-3.5">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium leading-snug">{k.label}</p>
                      <p className="mt-0.5 text-[13px] leading-snug text-gray-500">{k.about}</p>
                      <p className="mt-1.5 text-[13px] tabular-nums text-gray-500">
                        {k.lines.toLocaleString()} lines · {pc(k.lines / data.data.lines)} of all
                      </p>
                      <p
                        className={
                          "mt-0.5 text-[13px] font-medium tabular-nums " +
                          (!w ? "text-gray-400" : w.p >= 0.2 ? "text-rose-700" : w.p >= 0.05 ? "text-amber-700" : "text-emerald-700")
                        }
                      >
                        {rateText(k.wrong, n)}
                        {n ? ` (${n} heard)` : ""}
                      </p>
                    </div>
                    <button
                      onClick={() => onHear(k.kind)}
                      disabled={!k.lines}
                      className="h-11 shrink-0 rounded-full bg-gray-900 px-4 text-[15px] font-semibold text-white active:bg-gray-700 disabled:opacity-30"
                    >
                      Hear 10
                    </button>
                  </li>
                );
              })}
            </ul>
          </Card>
          <p className="px-1 text-[13px] leading-snug text-gray-500">
            You won&apos;t be told which kind a line is while listening. Lines you hear are settled either way; the rest
            of the kind gets its measured rate.
          </p>
        </>
      )}
    </AdminPage>
  );
}
