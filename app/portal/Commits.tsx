import { ArrowRight, ChevronRight, FileText, GitCompare, Loader2, Tag, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ago, api, buildLogUrl, compareUrl, openUrl, when, type BuildInfo, type Commit, type Version } from "./api";

const message = (e: unknown) => String(e instanceof Error ? e.message : e);
const rowCls = "group flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-transparent px-3 py-2.5 transition hover:border-zinc-200 hover:bg-white dark:hover:border-zinc-800 dark:hover:bg-zinc-900";
const openCls = "inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-xs font-medium shadow-xs transition hover:border-zinc-300 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-zinc-600";
const quietLink = "inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100";

function RemoveButton({ v, onRemove }: { v: Version; onRemove: (v: Version) => void }) {
  if (!v.removable) return null;
  return (
    <button title={v.built ? "Remove this generated atlas" : "Remove this uploaded version"} onClick={() => onRemove(v)}
            className="grid size-8 place-items-center rounded-lg text-zinc-400 opacity-0 transition group-hover:opacity-100 hover:bg-zinc-100 hover:text-red-600 dark:hover:text-red-400 focus:opacity-100 dark:hover:bg-zinc-800">
      <Trash2 size={14} />
    </button>
  );
}

/** The labelled versions (releases, uploads, files), newest first, each with the changes since the one before. */
export function Releases({ versions, onRemove }: { versions: Version[]; onRemove: (v: Version) => void }) {
  const labelled = versions.filter((v) => v.kind !== "commit");
  return (
    <section className="mt-8">
      <h2 className="text-sm font-semibold">Releases</h2>
      {labelled.length === 0 && <p className="mt-2 text-sm text-zinc-500">No releases with an atlas yet.</p>}
      <ol className="mt-2 space-y-0.5">
        {labelled.map((v, i) => {
          const before = labelled[i + 1];
          return (
            <li key={v.id} className={rowCls}>
              <span className={`size-[9px] shrink-0 rounded-full ${v.kind === "release" ? "bg-emerald-500" : "bg-amber-500"}`} />
              <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset ${v.kind === "release"
                ? "bg-emerald-500/10 text-emerald-700 ring-emerald-600/20 dark:text-emerald-400 dark:ring-emerald-400/20"
                : "bg-amber-500/10 text-amber-800 ring-amber-600/20 dark:text-amber-300 dark:ring-amber-400/20"}`}>
                {v.kind === "release" ? <Tag size={12} /> : <FileText size={12} />}{v.label}
              </span>
              {v.kind !== "release" && <span className="text-xs text-zinc-500">{v.uploaded ? "uploaded" : "file"}</span>}
              {v.sha && <span className="font-mono text-xs text-zinc-500">{v.sha.slice(0, 7)}</span>}
              <span className="text-sm text-zinc-500" title={when(v.created)}>{ago(v.created)}</span>
              <div className="ml-auto flex items-center gap-1.5">
                {before && <a href={compareUrl(before, v)} className={quietLink}><GitCompare size={14} /> Changes since {before.label}</a>}
                <RemoveButton v={v} onRemove={onRemove} />
                <a href={openUrl(v)} className={openCls}>Open <ArrowRight size={13} /></a>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** A branch's commits, collapsed at first. For a watched repository every commit, each with its
 *  atlas or a Generate button; otherwise the atlases CI built of commits. */
export function Commits({ repo, versions, onChanged, onRemove }: {
  repo: string | null; versions: Version[]; onChanged: () => void; onRemove: (v: Version) => void;
}) {
  const [open, setOpen] = useState(false);
  const [onlyAtlas, setOnlyAtlas] = useState(false);
  const [commits, setCommits] = useState<Commit[] | null>(null);
  const [branch, setBranch] = useState("");
  const [pages, setPages] = useState(1);
  const [more, setMore] = useState(false);
  const [info, setInfo] = useState<BuildInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const atlases = versions.filter((v) => v.kind === "commit");
  const known = useRef(new Set<string>());
  const renewing = useRef(false);

  const load = async (upTo = pages) => {
    if (!repo) return;
    try {
      const all: Commit[] = [];
      const seen = new Set<string>();
      let last = null;
      let stale = false;
      for (let p = 1; p <= upTo; p++) {
        last = await api.commits(repo, p);
        all.push(...last.commits.filter((c) => !seen.has(c.sha) && seen.add(c.sha))); // pages shift when new commits come
        stale ||= !last.fresh;
        if (!last.more) break;
      }
      if (stale && !renewing.current) { // the server's copy, renewed now: look again in a moment
        renewing.current = true;
        setTimeout(() => { renewing.current = false; load(upTo); }, 3000);
      }
      // an atlas that is new since the last look: the versions above have it too
      const made = all.flatMap((c) => c.versions.map((v) => `${c.sha}:${v.id}`));
      if (known.current.size && made.some((m) => !known.current.has(m))) onChanged();
      known.current = new Set(made);
      setCommits(all);
      setBranch(last?.branch ?? "");
      setMore(!!last?.more);
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  };
  useEffect(() => { // loaded with the page, not when opened: GitHub can take seconds
    if (repo && commits === null) {
      load();
      api.build(repo).then(setInfo, () => setInfo(null));
    }
  }, [repo]); // eslint-disable-line react-hooks/exhaustive-deps
  const busy = commits?.some((c) => c.build && (c.build.status === "queued" || c.build.status === "running"));
  useEffect(() => {
    if (!open || !busy) return;
    const t = setInterval(() => load(), 4000);
    return () => clearInterval(t);
  }, [open, busy, pages]); // eslint-disable-line react-hooks/exhaustive-deps

  const canGenerate = !!info && !info.why_not && !info.missing;
  const whyNot = !info ? "" : info.why_not || info.missing;
  const generate = async (c: Commit) => {
    if (!repo) return;
    try {
      await api.generate(repo, branch, c.sha);
      await load();
    } catch (e) {
      setError(message(e));
    }
  };
  const rows = useMemo(() => (commits ?? []).filter((c) => !onlyAtlas || c.versions.length > 0), [commits, onlyAtlas]);
  const withAtlas = commits ? commits.filter((c) => c.versions.length > 0).length : atlases.length;

  return (
    <section className="mt-8 border-t border-zinc-200 pt-6 dark:border-zinc-800">
      <div className="flex flex-wrap items-center gap-3">
        <button onClick={() => setOpen(!open)} aria-expanded={open}
                className="inline-flex h-9 items-center gap-2 rounded-lg border border-zinc-200 bg-white pr-3 pl-2 text-sm font-semibold shadow-xs transition hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700">
          <ChevronRight size={15} className={`text-zinc-400 transition ${open ? "rotate-90" : ""}`} />
          Commits
          <span className="text-xs font-normal text-zinc-500">
            {repo ? (commits ? `${commits.length}${more ? "+" : ""} on ${branch}, ${withAtlas} with an atlas` : `${atlases.length} with an atlas`)
              : `${atlases.length} built by CI`}
          </span>
        </button>
        {open && repo && (
          <label className="ml-auto flex items-center gap-2 text-xs text-zinc-500">
            <input type="checkbox" checked={onlyAtlas} onChange={(e) => setOnlyAtlas(e.target.checked)} className="accent-zinc-900 dark:accent-zinc-100" /> Only those with an atlas
          </label>
        )}
      </div>
      {open && error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}

      {open && !repo && (
        <ol className="mt-3 space-y-0.5">
          {atlases.map((v) => (
            <li key={v.id} className={rowCls}>
              <span className="size-[9px] shrink-0 rounded-full bg-zinc-400 dark:bg-zinc-500" />
              <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 font-mono text-xs text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">{v.ref} {v.sha.slice(0, 7)}</span>
              <span className="text-sm text-zinc-500" title={when(v.created)}>{ago(v.created)}</span>
              <div className="ml-auto flex items-center gap-1.5">
                <RemoveButton v={v} onRemove={onRemove} />
                <a href={openUrl(v)} className={openCls}>Open <ArrowRight size={13} /></a>
              </div>
            </li>
          ))}
        </ol>
      )}

      {open && repo && (
        <>
          <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-500">
            <span><span className="text-zinc-400">●</span> has an atlas (from CI, or made here)</span>
            <span><span className="text-zinc-400">○</span> no atlas yet: Generate makes one on this server, in a few minutes</span>
          </p>
          {commits === null && <p className="mt-3 text-sm text-zinc-500">Loading the commits…</p>}
          <ol className="mt-2 space-y-0.5">
            {rows.map((c) => {
              const v = c.versions[0];
              const b = c.build;
              const running = b && (b.status === "queued" || b.status === "running");
              const tags = [...new Set([...(c.tags ?? []), ...c.versions.filter((x) => x.kind === "release").map((x) => x.label)])];
              return (
                <li key={c.sha} className={rowCls}>
                  <span className={`size-[9px] shrink-0 rounded-full ${v ? "bg-zinc-400 dark:bg-zinc-500" : "border-[1.5px] border-zinc-400 dark:border-zinc-600"}`} />
                  <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 font-mono text-xs text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">{c.sha.slice(0, 7)}</span>
                  {tags.map((t) => (
                    <span key={t} title={`Tag ${t}`} className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-semibold whitespace-nowrap text-emerald-700 ring-1 ring-emerald-500/25 ring-inset dark:text-emerald-400">
                      <Tag size={11} /> {t}
                    </span>
                  ))}
                  <span className={`min-w-0 flex-[1_1_16rem] truncate text-sm ${v ? "" : "text-zinc-500"}`} title={c.title}>{c.title}</span>
                  <span className="text-xs whitespace-nowrap text-zinc-500" title={when(c.date)}>{c.author ? `${c.author} · ` : ""}{ago(c.date)}</span>
                  <div className="ml-auto flex items-center gap-1.5">
                    {v && <><RemoveButton v={v} onRemove={onRemove} /><a href={openUrl(v)} className={openCls}>Open <ArrowRight size={13} /></a></>}
                    {!v && running && (
                      <>
                        <span className="inline-flex items-center gap-1.5 text-xs text-sky-600 dark:text-sky-400"><Loader2 size={13} className="animate-spin" /> {b!.status === "queued" ? "waiting…" : "generating…"}</span>
                        <a href={buildLogUrl(b!.id)} target="_blank" rel="noreferrer" className={quietLink}>Log</a>
                      </>
                    )}
                    {!v && !running && b?.status === "failed" && (
                      <>
                        <span className="max-w-64 truncate text-xs text-red-600 dark:text-red-400" title={b.note}>failed: {b.note}</span>
                        <a href={buildLogUrl(b.id)} target="_blank" rel="noreferrer" className={quietLink}>Log</a>
                      </>
                    )}
                    {!v && !running && (
                      <button onClick={() => generate(c)} disabled={!canGenerate} title={canGenerate ? "Make this commit's atlas on this server" : whyNot}
                              className="inline-flex h-8 items-center rounded-lg border border-sky-500/60 bg-sky-500/10 px-3 text-xs font-medium text-sky-700 transition enabled:hover:bg-sky-500/20 disabled:opacity-40 dark:text-sky-300">
                        {b?.status === "failed" ? "Try again" : "Generate"}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {commits !== null && commits.length === 0 && <p className="mt-3 text-sm text-zinc-500">No commits on {branch}.</p>}
          {commits !== null && commits.length > 0 && rows.length === 0 && <p className="mt-3 text-sm text-zinc-500">None of these commits has an atlas yet.</p>}
          {more && (
            <button onClick={() => { setPages(pages + 1); load(pages + 1); }}
                    className="mt-3 ml-3 h-9 rounded-lg border border-dashed border-zinc-300 px-3 text-sm text-zinc-500 hover:text-zinc-900 dark:border-zinc-700 dark:hover:text-zinc-100">
              Show 30 older commits on {branch}
            </button>
          )}
          {info && !canGenerate && <p className="mt-3 text-xs text-zinc-500">{whyNot}</p>}
        </>
      )}
    </section>
  );
}
