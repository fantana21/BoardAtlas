import {
  ArrowLeftRight, ArrowRight, ChevronDown, ChevronRight, CircuitBoard, ExternalLink, FileText, GitBranch, GitCompare,
  History, Layers, LogOut, Moon, Plus, RotateCw, Search, Sun, Tag, Trash2, TriangleAlert, Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AddProject } from "./AddProject";
import { BuildsPanel } from "./Builds";
import { SystemPage, SystemsPage } from "./Systems";
import { BackLink, Link, primary, quiet, Skeleton, usePath } from "./ui";
import { usePref } from "../src/prefs";
import {
  ago, api, compareUrl, openUrl, renderUrl, when, type Kind, type Me, type ProjectDetail, type ProjectSummary,
  type Status, type Version,
} from "./api";

export function Portal() {
  const [path, go] = usePath();
  const [dark, setDark] = usePref<boolean>("dark", document.documentElement.classList.contains("dark"));
  const [me, setMe] = useState<Me | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [stamp, setStamp] = useState(0); // bumps when new versions may have arrived

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);
  useEffect(() => {
    api.me().then(setMe, () => {});
    api.status().then(setStatus, () => {});
    const t = setInterval(() => api.status().then(setStatus, () => {}), 60_000);
    return () => clearInterval(t);
  }, []);

  const sync = async () => {
    if (syncing) return;
    setSyncing(true);
    const before = status?.at;
    try {
      await api.refresh();
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const s = await api.status();
        setStatus(s);
        if (s.at !== before) break;
      }
    } finally {
      setSyncing(false);
      setStamp((n) => n + 1);
    }
  };

  const project = path.startsWith("/p/") ? decodeURIComponent(path.slice(3)) : null;
  const system = path.startsWith("/s/") ? decodeURIComponent(path.slice(3)) : null;
  const inSystems = system !== null || path === "/systems";
  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <header className="sticky top-0 z-20 border-b border-zinc-200/80 bg-zinc-50/80 backdrop-blur-md dark:border-zinc-800/80 dark:bg-zinc-950/80">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-5 sm:px-8">
          <Link to="/" go={go} className="flex items-center gap-2.5 rounded-md text-[15px] font-semibold tracking-tight">
            <span className="grid size-7 place-items-center rounded-lg bg-zinc-900 text-white dark:bg-white dark:text-zinc-900">
              <Layers size={15} strokeWidth={2.25} />
            </span>
            BoardAtlas
          </Link>
          <nav className="ml-3 flex items-center gap-0.5 text-sm">
            {([["/", "Projects", !inSystems], ["/systems", "Systems", inSystems]] as const).map(([to, label, on]) => (
              <Link key={to} to={to} go={go}
                    className={`rounded-lg px-2.5 py-1.5 font-medium transition ${on ? "bg-zinc-200/70 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100" : "text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"}`}>
                {label}
              </Link>
            ))}
          </nav>
          {project && (
            <nav className="flex min-w-0 items-center gap-1 text-sm text-zinc-500">
              {project.split("/").map((part, i, all) => (
                <span key={i} className="flex min-w-0 items-center gap-1">
                  <ChevronRight size={14} className="shrink-0 text-zinc-300 dark:text-zinc-700" />
                  <span className={`truncate ${i === all.length - 1 ? "font-medium text-zinc-900 dark:text-zinc-100" : ""}`}>{part}</span>
                </span>
              ))}
            </nav>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            <SyncPill status={status} syncing={syncing} onSync={sync} />
            <IconButton title={dark ? "Light theme" : "Dark theme"} onClick={() => setDark(!dark)}>
              {dark ? <Sun size={16} /> : <Moon size={16} />}
            </IconButton>
            {me?.auth && me.user && <UserChip login={me.user} />}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-5 pt-8 pb-16 sm:px-8">
        {system ? <SystemPage key={system} slug={system} go={go} />
          : path === "/systems" ? <SystemsPage go={go} />
          : project ? <ProjectPage key={project} name={project} go={go} stamp={stamp} />
          : <ProjectsPage go={go} stamp={stamp} status={status} onAdded={sync} />}
      </main>

      <footer className="mx-auto flex max-w-6xl items-center gap-2 px-5 pb-8 text-xs text-zinc-400 sm:px-8 dark:text-zinc-600">
        <span>BoardAtlas v{__VIEWER_VERSION__}</span>
        <span>·</span>
        <a className="hover:text-zinc-600 dark:hover:text-zinc-400" href="https://github.com/fantana21" target="_blank" rel="noreferrer">Fantana</a>
      </footer>
    </div>
  );
}

