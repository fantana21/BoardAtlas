import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";

// ------------------------------------------------------------------ routing: "/" and "/p/<owner>/<name>"
export function usePath(): [string, (to: string) => void] {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  const go = useCallback((to: string) => {
    history.pushState(null, "", to);
    setPath(to);
    scrollTo({ top: 0 });
  }, []);
  return [path, go];
}

/** A link that stays in the app (plain clicks), or opens a new tab as usual (modifier clicks). */
export function Link({ to, go, className, children, title }: {
  to: string; go: (to: string) => void; className?: string; children: ReactNode; title?: string;
}) {
  return (
    <a href={to} title={title} className={className} onClick={(e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      go(to);
    }}>
      {children}
    </a>
  );
}

/** Back to the list a page belongs to. */
export function BackLink({ to, go, children }: { to: string; go: (to: string) => void; children: ReactNode }) {
  return (
    <Link to={to} go={go} className="mb-5 inline-flex items-center gap-1.5 rounded-md text-sm text-zinc-500 transition hover:text-zinc-900 dark:hover:text-zinc-100">
      <ArrowLeft size={15} /> {children}
    </Link>
  );
}

export function Skeleton({ className }: { className: string }) {
  return <div className={`animate-pulse rounded-xl bg-zinc-200/70 dark:bg-zinc-800/60 ${className}`} />;
}


// ------------------------------------------------------------------ shared looks
export const card = "rounded-2xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900";
const button = "inline-flex h-9 items-center gap-2 rounded-lg px-3.5 text-sm font-medium transition disabled:opacity-50";
export const primary = `${button} bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200`;
export const quiet = `${button} border border-zinc-200 bg-white shadow-xs hover:border-zinc-300 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-zinc-600`;
export const field = "h-9 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-sm outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-400/20 dark:border-zinc-700 dark:bg-zinc-950";
// small buttons (in rows and bars); not the large ones with their size changed by extra classes
const buttonSmall = "inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition disabled:opacity-50";
export const primarySmall = `${buttonSmall} bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200`;
export const quietSmall = `${buttonSmall} border border-zinc-200 bg-white shadow-xs hover:border-zinc-300 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-zinc-600`;
/** Open a version (in the same tab): "Open" and an arrow, everywhere. */
export const openLink = quietSmall;
/** A link that is not the main thing in a row: a build's log, the changes since the version before. */
export const quietLink = "inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100";
/** Remove something from a list: a bin, always visible, red on hover. */
export const removeButton = "grid size-8 shrink-0 place-items-center rounded-lg text-zinc-400 transition hover:bg-zinc-100 hover:text-red-600 disabled:opacity-50 dark:hover:bg-zinc-800 dark:hover:text-red-400";
/** The same as removeButton, for an action that removes nothing (rename, confirm, cancel). */
export const iconButton = "grid size-8 shrink-0 place-items-center rounded-lg text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 dark:hover:bg-zinc-800 dark:hover:text-zinc-100";

/** A chip's colour by what it stands for: a release (or a tag), a commit, a file or upload, ... */
export const TONE = {
  release: "bg-emerald-500/10 text-emerald-700 ring-emerald-600/20 dark:text-emerald-400 dark:ring-emerald-400/20",
  commit: "bg-zinc-500/10 text-zinc-700 ring-zinc-500/20 dark:text-zinc-300 dark:ring-zinc-400/20",
  file: "bg-amber-500/10 text-amber-800 ring-amber-600/20 dark:text-amber-300 dark:ring-amber-400/20",
  info: "bg-sky-500/10 text-sky-700 ring-sky-500/25 dark:text-sky-300 dark:ring-sky-400/25",
  bad: "bg-red-500/10 text-red-700 ring-red-600/20 dark:text-red-400 dark:ring-red-400/20",
  warn: "bg-amber-500/15 text-amber-800 ring-amber-600/25 dark:text-amber-300 dark:ring-amber-400/25",
  plain: "text-zinc-600 ring-zinc-300 dark:text-zinc-400 dark:ring-zinc-700",
} as const;
export type Tone = keyof typeof TONE;

/** One chip for versions, tags, commits, origins and log entries. */
export function Chip({ tone, icon, title, mono, children }: { tone: Tone; icon?: ReactNode; title?: string; mono?: boolean; children: ReactNode }) {
  return (
    <span title={title} className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset ${TONE[tone]} ${mono ? "font-mono" : ""}`}>
      {icon}
      {children}
    </span>
  );
}

/** A section of a page: an icon, a title, things on the right. */
export function Section({ title, icon, aside, children }: { title: ReactNode; icon: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-10">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="text-zinc-400">{icon}</span>
        <h2 className="text-sm font-semibold">{title}</h2>
        <div className="ml-auto flex items-center gap-2">{aside}</div>
      </div>
      {children}
    </section>
  );
}
