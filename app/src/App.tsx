import { ArrowLeft, Check, Columns2, CircuitBoard, GitCompare, Link, Loader2, Moon, Rows2, ScanSearch, ShieldAlert, Sun, Table2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePref } from "./prefs";
import { BoardPane, type BoardLook, type BoardMode } from "./BoardPane";
import { BomPanel } from "./BomPanel";
import { ChangesPanel } from "./ChangesPanel";
import { ChecksPanel } from "./ChecksPanel";
import { canDiff, DiffBar, diffModel, type DiffLook } from "./diff";
import { before, compareUrl, lastingAddress, onServer, projectUrl, useServerVersions, VersionSelect, viewUrl } from "./server";
import { hashParams, linkHash, loadModel, parseLink, type Marker, type Model, type Selection } from "./data";
import { Inspector } from "./Inspector";
import { SchematicPane } from "./SchematicPane";
import { SearchBox } from "./SearchBox";
import { IconButton, Segmented } from "./ui";

type Layout = "side" | "stacked";

export function App() {
  const [model, setModel] = useState<Model | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [goto, setGoto] = useState<{ sheet: number; seq: number } | null>(null);
  const [dark, setDark] = usePref<boolean>("dark", true);
  const [layout, setLayout] = usePref<Layout>("layout", "side");
  const [boardMode, setBoardMode] = usePref<BoardMode>("board", "FB");
  const [labels, setLabels] = usePref<boolean>("labels", true);
  const [split, setSplit] = usePref<number>("split", 0.5);
  const [autoZoom, setAutoZoom] = usePref<boolean>("autoZoom", true);
  const [rotation, setRotation] = usePref<number>("rotation", 0);
  const [flip, setFlip] = usePref<boolean>("boardFlip", false); // the board view mirrored left-right
  const [schVector, setSchVector] = usePref<boolean>("schVector", true);
  const [pcbVector, setPcbVector] = usePref<boolean>("pcbVector", false);
  const [boardLook, setBoardLook] = usePref<BoardLook>("boardLook", "cad");
  const [bom, setBom] = useState(false);
  const [start, setStart] = useState<number | null>(null); // the sheet a link asks for
  const [page, setPage] = useState<number | null>(null); // the sheet shown now
  const [copied, setCopied] = useState(false);
  const [dock, setDock] = useState<"checks" | "changes" | null>(null); // the panel beside the views
  const [marker, setMarker] = useState<Marker | null>(null); // a check's finding being shown
  // the changes: the list beside the views, and (on the server) the picture diff in them
  const srv = onServer();
  const versions = useServerVersions();
  const [opened] = useState(() => hashParams(location.hash)); // the link this page was opened with
  const [diffLook, setDiffLook] = useState<DiffLook>(() => {
    const l = opened.get("look");
    return l === "old" || l === "new" ? l : "both";
  });
  const [boardShow, setBoardShow] = useState<{ side?: "F" | "B"; layer?: string; ref?: string; seq: number } | null>(null);
  const dm = useMemo(() => (model?.data.changes && canDiff() ? diffModel(model) : null), [model]);
  const diffOn = dock === "changes" && !!dm;
  const diff = useMemo(() => (diffOn && dm ? { dm, look: diffLook } : null), [diffOn, dm, diffLook]);
  useEffect(lastingAddress, []);

  useEffect(() => {
    if (typeof DecompressionStream === "undefined") {
      setError("This browser is too old for the viewer (it needs DecompressionStream). Use a current Chrome, Edge, Firefox or Safari.");
      return;
    }
    loadModel().then((m) => {
      if (m) {
        const link = parseLink(m, location.hash);
        setSelection(link.selection);
        // older links to the changes name their sheet by its path
        const dsheet = opened.get("dsheet");
        const named = dsheet ? m.data.schematic.sheets.findIndex((s) => s.path === dsheet) : -1;
        setStart(link.sheet ?? (named >= 0 ? named : null));
        if (m.data.changes && window.KV_SERVER?.compare && opened.get("diff") !== "off") setDock("changes"); // a comparison opens on its changes
      }
      setModel(m);
    }, (e) => setError(String(e)));
  }, []);

  // the address follows the page and the selection; a link typed or pasted into it is followed
  useEffect(() => {
    if (!model || page === null) return;
    const shown = diffOn ? ["diff=on", ...(diffLook !== "both" ? [`look=${diffLook}`] : [])] : srv?.compare ? ["diff=off"] : [];
    const hash = linkHash(model, selection, page, shown);
    if (hash !== location.hash) history.replaceState(null, "", hash || location.pathname + location.search);
  }, [model, selection, page, diffOn, diffLook]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!model) return;
    const onHash = () => {
      const link = parseLink(model, location.hash);
      if (link.sheet !== null) setGoto({ sheet: link.sheet, seq: Date.now() });
      setSelection(link.selection);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [model]);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  useEffect(() => {
    if (model) document.title = `${model.data.title}${model.data.version ? ` ${model.data.version}` : ""}`;
  }, [model]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target instanceof HTMLInputElement)) {
        setSelection(null);
        setBom(false);
        setDock(null);
        setMarker(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (error) return <Splash>{error}</Splash>;
  if (model === undefined) return <Splash><Loader2 className="animate-spin" size={22} /> Loading design…</Splash>;
  if (model === null) return <Splash>No design data in this page. It is filled in by the boardatlas command.</Splash>;

  const d = model.data;
  const select = (s: Selection) => setSelection(s);
  return (
    <div className="flex h-screen flex-col bg-zinc-100 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-zinc-200 bg-white px-4 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex min-w-0 items-center gap-2.5">
          {srv && (
            <a href={projectUrl()} title="Back to all versions of this board"
               className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 px-2.5 text-xs font-medium text-zinc-600 hover:border-zinc-300 hover:text-zinc-900 dark:border-zinc-700 dark:text-zinc-300 dark:hover:text-zinc-100">
              <ArrowLeft size={14} /> Versions
            </a>
          )}
          <span className="flex size-8 items-center justify-center rounded-lg bg-gradient-to-br from-sky-500 to-indigo-600 text-white shadow">
            <CircuitBoard size={17} />
          </span>
          <div className="min-w-0 leading-tight">
            <div className="truncate text-sm font-semibold">{d.title}</div>
            {srv ? (
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
                <VersionSelect value={srv.id} versions={versions} title="Show another version"
                               onChange={(id) => id !== srv.id && (location.href = viewUrl(id) + location.hash)} />
                <span className="truncate">generated {d.generated}</span>
              </div>
            ) : (
              <div className="truncate text-[11px] text-zinc-500">
                {d.version ? <span className="mr-1.5 rounded-md bg-emerald-500/10 px-1.5 font-medium text-emerald-700 ring-1 ring-emerald-600/20 ring-inset dark:text-emerald-400 dark:ring-emerald-400/20">{d.version}</span> : null}
                generated {d.generated}
              </div>
            )}
          </div>
        </div>
        <div className="flex flex-1 justify-center px-2">
          <SearchBox model={model} onSelect={select} />
        </div>
        <div className="flex items-center gap-2">
          <Segmented<Layout>
            value={layout}
            onChange={setLayout}
            options={[
              { value: "side", label: <Columns2 size={14} />, title: "Schematic and board side by side" },
              { value: "stacked", label: <Rows2 size={14} />, title: "Schematic above the board" },
            ]}
          />
          <IconButton title="Zoom to the selection (when off, views only switch to the right sheet)" active={autoZoom} onClick={() => setAutoZoom(!autoZoom)}>
            <ScanSearch size={15} />
            <span className="text-[11px] font-medium">Auto zoom</span>
          </IconButton>
          <IconButton title={copied ? "Link copied" : "Copy a link to this page and selection"} onClick={() => copyText(location.href).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })}>
            {copied ? <Check size={15} /> : <Link size={14} />}
          </IconButton>
          {d.checks && (
            <IconButton title={`Design checks: the errors KiCad's DRC and ERC found (${d.checks.drc.length + d.checks.erc.length} findings with the warnings)`}
                        active={dock === "checks"} onClick={() => {
              setDock(dock === "checks" ? null : "checks");
              setBom(false);
            }}>
              <ShieldAlert size={15} />
              <span className="text-[11px] font-medium tabular-nums">
                {d.checks.drc.filter((f) => f[0] === "error").length + d.checks.erc.filter((f) => f[0] === "error").length}
              </span>
            </IconButton>
          )}
          {(d.changes || srv) && (() => {
            // on the server, a version's changes are always the server's own comparison (with the picture
            // diff), not a list the atlas may carry from when it was built
            const listed = !!d.changes && (!srv || !!srv.compare);
            const prev = srv && !listed ? before(versions, srv.id) : undefined;
            return (
              <IconButton active={dock === "changes"} disabled={!listed && !prev}
                          title={listed ? `Changes since ${d.changes!.since || "the earlier version"}: the list, and the schematic and board overlaid`
                            : prev ? `Open the comparison with ${prev.label} (another page)` : "No earlier version to compare with"}
                          onClick={() => {
                            if (!listed) {
                              if (srv && prev) location.href = compareUrl(prev.id, srv.id);
                              return;
                            }
                            setDock(dock === "changes" ? null : "changes");
                            setBom(false);
                          }}>
                <GitCompare size={15} /><span className="text-[11px] font-medium">Changes</span>
              </IconButton>
            );
          })()}
          <IconButton title="Bill of materials" active={bom} onClick={() => {
            setBom(!bom);
            setDock(null);
          }}>
            <Table2 size={15} />
          </IconButton>
          <IconButton title={dark ? "Light theme" : "Dark theme"} onClick={() => setDark(!dark)}>
            {dark ? <Sun size={15} /> : <Moon size={15} />}
          </IconButton>
        </div>
      </header>

      <main className="relative flex min-h-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {diff && <DiffBar model={model} dm={diff.dm} look={diffLook} onLook={setDiffLook} dark={dark} />}
          <div className="relative min-h-0 flex-1">
          <Split vertical={layout === "stacked"} ratio={split} onRatio={setSplit}
                 a={<SchematicPane model={model} selection={selection} onSelect={select} goto={goto} start={start} onPage={setPage} marker={marker}
                      dark={dark} autoZoom={autoZoom} diff={diff}
                      vector={schVector} onToggleVector={() => setSchVector(!schVector)}
                      floating={selection && (
                        <Inspector model={model} selection={selection} onSelect={select} onClose={() => setSelection(null)}
                                   onGotoSheet={(sheet) => setGoto({ sheet, seq: Date.now() })} />
                      )} />}
                 b={<BoardPane model={model} selection={selection} onSelect={select} mode={boardMode} onMode={setBoardMode}
                                labels={labels} onLabels={setLabels} marker={marker}
                                autoZoom={autoZoom} rotation={rotation} onRotate={() => setRotation((rotation + 90) % 360)} mirrored={flip} onMirror={() => setFlip(!flip)}
                                vector={pcbVector} onToggleVector={() => setPcbVector(!pcbVector)}
                                look={boardLook} onLook={setBoardLook} dark={dark} diff={diff} show={boardShow} />} />
          </div>
        </div>
        {/* beside the views, not over them: what is picked there is shown on the board or the sheet */}
        {bom && <BomPanel model={model} selection={selection} onSelect={select} onClose={() => setBom(false)} />}
        {dock === "checks" && d.checks && (
          <ChecksPanel model={model} marker={marker} onPick={setMarker} onClose={() => {
            setDock(null);
            setMarker(null);
          }} />
        )}
        {dock === "changes" && d.changes && <ChangesPanel model={model} page={page ?? model.pageOrder[0] ?? 0} onSelect={(s) => {
          select(s);
          if (dm && s.refs.length === 1) setBoardShow({ ref: s.refs[0], seq: Date.now() });
        }} onClose={() => setDock(null)} onMark={setMarker} onShowDrawing={(where) => {
          if (where[0] === "sheet") {
            const i = d.schematic.sheets.findIndex((s) => s.path === where[1]);
            if (i >= 0) setGoto({ sheet: i, seq: Date.now() });
          } else if (where[1] === "F" || where[1] === "B") setBoardShow({ side: where[1], layer: where[2], seq: Date.now() });
        }} onShowPart={dm ? (ref) => setBoardShow({ ref, seq: Date.now() }) : undefined} />}
      </main>

      <footer className="flex h-7 shrink-0 items-center gap-4 border-t border-zinc-200 bg-white px-4 text-[11px] text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900">
        <span>{d.schematic.sheets.length} sheets</span>
        <span>{Object.keys(d.parts).length} parts</span>
        <span>{d.board.nets.length} board nets</span>
        <span className="ml-auto hidden md:inline">
          Click a part or wire to find it on the other side · wheel to zoom · drag to pan · double-click to fit · Esc clears
        </span>
        <span className="max-md:ml-auto">
          <a href="https://github.com/fantana21/boardatlas" target="_blank" rel="noreferrer"
             className="hover:text-sky-600 dark:hover:text-sky-400" title="BoardAtlas on GitHub">
            BoardAtlas v{__VIEWER_VERSION__}
          </a>{" "}
          by{" "}
          <a href="https://github.com/fantana21" target="_blank" rel="noreferrer"
             className="hover:text-sky-600 dark:hover:text-sky-400" title="Fantana on GitHub">
            Fantana
          </a>
        </span>
      </footer>
    </div>
  );
}

