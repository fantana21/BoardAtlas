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

export function Skeleton({ className }: { className: string }) {
  return <div className={`animate-pulse rounded-xl bg-zinc-200/70 dark:bg-zinc-800/60 ${className}`} />;
}

