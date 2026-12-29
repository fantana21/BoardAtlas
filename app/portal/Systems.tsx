import {
  ArrowRight, Cable, Check, CheckCircle2, Eye, ChevronDown, CircuitBoard, Download, ExternalLink, Network,
  Pencil, Plus, Search, Sparkles, Table, Trash2, TriangleAlert, Upload, X, Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  api, called, MAPPINGS, mappingText, openUrl, ranges, systemsApi, type Found, type Mapping, type Issue, type PinMap, type PinRow, type PinTable, type ProjectSummary,
  type Suggestion,
  type SystemDefinition, type SystemInfo, type SystemSummary, type Trace, type TraceNet, type Version,
} from "./api";
import { MateView } from "./Mate";
import { BackLink, card, field, iconButton, Link, primary, primarySmall, quiet, quietSmall, removeButton, Section, Skeleton } from "./ui";

// a colour per board, the same everywhere on the page
const TONES = [
  "bg-sky-500/10 text-sky-700 ring-sky-600/20 dark:text-sky-300 dark:ring-sky-400/25",
  "bg-violet-500/10 text-violet-700 ring-violet-600/20 dark:text-violet-300 dark:ring-violet-400/25",
  "bg-emerald-500/10 text-emerald-700 ring-emerald-600/20 dark:text-emerald-300 dark:ring-emerald-400/25",
  "bg-amber-500/10 text-amber-800 ring-amber-600/20 dark:text-amber-300 dark:ring-amber-400/25",
  "bg-rose-500/10 text-rose-700 ring-rose-600/20 dark:text-rose-300 dark:ring-rose-400/25",
  "bg-cyan-500/10 text-cyan-700 ring-cyan-600/20 dark:text-cyan-300 dark:ring-cyan-400/25",
];

