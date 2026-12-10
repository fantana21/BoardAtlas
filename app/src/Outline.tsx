// PDF-style outline beside the schematic: pages (sheet hierarchy), parts and net labels.
import { ChevronDown, ChevronRight, ListFilter, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { busNets, selectSchNets } from "./bus";
import { naturalCompare, selectParts, selectSchNet, sheetTip, type LabelKind, type Model, type Selection } from "./data";
import { usePref } from "./prefs";

type Tab = "pages" | "parts" | "labels";

const KIND: Record<LabelKind, { label: string; cls: string; title: string }> = {
  L: { label: "L", cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300", title: "Local label" },
  G: { label: "G", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300", title: "Global label" },
  H: { label: "H", cls: "bg-violet-500/15 text-violet-700 dark:text-violet-300", title: "Hierarchical label" },
  P: { label: "P", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300", title: "Power symbol" },
};

interface Props {
  model: Model;
  cur: number;
  hitSheets: Set<number>;
  selection: Selection | null;
  onSheet: (sheet: number) => void;
  onSelect: (s: Selection) => void;
  onLabel: (sheet: number, x: number, y: number, net: number) => void; // go to one occurrence
}

export function Outline({ model, cur, hitSheets, selection, onSheet, onSelect, onLabel }: Props) {
  const [tab, setTab] = usePref<Tab>("outlineTab", "pages");
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const f = filter.trim().toLowerCase();
  const sheets = model.data.schematic.sheets;
  const selRefs = useMemo(() => new Set(selection?.refs ?? []), [selection]);
  const selNets = useMemo(() => new Set(selection?.schNets ?? []), [selection]);

  // "Related": narrow the lists to what belongs to the selection: its pages, the selected parts
  // or every part on the selected net, and the labels of the selected net or the part's nets
  const [relatedOnly, setRelatedOnly] = usePref<boolean>("outlineRelated", false);
  const related = useMemo(() => {
    if (!selection || (!selection.refs.length && !selection.schNets.length && !selection.boardNets.length)) return null;
    const refs = new Set(selection.refs);
    for (const b of selection.boardNets) for (const pin of model.netPins.get(b) ?? []) refs.add(pin.slice(0, pin.lastIndexOf(".")));
    const nets = new Set(selection.schNets);
    for (const r of selection.refs)
      for (const pad of model.fpByRef.get(r)?.pads ?? [])
        if (pad[0] >= 0) for (const n of model.data.netMap.boardToSch[pad[0]] ?? []) nets.add(n);
    return { refs, nets };
  }, [selection, model]);
  const narrow = relatedOnly ? related : null;

  const parts = useMemo(() => {
    const refs = [...model.refLoc.keys()].sort(naturalCompare);
    return refs.map((ref) => {
      const p = model.data.parts[ref];
      const page = sheets[model.refLoc.get(ref)![0].sheet].page;
      return { ref, value: p?.value ?? "", page, hay: `${ref} ${p?.value ?? ""}`.toLowerCase() };
    });
  }, [model, sheets]);

  const pageList = narrow ? model.tree.filter(({ sheet }) => hitSheets.has(sheet)) : model.tree;
  const partList = narrow ? parts.filter((p) => narrow.refs.has(p.ref)) : parts;
  const labelList = narrow ? model.labelGroups.filter((g) => g.net >= 0 && narrow.nets.has(g.net)) : model.labelGroups;
  const tabs: { id: Tab; label: string; count: number }[] = [
    { id: "pages", label: "Pages", count: pageList.length },
    { id: "parts", label: "Parts", count: partList.length },
    { id: "labels", label: "Labels", count: labelList.length },
  ];

  const row = "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs";
  const idle = "text-zinc-700 hover:bg-zinc-200/70 dark:text-zinc-300 dark:hover:bg-zinc-800";
  const on = "bg-sky-500/15 text-sky-800 dark:text-sky-200";

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900/60">
      <div className="flex shrink-0 gap-0.5 border-b border-zinc-200 p-1.5 dark:border-zinc-800">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`flex-1 rounded-md px-1.5 py-1 text-[11px] font-medium ${tab === t.id ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-white" : "text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"}`}
          >
            {t.label} <span className="opacity-60">{t.count}</span>
          </button>
        ))}
      </div>
      <div className="flex shrink-0 gap-1 p-1.5">
        <div className="relative min-w-0 flex-1">
          <Search size={13} className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-zinc-400" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={`Filter ${tab}…`}
            spellCheck={false}
            className="h-7 w-full rounded-md border border-zinc-300 bg-white pr-2 pl-7 text-xs outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950"
          />
        </div>
        <button
          onClick={() => setRelatedOnly(!relatedOnly)}
          title={relatedOnly
            ? "Showing only the pages, parts and labels of the selected part or net. Click to show everything."
            : "Show only the pages, parts and labels of the selected part or net"}
          className={`flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium ${relatedOnly ? "border-sky-500/50 bg-sky-500/15 text-sky-700 dark:text-sky-300" : "border-zinc-300 text-zinc-500 hover:text-zinc-900 dark:border-zinc-700 dark:hover:text-zinc-100"}`}
        >
          <ListFilter size={13} /> Related
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2">
        {relatedOnly && !related && (
          <p className="px-2 py-1.5 text-[11px] text-zinc-500">Select a part or net to see only what belongs to it.</p>
        )}
        {tab === "pages" &&
          pageList
            .filter(({ sheet }) => !f || `${sheets[sheet].page} ${model.pageName[sheet]} ${sheets[sheet].path}`.toLowerCase().includes(f))
            .map(({ sheet, depth }) => (
              <button key={sheet} onClick={() => onSheet(sheet)} className={`${row} ${sheet === cur ? on : idle}`}
                      style={{ paddingLeft: 8 + (f || narrow ? 0 : depth) * 12 }} title={sheetTip(model, sheet)}>
                <span className="w-7 shrink-0 font-mono text-[10px] text-zinc-400">p.{sheets[sheet].page}</span>
                <span className="min-w-0 flex-1 truncate">{model.pageName[sheet]}</span>
                {hitSheets.has(sheet) && <span className="size-1.5 shrink-0 rounded-full bg-amber-400" title="Contains the selection" />}
              </button>
            ))}

        {tab === "parts" &&
          partList
            .filter((p) => !f || p.hay.includes(f))
            .map((p) => (
              <button key={p.ref} onClick={() => onSelect(selectParts([p.ref], "ui"))} className={`${row} ${selRefs.has(p.ref) ? on : idle}`}>
                <span className="w-14 shrink-0 truncate font-mono font-medium">{p.ref}</span>
                <span className="min-w-0 flex-1 truncate text-zinc-500 dark:text-zinc-400">{p.value}</span>
                <span className="shrink-0 font-mono text-[10px] text-zinc-400">p.{p.page}</span>
              </button>
            ))}

        {tab === "labels" &&
          labelList
            .filter((g) => !f || g.text.toLowerCase().includes(f))
            .map((g) => {
              const expanded = open.has(g.text);
              const active = g.net >= 0 && selNets.has(g.net);
              return (
                <div key={g.text}>
                  <div className={`${row} ${active ? on : idle} pr-1`}>
                    <button
                      className="-ml-1 rounded p-0.5 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                      title={expanded ? "Hide occurrences" : "Show occurrences"}
                      onClick={() => setOpen((s) => {
                        const n = new Set(s);
                        if (n.has(g.text)) n.delete(g.text);
                        else n.add(g.text);
                        return n;
                      })}
                    >
                      {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </button>
                    <button
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      title={g.net >= 0 ? `Highlight net ${model.data.schematic.nets[g.net]}` : "A bus label: show it and highlight the nets it stands for"}
                      onClick={() => {
                        if (g.net >= 0) return onSelect(selectSchNet(model, g.net, "ui"));
                        const o = g.occ[0], nets = busNets(model, o.sheet, g.text);
                        onLabel(o.sheet, o.x, o.y, -1);
                        if (nets.length) onSelect(selectSchNets(model, nets, "sch"));
                      }}
                    >
                      <span className="flex shrink-0 gap-0.5">
                        {[...g.kinds].map((k) => (
                          <span key={k} title={KIND[k].title} className={`rounded px-1 font-mono text-[9px] font-semibold ${KIND[k].cls}`}>{KIND[k].label}</span>
                        ))}
                      </span>
                      <span className={`min-w-0 flex-1 truncate font-mono ${g.net < 0 ? "opacity-60" : ""}`}>{g.text}</span>
                    </button>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-400">{g.occ.length}</span>
                  </div>
                  {expanded &&
                    g.occ.map((o, i) => (
                      <button key={i} onClick={() => onLabel(o.sheet, o.x, o.y, g.net)}
                              className={`${row} ${idle} pl-8 text-[11px]`} title={sheetTip(model, o.sheet)}>
                        <span className="w-7 shrink-0 font-mono text-[10px] text-zinc-400">p.{sheets[o.sheet].page}</span>
                        <span className="min-w-0 flex-1 truncate text-zinc-500 dark:text-zinc-400">{model.pageName[o.sheet]}</span>
                      </button>
                    ))}
                </div>
              );
            })}
      </div>
    </aside>
  );
}
