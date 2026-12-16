import { FileText, FileUp, FolderUp, GitBranch, Loader2, Lock, Search, Trash2, Upload, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ago, api, buildLogUrl, type Build, type Explore, type ProjectSummary, type Sources } from "./api";
import { card, Chip, field, primary, primarySmall, quiet, quietLink, removeButton } from "./ui";
import { designOf, entriesOf, keep, walk, zip, type Picked } from "./zip";

const message = (e: unknown) => String(e instanceof Error ? e.message : e);

/** "board_v3_viewer.html" -> "board_v3" */
const labelOf = (file: string) => file.replace(/\.html?$/i, "").replace(/[_-]?viewer$/i, "");

type Tab = "find" | "github" | "upload";

/** Adding a project on the page: watch a GitHub repository, or upload an atlas file or design files.
 *  project: upload a new version of this one (the upload tab, with the name filled in). */
export function AddProject({ go, project, onClose, onAdded, start = "find", uploads = false, designs = false }: {
  go: (to: string) => void; project?: string; onClose: () => void; onAdded: () => void; start?: Tab;
  uploads?: boolean; // the server allows uploading (BOARDATLAS_UPLOADS)
  designs?: boolean; // design files too: the server generates their atlas
}) {
  const [tab, setTab] = useState<Tab>(project ? "upload" : start);
  const [sources, setSources] = useState<Sources | null>(null);
  const reload = () => api.sources().then(setSources, () => {});
  useEffect(() => {
    reload();
  }, []);

  return (
    <div className={`${card} mt-6 p-5`}>
      <div className="flex items-center gap-2">
        <h3 className="font-medium">{project ? "Upload a version" : "Add a project"}</h3>
        <button onClick={onClose} className="ml-auto text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100" title="Close"><X size={16} /></button>
      </div>
      {!project && (
        <div className="mt-4 flex w-fit items-center gap-1 rounded-xl bg-zinc-100 p-1 dark:bg-zinc-800/70">
          {([["find", "Find in the organisation", <Search size={14} />], ["github", "One repository", <GitBranch size={14} />],
             ["upload", designs ? "Upload" : "Upload an atlas", <Upload size={14} />]] as const).filter(([t]) => t !== "upload" || uploads).map(([t, label, icon]) => (
            <button key={t} onClick={() => setTab(t)}
                    className={`inline-flex h-8 items-center gap-2 rounded-lg px-3 text-sm font-medium transition ${tab === t
                      ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-900 dark:text-zinc-100" : "text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"}`}>
              {icon}{label}
            </button>
          ))}
        </div>
      )}
      {tab === "find" ? <FindInOrg sources={sources} reload={reload} onAdded={onAdded} />
        : tab === "github" ? <FromGitHub sources={sources} reload={reload} onAdded={onAdded} />
        : <FromFile go={go} project={project} onAdded={onAdded} designs={designs} />}
    </div>
  );
}

function Note({ children, tone = "plain" }: { children: ReactNode; tone?: "plain" | "warn" | "bad" | "good" }) {
  const cls = {
    plain: "text-zinc-500",
    warn: "rounded-lg bg-amber-500/10 px-3 py-2 text-amber-800 dark:text-amber-200",
    bad: "text-red-600 dark:text-red-400",
    good: "rounded-lg bg-emerald-500/10 px-3 py-2 text-emerald-800 dark:text-emerald-300",
  }[tone];
  return <p className={`mt-3 text-sm ${cls}`}>{children}</p>;
}