// ------------------------------------------------------------------ small pieces
function IconButton({ title, onClick, children }: { title: string; onClick: () => void; children: ReactNode }) {
  return (
    <button title={title} onClick={onClick}
            className="grid size-8 place-items-center rounded-lg text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-900 focus-visible:ring-2 focus-visible:ring-zinc-400/60 focus-visible:outline-none dark:hover:bg-zinc-800 dark:hover:text-zinc-100">
      {children}
    </button>
  );
}

function SyncPill({ status, syncing, onSync }: { status: Status | null; syncing: boolean; onSync: () => void }) {
  const trouble = (status?.errors.length ?? 0) > 0;
  return (
    <button onClick={onSync} disabled={syncing}
            title={trouble ? status!.errors.join("\n") : "Look for new versions now"}
            className="hidden h-8 items-center gap-2 rounded-full border border-zinc-200 bg-white pr-2.5 pl-3 text-xs text-zinc-600 transition hover:border-zinc-300 hover:text-zinc-900 sm:flex dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:border-zinc-700 dark:hover:text-zinc-100">
      <span className={`size-1.5 rounded-full ${syncing ? "animate-pulse bg-sky-500" : trouble ? "bg-amber-500" : "bg-emerald-500"}`} />
      {syncing ? "Looking for new versions…" : status?.at ? `Synced ${ago(status.at)}` : "Not synced yet"}
      <RotateCw size={13} className={syncing ? "animate-spin" : ""} />
    </button>
  );
}

function UserChip({ login }: { login: string }) {
  return (
    <div className="ml-1 flex items-center gap-2 rounded-full border border-zinc-200 bg-white py-1 pr-1 pl-1 dark:border-zinc-800 dark:bg-zinc-900">
      <span className="grid size-6 place-items-center rounded-full bg-zinc-900 text-[11px] font-semibold text-white uppercase dark:bg-zinc-100 dark:text-zinc-900">
        {login.slice(0, 1)}
      </span>
      <span className="hidden text-xs font-medium sm:inline">{login}</span>
      <a href="/logout" title="Sign out" className="grid size-6 place-items-center rounded-full text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100">
        <LogOut size={13} />
      </a>
    </div>
  );
}

const KIND: Record<Kind, { icon: ReactNode; cls: string }> = {
  release: { icon: <Tag size={12} />, cls: "bg-emerald-500/10 text-emerald-700 ring-emerald-600/20 dark:text-emerald-400 dark:ring-emerald-400/20" },
  commit: { icon: <GitBranch size={12} />, cls: "bg-zinc-500/10 text-zinc-700 ring-zinc-500/20 dark:text-zinc-300 dark:ring-zinc-400/20" },
  file: { icon: <FileText size={12} />, cls: "bg-amber-500/10 text-amber-800 ring-amber-600/20 dark:text-amber-300 dark:ring-amber-400/20" },
};

