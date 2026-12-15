import { ChevronDown, ChevronLeft, ChevronRight, GitCompare, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { selectBoardNet, selectParts, type Box, type Marker, type Model, type Selection, type Side } from "./data";
import { Chip } from "./ui";

/** What changed since an earlier version of the design (written by boardatlas --compare). */
const SIDE: Record<string, string> = { F: "front", B: "back" };
// as the board's Layers menu names them
const LAYER: Record<string, string> = { cu: "copper", mask: "solder mask", silk: "silkscreen", fab: "fabrication", crtyd: "courtyard", edge: "board edge" };

/** Where a drawing changed, in words. */
export function drawingName(w: string[]): string {
  if (w[0] === "sheet") return w[1] === "*" ? "Every sheet (e.g. the title block)" : `Sheet ${w[1]}`;
  if (w[1] === "*") return "Every board layer (e.g. drill holes)";
  return `Board ${SIDE[w[1]] ?? w[1]} ${LAYER[w[2]] ?? w[2]}`;
}

/** One change of the list: what a click on it (or a step to it) shows. */
interface Step {
  key: string;
  section: string;
  show: (spot: number) => void; // spot: one of its spots, or -1 for all of them
  spots: number;
}

const typing = (t: EventTarget | null) => t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement;

/** What changed since an earlier version of the design (written by boardatlas --compare). Each
 * change shows where it is when clicked; the arrows (or N and P) step from one to the next, and
 * through the spots of a drawing that changed in several places. */
export function ChangesPanel({ model, page, onSelect, onClose, onMark, onShowDrawing, onShowPart }: {
  model: Model;
  page: number; // the schematic's sheet, for a change on every sheet
  onSelect: (s: Selection) => void;
  onClose: () => void;
  onMark: (m: Marker | null) => void; // frame the spots of a change in the views
  onShowDrawing?: (where: string[]) => void; // bring a changed drawing's sheet or board side into view
  onShowPart?: (ref: string) => void; // show where a part was that this version has no more
}) {
  const ch = model.data.changes!;
  const p = ch.parts, n = ch.nets, d = model.data;
  const known = (ref: string) => ref in d.parts;
  const touched = [...p.added, ...Object.keys(p.changed), ...p.moved.map(([r]) => r)].filter(known);
  const quiet = (s: string) => <span className="font-mono text-zinc-500 dark:text-zinc-400">{s || "(empty)"}</span>;
  const [cur, setCur] = useState(-1);
  const [spot, setSpot] = useState(-1);

  const steps = useMemo(() => {
    const out: Step[] = [];
    const add = (key: string, section: string, show: (spot: number) => void, spots = 0) => out.push({ key, section, show, spots });
    const part = (ref: string) => () => {
      onMark(null);
      if (known(ref)) onSelect(selectParts([ref], "ui"));
      else onShowPart?.(ref);
    };
    const net = (name: string) => () => {
      onMark(null);
      const b = d.board.nets.indexOf(name);
      if (b >= 0) onSelect(selectBoardNet(model, b, "ui"));
    };
    const mark = (m: Omit<Marker, "key" | "seq" | "pts">, boxes: Box[], at: number) => {
      onMark({ ...m, pts: [], boxes, focus: at >= 0 ? boxes[at] : undefined, key: "change", seq: Date.now() });
    };
    for (const r of p.added) add(`pa:${r}`, "added", part(r));
    for (const r of p.removed) if (onShowPart) add(`pr:${r}`, "removed", part(r));
    for (const r of Object.keys(p.changed)) add(`pc:${r}`, "changed", part(r));
    for (const [name] of n.rewired) add(`nw:${name}`, "rewired", net(name));
    for (const name of n.added) add(`na:${name}`, "nets added", net(name));
    for (const [, b] of n.renamed) add(`nr:${b}`, "renamed", net(b));
    for (const [r] of p.moved) add(`pm:${r}`, "moved", part(r));
    for (const [name] of ch.routing) add(`ro:${name}`, "routing", net(name));
    for (const [name, side, , , boxes] of ch.pours ?? []) {
      add(`po:${name}:${side}`, "pours", (at) => {
        net(name)();
        onShowDrawing?.(["board", side, "cu"]);
        if (boxes?.length) mark({ where: "board", side: side as Side }, boxes, at);
      }, boxes?.length ?? 0);
    }
    for (const [where, , , , boxes] of ch.drawings ?? []) {
      add(`dr:${where.join("/")}`, "drawings", (at) => {
        onShowDrawing?.(where);
        if (!boxes?.length) return onMark(null);
        if (where[0] === "sheet") {
          const sheet = where[1] === "*" ? page : d.schematic.sheets.findIndex((s) => s.path === where[1]);
          if (sheet >= 0) mark({ where: "sch", sheet }, boxes, at);
        } else mark({ where: "board", side: where[1] === "*" ? undefined : (where[1] as Side) }, boxes, at);
      }, boxes?.length ?? 0);
    }
    return out;
  }, [model, page]); // eslint-disable-line react-hooks/exhaustive-deps
  const index = useMemo(() => new Map(steps.map((s, i) => [s.key, i])), [steps]);

  const go = (i: number, at = -1) => {
    if (i < 0 || i >= steps.length) return;
    setCur(i);
    setSpot(at);
    steps[i].show(at);
  };
  const step = (by: 1 | -1) => go(cur < 0 ? (by > 0 ? 0 : steps.length - 1) : (cur + by + steps.length) % steps.length);
  const stepSpot = (by: 1 | -1) => {
    const s = steps[cur];
    if (!s || s.spots < 2) return;
    go(cur, spot < 0 ? (by > 0 ? 0 : s.spots - 1) : (spot + by + s.spots) % s.spots);
  };
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k !== "n" && k !== "p") return;
      e.preventDefault();
      stepRef.current(k === "n" ? 1 : -1);
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, []);
  useEffect(() => () => onMark(null), []); // eslint-disable-line react-hooks/exhaustive-deps

  const list = useRef<HTMLDivElement>(null);
  const active = cur >= 0 ? steps[cur]?.key : undefined;
  useEffect(() => {
    if (active) list.current?.querySelector(`[data-step="${CSS.escape(active)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  /** A change as a row: a click shows it; the one shown is marked, with its spots to step through. */
  const row = (key: string, children: ReactNode, className = "") => {
    const i = index.get(key);
    const on = i !== undefined && i === cur, s = i !== undefined ? steps[i] : undefined;
    return (
      <div key={key} data-step={key} role={i !== undefined ? "button" : undefined} tabIndex={i !== undefined ? 0 : undefined}
           onClick={i !== undefined ? () => go(i) : undefined}
           onKeyDown={i !== undefined ? (e) => e.key === "Enter" && go(i) : undefined}
           className={`rounded px-1 py-0.5 ${i !== undefined ? "cursor-pointer hover:bg-zinc-100 dark:hover:bg-zinc-800/70" : ""} ${on ? "bg-sky-50 ring-1 ring-sky-400/60 hover:bg-sky-50 dark:bg-sky-500/10 dark:hover:bg-sky-500/10" : ""} ${className}`}>
        {children}
        {on && s && s.spots > 1 && (
          <div className="mt-0.5 flex items-center gap-1 text-[11px] text-zinc-500" onClick={(e) => e.stopPropagation()}>
            <button className="rounded p-0.5 hover:bg-zinc-200 dark:hover:bg-zinc-700" title="The spot before" onClick={() => stepSpot(-1)}><ChevronLeft size={13} /></button>
            <button className="tabular-nums hover:text-zinc-900 dark:hover:text-zinc-100" title="Show all its spots" onClick={() => go(cur, -1)}>
              {spot < 0 ? `${s.spots} spots` : `spot ${spot + 1} of ${s.spots}`}
            </button>
            <button className="rounded p-0.5 hover:bg-zinc-200 dark:hover:bg-zinc-700" title="The next spot" onClick={() => stepSpot(1)}><ChevronRight size={13} /></button>
          </div>
        )}
      </div>
    );
  };
  const partChip = (ref: string) => <Chip key={ref} tone="amber" title={d.parts[ref]?.value}>{ref}</Chip>;
  const netChip = (name: string) => (
    <Chip key={name} tone="fuchsia" title={d.board.nets.includes(name) ? undefined : "Not on the board"}>
      <span className="max-w-56 truncate">{name}</span>
    </Chip>
  );
  const inside = (section: string) => !!active && steps[cur]?.section === section;

  return (
    <div className="flex h-full w-[min(26rem,45vw)] shrink-0 flex-col border-l border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 px-3 dark:border-zinc-800">
        <GitCompare size={16} className="shrink-0 text-sky-600 dark:text-sky-400" />
        <span className="min-w-0 truncate text-sm font-semibold">Changes{ch.since ? ` since ${ch.since}` : ""}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {steps.length > 0 && (
            <span className="flex items-center rounded-md border border-zinc-300 dark:border-zinc-700">
              <button className="rounded-l-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                      title="The change before (P)" onClick={() => step(-1)}><ChevronLeft size={15} /></button>
              <span className="min-w-12 px-1 text-center text-xs tabular-nums text-zinc-600 dark:text-zinc-300"
                    title="Each change shows where it is: N and P step through them">
                {cur < 0 ? steps.length : `${cur + 1} / ${steps.length}`}
              </span>
              <button className="rounded-r-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                      title="The next change (N)" onClick={() => step(1)}><ChevronRight size={15} /></button>
            </span>
          )}
          {touched.length > 0 && (
            <button
              onClick={() => {
                onMark(null);
                onSelect(selectParts(touched, "ui"));
              }}
              title="Select every part that was added, changed or moved"
              className="inline-flex h-8 shrink-0 items-center rounded-md border border-zinc-300 px-2.5 text-xs font-medium text-zinc-600 hover:text-zinc-900 dark:border-zinc-700 dark:text-zinc-300 dark:hover:text-zinc-100"
            >
              Select {touched.length} parts
            </button>
          )}
          <button className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100" onClick={onClose} title="Close">
            <X size={16} />
          </button>
        </span>
      </div>
      <div ref={list} className="min-h-0 flex-1 overflow-auto px-2 py-1.5 text-xs">
        <Section title="Parts added" count={p.added.length} active={inside("added")}>
          <Wrap>{p.added.map((r) => row(`pa:${r}`, partChip(r), "px-0 py-0"))}</Wrap>
        </Section>
        <Section title="Parts removed" count={p.removed.length} active={inside("removed")}>
          <Wrap>{p.removed.map((r) => row(`pr:${r}`, <span className="font-mono">{r}</span>))}</Wrap>
        </Section>
        <Section title="Parts changed" count={Object.keys(p.changed).length} active={inside("changed")}>
          {Object.entries(p.changed).map(([ref, diff]) => row(`pc:${ref}`, (
            <div className="flex items-start gap-2">
              {partChip(ref)}
              <div className="min-w-0 flex-1 pt-0.5">
                {diff.map(([field, a, b]) => (
                  <div key={field} className="break-words">
                    <span className="text-zinc-500">{field}</span> {quiet(a)} → <span className="font-mono">{b || "(empty)"}</span>
                  </div>
                ))}
              </div>
            </div>
          )))}
        </Section>
        <Section title="Connections" count={n.rewired.length} active={inside("rewired")}>
          {n.rewired.map(([name, joined, left, was]) => row(`nw:${name}`, (
            <div className="flex items-start gap-2">
              {netChip(name)}
              <div className="min-w-0 flex-1 pt-0.5 font-mono break-words">
                {was && <div className="font-sans text-zinc-500">was {was}</div>}
                {joined.length > 0 && <div className="text-emerald-700 dark:text-emerald-400">+ {joined.join(" ")}</div>}
                {left.length > 0 && <div className="text-red-700 dark:text-red-400">− {left.join(" ")}</div>}
              </div>
            </div>
          )))}
        </Section>
        <Section title="Nets added" count={n.added.length} active={inside("nets added")}>
          <Wrap>{n.added.map((x) => row(`na:${x}`, netChip(x), "px-0 py-0"))}</Wrap>
        </Section>
        <Section title="Nets removed" count={n.removed.length}>
          <Wrap>{n.removed.map((x) => <span key={x} className="font-mono">{x}</span>)}</Wrap>
        </Section>
        <Section title="Nets renamed" count={n.renamed.length} closed active={inside("renamed")}>
          {n.renamed.map(([a, b]) => row(`nr:${b}`, <div className="flex items-center gap-1.5">{quiet(a)} → {netChip(b)}</div>))}
        </Section>
        <Section title="Moved on the board" count={p.moved.length} active={inside("moved")}>
          {p.moved.map(([ref, what]) => row(`pm:${ref}`, <div className="flex items-center gap-2">{partChip(ref)} <span className="text-zinc-500">{what}</span></div>))}
        </Section>
        <Section title="Routed differently" count={ch.routing.length} active={inside("routing")}>
          {ch.routing.map(([name, a, b]) => row(`ro:${name}`, (
            <div className="flex items-center gap-2">
              {netChip(name)} <span className="font-mono text-zinc-500">{Math.abs(a - b) < 0.05 ? "same length, laid differently" : `${a.toFixed(1)} → ${b.toFixed(1)} mm`}</span>
            </div>
          )))}
        </Section>
        <Section title="Copper pours" count={ch.pours?.length ?? 0} active={inside("pours")}>
          {(ch.pours ?? []).map(([name, side, a, b]) => row(`po:${name}:${side}`, (
            <div className="flex items-center gap-2">
              {netChip(name)} <span className="text-zinc-500">{SIDE[side] ?? side}</span>
              <span className="font-mono text-zinc-500">{!a ? "new" : !b ? "gone" : Math.abs(a - b) < 0.5 ? "outline changed" : `${a.toFixed(0)} → ${b.toFixed(0)} mm²`}</span>
            </div>
          )))}
        </Section>
        <Section title="Drawings" count={ch.drawings?.length ?? 0} active={inside("drawings")}>
          {(ch.drawings ?? []).map(([where, gone, added, words]) => row(`dr:${where.join("/")}`, (
            <div className="flex w-full items-center gap-2 text-left">
              <span className="min-w-0 flex-1">
                <span className="block truncate">{drawingName(where)}</span>
                {words && <span className="block truncate text-zinc-500">{words}</span>}
              </span>
              <span className="shrink-0 font-mono text-zinc-500"><span className="text-red-600 dark:text-red-400">−{gone}</span> <span className="text-emerald-600 dark:text-emerald-400">+{added}</span></span>
            </div>
          )))}
        </Section>
        {!p.added.length && !p.removed.length && !Object.keys(p.changed).length && !n.rewired.length && !n.added.length
          && !n.removed.length && !n.renamed.length && !p.moved.length && !ch.routing.length && !ch.pours?.length && !ch.drawings?.length && (
          <p className="px-1 py-2 text-zinc-500">No changes in parts, connections, routing, copper pours or drawings.</p>
        )}
      </div>
    </div>
  );
}

function Wrap({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap gap-1 py-0.5">{children}</div>;
}

function Section({ title, count, closed, active, children }: { title: string; count: number; closed?: boolean; active?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(!closed && count <= 200);
  useEffect(() => {
    if (active) setOpen(true); // a step into it opens it
  }, [active]);
  if (!count) return null;
  return (
    <div className="mb-1">
      <button className="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800/70" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} className="text-zinc-400" /> : <ChevronRight size={13} className="text-zinc-400" />}
        <span className="flex-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{title}</span>
        <span className="font-mono text-[10px] text-zinc-400">{count}</span>
      </button>
      {open && <div className="pl-4">{children}</div>}
    </div>
  );
}