/** The repositories of the organisation with boards in them: watched, or one click away. */
function FindInOrg({ sources, reload, onAdded }: { sources: Sources | null; reload: () => void; onAdded: () => void }) {
  const [state, setState] = useState<Explore | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = () => api.explore().then(setState, (e) => setError(message(e)));
  useEffect(() => {
    refresh();
  }, []);
  useEffect(() => {
    if (!state?.running) return;
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [state?.running]);
  const look = async () => {
    setError(null);
    try {
      setState(await api.exploreNow());
    } catch (e) {
      setError(message(e));
    }
  };
  const watch = async (repo: string) => {
    setError(null);
    try {
      await api.watch(repo);
      await refresh();
      reload();
      onAdded();
    } catch (e) {
      setError(message(e));
    }
  };
  if (sources && !sources.github) {
    return <Note tone="warn">This server has no GitHub token (<code>GITHUB_TOKEN</code> in its settings), so it cannot look through repositories.</Note>;
  }
  if (!state) return <Note>Loading…</Note>;
  const chips = (r: Explore["repos"][number]) => [
    r.releases && `Atlases in ${r.releases} release${r.releases === 1 ? "" : "s"}`,
    r.artifacts && `CI atlases: ${r.artifacts}`,
    r.altium && (r.altium === 1 ? "Altium design" : `Altium designs: ${r.altium}`),
    r.kicad && (r.kicad === 1 ? "KiCad project" : `KiCad projects: ${r.kicad}`),
    r.archived && "archived",
  ].filter(Boolean) as string[];
  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="m-0 flex-[1_1_24rem] text-sm text-zinc-500">
          {state.running ? `Looking through the repositories of ${state.org} the server's token can read…`
            : state.at ? `Looked through the ${state.looked} repositories of ${state.org} the server's token can read, ${ago(state.at)}: `
              + `${state.private} private ${state.private === 1 ? "one" : "ones"} the token was given, and ${state.looked - state.private} public ${state.looked - state.private === 1 ? "one" : "ones"}, which any token can read.`
              : `Not looked yet: the server looks through the repositories of ${state.org} that its token can read.`}
          {" "}A repository counts when it has atlases (in releases or CI runs) or a design BoardAtlas can build: a KiCad or an Altium project.
        </p>
        <button className={quiet} onClick={look} disabled={state.running}>
          {state.running ? <><Loader2 size={14} className="animate-spin" /> Scanning…</> : state.at ? "Scan again" : "Scan now"}
        </button>
      </div>
      {state.error && <Note tone="bad">{state.error}</Note>}
      {error && <Note tone="bad">{error}</Note>}
      {state.repos.length > 0 && (
        <ul className="mt-4 divide-y divide-zinc-100 rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {state.repos.map((r) => (
            <li key={r.repo} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
              <span className="min-w-0 flex-[0_1_18rem] truncate font-mono text-[13px]">{r.repo}</span>
              <span className="flex flex-[1_1_20rem] flex-wrap gap-1.5">
                {chips(r).map((c) => <Chip key={c} tone="plain">{c}</Chip>)}
              </span>
              {!r.releases && !r.artifacts && !r.watched && <span className="text-xs text-zinc-500">no atlases yet: Generate makes them</span>}
              {r.watched ? <span className="w-20 text-right text-xs text-emerald-700 dark:text-emerald-400">✓ watched</span>
                : <button className={`${primarySmall} w-20 justify-center`} onClick={() => watch(r.repo)}>Watch</button>}
            </li>
          ))}
        </ul>
      )}
      {state.at && state.repos.length === 0 && !state.running && <Note>None of them has atlases or a design.</Note>}
      {state.hidden > 0 && <Note>{state.hidden} repositor{state.hidden === 1 ? "y" : "ies"} without atlases or a design {state.hidden === 1 ? "is" : "are"} not shown.</Note>}
      <div className="mt-4 flex flex-wrap gap-x-8 gap-y-2 border-t border-zinc-100 pt-4 text-sm text-zinc-500 dark:border-zinc-800">
        <label className="flex items-center gap-2 text-zinc-700 dark:text-zinc-300">
          <input type="checkbox" checked={state.daily} onChange={(e) => api.exploreSettings({ daily: e.target.checked }).then(setState)} className="size-4 accent-zinc-900 dark:accent-zinc-100" />
          Look every day, and point out new ones on the projects page
        </label>
        <span className="flex-[1_1_20rem] text-xs">Private repositories are looked through only when the token was given them on GitHub; to find more, give it more (nothing changes on the server).</span>
      </div>
    </div>
  );
}

