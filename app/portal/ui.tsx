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