function BoardChip({ name, order }: { name: string; order: string[] }) {
  const tone = TONES[Math.max(0, order.indexOf(name)) % TONES.length];
  return <span className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold ring-1 ring-inset ${tone}`}>{name}</span>;
}


function Select({ value, onChange, children, className = "" }: {
  value: string; onChange: (v: string) => void; children: ReactNode; className?: string;
}) {
  return (
    <label className={`relative ${className}`}>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={`${field} w-full appearance-none truncate pr-8`}>
        {children}
      </select>
      <ChevronDown size={14} className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-zinc-400" />
    </label>
  );
}

// ------------------------------------------------------------------ the list of systems
export function SystemsPage({ go }: { go: (to: string) => void }) {
  const [systems, setSystems] = useState<SystemSummary[] | null>(null);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    systemsApi.list().then(setSystems, () => setSystems([]));
  }, []);
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Systems</h1>
          <p className="mt-1 text-sm text-zinc-500">Boards joined by their connectors: trace a signal from one board to another.</p>
        </div>
        <button className={primary} onClick={() => setCreating(true)}><Plus size={15} /> New system</button>
      </div>
      {creating && <NewSystem go={go} onCancel={() => setCreating(false)} />}
      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        {!systems && [0, 1].map((i) => <Skeleton key={i} className="h-32" />)}
        {systems?.map((s) => {
          const order = Object.keys(s.boards);
          return (
            <Link key={s.slug} to={`/s/${s.slug}`} go={go}
                  className={`${card} group p-5 transition hover:-translate-y-0.5 hover:border-zinc-300 hover:shadow-[0_12px_32px_-12px_rgb(0_0_0/0.18)] dark:hover:border-zinc-700`}>
              <div className="flex items-center gap-2">
                <Network size={16} className="text-zinc-400" />
                <h3 className="font-medium tracking-tight">{s.name}</h3>
                <ArrowRight size={15} className="ml-auto text-zinc-300 transition group-hover:translate-x-0.5 group-hover:text-zinc-500" />
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-1.5">
                {order.map((b, i) => (
                  <span key={b} className="flex items-center gap-1.5">
                    {i > 0 && <Cable size={12} className="text-zinc-300 dark:text-zinc-600" />}
                    <BoardChip name={b} order={order} />
                  </span>
                ))}
              </div>
              <p className="mt-3 text-xs text-zinc-500">{order.length} boards · {s.connections} connection{s.connections === 1 ? "" : "s"}</p>
            </Link>
          );
        })}
      </div>
      {systems && systems.length === 0 && !creating && (
        <div className="mt-6 rounded-2xl border border-dashed border-zinc-300 p-12 text-center dark:border-zinc-700">
          <Network size={28} className="mx-auto text-zinc-400" />
          <p className="mt-3 font-medium">No systems yet</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-zinc-500">
            A system puts several projects' boards together. Say which connectors mate (BoardAtlas suggests them), then trace any pin across the boards.
          </p>
        </div>
      )}
    </>
  );
}

const BOARD_NAME = /^[A-Za-z0-9_-]+$/; // as the server allows

/** A board name the system does not use yet: the name, else name2, name3, ... */
function freeName(base: string, taken: string[]): string {
  let name = base, i = 2;
  while (taken.includes(name)) name = `${base}${i++}`;
  return name;
}

function aliasOf(project: string, title: string): string {
  const words = (title || project.split("/").pop() || "BOARD").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  return (words[words.length - 2] === "PCB" ? words[words.length - 3] : words[words.length - 1] === "PCB" ? words[words.length - 2] : words[words.length - 1]) || "BOARD";
}

function NewSystem({ go, onCancel }: { go: (to: string) => void; onCancel: () => void }) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<Record<string, string>>({}); // project -> board name
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.projects().then(setProjects, () => {});
  }, []);
  const toggle = (p: ProjectSummary) =>
    setPicked((s) => {
      const n = { ...s };
      if (n[p.project]) delete n[p.project];
      else n[p.project] = aliasOf(p.project, p.title);
      return n;
    });
  const create = async () => {
    setError(null);
    const boards = Object.fromEntries(Object.entries(picked).map(([project, alias]) => [alias, { project, version: "latest" }]));
    try {
      const s = await systemsApi.create({ name: name.trim() || "System", boards, connections: [] });
      go(`/s/${s.slug}`);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  };
  return (
    <div className={`${card} mt-6 p-5`}>
      <div className="flex items-center gap-2">
        <h3 className="font-medium">New system</h3>
        <button onClick={onCancel} className="ml-auto text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100" title="Cancel"><X size={16} /></button>
      </div>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Camera stack" className={`${field} mt-4 w-full`} />
      <p className="mt-4 mb-2 text-xs font-medium text-zinc-500">Boards</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {projects.map((p) => (
          <div key={p.project} className={`flex items-center gap-3 rounded-xl border p-2.5 ${picked[p.project] ? "border-zinc-900 dark:border-zinc-300" : "border-zinc-200 dark:border-zinc-800"}`}>
            <input type="checkbox" checked={!!picked[p.project]} onChange={() => toggle(p)} className="size-4 accent-zinc-900 dark:accent-zinc-100" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{p.title}</p>
              <p className="truncate font-mono text-[11px] text-zinc-500">{p.project}</p>
            </div>
            {picked[p.project] && (
              <input value={picked[p.project]} title="Name of this board in the system"
                     onChange={(e) => setPicked((s) => ({ ...s, [p.project]: e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, "") }))}
                     className={`${field} h-8 w-20 font-mono text-xs`} />
            )}
          </div>
        ))}
      </div>
      {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="mt-4 flex justify-end">
        <button className={primary} disabled={Object.keys(picked).length < 2} onClick={create}>Create <ArrowRight size={14} /></button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ one system
export function SystemPage({ slug, go }: { slug: string; go: (to: string) => void }) {
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [mode, setModeState] = useState<"trace" | "map">(() => (localStorage.getItem("kv.systemview") === "map" ? "map" : "trace"));
  const setMode = (m: "trace" | "map") => {
    localStorage.setItem("kv.systemview", m);
    setModeState(m);
  };
  const upload = useRef<HTMLInputElement>(null);

  const load = () => systemsApi.get(slug).then(setInfo, (e) => setError(String(e.message ?? e)));
  useEffect(() => {
    load();
  }, [slug]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (info) systemsApi.check(slug).then(setIssues, () => setIssues(null));
  }, [info, slug]);

  const save = async (d: SystemDefinition) => {
    setBusy(true);
    try {
      setInfo(await systemsApi.save(slug, d));
      setError(null);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  if (!info) {
    return error ? <p className="py-20 text-center text-sm text-zinc-500">{error}</p>
      : <div className="space-y-4"><Skeleton className="h-20" /><Skeleton className="h-40" /><Skeleton className="h-60" /></div>;
  }
  const d = info.definition;
  const order = Object.keys(d.boards);
  const exportFile = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: "application/json" }));
    a.download = `${slug}.system.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  const importFile = async (f: File) => {
    if (!confirm(`Replace this system with ${f.name}? Its boards and connections are replaced by the file's.`)) return;
    try {
      await save(JSON.parse(await f.text()));
    } catch (e) {
      setError(`Not a system file: ${e instanceof Error ? e.message : e}`);
    }
  };
  const remove = async () => {
    if (!confirm(`Delete the system "${d.name}"? Its boards and their atlases stay.`)) return;
    await systemsApi.remove(slug);
    go("/systems");
  };

  return (
    <>
      <BackLink to="/systems" go={go}>All systems</BackLink>
      <div className="flex flex-wrap items-center gap-4">
        <div className="grid size-12 place-items-center rounded-2xl border border-zinc-200 bg-white text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900">
          <Network size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold tracking-tight">{d.name}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {order.map((b, i) => (
              <span key={b} className="flex items-center gap-1.5">
                {i > 0 && <Cable size={12} className="text-zinc-300 dark:text-zinc-600" />}
                <BoardChip name={b} order={order} />
              </span>
            ))}
          </div>
        </div>
        <button className={quiet} onClick={exportFile} title="Download the system file (JSON)"><Download size={14} /> Export</button>
        <button className={quiet} onClick={() => upload.current?.click()} title="Replace with a system file"><Upload size={14} /> Import</button>
        <input ref={upload} type="file" accept=".json,application/json" className="hidden"
               onChange={(e) => e.target.files?.[0] && importFile(e.target.files[0])} />
        <button className={`${quiet} hover:text-red-600 dark:hover:text-red-400`} onClick={remove} title="Delete this system (its boards stay)"><Trash2 size={14} /> Delete system</button>
      </div>
      {error && <p className="mt-4 rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">{error}</p>}

      <BoardsPanel info={info} order={order} busy={busy} onSave={save} />
      <div className="mt-10 flex w-fit items-center gap-1 rounded-xl bg-zinc-200/60 p-1 dark:bg-zinc-800/70">
        {([["trace", "Trace a signal", <Search size={14} />], ["map", "Pin map", <Table size={14} />]] as const).map(([m, label, icon]) => (
          <button key={m} onClick={() => setMode(m)}
                  className={`inline-flex h-8 items-center gap-2 rounded-lg px-3 text-sm font-medium transition ${mode === m
                    ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-900 dark:text-zinc-100" : "text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"}`}>
            {icon}{label}
          </button>
        ))}
      </div>
      {mode === "trace" ? <TracePanel slug={slug} order={order} connected={d.connections.length > 0} />
        : <MapPanel slug={slug} info={info} order={order} />}
      <ConnectionsPanel slug={slug} info={info} order={order} busy={busy} onSave={save} />
      <ChecksPanel issues={issues} order={order} />
    </>
  );
}