function FromGitHub({ sources, reload, onAdded }: { sources: Sources | null; reload: () => void; onAdded: () => void }) {
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const can = sources?.github ?? false;

  const watch = async () => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const w = await api.watch(repo);
      setDone(w.repo);
      setRepo("");
      reload();
      onAdded();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const unwatch = async (name: string) => {
    if (!confirm(`Stop watching ${name}? The versions already here stay.`)) return;
    try {
      await api.unwatch(name);
      reload();
    } catch (e) {
      setError(message(e));
    }
  };

  return (
    <div className="mt-4">
      <form className="flex flex-wrap gap-2" onSubmit={(e) => {
        e.preventDefault();
        if (repo.trim()) watch();
      }}>
        <input value={repo} onChange={(e) => setRepo(e.target.value)} disabled={!can} autoFocus
               placeholder="owner/name, or the repository's GitHub address" className={`${field} min-w-0 flex-1 font-mono`} />
        <button className={primary} disabled={!can || busy || !repo.trim()}>{busy ? "Checking…" : "Watch"}</button>
      </form>
      {sources && !can && (
        <Note tone="warn">This server has no GitHub token (<code>GITHUB_TOKEN</code> in its settings), so it cannot read repositories. Upload atlas files instead.</Note>
      )}
      {sources && can && (
        <Note>
          The server fetches the viewer files attached to its releases (<code>*{sources.suffix}</code>) and the viewers CI builds on{" "}
          {sources.branches.join(", ")} (artifact <code>{sources.artifact}</code>), now and every few minutes. Its token must be able to read the repository.
        </Note>
      )}
      {error && <Note tone="bad">{error}</Note>}
      {done && <Note tone="good">Watching {done}. Its versions appear as soon as the server has fetched them.</Note>}
      {sources && sources.repos.length > 0 && (
        <div className="mt-5">
          <p className="mb-2 text-xs font-medium text-zinc-500">Watched repositories</p>
          <ul className="divide-y divide-zinc-100 rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {sources.repos.map((r) => (
              <li key={r.repo} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className="font-mono text-[13px]">{r.repo}</span>
                <span className="text-xs text-zinc-400">{r.fixed ? "server settings" : `added ${r.by ? `by ${r.by} ` : ""}${ago(r.added)}`}</span>
                {r.fixed ? <Lock size={13} className="ml-auto text-zinc-300 dark:text-zinc-600" />
                  : <button title="Stop watching" onClick={() => unwatch(r.repo)}
                            className={`ml-auto ${removeButton}`}><Trash2 size={14} /></button>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// what was picked to upload: an atlas as it is, or design files the server makes one of
type Pick = { kind: "atlas" | "zip"; file: File } | { kind: "files"; files: Picked[]; name: string };

const MAX = 300 * 1024 * 1024; // as the server takes
const sizeOf = (p: Pick) => p.kind === "files" ? p.files.reduce((n, f) => n + f.file.size, 0) : p.file.size;
const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;

/** One file is an atlas (.html) or a zip of design files; anything else, the design files themselves. */
function pickOf(files: Picked[]): Pick | null {
  if (!files.length) return null;
  if (files.length === 1 && /\.html?$/i.test(files[0].path)) return { kind: "atlas", file: files[0].file };
  if (files.length === 1 && /\.zip$/i.test(files[0].path)) return { kind: "zip", file: files[0].file };
  const kept = files.filter((f) => keep(f.path));
  const folder = kept[0]?.path.includes("/") ? kept[0].path.split("/")[0] : "";
  const design = designOf(kept.map((f) => f.path));
  return { kind: "files", files: kept, name: folder || design.split("/").pop()?.replace(/\.[^.]+$/, "") || "" };
}

function FromFile({ go, project: fixed, onAdded, designs }: {
  go: (to: string) => void; project?: string; onAdded: () => void; designs: boolean;
}) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [pick, setPick] = useState<Pick | null>(null);
  const [project, setProject] = useState(fixed ?? "");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState("");
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [build, setBuild] = useState<Build | null>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    api.projects().then(setProjects, () => {});
  }, []);
  useEffect(() => { // the folder picker: not a standard attribute, so set here
    folderInput.current?.setAttribute("webkitdirectory", "");
  }, []);

  // follow the server's build of uploaded design files until it ends
  useEffect(() => {
    if (!build || build.status === "done" || build.status === "failed" || (build.status as string) === "removed") return;
    const timer = setTimeout(() => api.buildGet(build.id).then(setBuild, () => {}), 3000);
    return () => clearTimeout(timer);
  }, [build]);
  useEffect(() => {
    if (build?.status === "done") {
      onAdded();
      go(`/p/${build.repo}`);
    }
  }, [build?.status]);

  const choose = (files: Picked[]) => {
    const p = pickOf(files);
    if (!p) return;
    setError(null);
    setBuild(null);
    if (p.kind !== "atlas" && !designs) {
      setError("This server takes atlas files (.html) only: it cannot generate atlases from design files.");
      return;
    }
    setPick(p);
    const name = p.kind === "files" ? p.name : p.kind === "zip" ? p.file.name.replace(/\.zip$/i, "") : labelOf(p.file.name);
    if (!label) setLabel(name);
  };
  const design = pick?.kind === "files" ? designOf(pick.files.map((f) => f.path)) : "";
  const tooBig = !!pick && sizeOf(pick) > MAX;

  const send = async () => {
    if (!pick) return;
    setError(null);
    try {
      if (pick.kind === "atlas") {
        setBusy("Uploading…");
        const v = await api.upload(project.trim(), label.trim(), pick.file);
        onAdded();
        go(`/p/${v.project}`);
        return;
      }
      setBusy(pick.kind === "files" ? "Packing…" : "Uploading…");
      const body = pick.kind === "files" ? await zip(pick.files) : pick.file;
      setBusy("Uploading…");
      setBuild(await api.uploadDesign(project.trim(), label.trim(), body));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy("");
    }
  };
  const generating = !!build && (build.status === "queued" || build.status === "running");

  return (
    <div className="mt-4">
      <button onClick={() => filesInput.current?.click()} disabled={generating}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setOver(false);
                const entries = entriesOf(e.dataTransfer.items); // only while the drop lasts
                const plain = [...e.dataTransfer.files];
                (entries.length ? walk(entries) : Promise.resolve(plain.map((file) => ({ path: file.name, file }))))
                  .then(choose, (err) => setError(message(err)));
              }}
              className={`flex w-full flex-col items-center gap-1.5 rounded-xl border-2 border-dashed p-6 text-sm transition ${over
                ? "border-zinc-500 bg-zinc-100 dark:bg-zinc-800" : "border-zinc-200 hover:border-zinc-300 dark:border-zinc-700 dark:hover:border-zinc-600"}`}>
        <FileUp size={22} className="text-zinc-400" />
        {pick?.kind === "files" ? <>
            <span className="font-medium">{pick.name || "Design files"}</span>
            <span className="text-xs text-zinc-500">{pick.files.length} files · {mb(sizeOf(pick))} · {design ? <>design <span className="font-mono">{design.split("/").pop()}</span></> : "no single design in them"} · click to pick others</span>
          </>
          : pick ? <><span className="font-medium">{pick.file.name}</span><span className="text-xs text-zinc-500">{mb(pick.file.size)} · click to pick another</span></>
          : designs ? <><span className="font-medium">Drop the board's folder here, or an atlas</span>
              <span className="text-xs text-zinc-500">an Altium or KiCad project folder (or a .zip of it) is made into an atlas here; an atlas file (.html) is added as it is</span></>
          : <><span className="font-medium">Drop an atlas here, or click to pick one</span><span className="text-xs text-zinc-500">the viewer HTML file boardatlas makes</span></>}
      </button>
      <input ref={filesInput} type="file" multiple={designs} accept={designs ? undefined : ".html,.htm,text/html"} className="hidden"
             onChange={(e) => choose([...(e.target.files ?? [])].map((file) => ({ path: file.name, file })))} />
      <input ref={folderInput} type="file" className="hidden"
             onChange={(e) => choose([...(e.target.files ?? [])].map((file) => ({ path: file.webkitRelativePath || file.name, file })))} />
      {designs && (
        <button className={`${quietLink} mt-1`} onClick={() => folderInput.current?.click()} disabled={generating}>
          <FolderUp size={13} /> Pick a folder
        </button>
      )}
      <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_14rem_auto]">
        <input value={project} onChange={(e) => setProject(e.target.value)} disabled={!!fixed} list="ba-projects"
               placeholder="Project, e.g. lab/sensor-board" className={`${field} min-w-0 font-mono`} />
        <datalist id="ba-projects">{projects.map((p) => <option key={p.project} value={p.project}>{p.title}</option>)}</datalist>
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Version, e.g. v2 bench" className={`${field} min-w-0`} />
        <button className={primary} onClick={send}
                disabled={!pick || !project.trim() || !label.trim() && pick.kind !== "atlas" || !!busy || generating || tooBig
                  || pick.kind === "files" && !design}>
          <Upload size={14} /> {busy || "Upload"}
        </button>
      </div>
      {build && (
        <Note tone={build.status === "failed" ? "bad" : build.status === "done" ? "good" : "plain"}>
          <span className="inline-flex flex-wrap items-center gap-2">
            {generating && <Loader2 size={14} className="animate-spin" />}
            {build.status === "queued" ? `Uploaded. ${build.branch} waits to be generated…`
              : build.status === "running" ? `Generating ${build.branch}: a few minutes, an Altium design is converted first. You can close this; it appears on the project's page when ready.`
              : build.status === "done" ? `${build.branch} is ready.`
              : `Could not generate ${build.branch}: ${build.note || "see the log"}`}
            <a href={buildLogUrl(build.id)} target="_blank" rel="noreferrer" className={quietLink}><FileText size={13} /> Log</a>
          </span>
        </Note>
      )}
      {tooBig && <Note tone="bad">These files are larger than the 300 MB the server takes.</Note>}
      {pick?.kind === "files" && !design && <Note tone="bad">No single .PrjPcb or .kicad_pro among these files: pick the board's own folder.</Note>}
      <Note>An existing project gets a new version; a new name makes a new project. Uploaded versions can be removed again on the project's page.</Note>
      {error && <Note tone="bad">{error}</Note>}
    </div>
  );
}
