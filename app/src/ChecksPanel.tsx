import { ChevronDown, ChevronRight, ShieldAlert, X } from "lucide-react";
import { useMemo, useState } from "react";
import { naturalCompare, type Marker, type Model } from "./data";
import { usePref } from "./prefs";
import { Segmented } from "./ui";

type Kind = "drc" | "erc";
interface Finding {
  severity: string;
  type: string;
  text: string;
  sheet?: number;
  items: [number, number, string][];
  hay: string;
}

// "unconnected_wire_endpoint" → "Unconnected wire endpoint"
const human = (type: string) => (type.charAt(0).toUpperCase() + type.slice(1)).replace(/_/g, " ");

/** The design checks KiCad found (DRC on the board, ERC in the schematic), by kind of check. */
export function ChecksPanel({ model, marker, onPick, onClose }: {
  model: Model;
  marker: Marker | null;
  onPick: (m: Marker) => void;
  onClose: () => void;
}) {
  const checks = model.data.checks!;
  const [kind, setKind] = usePref<Kind>("checksKind", "drc");
  const [warnings, setWarnings] = usePref<boolean>("checksWarnings", true);
  const [filter, setFilter] = useState("");
  // groups opened or folded by hand; at first a few findings show, many fold (as in the list of changes)
  const [flipped, setFlipped] = useState<Set<string>>(new Set());

  const lists = useMemo(() => {
    const drc: Finding[] = checks.drc.map(([severity, type, text, items]) => ({
      severity, type, text, items, hay: `${type} ${text} ${items.map((i) => i[2]).join(" ")}`.toLowerCase(),
    }));
    const erc: Finding[] = checks.erc.map(([severity, type, text, sheet, items]) => ({
      severity, type, text, sheet, items,
      hay: `${type} ${text} ${model.pageName[sheet]} ${items.map((i) => i[2]).join(" ")}`.toLowerCase(),
    }));
    return { drc, erc };
  }, [checks, model]);

  const q = filter.trim().toLowerCase();
  const shown = lists[kind].filter((f) => (warnings || f.severity === "error") && (!q || f.hay.includes(q)));
  const groups = useMemo(() => {
    const m = new Map<string, Finding[]>();
    for (const f of shown) m.set(f.type, [...(m.get(f.type) ?? []), f]);
    const worst = (l: Finding[]) => (l.some((f) => f.severity === "error") ? 0 : 1);
    return [...m].sort(([a, la], [b, lb]) => worst(la) - worst(lb) || (checks.counts[kind][b] ?? 0) - (checks.counts[kind][a] ?? 0) || naturalCompare(a, b));
  }, [shown, kind, checks]);
  const total = (k: Kind) => Object.values(checks.counts[k]).reduce((s, n) => s + n, 0);
  const errors = (k: Kind) => lists[k].filter((f) => f.severity === "error").length;

  const pick = (f: Finding, i: number) =>
    onPick({ where: kind === "drc" ? "board" : "sch", sheet: f.sheet, pts: f.items.map(([x, y]) => [x, y]), key: `${kind}${i}`, seq: Date.now() });

  return (
    <div className="flex h-full w-[min(26rem,45vw)] shrink-0 flex-col border-l border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 px-3 dark:border-zinc-800">
        <ShieldAlert size={16} className="shrink-0 text-sky-600 dark:text-sky-400" />
        <span className="text-sm font-semibold">Checks</span>
        <Segmented<Kind>
          value={kind}
          onChange={setKind}
          options={(["drc", "erc"] as const).map((k) => ({
            value: k,
            // errors first, as the count in the top bar; then all findings, warnings included
            title: `${k === "drc" ? "Design rule check of the board" : "Electrical rule check of the schematic"}: ${errors(k)} error${errors(k) === 1 ? "" : "s"}, ${total(k)} findings in all`,
            label: (
              <>
                {k === "drc" ? "Board" : "Schematic"}
                <span className={`tabular-nums ${errors(k) ? "text-red-600 dark:text-red-400" : "font-normal text-zinc-500 dark:text-zinc-400"}`}>{errors(k)}</span>
                <span className="font-normal tabular-nums text-zinc-400 dark:text-zinc-500">/ {total(k)}</span>
              </>
            ),
          }))}
        />
        <label className="ml-auto flex items-center gap-1.5 text-xs text-zinc-500" title="Also list warnings, not only errors">
          <input type="checkbox" className="accent-sky-600" checked={warnings} onChange={(e) => setWarnings(e.target.checked)} /> Warnings
        </label>
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter…"
          className="h-8 w-24 min-w-0 rounded-md border border-zinc-300 bg-zinc-50 px-2.5 text-sm outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950"
        />
        <button className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100" onClick={onClose} title="Close">
          <X size={16} />
        </button>
      </div>
      <div className="shrink-0 border-b border-zinc-200 px-3 py-1.5 text-[11px] text-zinc-500 dark:border-zinc-800">
        {errors(kind)} errors and {lists[kind].length - errors(kind)} warnings as KiCad found them when this page was made
        {lists[kind].length < total(kind) && (kind === "drc" ? " (up to 300 of each kind are listed)" : " (up to 50 of each kind per page are listed)")}.
        Click one to see where it is.
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1.5 py-1">
        {groups.length === 0 && <p className="px-3 py-2 text-xs text-zinc-500">{lists[kind].length ? "Nothing matches." : "No findings."}</p>}
        {groups.map(([type, list]) => {
          const expanded = (list.length <= 10 || (q !== "" && list.length <= 20)) !== flipped.has(type);
          const count = checks.counts[kind][type] ?? list.length;
          const err = list.some((f) => f.severity === "error");
          return (
            <div key={type}>
              <button
                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800/70"
                onClick={() => setFlipped((s) => {
                  const n = new Set(s);
                  if (n.has(type)) n.delete(type);
                  else n.add(type);
                  return n;
                })}
              >
                {expanded ? <ChevronDown size={13} className="text-zinc-400" /> : <ChevronRight size={13} className="text-zinc-400" />}
                <span className={`size-2 shrink-0 rounded-full ${err ? "bg-red-500" : "bg-amber-400"}`} />
                <span className="min-w-0 flex-1 truncate font-medium" title={type}>{human(type)}</span>
                <span className="shrink-0 font-mono text-[10px] text-zinc-400">{list.length < count ? `${list.length} of ${count}` : count}</span>
              </button>
              {expanded && list.map((f) => {
                const i = lists[kind].indexOf(f);
                const hot = marker?.key === `${kind}${i}`;
                return (
                  <button
                    key={i}
                    onClick={() => pick(f, i)}
                    className={`ml-5 flex w-[calc(100%-1.25rem)] flex-col rounded-md px-2 py-1 text-left text-[11px] ${hot ? "bg-sky-500/15" : "hover:bg-zinc-100 dark:hover:bg-zinc-800/70"}`}
                  >
                    <span className="flex w-full items-baseline gap-1.5">
                      {f.sheet !== undefined && <span className="shrink-0 font-mono text-[10px] text-zinc-400">p.{model.data.schematic.sheets[f.sheet].page}</span>}
                      <span className="min-w-0 flex-1 truncate" title={f.text}>{f.text}</span>
                    </span>
                    {f.items.slice(0, 2).map((it, k) => (
                      <span key={k} className="w-full truncate text-zinc-500 dark:text-zinc-400" title={it[2]}>{it[2]}</span>
                    ))}
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
