import { ReactNode, useEffect, useRef, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { cn } from "@/lib/utils";

/**
 * The furniture the admin screens share.
 *
 * All of it exists so the screens themselves can be about their subject. The
 * page frame is one component because every screen here is the same shape —
 * a title, somewhere to go back to, an action or two — and a review of a
 * transcript needs the full width of the page just as much as the dashboard
 * does, which is what it was not getting when it lived inside a card.
 */

export const timeAgo = (iso: string) =>
  formatDistanceToNow(new Date(iso), { addSuffix: true });

/**
 * The page frame: a navigation bar and a large title, the way iOS does it.
 *
 * The bar holds only the way back and, once the large title has scrolled
 * away, the title again in small — so the top of a page reads as a heading
 * and the bar stays out of the way until it is needed. It is clear at the
 * top and turns frosted, with a hairline, once something is scrolling under
 * it. Sticky, because these pages are long and the way back should never be
 * a scroll away.
 */
export function AdminPage({
  title,
  subtitle,
  back,
  actions,
  onSignOut,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  back?: { label: string; onClick: () => void };
  actions?: ReactNode;
  onSignOut?: () => void;
  children: ReactNode;
}) {
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const [titleGone, setTitleGone] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    // The bar is 44px; the title counts as gone once it has slid under it.
    const io = new IntersectionObserver(
      ([entry]) => setTitleGone(!entry.isIntersecting),
      { rootMargin: "-52px 0px 0px 0px", threshold: 0 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <div className="min-h-screen bg-gray-50">
      <header
        className={cn(
          "sticky top-0 z-30 pt-safe-top transition-[background-color,border-color] duration-200",
          scrolled
            ? "border-b border-gray-200/80 bg-white/80 backdrop-blur-xl backdrop-saturate-150"
            : "border-b border-transparent bg-gray-50",
        )}
      >
        <div className="mx-auto grid h-11 max-w-5xl grid-cols-[1fr_auto_1fr] items-center px-2">
          <div className="min-w-0">
            {back ? (
              <button
                onClick={back.onClick}
                className="flex h-11 max-w-full items-center gap-0.5 rounded-lg pl-1 pr-2 text-[17px] font-medium text-gray-900 active:opacity-50"
              >
                <svg
                  aria-hidden
                  width="13"
                  height="21"
                  viewBox="0 0 13 21"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="shrink-0"
                >
                  <path d="M10.5 2 2.5 10.5l8 8.5" />
                </svg>
                <span className="ml-1 truncate">{back.label}</span>
              </button>
            ) : null}
          </div>
          <div
            aria-hidden={!titleGone}
            className={cn(
              "max-w-[56vw] truncate text-center text-[17px] font-semibold transition-opacity duration-200 sm:max-w-md",
              titleGone ? "opacity-100" : "opacity-0",
            )}
          >
            {title}
          </div>
          <div className="flex justify-end">
            {onSignOut ? (
              <button
                onClick={onSignOut}
                className="h-11 rounded-lg px-2 text-[15px] font-medium text-gray-500 active:opacity-50"
              >
                Sign out
              </button>
            ) : null}
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-5xl px-4 pb-2 pt-1">
        <h1
          ref={titleRef}
          className="text-[28px] font-bold leading-[34px] tracking-tight text-gray-900 sm:text-[32px] sm:leading-[38px]"
        >
          {title}
        </h1>
        {subtitle ? (
          <div className="mt-1 text-[15px] leading-5 text-gray-500">{subtitle}</div>
        ) : null}
        {actions ? <div className="mt-3 flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>

      <main className="mx-auto max-w-5xl space-y-4 px-4 py-3 pb-24">
        {children}
      </main>
    </div>
  );
}

export function Card({
  title,
  action,
  children,
  padded = true,
}: {
  title?: string;
  action?: ReactNode;
  children: ReactNode;
  padded?: boolean;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-gray-200 bg-white">
      {title ? (
        <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-4 py-2.5">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-gray-500">
            {title}
          </h2>
          {action}
        </div>
      ) : null}
      <div className={padded ? "p-4" : undefined}>{children}</div>
    </section>
  );
}

export type Tone = "neutral" | "good" | "attention" | "bad";

const TONE_BAR: Record<Tone, string> = {
  neutral: "bg-gray-900",
  good: "bg-emerald-600",
  attention: "bg-amber-500",
  bad: "bg-rose-600",
};

const TONE_TEXT: Record<Tone, string> = {
  neutral: "text-gray-900",
  good: "text-emerald-700",
  attention: "text-amber-700",
  bad: "text-rose-700",
};

/**
 * One number, what it is out of, and the thing you would do about it.
 *
 * The action belongs on the card rather than in a row of buttons underneath:
 * the reason to run a sync is almost always something you just read, and
 * putting a gap between the reading and the doing is how a dashboard turns
 * into a wall of figures nobody acts on.
 */
export function StatCard({
  label,
  value,
  unit,
  detail,
  progress,
  tone = "neutral",
  action,
}: {
  label: string;
  value: number | string;
  unit?: string;
  detail?: ReactNode;
  progress?: { done: number; total: number };
  tone?: Tone;
  action?: ReactNode;
}) {
  const share =
    progress && progress.total > 0
      ? shareLabel(progress.done, progress.total)
      : null;

  return (
    <div className="flex flex-col rounded-xl border border-gray-200 bg-white p-4">
      <div className="text-xs font-semibold uppercase tracking-wider text-gray-500">
        {label}
      </div>
      <div className="mt-1.5 flex items-baseline gap-1.5">
        <span
          className={cn(
            "text-3xl font-bold tabular-nums tracking-tight",
            TONE_TEXT[tone],
          )}
        >
          {value}
        </span>
        {unit ? <span className="text-sm text-gray-400">{unit}</span> : null}
      </div>

      {progress ? (
        <div className="mt-2.5">
          <CoverageBar done={progress.done} total={progress.total} tone={tone} />
          <div className="mt-1 text-xs tabular-nums text-gray-500">
            {share} of {progress.total.toLocaleString()}
          </div>
        </div>
      ) : null}

      {detail ? (
        <div className="mt-2 text-sm leading-snug text-gray-600">{detail}</div>
      ) : null}

      {action ? <div className="mt-auto pt-3">{action}</div> : null}
    </div>
  );
}

function shareLabel(done: number, total: number) {
  const pct = (done / total) * 100;
  if (done > 0 && pct < 1) return "<1%";
  if (done < total && pct > 99) return ">99%";
  return `${Math.round(pct)}%`;
}

export function CoverageBar({
  done,
  total,
  tone = "neutral",
}: {
  done: number;
  total: number;
  tone?: Tone;
}) {
  const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100">
      <div
        className={cn("h-full rounded-full transition-[width]", TONE_BAR[tone])}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export function Button({
  onClick,
  children,
  variant = "primary",
  disabled,
  className,
}: {
  onClick: () => void;
  children: ReactNode;
  variant?: "primary" | "secondary" | "quiet" | "danger";
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors disabled:opacity-40",
        variant === "primary" && "bg-gray-900 text-white hover:bg-gray-700",
        variant === "secondary" &&
          "border border-gray-200 bg-white text-gray-800 hover:bg-gray-50",
        variant === "quiet" && "text-gray-500 hover:text-gray-900",
        variant === "danger" &&
          "bg-emerald-700 text-white hover:bg-emerald-600",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function Pill({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: Tone;
}) {
  return (
    <span
      className={cn(
        "shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold",
        tone === "neutral" && "bg-gray-100 text-gray-600",
        tone === "good" && "bg-emerald-100 text-emerald-800",
        tone === "attention" && "bg-amber-100 text-amber-800",
        tone === "bad" && "bg-rose-100 text-rose-700",
      )}
    >
      {children}
    </span>
  );
}

export function StatusDot({ tone }: { tone: Tone }) {
  return (
    <span
      className={cn(
        "inline-block h-2 w-2 shrink-0 rounded-full",
        tone === "good" && "bg-emerald-500",
        tone === "attention" && "bg-amber-500",
        tone === "bad" && "bg-rose-500",
        tone === "neutral" && "bg-gray-300",
      )}
    />
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-gray-500">{children}</p>;
}
