import { ChevronDown, ChevronUp, Cpu, GripHorizontal, Search, Spline, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { mm, naturalCompare, netCopper, selectBoardNet, selectParts, type Model, type Selection } from "./data";
import { usePref } from "./prefs";
import { Chip, type ChipTone } from "./ui";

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

/** One chip per entry (e.g. "A1 GND"), the way pins were always listed. */
interface FlatItem {
  key: string;
  label: ReactNode;
  text: string; // what the filter matches
  tone: ChipTone;
  title?: string;
  onClick?: () => void;
}
/** Entries sharing a net (or a part) on one row: the net's chip, then its pads. */
interface Group {
  key: string;
  name: string;
  tone: ChipTone;
  title?: string;
  onClick?: () => void;
  pads: string[];
}

/**
 * A long list (a part's pins, a net's pads) in a short box that scrolls on its own, so the
 * card stays small. Grouped (one row per net or part) or flat, with a filter for long lists.
 */
function ListSection({ title, count, groupNoun, groups, flat }: {
  title: string;
  count: number;
  groupNoun: [string, string]; // what a group is: singular, plural ("net", "nets")
  groups: Group[];
  flat: FlatItem[];
}) {
  const [grouped, setGrouped] = usePref<boolean>("inspectorGrouped", true);
  const [q, setQ] = useState("");
  const canGroup = groups.length > 0 && groups.length < flat.length; // only when entries share groups
  const useGroups = canGroup && grouped;
  const query = q.trim().toLowerCase();
  const has = (s: string) => s.toLowerCase().includes(query);

  let body: ReactNode, shown: number;
  if (useGroups) {
    const rows = query
      ? groups.map((g) => (has(g.name) ? g : { ...g, pads: g.pads.filter(has) })).filter((g) => g.pads.length)
      : groups;
    shown = rows.length;
    body = rows.map((g) => (
      <div key={g.key} className="flex items-start gap-1.5">
        <Chip tone={g.tone} title={g.title} onClick={g.onClick} className="max-w-[62%] shrink-0">
          <span className="truncate">{g.name}</span>
        </Chip>
        <span className="min-w-0 flex-1 pt-[3px] font-mono text-[11px] leading-4 break-words text-zinc-500 dark:text-zinc-400" title={g.pads.join(" ")}>
          {g.pads.join(" ")}
        </span>
      </div>
    ));
  } else {
    const items = query ? flat.filter((f) => has(f.text)) : flat;
    shown = items.length;
    body = (
      <div className="flex flex-wrap gap-1">
        {items.map((f) => (
          <Chip key={f.key} tone={f.tone} title={f.title} onClick={f.onClick}>{f.label}</Chip>
        ))}
      </div>
    );
  }

  return (
    <div className="mt-2.5 flex min-h-0 flex-col">
      <div className="mb-1 flex h-6 shrink-0 items-center gap-1.5">
        <span className="text-[10px] font-semibold tracking-wider whitespace-nowrap text-zinc-500 uppercase">
          {title} {count}
          {canGroup && <span className="font-normal normal-case tracking-normal"> · {groups.length} {groups.length === 1 ? groupNoun[0] : groupNoun[1]}</span>}
        </span>
        <span className="flex-1" />
        {flat.length > 12 && (
          <label className="flex h-6 w-28 min-w-0 items-center gap-1 rounded-md border border-zinc-300 bg-white px-1.5 focus-within:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950">
            <Search size={11} className="shrink-0 text-zinc-400" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setQ("")}
              placeholder="Filter"
              spellCheck={false}
              className="w-full min-w-0 bg-transparent text-[11px] outline-none placeholder:text-zinc-400"
            />
          </label>
        )}
        {canGroup && (
          <div className="inline-flex h-6 shrink-0 items-center rounded-md border border-zinc-200 bg-zinc-100 p-0.5 dark:border-zinc-800 dark:bg-zinc-950">
            {([[true, `By ${groupNoun[0]}`], [false, "All"]] as const).map(([v, label]) => (
              <button
                key={label}
                onClick={() => setGrouped(v)}
                title={v ? `One row per ${groupNoun[0]}` : `Every ${title.toLowerCase().replace(/s$/, "")} on its own`}
                className={`h-full rounded px-1.5 text-[10px] font-medium transition-colors ${
                  grouped === v
                    ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-white"
                    : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="max-h-40 min-h-12 overflow-y-auto overscroll-contain rounded-md border border-zinc-200 bg-zinc-50/70 p-1.5 dark:border-zinc-800 dark:bg-zinc-950/40">
        <div className={useGroups ? "flex flex-col gap-1" : ""}>{body}</div>
        {shown === 0 && <div className="px-1 text-[11px] text-zinc-500">Nothing matches “{q}”.</div>}
      </div>
    </div>
  );
}

export function Inspector({ model, selection, onSelect, onGotoSheet, onClose }: Props) {
  const [collapsed, setCollapsed] = usePref<boolean>("inspectorCollapsed", false);
  const d = model.data;
  const pages = (sheets: Iterable<number>) =>
    [...new Set(sheets)].sort((a, b) => model.pageOrder.indexOf(a) - model.pageOrder.indexOf(b)).map((s) => (
      <Chip key={s} title={model.pageName[s]} onClick={() => onGotoSheet(s)}>
        p.{d.schematic.sheets[s].page}
      </Chip>
    ));
  const pagesRow = (sheets: Iterable<number>) => (
    <>
      <dt className="pt-0.5 text-zinc-500">Pages</dt>
      <dd className="min-w-0"><Limited items={pages(sheets)} limit={12} /></dd>
    </>
  );

  let icon: ReactNode, title: ReactNode, badge: ReactNode = null, sub: ReactNode, body: ReactNode;
  if (selection.refs.length === 1) {
    const ref = selection.refs[0];
    const p = d.parts[ref] ?? { value: "", footprint: "" };
    const fp = model.fpByRef.get(ref);
    icon = <Cpu size={14} />;
    title = ref;
    sub = p.value;
    const tag = "rounded bg-zinc-200 px-1.5 text-[10px] font-semibold text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300";
    badge = (
      <>
        {fp && <span className={tag}>{fp.side === "F" ? "FRONT" : "BACK"}</span>}
        {p.dnp === "yes" && <span className={tag} title="Do not populate">DNP</span>}
        {fp?.loose && <span className={tag} title="On the board only as loose pads, not as a part: put back together here by their numbers and nets">LOOSE PADS</span>}
      </>
    );
    let list: ReactNode = null;
    if (fp?.pads.length) {
      const pads = [...fp.pads].sort((a, b) => naturalCompare(a[1], b[1]));
      const byNet = new Map<number, string[]>();
      for (const pad of pads) {
        const list = byNet.get(pad[0]) ?? [];
        list.push(pad[1]);
        byNet.set(pad[0], list);
      }
      const groups: Group[] = [...byNet]
        .sort(([a], [b]) => (a < 0 ? 1 : b < 0 ? -1 : naturalCompare(d.board.nets[a], d.board.nets[b])))
        .map(([n, names]): Group => n >= 0
          ? { key: `n${n}`, name: d.board.nets[n], tone: "fuchsia", title: `${d.board.nets[n]}: select the net`, onClick: () => onSelect(selectBoardNet(model, n, "ui")), pads: names }
          : { key: "nc", name: "not connected", tone: "zinc", pads: names });
      const flat: FlatItem[] = pads.map((pad, i): FlatItem => ({
        key: String(i),
        text: pad[0] >= 0 ? `${pad[1]} ${d.board.nets[pad[0]]}` : pad[1],
        tone: pad[0] >= 0 ? "fuchsia" : "zinc",
        title: pad[0] >= 0 ? d.board.nets[pad[0]] : "not connected",
        onClick: pad[0] >= 0 ? () => onSelect(selectBoardNet(model, pad[0], "ui")) : undefined,
        label: (
          <>
            {pad[1]}
            {pad[0] >= 0 && <span className="ml-1 opacity-70">{d.board.nets[pad[0]]}</span>}
          </>
        ),
      }));
      list = <ListSection key={selection.seq} title="Pins" count={pads.length} groupNoun={["net", "nets"]} groups={groups} flat={flat} />;
    }
    body = (
      <>
        <dl className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
          <dt className="text-zinc-500">Footprint</dt>
          <dd className="truncate font-mono" title={p.footprint}>{p.footprint || "–"}</dd>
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
          {pagesRow((model.refLoc.get(ref) ?? []).map((l) => l.sheet))}
        </dl>
        {list}
      </>
    );
  } else if (selection.refs.length > 1) {
    icon = <Cpu size={14} />;
    title = `${selection.refs.length} parts`;
    sub = d.parts[selection.refs[0]]?.value;
    const refs = [...selection.refs].sort(naturalCompare);
    body = (
      <ListSection key={selection.seq} title="Parts" count={refs.length} groupNoun={["part", "parts"]} groups={[]}
                   flat={refs.map((r): FlatItem => ({ key: r, label: r, text: `${r} ${d.parts[r]?.value ?? ""}`, tone: "amber", title: d.parts[r]?.value, onClick: () => onSelect(selectParts([r], "ui")) }))} />
    );
  } else if (selection.boardNets.length > 1) {
    // a bus: several nets, named after what their names share
    const nets = [...selection.boardNets].sort((a, c) => naturalCompare(d.board.nets[a], d.board.nets[c]));
    const leaf = (b: number) => d.board.nets[b].slice(d.board.nets[b].lastIndexOf("/") + 1);
    const shared = nets.map(leaf).reduce((a, l) => {
      let i = 0;
      while (i < a.length && a[i] === l[i]) i++;
      return a.slice(0, i);
    });
    icon = <Spline size={14} />;
    title = shared ? `${shared}…` : "Bus";
    sub = shared ? `bus · ${nets.length} nets` : `${nets.length} nets`;
    const lengths = new Map(nets.map((b) => [b, netCopper(model, b)?.total ?? 0]));
    const routed = [...lengths.values()].filter((v) => v > 0);
    body = (
      <>
        <dl className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
          {pagesRow(selection.schNets.flatMap((n) => [...(model.netSheets.get(n) ?? [])]))}
          {routed.length > 0 && (
            <>
              <dt className="text-zinc-500">Length</dt>
              <dd title="Routed track length of each net (vias not counted)">
                {mm(Math.min(...routed))} – {mm(Math.max(...routed))}
                <span className="text-zinc-500"> · spread {mm(Math.max(...routed) - Math.min(...routed))}</span>
                {routed.length < nets.length && <span className="text-zinc-500"> · {nets.length - routed.length} not routed</span>}
              </dd>
            </>
          )}
        </dl>
        <ListSection key={selection.seq} title="Nets" count={nets.length} groupNoun={["net", "nets"]} groups={[]}
                     flat={nets.map((b): FlatItem => ({
                       key: String(b), text: d.board.nets[b], tone: "fuchsia",
                       label: <>{leaf(b)}{lengths.get(b) ? <span className="ml-1 opacity-70">{lengths.get(b)!.toFixed(1)}</span> : null}</>,
                       title: `${d.board.nets[b]} · ${model.netPins.get(b)?.length ?? 0} pads`, onClick: () => onSelect(selectBoardNet(model, b, "ui")),
                     }))} />
      </>
    );
  } else {
    const b = selection.boardNets[0];
    const schNames = selection.schNets.map((n) => d.schematic.nets[n]);
    icon = <Spline size={14} />;
    title = b !== undefined ? d.board.nets[b] : schNames[0];
    sub = schNames.length ? schNames.join(", ") : "no schematic net";
    const pins = b !== undefined ? model.netPins.get(b) ?? [] : [];
    const byRef = new Map<string, string[]>();
    for (const pin of pins) {
      const dot = pin.indexOf(".");
      const ref = pin.slice(0, dot);
      const list = byRef.get(ref) ?? [];
      list.push(pin.slice(dot + 1));
      byRef.set(ref, list);
    }
    const groups: Group[] = [...byRef].map(([ref, names]): Group => ({
      key: ref, name: ref, tone: "amber", title: d.parts[ref]?.value, onClick: () => onSelect(selectParts([ref], "ui")), pads: names,
    }));
    const flat: FlatItem[] = pins.map((pin): FlatItem => ({
      key: pin, label: pin, text: pin, tone: "amber", onClick: () => onSelect(selectParts([pin.split(".")[0]], "ui")),
    }));
    const cu = b !== undefined ? netCopper(model, b) : null;
    body = (
      <>
        <dl className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
          {pagesRow(selection.schNets.flatMap((n) => [...(model.netSheets.get(n) ?? [])]))}
          {cu && (
            <>
              <dt className="text-zinc-500">Length</dt>
              <dd title="Routed track length (vias not counted)">
                {mm(cu.total)}
                <span className="text-zinc-500"> · {cu.vias} {cu.vias === 1 ? "via" : "vias"}</span>
              </dd>
              <dt className="text-zinc-500">Layers</dt>
              <dd className="flex flex-wrap gap-x-2 font-mono text-[11px]">
                {cu.layers.filter(([, v]) => v > 0).map(([l, v]) => (
                  <span key={l} className="whitespace-nowrap">{l.replace(".Cu", "")} <span className="text-zinc-500">{v < 1 ? v.toFixed(2) : v.toFixed(1)}</span></span>
                ))}
              </dd>
            </>
          )}
        </dl>
        {pins.length > 0 && <ListSection key={selection.seq} title="Pads" count={pins.length} groupNoun={["part", "parts"]} groups={groups} flat={flat} />}
      </>
    );
  }

  return (
    <div className="flex max-h-full w-[22rem] max-w-full flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white/95 shadow-2xl backdrop-blur dark:border-zinc-700/80 dark:bg-zinc-900/95">
      <div
        data-drag-handle
        title="Drag to move · double-click to fold or unfold"
        onDoubleClick={(e) => !(e.target as Element).closest("button") && setCollapsed(!collapsed)}
        className={`flex shrink-0 cursor-move items-center gap-2 px-3 py-2 select-none ${collapsed ? "" : "border-b border-zinc-200 dark:border-zinc-800"}`}
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-sky-500/15 text-sky-600 dark:text-sky-400">{icon}</span>
        <div className="min-w-0 flex-1 leading-tight">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-mono text-sm font-semibold text-zinc-900 dark:text-zinc-50">{title}</span>
            {badge}
          </div>
          <div className="truncate text-[11px] text-zinc-500 dark:text-zinc-400" title={typeof sub === "string" ? sub : undefined}>{sub}</div>
        </div>
        <GripHorizontal size={14} className="shrink-0 text-zinc-400" />
        <button
          className="rounded-md p-1 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          onClick={() => setCollapsed(!collapsed)}
          title={collapsed ? "Show details" : "Fold to the name only"}
        >
          {collapsed ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
        </button>
        <button className="rounded-md p-1 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100" onClick={onClose} title="Clear selection (Esc)">
          <X size={15} />
        </button>
      </div>
      {!collapsed && (
        <div className="flex min-h-0 flex-1 flex-col overflow-auto px-3 pt-2 pb-2.5 text-zinc-800 dark:text-zinc-200">{body}</div>
      )}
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
