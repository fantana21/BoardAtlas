import { ArrowRight, CheckCircle2, ChevronDown, CircleDashed, FileText, Hammer, Loader2, Play, Settings2, SkipForward, Trash2, XCircle } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ago, api, buildLogUrl, openUrl, when, type Build, type BuildInfo, type Recipe } from "./api";
import { card, field, openLink, primary, quiet, quietLink, removeButton } from "./ui";

const message = (e: unknown) => String(e instanceof Error ? e.message : e);
const isAltium = (design: string) => /\.prjpcb$/i.test(design);

/** Built of design files uploaded on the page, not of a commit (its branch is the version's name). */
const uploaded = (b: Build) => b.sha.startsWith("upload:");

const STATUS: Record<Build["status"], { icon: ReactNode; text: string; cls: string }> = {
  queued: { icon: <CircleDashed size={14} />, text: "waiting", cls: "text-zinc-500" },
  running: { icon: <Loader2 size={14} className="animate-spin" />, text: "generating", cls: "text-sky-600 dark:text-sky-400" },
  done: { icon: <CheckCircle2 size={14} />, text: "generated", cls: "text-emerald-600 dark:text-emerald-400" },
  failed: { icon: <XCircle size={14} />, text: "failed", cls: "text-red-600 dark:text-red-400" },
  skipped: { icon: <SkipForward size={14} />, text: "skipped", cls: "text-zinc-400" },
};