// ------------------------------------------------------------------ tracing
function TracePanel({ slug, order, connected }: { slug: string; order: string[]; connected: boolean }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Found[]>([]);
  const [open, setOpen] = useState(false);
  const [trace, setTrace] = useState<Trace | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    if (q.trim().length < 2) {
      setFound([]);
      return;
    }
    const t = setTimeout(() => systemsApi.find(slug, q).then((f) => {
      setFound(f);
      setActive(0);
    }, () => setFound([])), 150);
    return () => clearTimeout(t);
  }, [q, slug]);

  const run = async (start: string) => {
    setOpen(false);
    setError(null);
    try {
      setTrace(await systemsApi.trace(slug, start));
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
      setTrace(null);
    }
  };
  return (
    <section className="mt-4">
      <div className="relative">
        <div className="flex h-12 items-center gap-3 rounded-2xl border border-zinc-200 bg-white px-4 shadow-xs focus-within:border-zinc-400 focus-within:ring-4 focus-within:ring-zinc-400/10 dark:border-zinc-800 dark:bg-zinc-900 dark:focus-within:border-zinc-600">
          <Search size={17} className="text-zinc-400" />
          <input value={q} placeholder={connected ? "Trace a pin or a net, e.g. U1.G10 or SPI_SCK" : "Add connections below, then trace a pin or a net"}
                 onChange={(e) => {
                   setQ(e.target.value);
                   setOpen(true);
                 }}
                 onFocus={() => setOpen(true)}
                 onKeyDown={(e) => {
                   if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, found.length - 1));
                   else if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
                   else if (e.key === "Enter" && found[active]) run(found[active].start);
                   else if (e.key === "Escape") setOpen(false);
                 }}
                 className="min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-zinc-400" />
        </div>
        {open && q.trim() && found.length === 0 && (
          <p className="absolute inset-x-0 top-14 z-10 rounded-xl border border-zinc-200 bg-white px-3 py-2.5 text-sm text-zinc-500 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">Nothing found</p>
        )}
        {open && found.length > 0 && (
          <ul className="absolute inset-x-0 top-14 z-10 max-h-80 overflow-auto rounded-xl border border-zinc-200 bg-white p-1 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
            {found.map((f, i) => (
              <li key={f.start}>
                <button onMouseDown={(e) => e.preventDefault()} onClick={() => run(f.start)} onMouseEnter={() => setActive(i)}
                        className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm ${i === active ? "bg-zinc-100 dark:bg-zinc-800" : ""}`}>
                  <BoardChip name={f.board} order={order} />
                  <span className="truncate font-mono text-[13px]">{f.label}</span>
                  <span className="ml-auto shrink-0 text-xs text-zinc-400">{f.kind === "pin" ? f.net : "net"}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      {trace && <TraceTree trace={trace} order={order} onClose={() => setTrace(null)} />}
    </section>
  );
}

function TraceTree({ trace, order, onClose }: { trace: Trace; order: string[]; onClose: () => void }) {
  const children = useMemo(() => {
    const kids = new Map<number, number[]>();
    trace.nets.forEach((n, i) => n.from && kids.set(n.from.net, [...(kids.get(n.from.net) ?? []), i]));
    return kids;
  }, [trace]);
  const crossings = trace.nets.filter((n) => n.from?.via.kind === "connector").length;
  return (
    <div className={`${card} mt-4 p-5`}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-xs text-zinc-500">Trace from</p>
          <p className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-sm font-medium">
            <BoardChip name={trace.start.board} order={order} />
            {trace.start.pin ? `${trace.start.pin} · ${trace.start.net}` : trace.start.net}
          </p>
        </div>
        <p className="text-right text-xs text-zinc-500">
          {trace.nets.length} net{trace.nets.length === 1 ? "" : "s"} on {trace.boards.length} board{trace.boards.length === 1 ? "" : "s"}
          <br />{crossings} connector crossing{crossings === 1 ? "" : "s"}
        </p>
        <button onClick={onClose} className="text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100" title="Close"><X size={16} /></button>
      </div>
      <div className="mt-5">
        <NetNode trace={trace} index={0} order={order} kids={children} depth={0} />
      </div>
    </div>
  );
}

function NetNode({ trace, index, order, kids, depth }: {
  trace: Trace; index: number; order: string[]; kids: Map<number, number[]>; depth: number;
}) {
  const n = trace.nets[index];
  const version = trace.versions[n.board];
  const below = kids.get(index) ?? [];
  return (
    <div>
      <NetCard n={n} version={version} order={order} first={depth === 0} />
      {below.length > 0 && (
        <div className="ml-5 border-l border-dashed border-zinc-300 pl-5 dark:border-zinc-700">
          {below.map((c) => (
            <div key={c} className="pt-2">
              <HopLine n={trace.nets[c]} order={order} />
              <NetNode trace={trace} index={c} order={order} kids={kids} depth={depth + 1} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function HopLine({ n, order }: { n: TraceNet; order: string[] }) {
  const v = n.from!.via;
  return (
    <div className="flex items-center gap-2 py-1.5 text-xs text-zinc-500">
      {v.kind === "connector" ? (
        <>
          <span className="grid size-5 place-items-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"><Cable size={12} /></span>
          <BoardChip name={v.from!.board} order={order} />
          <span className="font-mono">{v.from!.ref}.{v.from!.pad}</span>
          <span className="text-zinc-300 dark:text-zinc-600">⇄</span>
          <BoardChip name={v.to!.board} order={order} />
          <span className="font-mono">{v.to!.ref}.{v.to!.pad}</span>
        </>
      ) : (
        <>
          <span className="grid size-5 place-items-center rounded-md bg-zinc-500/10"><Zap size={11} /></span>
          through <span className="font-mono font-medium text-zinc-700 dark:text-zinc-300">{v.ref}</span> {v.value}
        </>
      )}
    </div>
  );
}

function NetCard({ n, version, order, first }: { n: TraceNet; version?: number; order: string[]; first: boolean }) {
  const at = (hash: string) => (version ? `${openUrl(version)}#${hash}` : undefined);
  return (
    <div className={`rounded-xl border p-3 ${first ? "border-zinc-900/80 dark:border-zinc-300/60" : "border-zinc-200 dark:border-zinc-800"} ${n.power ? "opacity-80" : ""}`}>
      <div className="flex flex-wrap items-center gap-2">
        <BoardChip name={n.board} order={order} />
        <a href={at(`net=${encodeURIComponent(n.net)}`)} target="_blank" rel="noreferrer"
           className="font-mono text-sm font-medium hover:underline underline-offset-4" title="Open in this board's atlas">{n.net}</a>
        {n.power && <span className="rounded bg-amber-500/10 px-1.5 text-[10px] font-semibold text-amber-700 uppercase dark:text-amber-300">supply</span>}
        <a href={at(`net=${encodeURIComponent(n.net)}`)} target="_blank" rel="noreferrer" className="ml-auto text-zinc-300 hover:text-zinc-700 dark:text-zinc-600 dark:hover:text-zinc-300" title="Open in this board's atlas">
          <ExternalLink size={13} />
        </a>
      </div>
      {n.pins.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {n.pins.map((p) => (
            <a key={`${p.ref}.${p.pad}`} href={at(`part=${encodeURIComponent(p.ref)}`)} target="_blank" rel="noreferrer" title={p.value}
               className="rounded-md bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700">
              {p.ref}.{p.pad}
            </a>
          ))}
          {n.more > 0 && <span className="px-1.5 py-0.5 text-[11px] text-zinc-400">+{n.more} more</span>}
        </div>
      )}
    </div>
  );
}

/** A project's versions by kind, for a version choice (releases, builds, files): each label, and
 *  what the version is called (with the other tags on its commit). */
function versionGroups(all: Version[]): [string, [string, string][]][] {
  const group = (kind: string) => [...new Map(all.filter((v) => v.kind === kind).map((v) => [v.label, called(v)]))];
  return ([["Releases", group("release")], ["Commits", group("commit")], ["Uploads and files", group("file")]] as [string, [string, string][]][])
    .filter(([, labels]) => labels.length > 0);
}

// ------------------------------------------------------------------ pin map: one part's pins on another
const message = (e: unknown) => String(e instanceof Error ? e.message : e);
const KIND_TEXT: Record<PinRow["kind"], string> = {
  signal: "", supply: "supply or ground", elsewhere: "ends elsewhere", unconnected: "not connected",
};

function MapPanel({ slug, info, order }: { slug: string; info: SystemInfo; order: string[] }) {
  const remembered = useMemo(() => {
    try {
      return JSON.parse(localStorage.getItem(`kv.map.${slug}`) || "{}") as { source?: string; target?: string };
    } catch {
      return {};
    }
  }, [slug]);
  const parts = useMemo(() => order.flatMap((b) => (info.boards[b]?.parts ?? []).map(([ref, n, value]) => ({ id: `${b}:${ref}`, board: b, ref, n, value }))), [info, order]);
  const largest = useMemo(() => [...parts].sort((a, b) => b.n - a.n)[0], [parts]);
  const [source, setSource] = useState(remembered.source ?? "");
  const [target, setTarget] = useState(remembered.target ?? largest?.id ?? "");
  const [table, setTable] = useState<PinTable | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [q, setQ] = useState("");

  useEffect(() => {
    localStorage.setItem(`kv.map.${slug}`, JSON.stringify({ source, target }));
  }, [slug, source, target]);
  useEffect(() => {
    setTable(null);
    setError(null);
    if (source && target) systemsApi.map(slug, source, target).then(setTable, (e) => setError(message(e)));
  }, [slug, source, target, info]);
  const rows = useMemo(() => {
    const low = q.trim().toLowerCase();
    return (table?.rows ?? []).filter((r) => {
      if (!all && r.kind !== "signal") return false;
      if (!low) return true;
      return [r.pin, r.net, r.to_net, ...r.to].some((x) => x && x.toLowerCase().includes(low));
    });
  }, [table, all, q]);

  const choices = (wanted: string, set: (v: string) => void, placeholder: string) => (
    <Select value={wanted} onChange={set} className="min-w-0 flex-1">
      <option value="">{placeholder}</option>
      {order.map((b) => (
        <optgroup key={b} label={b}>
          {parts.filter((p) => p.board === b).map((p) => <option key={p.id} value={p.id}>{b} {p.ref} · {p.n} pins{p.value ? ` · ${p.value}` : ""}</option>)}
        </optgroup>
      ))}
    </Select>
  );
  const atlas = (board: string, hash: string) => {
    const v = table?.versions[board];
    return v ? `${openUrl(v.id)}#${hash}` : undefined;
  };
  const csv = () => {
    if (!table) return;
    const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    const src = `${table.source.board} ${table.source.ref}`, dst = `${table.target.board} ${table.target.ref}`;
    const head = [`${src} pin`, "net", `${dst} pins`, "net there", "way", "kind"];
    const lines = rows.map((r) => [r.pin, r.net ?? "", r.to.join(" "), r.to_net ?? "", r.hops.join(" | "), r.kind].map(cell).join(","));
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([[head.join(","), ...lines].join("\n")], { type: "text/csv" }));
    a.download = `${table.source.board}-${table.source.ref}_to_${table.target.board}-${table.target.ref}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };

  const c = table?.counts ?? {};
  return (
    <section className="mt-4">
      <div className={`${card} p-4`}>
        <div className="flex flex-wrap items-center gap-2">
          {choices(source, setSource, "From the pins of…")}
          <ArrowRight size={16} className="shrink-0 text-zinc-400" />
          {choices(target, setTarget, "…to the pins of")}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-xs text-zinc-500">
            At the boards' versions above: {order.map((b) => `${b} ${info.boards[b].resolved?.label ?? "?"}`).join(", ")}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <label className="flex h-9 items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 focus-within:border-zinc-400 dark:border-zinc-700 dark:bg-zinc-950">
              <Search size={14} className="text-zinc-400" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter pins and nets" className="w-40 bg-transparent text-sm outline-none" />
            </label>
            <button className={quiet} onClick={csv} disabled={!table} title="Download the rows shown as CSV"><Download size={14} /> CSV</button>
          </div>
        </div>
      </div>
      {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      {!source && <p className="mt-6 text-center text-sm text-zinc-500">Pick a part, e.g. a sensor, and the part its pins should land on, e.g. an FPGA.</p>}
      {source && target && !table && !error && <Skeleton className="mt-4 h-60" />}
      {table && (
        <>
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            <p>
              <b className="font-semibold">{c.signal ?? 0}</b> of {table.source.ref}'s pins reach {table.target.ref}
              <span className="text-zinc-500"> · {c.supply ?? 0} supply · {c.elsewhere ?? 0} end elsewhere · {c.unconnected ?? 0} not connected</span>
            </p>
            <div className="ml-auto flex items-center gap-4 text-xs text-zinc-500">
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} className="accent-zinc-900 dark:accent-zinc-100" /> All pins</label>
            </div>
          </div>
          <div className={`${card} mt-3 overflow-x-auto`}>
            <table className="w-full text-left text-sm">
              <thead className="border-b border-zinc-100 text-xs text-zinc-500 dark:border-zinc-800">
                <tr className="[&>th]:px-3 [&>th]:py-2.5 [&>th]:font-medium">
                  <th className="w-16"><BoardChip name={table.source.board} order={order} /> {table.source.ref}</th>
                  <th>Net</th>
                  <th className="w-24"><BoardChip name={table.target.board} order={order} /> {table.target.ref}</th>
                  <th>Net there</th>
                  <th>Way</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
                {rows.map((r) => {
                  return (
                    <tr key={r.pin} className="align-top [&>td]:px-3 [&>td]:py-2">
                      <td className="font-mono text-[13px] font-medium">{r.pin}</td>
                      <td className="font-mono text-[13px]">
                        {r.net ? <a href={atlas(table.source.board, `net=${encodeURIComponent(r.net)}`)} target="_blank" rel="noreferrer" className="hover:underline underline-offset-4">{r.net}</a> : <span className="text-zinc-400">–</span>}
                      </td>
                      <td className="font-mono text-[13px] font-semibold">
                        {r.to.length ? r.to.join(" ") : <span className="font-sans text-xs font-normal text-zinc-400">{KIND_TEXT[r.kind]}</span>}
                      </td>
                      <td className="font-mono text-[13px]">
                        {r.to_net ? <a href={atlas(table.target.board, `net=${encodeURIComponent(r.to_net)}`)} target="_blank" rel="noreferrer" className="hover:underline underline-offset-4">{r.to_net}</a> : null}
                      </td>
                      <td className="max-w-md text-xs text-zinc-500">{r.hops.join(" → ")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {rows.length === 0 && <p className="p-6 text-center text-sm text-zinc-500">No pins to show.</p>}
          </div>
        </>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ boards and their versions
function BoardsPanel({ info, order, busy, onSave }: {
  info: SystemInfo; order: string[]; busy: boolean; onSave: (d: SystemDefinition) => void;
}) {
  const d = info.definition;
  const [versions, setVersions] = useState<Record<string, Version[]>>({});
  useEffect(() => {
    for (const b of Object.values(info.boards)) {
      api.project(b.project).then((p) => setVersions((v) => ({ ...v, [b.project]: p.versions })), () => {});
    }
  }, [info]);
  const setVersion = (name: string, version: string) =>
    onSave({ ...d, boards: { ...d.boards, [name]: { ...d.boards[name], version } } });

  // adding, removing and renaming boards; a board's connections go or follow with it
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [pick, setPick] = useState("");
  const [alias, setAlias] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const on = (name: string) => (end: string) => end.startsWith(`${name}.`);
  const connectionsOf = (name: string) => d.connections.filter((c) => on(name)(c.a) || on(name)(c.b)).length;
  const nameProblem = (name: string, was?: string) =>
    !BOARD_NAME.test(name) ? "A board name may use letters, digits, - and _ (no spaces)."
      : order.some((o) => o === name && o !== was) ? `This system has a board ${name} already.` : null;
  const startAdding = () => {
    setAdding(true);
    setProblem(null);
    if (!projects) api.projects().then(setProjects, () => setProjects([]));
  };
  const choose = (project: string) => {
    setPick(project);
    const p = projects?.find((x) => x.project === project);
    if (project) setAlias(freeName(aliasOf(project, p?.title ?? ""), order));
  };
  const add = () => {
    const why = !pick ? "Choose a project." : nameProblem(alias.trim());
    if (why) return setProblem(why);
    onSave({ ...d, boards: { ...d.boards, [alias.trim()]: { project: pick, version: "latest" } } });
    setAdding(false);
    setPick("");
    setAlias("");
    setProblem(null);
  };
  const remove = (name: string) => {
    const n = connectionsOf(name);
    if (!confirm(`Remove ${name} from this system?${n ? ` Its ${n} connection${n === 1 ? " goes" : "s go"} too.` : ""} The project and its atlases stay.`)) return;
    onSave({
      ...d,
      boards: Object.fromEntries(order.filter((o) => o !== name).map((o) => [o, d.boards[o]])),
      connections: d.connections.filter((c) => !on(name)(c.a) && !on(name)(c.b)),
    });
  };
  const rename = (was: string) => {
    const name = newName.trim();
    if (name === was) return setRenaming(null);
    const why = nameProblem(name, was);
    if (why) return setProblem(why);
    const move = (end: string) => (on(was)(end) ? name + end.slice(was.length) : end);
    onSave({
      ...d,
      boards: Object.fromEntries(order.map((o) => [o === was ? name : o, d.boards[o]])), // the same place in the order
      connections: d.connections.map((c) => ({ ...c, a: move(c.a), b: move(c.b) })),
    });
    setRenaming(null);
    setProblem(null);
  };
  return (
    <Section title="Boards" icon={<CircuitBoard size={15} />}
             aside={!adding && <button className={quietSmall} onClick={startAdding} title="Add another project's board to this system"><Plus size={14} /> Add board</button>}>
      {problem && <p className="mb-3 text-xs text-red-600 dark:text-red-400">{problem}</p>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {order.map((name) => {
          const b = info.boards[name];
          const all = versions[b.project] ?? [];
          const groups = versionGroups(all);
          return (
            <div key={name} className={`${card} p-4`}>
              <div className="flex items-center gap-2">
                {renaming === name ? (
                  <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={(e) => { e.preventDefault(); rename(name); }}>
                    <input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} aria-label="Board name"
                           className={`${field} h-8 min-w-0 flex-1 font-mono text-xs`} />
                    <button type="submit" className={iconButton} title="Rename"><Check size={15} /></button>
                    <button type="button" className={iconButton} title="Cancel" onClick={() => { setRenaming(null); setProblem(null); }}><X size={15} /></button>
                  </form>
                ) : (
                  <>
                    <BoardChip name={name} order={order} />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{b.resolved?.title ?? b.project}</span>
                    <button className={iconButton}
                            title={`Rename ${name} (its connections follow)`} disabled={busy}
                            onClick={() => { setRenaming(name); setNewName(name); setProblem(null); }}><Pencil size={14} /></button>
                    <button className={removeButton} disabled={busy || order.length === 1}
                            title={order.length === 1 ? "A system needs a board" : `Remove ${name} from this system`}
                            onClick={() => remove(name)}><Trash2 size={14} /></button>
                  </>
                )}
              </div>
              <p className="mt-1 truncate font-mono text-[11px] text-zinc-500">{b.project}</p>
              <div className="mt-3 flex items-center gap-2">
                <Select value={all.find((v) => v.tags.includes(b.version))?.label ?? b.version} onChange={(v) => setVersion(name, v)} className="flex-1">
                  <option value="latest">Latest tag (release, else upload, else build)</option>
                  <option value="newest">Newest, commits included</option>
                  <option value="release">Latest release only</option>
                  {groups.map(([title, labels]) => (
                    <optgroup key={title} label={title}>{labels.map(([l, text]) => <option key={l} value={l}>{text}</option>)}</optgroup>
                  ))}
                  {b.version !== "latest" && b.version !== "release" && !all.some((v) => v.label === b.version || v.tags.includes(b.version)) && <option value={b.version}>{b.version} (gone)</option>}
                </Select>
              </div>
              <p className={`mt-2 text-xs ${b.resolved ? "text-zinc-500" : "text-red-600 dark:text-red-400"}`}>
                {b.resolved ? <>Using <a className="font-medium hover:underline" href={openUrl(b.resolved)} target="_blank" rel="noreferrer">{b.resolved.kind === "commit" ? `${b.resolved.ref} ${b.resolved.sha.slice(0, 7)}` : called(b.resolved)}</a> · {b.connectors.length} connectors</> : "No such version"}
              </p>
            </div>
          );
        })}
        {adding && (
          <div className={`${card} border-dashed p-4`}>
            <p className="text-sm font-medium">Add a board</p>
            <Select value={pick} onChange={choose} className="mt-3 block w-full">
              <option value="">{projects ? "Choose a project" : "Loading projects…"}</option>
              {(projects ?? []).map((p) => <option key={p.project} value={p.project}>{p.title || p.project}</option>)}
            </Select>
            <div className="mt-2 flex items-center gap-2">
              <input value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="Board name, e.g. CE"
                     aria-label="Board name" className={`${field} h-8 min-w-0 flex-1 font-mono text-xs`} />
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <button className={quietSmall} onClick={() => { setAdding(false); setPick(""); setAlias(""); setProblem(null); }}>Cancel</button>
              <button className={primarySmall} onClick={add} disabled={busy || !pick}><Plus size={14} /> Add</button>
            </div>
          </div>
        )}
      </div>
      {busy && <p className="mt-2 text-xs text-zinc-400">Saving…</p>}
    </Section>
  );
}

// ------------------------------------------------------------------ connections
function ConnectionsPanel({ slug, info, order, busy, onSave }: {
  slug: string; info: SystemInfo; order: string[]; busy: boolean; onSave: (d: SystemDefinition) => void;
}) {
  const d = info.definition;
  const [suggested, setSuggested] = useState<Suggestion[] | null>(null);
  const [looking, setLooking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null); // "A.J1|B.J2": the connection being checked
  const pinsOf = (end: string) => {
    const [board, ref] = end.split(".");
    return info.boards[board]?.connectors.find((c) => c[0] === ref);
  };
  const setConnections = (connections: SystemDefinition["connections"]) => onSave({ ...d, connections });
  const look = async () => {
    setLooking(true);
    try {
      setSuggested(await systemsApi.suggest(slug));
    } finally {
      setLooking(false);
    }
  };
  const take = (s: Suggestion[]) => {
    setConnections([...d.connections, ...s.map((x) => ({ a: x.a, b: x.b, ...(x.pins === "direct" ? {} : { pins: x.pins as PinMap }) }))]);
    setSuggested((cur) => cur?.filter((x) => !s.includes(x)) ?? null);
  };
  return (
    <Section title="Connections" icon={<Cable size={15} />} aside={
      <>
        {d.connections.length > 0 && (
          <a className={quiet} href={`/api/systems/${slug}/pins.csv`} download title="Every connection's pins as a spreadsheet (CSV): which pin meets which, the nets on both sides">
            <Download size={14} /> Pins CSV
          </a>
        )}
        <button className={quiet} onClick={look} disabled={looking}><Sparkles size={14} /> {looking ? "Looking…" : "Suggest"}</button>
        <button className={quiet} onClick={() => setAdding(!adding)}><Plus size={14} /> Add</button>
      </>
    }>
      {suggested && (
        <div className="mb-3 rounded-2xl border border-sky-300/60 bg-sky-50 p-4 dark:border-sky-500/30 dark:bg-sky-500/10">
          <div className="flex items-center gap-2 text-sm font-medium text-sky-900 dark:text-sky-200">
            <Sparkles size={15} />
            {suggested.length ? `${suggested.length} connector pair${suggested.length === 1 ? "" : "s"} look mated` : "No more pairs look mated"}
            {suggested.length > 1 && <button className="ml-auto text-xs font-medium underline-offset-4 hover:underline" onClick={() => take(suggested)}>Add all</button>}
            <button className={`${suggested.length > 1 ? "" : "ml-auto"} text-sky-700/60 hover:text-sky-900 dark:text-sky-300/60`} onClick={() => setSuggested(null)}><X size={15} /></button>
          </div>
          {suggested.map((s) => (
            <div key={`${s.a}-${s.b}`} className="mt-2 flex flex-wrap items-center gap-2 rounded-xl bg-white/70 px-3 py-2 text-sm dark:bg-zinc-900/60">
              <End end={s.a} order={order} value={s.a_value} />
              <span className="text-zinc-400">⇄</span>
              <End end={s.b} order={order} value={s.b_value} />
              <span className="text-xs text-zinc-500">{mappingText(s.pins).toLowerCase()} · {Math.round(s.score * 100)}% of {s.compared} signals agree</span>
              <button className="ml-auto text-xs font-medium text-sky-700 underline-offset-4 hover:underline dark:text-sky-300" onClick={() => setOpen(open === `${s.a}|${s.b}` ? null : `${s.a}|${s.b}`)}>Check</button>
              <button className="text-xs font-medium text-sky-700 underline-offset-4 hover:underline dark:text-sky-300" onClick={() => take([s])}>Add</button>
              {open === `${s.a}|${s.b}` && (
                <div className="w-full">
                  <MateView slug={slug} a={s.a} b={s.b} order={order} chip={(b) => <BoardChip name={b} order={order} />}
                            onUse={(pins) => take([{ ...s, pins }])} onClose={() => setOpen(null)} />
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {adding && <AddConnection info={info} order={order} onAdd={(c) => {
        setConnections([...d.connections, c]);
        setAdding(false);
      }} />}
      <div className={`${card} divide-y divide-zinc-100 dark:divide-zinc-800`}>
        {d.connections.length === 0 && (
          <p className="p-5 text-sm text-zinc-500">No connections yet. <b className="font-medium">Suggest</b> finds connectors whose pins carry the same signals.</p>
        )}
        {d.connections.map((c, i) => {
          const pa = pinsOf(c.a);
          const mapping = typeof c.pins === "object" ? "custom" : c.pins ?? "direct";
          return (
            <div key={`${c.a}-${c.b}`} className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm">
              <End end={c.a} order={order} value={pa?.[2]} />
              <span className="text-zinc-400">⇄</span>
              <End end={c.b} order={order} value={pinsOf(c.b)?.[2]} />
              {pa && <span className="text-xs text-zinc-500">{pa[1]} pins</span>}
              <div className="ml-auto flex items-center gap-2">
                {mapping === "custom" ? <span className="text-xs text-zinc-500">pin list</span> : (
                  <Select value={mapping} className="w-56" onChange={(m) => setConnections(d.connections.map((x, j) =>
                    j === i ? { a: x.a, b: x.b, ...(m === "direct" ? {} : { pins: m as PinMap }) } : x))}>
                    {MAPPINGS.map((m) => <option key={m.pins} value={m.pins}>{m.text} · {m.hint}</option>)}
                  </Select>
                )}
                <button title="Check this connection: pictures of both connectors, and how each mapping fits"
                        onClick={() => setOpen(open === `${c.a}|${c.b}` ? null : `${c.a}|${c.b}`)}
                        className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium ${open === `${c.a}|${c.b}` ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900" : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"}`}>
                  <Eye size={14} /> Check
                </button>
                <button disabled={busy} title="Remove" onClick={() => confirm("Remove this connection?") && setConnections(d.connections.filter((_, j) => j !== i))}
                        className={removeButton}>
                  <Trash2 size={14} />
                </button>
              </div>
              {open === `${c.a}|${c.b}` && (
                <div className="w-full">
                  <MateView key={`${c.a}|${c.b}|${mapping}`} slug={slug} a={c.a} b={c.b} order={order} chip={(b) => <BoardChip name={b} order={order} />}
                            onUse={(pins: Mapping) => setConnections(d.connections.map((x, j) =>
                              j === i ? { a: x.a, b: x.b, ...(pins === "direct" ? {} : { pins }) } : x))}
                            onClose={() => setOpen(null)} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function End({ end, order, value }: { end: string; order: string[]; value?: string }) {
  const [board, ref] = end.split(".");
  return (
    <span className="inline-flex items-center gap-1.5" title={value}>
      <BoardChip name={board} order={order} />
      <span className="font-mono font-medium">{ref}</span>
      {value && <span className="hidden max-w-40 truncate text-xs text-zinc-400 md:inline">{value}</span>}
    </span>
  );
}

function AddConnection({ info, order, onAdd }: {
  info: SystemInfo; order: string[]; onAdd: (c: SystemDefinition["connections"][number]) => void;
}) {
  const [ba, setBa] = useState(order[0]);
  const [bb, setBb] = useState(order[1] ?? order[0]);
  const [ca, setCa] = useState("");
  const [cb, setCb] = useState("");
  const [pins, setPins] = useState("direct");
  const options = (board: string) => info.boards[board]?.connectors.map(([ref, n, value]) => (
    <option key={ref} value={ref}>{ref} · {n} pins{value ? ` · ${value}` : ""}</option>
  ));
  return (
    <div className={`${card} mb-3 flex flex-wrap items-center gap-2 p-4`}>
      <Select value={ba} onChange={(v) => { setBa(v); setCa(""); }} className="w-28">{order.map((b) => <option key={b}>{b}</option>)}</Select>
      <Select value={ca} onChange={setCa} className="w-56"><option value="">Connector…</option>{options(ba)}</Select>
      <span className="text-zinc-400">⇄</span>
      <Select value={bb} onChange={(v) => { setBb(v); setCb(""); }} className="w-28">{order.map((b) => <option key={b}>{b}</option>)}</Select>
      <Select value={cb} onChange={setCb} className="w-56"><option value="">Connector…</option>{options(bb)}</Select>
      <Select value={pins} onChange={setPins} className="w-36">
        {MAPPINGS.map((m) => <option key={m.pins} value={m.pins}>{m.text} · {m.hint}</option>)}
      </Select>
      <button className={`${primary} ml-auto`} disabled={!ca || !cb || ba === bb}
              onClick={() => onAdd({ a: `${ba}.${ca}`, b: `${bb}.${cb}`, ...(pins === "direct" ? {} : { pins: pins as PinMap }) })}>
        Add
      </button>
    </div>
  );
}

// ------------------------------------------------------------------ checks
function ChecksPanel({ issues, order }: { issues: Issue[] | null; order: string[] }) {
  const groups = useMemo(() => {
    const m = new Map<string, Issue[]>();
    for (const i of issues ?? []) m.set(`${i.connection}\u0000${i.message}`, [...(m.get(`${i.connection}\u0000${i.message}`) ?? []), i]);
    return [...m.values()];
  }, [issues]);
  return (
    <Section title="Checks" icon={<TriangleAlert size={15} />} aside={issues && <span className="text-xs text-zinc-500">{issues.length} pin{issues.length === 1 ? "" : "s"} worth a look</span>}>
      {!issues && <Skeleton className="h-20" />}
      {issues && groups.length === 0 && (
        <div className={`${card} flex items-center gap-3 p-5 text-sm`}>
          <CheckCircle2 size={18} className="text-emerald-500" /> The connections look fine.
        </div>
      )}
      <div className="space-y-2">
        {groups.map((g) => {
          const first = g[0];
          const pins = g.map((i) => (i.pins ?? "").split(" ")[0]).filter(Boolean);
          const example = g.map((i) => i.a || i.b).find(Boolean);
          const [left, right] = first.connection.split(" ↔ ");
          return (
            <div key={`${first.connection}-${first.message}`} className={`${card} p-4`}>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className={`size-2 rounded-full ${first.kind === "pair" ? "bg-red-500" : "bg-amber-500"}`} />
                <span className="font-medium">{first.message}</span>
                <span className="ml-auto flex items-center gap-1.5 text-xs">
                  {left && <End end={left} order={order} />}{right && <><span className="text-zinc-400">⇄</span><End end={right} order={order} /></>}
                </span>
              </div>
              {pins.length > 0 && (
                <p className="mt-2 text-xs text-zinc-500">
                  {pins.length} pin{pins.length === 1 ? "" : "s"}: <span className="font-mono">{ranges(pins)}</span>
                  {example && <> · e.g. <span className="font-mono">{example}</span></>}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </Section>
  );
}
