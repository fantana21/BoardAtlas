import { Cpu, GripHorizontal, Spline, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { naturalCompare, selectBoardNet, selectParts, type Model, type Selection } from "./data";
import { Chip } from "./ui";

interface Props {
  model: Model;
  selection: Selection;
  onSelect: (s: Selection) => void;
  onGotoSheet: (sheet: number) => void;
  onClose: () => void;
}

const FIELDS: [string, string][] = [
  ["Description", "Description"],
  ["PARTNUMBER", "Part number"],
  ["MANUFACTURER 1", "Manufacturer"],
  ["MANUFACTURER PART NUMBER 1", "MPN"],
  ["MANUFACTURER 2", "Manufacturer 2"],
  ["MANUFACTURER PART NUMBER 2", "MPN 2"],
  ["Manufacturer", "Manufacturer"],
  ["MPN", "MPN"],
];

function Limited({ items, limit = 48 }: { items: ReactNode[]; limit?: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, limit);
  return (
    <div className="flex flex-wrap gap-1">
      {shown}
      {items.length > limit && !all && (
        <button className="px-1 text-[11px] text-sky-600 hover:underline dark:text-sky-400" onClick={() => setAll(true)}>
          +{items.length - limit} more
        </button>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-3">
      <div className="mb-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{title}</div>
      {children}
    </div>
  );
}

export function Inspector({ model, selection, onSelect, onGotoSheet, onClose }: Props) {
  const d = model.data;
  const pages = (sheets: Iterable<number>) =>
    [...new Set(sheets)].sort((a, b) => model.pageOrder.indexOf(a) - model.pageOrder.indexOf(b)).map((s) => (
      <Chip key={s} title={d.schematic.sheets[s].path} onClick={() => onGotoSheet(s)}>
        p.{d.schematic.sheets[s].page}
      </Chip>
    ));

  let icon: ReactNode, title: ReactNode, sub: ReactNode, body: ReactNode;
  if (selection.refs.length === 1) {
    const ref = selection.refs[0];
    const p = d.parts[ref] ?? { value: "", footprint: "" };
    const fp = model.fpByRef.get(ref);
    icon = <Cpu size={16} />;
    title = ref;
    sub = (
      <>
        {p.value}
        {fp && <span className="ml-2 rounded bg-zinc-200 px-1.5 text-[10px] font-semibold dark:bg-zinc-700">{fp.side === "F" ? "FRONT" : "BACK"}</span>}
      </>
    );
    body = (
      <>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
          <dt className="text-zinc-500">Footprint</dt>
          <dd className="truncate font-mono">{p.footprint || "–"}</dd>
          {FIELDS.filter(([k]) => p[k]).map(([k, label]) => (
            <FieldRow key={k} label={label} value={p[k]!} />
          ))}
          {p.Datasheet && /^https?:/.test(p.Datasheet) && (
            <>
              <dt className="text-zinc-500">Datasheet</dt>
              <dd className="truncate">
                <a className="text-sky-600 hover:underline dark:text-sky-400" href={p.Datasheet} target="_blank" rel="noreferrer">open</a>
              </dd>
            </>
          )}
        </dl>
        <Section title="Schematic pages">
          <Limited items={pages((model.refLoc.get(ref) ?? []).map((l) => l.sheet))} />
        </Section>
        {fp && (
          <Section title={`Pins (${fp.pads.length})`}>
            <Limited
              items={[...fp.pads]
                .sort((a, b) => naturalCompare(a[1], b[1]))
                .map((pad, i) => (
                  <Chip key={i} tone={pad[0] >= 0 ? "fuchsia" : "zinc"} title={pad[0] >= 0 ? d.board.nets[pad[0]] : "not connected"}
                        onClick={() => pad[0] >= 0 && onSelect(selectBoardNet(model, pad[0], "ui"))}>
                    {pad[1]}
                    {pad[0] >= 0 && <span className="ml-1 opacity-70">{d.board.nets[pad[0]]}</span>}
                  </Chip>
                ))}
            />
          </Section>
        )}
      </>
    );
  } else if (selection.refs.length > 1) {
    icon = <Cpu size={16} />;
    title = `${selection.refs.length} parts`;
    sub = d.parts[selection.refs[0]]?.value;
    body = (
      <Section title="Parts">
        <Limited items={[...selection.refs].sort(naturalCompare).map((r) => (
          <Chip key={r} tone="amber" onClick={() => onSelect(selectParts([r], "ui"))}>{r}</Chip>
        ))} />
      </Section>
    );
  } else {
    const b = selection.boardNets[0];
    const schNames = selection.schNets.map((n) => d.schematic.nets[n]);
    icon = <Spline size={16} />;
    title = b !== undefined ? d.board.nets[b] : schNames[0];
    sub = schNames.length ? schNames.join(", ") : "no schematic net";
    const pins = b !== undefined ? model.netPins.get(b) ?? [] : [];
    body = (
      <>
        <Section title="Schematic pages">
          <Limited items={pages(selection.schNets.flatMap((n) => [...(model.netSheets.get(n) ?? [])]))} />
        </Section>
        <Section title={`Pads (${pins.length})`}>
          <Limited items={pins.map((pin) => (
            <Chip key={pin} tone="amber" onClick={() => onSelect(selectParts([pin.split(".")[0]], "ui"))}>{pin}</Chip>
          ))} />
        </Section>
      </>
    );
  }

  return (
    <div className="flex max-h-full w-[24rem] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white/95 shadow-2xl backdrop-blur dark:border-zinc-700/80 dark:bg-zinc-900/95">
      <div data-drag-handle title="Drag to move" className="flex shrink-0 cursor-move items-start gap-2.5 border-b border-zinc-200 px-3.5 py-2.5 select-none dark:border-zinc-800">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-sky-500/15 text-sky-600 dark:text-sky-400">{icon}</span>
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-sm font-semibold text-zinc-900 dark:text-zinc-50">{title}</div>
          <div className="truncate text-xs text-zinc-500 dark:text-zinc-400">{sub}</div>
        </div>
        <GripHorizontal size={15} className="mt-1.5 shrink-0 text-zinc-400" />
        <button className="rounded-md p-1 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100" onClick={onClose} title="Clear selection (Esc)">
          <X size={15} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3.5 pt-1 pb-3 text-zinc-800 dark:text-zinc-200">{body}</div>
    </div>
  );
}

function FieldRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-zinc-500">{label}</dt>
      <dd className="truncate" title={value}>{value}</dd>
    </>
  );
}