function took(b: Build): string {
  if (!b.started) return "";
  const end = b.finished ? Date.parse(b.finished) : Date.now();
  const s = Math.max(0, Math.round((end - Date.parse(b.started)) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** A watched repository's atlases built by the server itself: the settings and the latest builds.
 *  onBuilt: a build finished, so the versions above may have a new one. */
export function BuildsPanel({ repo, onBuilt }: { repo: string; onBuilt: () => void }) {
  const [info, setInfo] = useState<BuildInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const busy = useRef<Set<number>>(new Set());

  const load = () => api.build(repo).then((i) => {
    // a build that was waiting or running before and is done now: there is a new version
    const finished = i.builds.some((b) => busy.current.has(b.id) && b.status === "done");
    busy.current = new Set(i.builds.filter((b) => b.status === "queued" || b.status === "running").map((b) => b.id));
    if (finished) onBuilt();
    setInfo(i);
  }, (e) => setError(message(e)));
  useEffect(() => {
    load();
  }, [repo]); // eslint-disable-line react-hooks/exhaustive-deps
  const active = info?.builds.some((b) => b.status === "queued" || b.status === "running");
  useEffect(() => {
    if (!active) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!info) return error ? <p className="mt-10 text-sm text-red-600 dark:text-red-400">{error}</p> : null;
  const r = info.recipe;
  const ready = !info.missing;
  const found = !r.design && info.use.design; // the design found by itself
  const save = async (next: Recipe) => {
    setError(null);
    try {
      setInfo(await api.saveBuild(repo, next));
      setEditing(false);
    } catch (e) {
      setError(message(e));
    }
  };
  const remove = async (b: Build) => {
    if (b.version && !confirm(`Remove the atlas generated of ${b.branch} ${uploaded(b) ? "(uploaded files)" : b.sha.slice(0, 7)}? It is not generated again by itself.`)) return;
    setError(null);
    try {
      await api.removeBuild(b.id);
      await load();
      if (b.version) onBuilt();
    } catch (e) {
      setError(message(e));
    }
  };
  const now = async () => {
    setError(null);
    try {
      await api.buildNow(repo);
      await load();
    } catch (e) {
      setError(message(e));
    }
  };

  return (
    <section className="mt-10">
      <div className="mb-3 flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-[1_1_18rem]">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><Hammer size={15} className="text-zinc-400" /> Generated on this server</h2>
          <p className="mt-0.5 truncate text-xs text-zinc-500"
             title={found && ready ? `${info.use.design} (found by itself)` : undefined}>
            {r.on ? `On request, and each new commit on ${(r.branches.length ? r.branches : info.branches).join(", ")} that changes the design`
              : ready ? "Only when you click Generate on a commit" : "Needs a setting"}
            {found && ready && <> · <span className="font-mono">{info.use.design.split("/").pop()}</span> (found by itself)</>}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {ready && !info.why_not && (
            <label className="flex items-center gap-2 text-sm whitespace-nowrap" title="Make each branch's new commits by themselves (off: only on request)">
              <input type="checkbox" checked={r.on} onChange={(e) => save({ ...r, on: e.target.checked })} className="size-4 accent-zinc-900 dark:accent-zinc-100" />
              Each new commit
            </label>
          )}
          {ready && <button className={quiet} onClick={() => setEditing(!editing)}><Settings2 size={14} /> Settings</button>}
          <button className={quiet} disabled={!ready || !!info.why_not} onClick={now} title="Make the newest commit's atlas now"><Play size={14} /> Generate newest</button>
        </div>
      </div>
      {info.why_not && <p className="mb-3 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">{info.why_not}</p>}
      {error && <p className="mb-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      {(editing || (!ready && !info.why_not)) && <RecipeForm repo={repo} recipe={r} use={info.use} convertDefault={info.convert_default}
                                          missing={info.missing} defaults={info.branches} minutes={info.minutes}
                                          onSave={save} onCancel={ready ? () => setEditing(false) : undefined} />}
      {info.builds.length > 0 && (
        <ul className={`${card} divide-y divide-zinc-100 dark:divide-zinc-800`}>
          {info.builds.map((b) => {
            const st = STATUS[b.status];
            return (
              <li key={b.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
                <span className={`flex w-24 items-center gap-1.5 font-medium ${st.cls}`}>{st.icon}{st.text}</span>
                <span className="font-mono text-[13px]">{b.branch} <span className="text-zinc-500">{uploaded(b) ? "uploaded files" : b.sha.slice(0, 7)}</span></span>
                {b.note && <span className={`min-w-0 truncate text-xs ${b.status === "failed" ? "text-red-600 dark:text-red-400" : "text-zinc-500"}`} title={b.note}>{b.note}</span>}
                <span className="ml-auto flex items-center gap-1.5 text-xs text-zinc-500">
                  {took(b) && <span className="mr-1.5">{took(b)}</span>}
                  <span className="mr-1.5" title={when(b.queued)}>{ago(b.queued)}</span>
                  {b.status !== "skipped" && (
                    <a href={buildLogUrl(b.id)} target="_blank" rel="noreferrer" className={quietLink}><FileText size={13} /> Log</a>
                  )}
                  {b.version && <a href={openUrl(b.version)} className={openLink}>Open <ArrowRight size={13} /></a>}
                  {b.status !== "running" && (
                    <button title={b.status === "queued" ? "Call this build off" : b.version ? "Remove this and the atlas it generated" : "Remove from the list"}
                            onClick={() => remove(b)} className={removeButton}>
                      <Trash2 size={14} />
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {ready && info.builds.length === 0 && !info.why_not && (
        <p className="text-sm text-zinc-500">Nothing generated yet. <b className="font-medium">Generate</b> on a commit above makes its atlas; with <b className="font-medium">Each new commit</b> on, new ones are made by themselves.</p>
      )}
    </section>
  );
}

function RecipeForm({ repo, recipe, use, convertDefault, missing, defaults, minutes, onSave, onCancel }: {
  repo: string; recipe: Recipe; use: Recipe; convertDefault: string; missing: string; defaults: string[]; minutes: number;
  onSave: (r: Recipe) => void; onCancel?: () => void;
}) {
  const [r, setR] = useState<Recipe>({ ...recipe, design: recipe.design || use.design });
  const [designs, setDesigns] = useState<string[] | null>(null);
  const [looked, setLooked] = useState<string | null>(null);
  useEffect(() => {
    api.designs(repo).then((d) => {
      setDesigns(d);
      if (!recipe.design && !use.design && d.length) setR((x) => ({ ...x, design: d[0] })); // the nearest the top first
    }, (e) => {
      setDesigns([]);
      setLooked(message(e));
    });
  }, [repo, recipe.design]);
  const altium = isAltium(r.design);
  const label = (text: string, help: ReactNode, child: ReactNode) => (
    <label className="grid gap-1.5 sm:grid-cols-[10rem_1fr] sm:items-start">
      <span className="pt-2 text-sm font-medium">{text}</span>
      <span className="min-w-0">{child}{help && <span className="mt-1 block text-xs text-zinc-500">{help}</span>}</span>
    </label>
  );

  return (
    <div className={`${card} mb-3 grid gap-4 p-5`}>
      {missing && <p className="text-sm text-zinc-500">{missing}</p>}
      {label("Design", looked ?? (designs && designs.length === 0 ? "No .kicad_pro or .PrjPcb found on the default branch." : "A KiCad project, or an Altium project that a command of the repository converts first."),
        designs && designs.length > 0 ? (
          <span className="relative block">
            <select value={r.design} onChange={(e) => setR({ ...r, design: e.target.value })} className={`${field} w-full appearance-none pr-8 font-mono`}>
              {!designs.includes(r.design) && r.design && <option value={r.design}>{r.design}</option>}
              {designs.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <ChevronDown size={14} className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-zinc-400" />
          </span>
        ) : (
          <input value={r.design} onChange={(e) => setR({ ...r, design: e.target.value })} placeholder={designs ? "path/to/board.kicad_pro" : "Looking…"}
                 className={`${field} w-full font-mono`} />
        ))}
      {altium && label("Convert with",
        <>Runs in the repository's folder, in bash, with a virtual display for KiCad's schematic importer. <code>$DESIGN</code> is the Altium project; write the KiCad project into <code>$OUT</code>.</>,
        <input value={r.convert} onChange={(e) => setR({ ...r, convert: e.target.value })}
               placeholder={convertDefault ? `empty: the server's, ${convertDefault}` : 'python3 scripts/convert.py "$DESIGN" --out "$OUT"'}
               className={`${field} w-full font-mono`} />)}
      {label("Title", "Shown in the atlas; empty: the title of the versions before.",
        <input value={r.title} onChange={(e) => setR({ ...r, title: e.target.value })} placeholder="e.g. Sensor board" className={`${field} w-full`} />)}
      {label("Branches", `Whose newest commits are built; empty: ${defaults.join(", ")}.`,
        <input value={r.branches.join(", ")} onChange={(e) => setR({ ...r, branches: e.target.value.split(",").map((b) => b.trim()).filter(Boolean) })}
               placeholder={defaults.join(", ")} className={`${field} w-full font-mono`} />)}
      {label("Pictures", `KiCad's ray-traced pictures of both sides take a few minutes per build (at most ${minutes} minutes per build).`,
        <span className="flex h-9 items-center gap-2 text-sm">
          <input type="checkbox" checked={r.render} onChange={(e) => setR({ ...r, render: e.target.checked })} className="size-4 accent-zinc-900 dark:accent-zinc-100" /> Include them
        </span>)}
      <div className="flex justify-end gap-2">
        {onCancel && <button className={quiet} onClick={onCancel}>Cancel</button>}
        <button className={primary} disabled={!r.design || (altium && !r.convert.trim() && !convertDefault)} onClick={() => onSave(r)}>Save</button>
      </div>
    </div>
  );
}