function VersionBadge({ v }: { v: Version }) {
  const k = KIND[v.kind];
  const text = v.kind === "commit" ? v.ref : v.label;
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset ${k.cls}`}>
      {k.icon}
      {text}
      {v.kind === "commit" && v.sha && <span className="font-mono text-[11px] opacity-70">{v.sha.slice(0, 7)}</span>}
    </span>
  );
}

/** The board's ray-traced front, from the version's atlas; a quiet placeholder when it has none. */
function Render({ id, className = "" }: { id: number; className?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [id]);
  if (failed) {
    return (
      <div className={`grid place-items-center text-zinc-300 dark:text-zinc-700 ${className}`}>
        <CircuitBoard size={36} strokeWidth={1.25} />
      </div>
    );
  }
  return <img src={renderUrl(id)} alt="" loading="lazy" onError={() => setFailed(true)} className={`object-contain ${className}`} />;
}

// ------------------------------------------------------------------ projects
function ProjectsPage({ go, stamp, status, onAdded }: {
  go: (to: string) => void; stamp: number; status: Status | null; onAdded: () => void;
}) {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api.projects().then(setProjects, (e) => setError(String(e)));
  }, [stamp]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === "/" && document.activeElement !== search.current) {
        e.preventDefault();
        search.current?.focus();
      }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);

  const shown = (projects ?? []).filter((p) => `${p.title} ${p.project}`.toLowerCase().includes(q.trim().toLowerCase()));
  const versions = (projects ?? []).reduce((n, p) => n + p.count, 0);
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Projects</h1>
          <p className="mt-1 text-sm text-zinc-500">
            {projects ? `${projects.length} board${projects.length === 1 ? "" : "s"} · ${versions} version${versions === 1 ? "" : "s"}` : " "}
          </p>
        </div>
        <label className="ml-auto flex h-9 w-full items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 text-sm shadow-xs focus-within:border-zinc-400 focus-within:ring-2 focus-within:ring-zinc-400/20 sm:w-72 dark:border-zinc-800 dark:bg-zinc-900 dark:focus-within:border-zinc-600">
          <Search size={15} className="text-zinc-400" />
          <input ref={search} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a board"
                 className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-zinc-400" />
          <kbd className="rounded border border-zinc-200 px-1.5 font-mono text-[10px] text-zinc-400 dark:border-zinc-700">/</kbd>
        </label>
        <button className={primary} onClick={() => setAdding(!adding)}><Plus size={15} /> Add project</button>
      </div>
      {adding && <AddProject go={go} onClose={() => setAdding(false)} onAdded={onAdded} />}

      {status && status.errors.length > 0 && (
        <div className="mt-6 flex gap-3 rounded-xl border border-amber-300/60 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          <TriangleAlert size={17} className="mt-0.5 shrink-0" />
          <div>
            <p className="font-medium">Some sources could not be read at the last sync</p>
            <ul className="mt-1 space-y-0.5 font-mono text-xs opacity-80">{status.errors.map((e) => <li key={e}>{e}</li>)}</ul>
          </div>
        </div>
      )}

      {error && <p className="mt-8 text-sm text-red-600">{error}</p>}

      <div className="mt-6 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {!projects && !error && [0, 1, 2].map((i) => <Skeleton key={i} className="h-72" />)}
        {shown.map((p) => (
          <Link key={p.project} to={`/p/${p.project}`} go={go}
                className="group flex flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white transition duration-200 hover:-translate-y-0.5 hover:border-zinc-300 hover:shadow-[0_12px_32px_-12px_rgb(0_0_0/0.18)] dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700 dark:hover:shadow-[0_12px_32px_-12px_rgb(0_0_0/0.7)]">
            <div className="relative aspect-[16/10] border-b border-zinc-100 bg-gradient-to-b from-zinc-50 to-zinc-100/60 dark:border-zinc-800 dark:from-zinc-900 dark:to-zinc-950">
              {p.preferred ? <Render id={p.preferred.id} className="absolute inset-0 size-full p-5 transition duration-300 group-hover:scale-[1.03]" />
                : <div className="absolute inset-0 grid place-items-center text-zinc-300 dark:text-zinc-700"><CircuitBoard size={36} strokeWidth={1.25} /></div>}
            </div>
            <div className="flex flex-1 flex-col p-4">
              <div className="flex items-start justify-between gap-3">
                <h2 className="leading-snug font-medium tracking-tight">{p.title}</h2>
                {p.preferred && <VersionBadge v={p.preferred} />}
              </div>
              <p className="mt-0.5 truncate font-mono text-xs text-zinc-500">{p.project}</p>
              <div className="mt-auto flex items-center gap-1.5 pt-4 text-xs text-zinc-500">
                <History size={13} />
                {p.count} version{p.count === 1 ? "" : "s"}
                <span className="text-zinc-300 dark:text-zinc-700">·</span>
                {p.newest ? <span title={when(p.newest.created)}>updated {ago(p.newest.created)}</span> : <span>watched, nothing fetched or built yet</span>}
              </div>
            </div>
          </Link>
        ))}
      </div>

      {projects && projects.length === 0 && (
        <div className="mt-10 rounded-2xl border border-dashed border-zinc-300 p-12 text-center dark:border-zinc-700">
          <Layers size={28} className="mx-auto text-zinc-400" />
          <p className="mt-3 font-medium">No atlases yet</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-zinc-500">
            They appear here as soon as the server finds a release with a viewer file, or a viewer built by CI. Or add one: <b className="font-medium">Add project</b> watches a GitHub repository or takes an uploaded atlas.
          </p>
        </div>
      )}
      {projects && projects.length > 0 && shown.length === 0 && (
        <p className="mt-10 text-center text-sm text-zinc-500">No board matches “{q}”.</p>
      )}
    </>
  );
}

// ------------------------------------------------------------------ one project: its versions
type Filter = "all" | "release" | "commit";

function ProjectPage({ name, go, stamp }: { name: string; go: (to: string) => void; stamp: number }) {
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [uploading, setUploading] = useState(false);
  const [bump, setBump] = useState(0);

  useEffect(() => {
    api.project(name).then(setDetail, (e) => setError(String(e)));
  }, [name, stamp, bump]);

  const remove = async (v: Version) => {
    if (!confirm(v.built ? `Remove the build "${v.label}"? Its atlas is deleted from the server; the commit is not built again by itself (Build now still can).`
      : `Remove the uploaded version "${v.label}"? Its file is deleted from the server.`)) return;
    await api.removeVersion(v.id);
    if ((detail?.versions.length ?? 0) <= 1) go("/");
    else setBump((n) => n + 1);
  };

  const versions = detail?.versions ?? [];
  const shown = useMemo(() => versions.filter((v) => filter === "all" || v.kind === filter), [versions, filter]);
  const counts = { all: versions.length, release: versions.filter((v) => v.kind === "release").length,
                   commit: versions.filter((v) => v.kind === "commit").length };

  if (error) {
    return (
      <div className="py-20 text-center">
        <p className="font-medium">This board is not here</p>
        <p className="mt-1 text-sm text-zinc-500">{name}</p>
        <Link to="/" go={go} className="mt-5 inline-block text-sm font-medium underline-offset-4 hover:underline">All projects</Link>
      </div>
    );
  }
  if (!detail) return <div className="space-y-4"><Skeleton className="h-24" /><Skeleton className="h-16" /><Skeleton className="h-64" /></div>;

  // shown by its newest labelled version (a release, else an upload or file), a build only if there is nothing else
  const latest = (["release", "file", "commit"] as const).map((k) => versions.find((v) => v.kind === k)).find(Boolean);
  return (
    <>
      <BackLink to="/" go={go}>All boards</BackLink>
      <div className="flex flex-wrap items-center gap-5">
        <div className="relative size-20 shrink-0 overflow-hidden rounded-2xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          {latest ? <Render id={latest.id} className="absolute inset-0 size-full p-2" />
            : <div className="absolute inset-0 grid place-items-center text-zinc-300 dark:text-zinc-700"><CircuitBoard size={28} strokeWidth={1.25} /></div>}
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold tracking-tight">{detail.title}</h1>
          <p className="mt-1 flex items-center gap-2 truncate text-xs text-zinc-500">
            <span className="font-mono">{detail.project}</span>
            {detail.watched && (
              <a href={`https://github.com/${detail.watched.repo}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-zinc-100"
                 title={detail.watched.fixed ? "Watched (server settings)" : `Watched, added ${detail.watched.by ? `by ${detail.watched.by} ` : ""}${ago(detail.watched.added)}`}>
                <GitBranch size={12} /> on GitHub
              </a>
            )}
          </p>
        </div>
        <button className={quiet} onClick={() => setUploading(!uploading)} title="Upload an atlas file as a new version"><Upload size={14} /> Upload version</button>
        {latest && (
          <a href={openUrl(latest.id)}
             className="inline-flex h-9 items-center gap-2 rounded-lg bg-zinc-900 px-4 text-sm font-medium text-white shadow-sm transition hover:bg-zinc-700 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200">
            Open {latest.kind === "commit" ? "latest" : latest.label} <ExternalLink size={14} />
          </a>
        )}
      </div>

      {uploading && <AddProject go={go} project={detail.project} onClose={() => setUploading(false)} onAdded={() => {
        setUploading(false);
        setBump((n) => n + 1);
      }} />}

      {versions.length > 1 && <CompareBar versions={versions} />}

      <div className="mt-8 flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Versions</h2>
        <div className="inline-flex rounded-lg border border-zinc-200 bg-white p-0.5 text-xs dark:border-zinc-800 dark:bg-zinc-900">
          {(["all", "release", "commit"] as Filter[]).map((f) => (
            <button key={f} onClick={() => setFilter(f)} disabled={f !== "all" && counts[f] === 0}
                    className={`rounded-md px-2.5 py-1 font-medium transition disabled:opacity-40 ${filter === f ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900" : "text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"}`}>
              {f === "all" ? "All" : f === "release" ? "Releases" : "Builds"} <span className="opacity-60">{counts[f]}</span>
            </button>
          ))}
        </div>
      </div>

      <ol className="mt-4">
        {shown.map((v, i) => {
          const older = versions[versions.indexOf(v) + 1];
          const last = i === shown.length - 1;
          return (
            <li key={v.id} className="relative pb-3 pl-8">
              {!last && <span className="absolute top-[27px] -bottom-[27px] left-[9px] w-px bg-zinc-200 dark:bg-zinc-800" />}
              <span className={`absolute top-[22.5px] left-[5px] size-[9px] rounded-full ring-4 ring-zinc-50 dark:ring-zinc-950 ${v.kind === "release" ? "bg-emerald-500" : v.kind === "file" ? "bg-amber-500" : "bg-zinc-400 dark:bg-zinc-600"}`} />
              <div className="group flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-transparent px-3 py-2.5 transition hover:border-zinc-200 hover:bg-white dark:hover:border-zinc-800 dark:hover:bg-zinc-900">
                <VersionBadge v={v} />
                {i === 0 && filter === "all" && <span className="text-[11px] font-medium text-zinc-400 uppercase tracking-wide">latest</span>}
                <span className="text-sm text-zinc-500" title={when(v.created)}>{ago(v.created)}</span>
                <span className="hidden font-mono text-xs text-zinc-400 md:inline">{(v.size / 1e6).toFixed(1)} MB</span>
                <div className="ml-auto flex items-center gap-1.5">
                  {older && (
                    <a href={compareUrl(older.id, v.id)}
                       className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100">
                      <GitCompare size={14} /> Changes since {older.kind === "commit" ? older.sha.slice(0, 7) || older.label : older.label}
                    </a>
                  )}
                  {v.removable && (
                    <button title={v.built ? "Remove this build" : "Remove this uploaded version"} onClick={() => remove(v)}
                            className="grid size-8 place-items-center rounded-lg text-zinc-400 opacity-0 transition group-hover:opacity-100 hover:bg-zinc-100 hover:text-red-600 focus:opacity-100 dark:hover:bg-zinc-800">
                      <Trash2 size={14} />
                    </button>
                  )}
                  <a href={openUrl(v.id)}
                     className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-xs font-medium shadow-xs transition hover:border-zinc-300 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-zinc-600">
                    Open <ArrowRight size={13} />
                  </a>
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      {versions.length === 0 && (
        <p className="rounded-2xl border border-dashed border-zinc-300 p-8 text-center text-sm text-zinc-500 dark:border-zinc-700">
          No versions yet. They come from releases with a viewer file and from CI builds{detail.watched ? ", or the server builds them (below)" : ""}; or upload one.
        </p>
      )}
      {detail.watched && <BuildsPanel repo={detail.watched.repo} onBuilt={() => setBump((n) => n + 1)} />}
    </>
  );
}

function CompareBar({ versions }: { versions: Version[] }) {
  const [older, setOlder] = useState(versions[1].id);
  const [newer, setNewer] = useState(versions[0].id);
  const label = (v: Version) => `${v.kind === "commit" ? `${v.ref} ${v.sha.slice(0, 7)}` : v.label} · ${when(v.created)}`;
  const swap = () => {
    setOlder(newer);
    setNewer(older);
  };
  return (
    <div className="mt-8 flex flex-wrap items-center gap-3 rounded-2xl border border-zinc-200 bg-white p-3 pl-4 dark:border-zinc-800 dark:bg-zinc-900">
      <GitCompare size={16} className="text-zinc-400" />
      <span className="text-sm font-medium">Compare</span>
      <Select value={older} onChange={setOlder} versions={versions} label={label} />
      <button onClick={swap} title="Swap" className="grid size-8 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100">
        <ArrowLeftRight size={14} />
      </button>
      <Select value={newer} onChange={setNewer} versions={versions} label={label} />
      <a href={older === newer ? undefined : compareUrl(older, newer)} aria-disabled={older === newer}
         className={`ml-auto inline-flex h-9 items-center gap-2 rounded-lg px-4 text-sm font-medium transition ${older === newer ? "pointer-events-none bg-zinc-100 text-zinc-400 dark:bg-zinc-800" : "bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200"}`}>
        Show changes <ArrowRight size={14} />
      </a>
    </div>
  );
}

function Select({ value, onChange, versions, label }: {
  value: number; onChange: (id: number) => void; versions: Version[]; label: (v: Version) => string;
}) {
  return (
    <label className="relative">
      <select value={value} onChange={(e) => onChange(Number(e.target.value))}
              className="h-9 max-w-[17rem] appearance-none truncate rounded-lg border border-zinc-200 bg-zinc-50 pr-8 pl-3 text-sm outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-400/20 dark:border-zinc-700 dark:bg-zinc-950">
        {versions.map((v) => <option key={v.id} value={v.id}>{label(v)}</option>)}
      </select>
      <ChevronDown size={14} className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-zinc-400" />
    </label>
  );
}
