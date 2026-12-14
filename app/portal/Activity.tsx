import { ArrowRight, RotateCw, Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api, buildLogUrl, openUrl, when, type Explore, type LogEntry } from "./api";
import { Link, quiet } from "./ui";

const short = (project: string) => project.split("/").pop() ?? project;
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
function day(iso: string): string {
  const d = new Date(iso), today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
}

const CHIP = {
  release: ["New release", "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"],
  ci: ["New CI build", "bg-zinc-500/10 text-zinc-700 dark:text-zinc-300"],
  file: ["New file", "bg-amber-500/10 text-amber-800 dark:text-amber-300"],
  made: ["Generated", "bg-sky-500/10 text-sky-700 dark:text-sky-300"],
  failed: ["Failed", "bg-red-500/10 text-red-700 dark:text-red-400"],
  upload: ["Uploaded", "bg-amber-500/10 text-amber-800 dark:text-amber-300"],
  trouble: ["Could not read", "bg-amber-500/15 text-amber-800 dark:text-amber-300"],
  fine: ["Readable again", "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"],
  quiet: ["Nothing new", "text-zinc-500"],
  watch: ["Watched", "bg-zinc-500/10 text-zinc-700 dark:text-zinc-300"],
} as const;

function chipOf(e: LogEntry): keyof typeof CHIP {
  if (e.kind === "pulled") return e.versions.some((v) => v.kind === "release") ? "release" : e.versions.some((v) => v.kind === "commit") ? "ci" : "file";
  if (e.kind === "trouble" && e.text === "readable again") return "fine";
  return e.kind;
}

/** The Log: what was pulled, and when (the server's log, grouped by day; quiet checks folded into one line). */
export function PullLog({ go, stamp, onSync, syncing }: { go: (to: string) => void; stamp: number; onSync: () => void; syncing: boolean }) {
  const [entries, setEntries] = useState<LogEntry[] | null>(null);
  const [more, setMore] = useState(true);
  useEffect(() => {
    api.log().then((e) => {
      setEntries(e);
      setMore(e.length >= 60);
    }, () => setEntries([]));
  }, [stamp]);
  const earlier = async () => {
    const last = entries?.[entries.length - 1];
    if (!last) return;
    const e = await api.log(last.id);
    setEntries([...(entries ?? []), ...e]);
    setMore(e.length >= 60);
  };
  const days: [string, LogEntry[]][] = [];
  for (const e of entries ?? []) {
    const d = day(e.at);
    if (days.length && days[days.length - 1][0] === d) days[days.length - 1][1].push(e);
    else days.push([d, [e]]);
  }

  return (
    <section id="log">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Log</h1>
          <p className="mt-1 text-sm text-zinc-500">What was pulled, and when. The server checks for new versions every few minutes; checks that found nothing are folded into one line.</p>
        </div>
        <button className={`${quiet} ml-auto h-8 px-3 text-xs`} onClick={onSync} disabled={syncing}><RotateCw size={13} className={syncing ? "animate-spin" : ""} /> Check now</button>
      </div>
      {entries && entries.length === 0 && <p className="mt-3 text-sm text-zinc-500">Nothing yet: the log starts with the server's first look.</p>}
      {days.map(([d, list]) => (
        <div key={d}>
          <h3 className="mt-5 mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">{d}</h3>
          <ol className="overflow-hidden rounded-2xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
            {list.map((e) => {
              const [label, cls] = CHIP[chipOf(e)];
              const v = e.versions[0];
              const text = e.kind === "quiet"
                ? (e.count > 1 ? `${time(e.at)} to ${time(e.until || e.at)}: ${e.count} checks of ${e.text}, nothing new` : `Checked ${e.text}: nothing new`)
                : e.text;
              return (
                <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-zinc-100 px-4 py-2.5 last:border-0 dark:border-zinc-800/70">
                  <span className="w-11 shrink-0 font-mono text-xs text-zinc-400" title={when(e.at)}>{time(e.kind === "quiet" ? e.until || e.at : e.at)}</span>
                  <span className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-semibold ${cls}`}>{label}</span>
                  {e.project && (
                    <Link to={`/p/${e.project}`} go={go} className="shrink-0 text-sm font-medium hover:underline underline-offset-4">{short(e.project)}</Link>
                  )}
                  <span className={`min-w-0 flex-[1_1_20rem] text-sm ${e.kind === "quiet" ? "text-zinc-500" : e.kind === "failed" ? "text-red-700 dark:text-red-400" : ""}`}>
                    {text}{e.by ? <span className="text-zinc-500"> · {e.kind === "made" || e.kind === "failed" ? "asked for by" : "by"} {e.by}</span> : null}
                  </span>
                  <span className="ml-auto flex items-center gap-3 text-xs">
                    {e.kind === "failed" && e.build && <a href={buildLogUrl(e.build)} target="_blank" rel="noreferrer" className="text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100">Log</a>}
                    {e.versions.length === 1 && v && <a href={openUrl(v)} className="inline-flex items-center gap-1 font-medium hover:underline underline-offset-4">Open <ArrowRight size={12} /></a>}
                    {e.versions.length > 1 && (
                      <Link to={`/p/${e.project}`} go={go} className="inline-flex items-center gap-1 font-medium hover:underline underline-offset-4">All {e.versions.length} <ArrowRight size={12} /></Link>
                    )}
                  </span>
                </li>
              );
            })}
          </ol>
        </div>
      ))}
      {entries && more && (
        <button onClick={earlier} className="mt-3 h-9 rounded-lg border border-dashed border-zinc-300 px-3 text-sm text-zinc-500 hover:text-zinc-900 dark:border-zinc-700 dark:hover:text-zinc-100">Show earlier</button>
      )}
    </section>
  );
}

/** Repositories of the organisation that have boards and are not watched yet (the daily look). */
export function ExploreBanner({ onReview }: { onReview: () => void }) {
  const [state, setState] = useState<Explore | null>(null);
  useEffect(() => {
    api.explore().then(setState, () => setState(null));
  }, []);
  if (!state || state.unwatched.length === 0) return null;
  const n = state.unwatched.length;
  return (
    <div className="mt-6 flex flex-wrap items-center gap-3 rounded-xl border border-sky-300/60 bg-sky-50 px-4 py-3 text-sm text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-100">
      <Search size={16} className="shrink-0" />
      <span className="flex-[1_1_20rem]">
        {n === 1 ? "1 repository" : `${n} repositories`} in {state.org} {n === 1 ? "has" : "have"} boards and {n === 1 ? "is" : "are"} not watched yet: {state.unwatched.map(short).join(", ")}.
      </span>
      <button onClick={onReview} className="font-medium underline-offset-4 hover:underline">Review</button>
      <button title="Not now: do not point these out again" onClick={() => api.exploreSettings({ dismiss: state.unwatched }).then(setState)}
              className="text-sky-700/60 hover:text-sky-900 dark:text-sky-300/60"><X size={15} /></button>
    </div>
  );
}
