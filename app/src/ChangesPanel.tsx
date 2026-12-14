import { ChevronDown, ChevronRight, GitCompare, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { selectBoardNet, selectParts, type Model, type Selection } from "./data";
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

/** What changed since an earlier version of the design (written by boardatlas --compare). */
export function ChangesPanel({ model, onSelect, onClose, onShowDrawing }: {
  model: Model;
  onSelect: (s: Selection) => void;
  onClose: () => void;
  onShowDrawing?: (where: string[]) => void; // show a changed drawing in the picture diff
}) {
  const ch = model.data.changes!;
  const p = ch.parts, n = ch.nets;
  const known = (ref: string) => ref in model.data.parts;
  const touched = [...p.added, ...Object.keys(p.changed), ...p.moved.map(([r]) => r)].filter(known);
  const part = (ref: string) => (
    <Chip key={ref} tone="amber" title={model.data.parts[ref]?.value} onClick={known(ref) ? () => onSelect(selectParts([ref], "ui")) : undefined}>{ref}</Chip>
  );
  const net = (name: string) => {
    const b = model.data.board.nets.indexOf(name);
    return (
      <Chip key={name} tone="fuchsia" title={b >= 0 ? "Select the net" : "Not on the board"} onClick={b >= 0 ? () => onSelect(selectBoardNet(model, b, "ui")) : undefined}>
        <span className="max-w-56 truncate">{name}</span>
      </Chip>
    );
  };
  const quiet = (s: string) => <span className="font-mono text-zinc-500 dark:text-zinc-400">{s || "(empty)"}</span>;

  return (
    <div className="flex h-full w-[min(26rem,45vw)] shrink-0 flex-col border-l border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 px-3 dark:border-zinc-800">
        <GitCompare size={16} className="shrink-0 text-sky-600 dark:text-sky-400" />
        <span className="min-w-0 truncate text-sm font-semibold">Changes{ch.since ? ` since ${ch.since}` : ""}</span>
        {touched.length > 0 && (
          <button
            onClick={() => onSelect(selectParts(touched, "ui"))}
            title="Select every part that was added, changed or moved"
            className="ml-auto inline-flex h-8 shrink-0 items-center rounded-md border border-zinc-300 px-2.5 text-xs font-medium text-zinc-600 hover:text-zinc-900 dark:border-zinc-700 dark:text-zinc-300 dark:hover:text-zinc-100"
          >
            Select {touched.length} parts
          </button>
        )}
        <button className={`${touched.length ? "" : "ml-auto "}rounded-md p-1.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100`} onClick={onClose} title="Close">
          <X size={16} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 py-1.5 text-xs">
        <Section title="Parts added" count={p.added.length}><Wrap>{p.added.map(part)}</Wrap></Section>
        <Section title="Parts removed" count={p.removed.length}><Wrap>{p.removed.map((r) => <span key={r} className="font-mono">{r}</span>)}</Wrap></Section>
        <Section title="Parts changed" count={Object.keys(p.changed).length}>
          {Object.entries(p.changed).map(([ref, diff]) => (
            <div key={ref} className="flex items-start gap-2 py-0.5">
              {part(ref)}
              <div className="min-w-0 flex-1 pt-0.5">
                {diff.map(([field, a, b]) => (
                  <div key={field} className="break-words">
                    <span className="text-zinc-500">{field}</span> {quiet(a)} → <span className="font-mono">{b || "(empty)"}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </Section>
        <Section title="Connections" count={n.rewired.length}>
          {n.rewired.map(([name, joined, left, was]) => (
            <div key={name} className="flex items-start gap-2 py-0.5">
              {net(name)}
              <div className="min-w-0 flex-1 pt-0.5 font-mono break-words">
                {was && <div className="font-sans text-zinc-500">was {was}</div>}
                {joined.length > 0 && <div className="text-emerald-700 dark:text-emerald-400">+ {joined.join(" ")}</div>}
                {left.length > 0 && <div className="text-red-700 dark:text-red-400">− {left.join(" ")}</div>}
              </div>
            </div>
          ))}
        </Section>
        <Section title="Nets added" count={n.added.length}><Wrap>{n.added.map(net)}</Wrap></Section>
        <Section title="Nets removed" count={n.removed.length}><Wrap>{n.removed.map((x) => <span key={x} className="font-mono">{x}</span>)}</Wrap></Section>
        <Section title="Nets renamed" count={n.renamed.length} closed>
          {n.renamed.map(([a, b]) => (
            <div key={b} className="flex items-center gap-1.5 py-0.5">{quiet(a)} → {net(b)}</div>
          ))}
        </Section>
        <Section title="Moved on the board" count={p.moved.length}>
          {p.moved.map(([ref, what]) => (
            <div key={ref} className="flex items-center gap-2 py-0.5">{part(ref)} <span className="text-zinc-500">{what}</span></div>
          ))}
        </Section>
        <Section title="Routed differently" count={ch.routing.length}>
          {ch.routing.map(([name, a, b]) => (
            <div key={name} className="flex items-center gap-2 py-0.5">
              {net(name)} <span className="font-mono text-zinc-500">{Math.abs(a - b) < 0.05 ? "same length, laid differently" : `${a.toFixed(1)} → ${b.toFixed(1)} mm`}</span>
            </div>
          ))}
        </Section>
        <Section title="Copper pours" count={ch.pours?.length ?? 0}>
          {(ch.pours ?? []).map(([name, side, a, b]) => (
            <div key={`${name}-${side}`} className="flex items-center gap-2 py-0.5">
              {net(name)} <span className="text-zinc-500">{SIDE[side] ?? side}</span>
              <span className="font-mono text-zinc-500">{!a ? "new" : !b ? "gone" : Math.abs(a - b) < 0.5 ? "outline changed" : `${a.toFixed(0)} → ${b.toFixed(0)} mm²`}</span>
            </div>
          ))}
        </Section>
        <Section title="Drawings" count={ch.drawings?.length ?? 0}>
          {(ch.drawings ?? []).map(([where, gone, added, words]) => (
            <button key={where.join("/")} onClick={onShowDrawing ? () => onShowDrawing(where) : undefined} disabled={!onShowDrawing}
                    title={onShowDrawing ? "Show it in the picture diff" : undefined}
                    className="flex w-full items-center gap-2 rounded py-0.5 text-left enabled:hover:bg-zinc-100 dark:enabled:hover:bg-zinc-800/70">
              <span className="min-w-0 flex-1">
                <span className="block truncate">{drawingName(where)}</span>
                {words && <span className="block truncate text-zinc-500">{words}</span>}
              </span>
              <span className="shrink-0 font-mono text-zinc-500"><span className="text-red-600 dark:text-red-400">−{gone}</span> <span className="text-emerald-600 dark:text-emerald-400">+{added}</span></span>
            </button>
          ))}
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

function Section({ title, count, closed, children }: { title: string; count: number; closed?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(!closed && count <= 200);
  if (!count) return null;
  return (
    <div className="mb-1">
      <button className="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800/70" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} className="text-zinc-400" /> : <ChevronRight size={13} className="text-zinc-400" />}
        <span className="flex-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{title}</span>
        <span className="font-mono text-[10px] text-zinc-400">{count}</span>
      </button>
      {open && <div className="pl-5">{children}</div>}
    </div>
  );
}