function Split({ vertical, ratio, onRatio, a, b }: {
  vertical: boolean; ratio: number; onRatio: (r: number) => void; a: ReactNode; b: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState(ratio);
  useEffect(() => setLive(ratio), [ratio]);
  const pct = `${(live * 100).toFixed(2)}%`;
  return (
    <div ref={box} className={`flex h-full w-full ${vertical ? "flex-col" : "flex-row"}`}>
      <div className="min-h-0 min-w-0 overflow-hidden" style={{ flex: `0 0 ${pct}` }}>{a}</div>
      <div
        className={`group relative z-10 shrink-0 bg-zinc-200 transition-colors hover:bg-sky-500 dark:bg-zinc-800 dark:hover:bg-sky-500 ${vertical ? "h-1 cursor-row-resize" : "w-1 cursor-col-resize"}`}
        onPointerDown={(e) => {
          (e.target as Element).setPointerCapture(e.pointerId);
          const r = box.current!.getBoundingClientRect();
          const move = (ev: PointerEvent) => {
            const v = vertical ? (ev.clientY - r.top) / r.height : (ev.clientX - r.left) / r.width;
            setLive(Math.min(0.85, Math.max(0.15, v)));
          };
          const up = (ev: PointerEvent) => {
            move(ev);
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            const v = vertical ? (ev.clientY - r.top) / r.height : (ev.clientX - r.left) / r.width;
            onRatio(Math.min(0.85, Math.max(0.15, v)));
          };
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", up);
        }}
      />
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">{b}</div>
    </div>
  );
}

/** Copy to the clipboard; pages opened from a file may not get the clipboard API, so fall back to a hidden text box. */
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = document.createElement("textarea");
    t.value = text;
    t.style.position = "fixed";
    t.style.opacity = "0";
    document.body.appendChild(t);
    t.select();
    document.execCommand("copy");
    t.remove();
  }
}

function Splash({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-screen items-center justify-center gap-3 bg-zinc-950 p-8 text-center text-sm text-zinc-300">{children}</div>
  );
}
