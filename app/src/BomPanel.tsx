import { Crosshair, ListChecks, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { naturalCompare, selectParts, type Model, type Selection } from "./data";
import { usePref } from "./prefs";

interface Row {
  refs: string[];
  value: string;
  footprint: string;
  mpn: string;
  manufacturer: string;
  hay: string;
}

export function BomPanel({ model, selection, onSelect, onClose }: {
  model: Model;
  selection: Selection | null;
  onSelect: (s: Selection) => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [jump, setJump] = usePref<boolean>("bomJump", true);
  const pick = (refs: string[]) => onSelect({ ...selectParts(refs, "ui"), jump });
  const rows = useMemo(() => {
    const groups = new Map<string, Row>();
    for (const [ref, p] of Object.entries(model.data.parts)) {
      const mpn = p["MANUFACTURER PART NUMBER 1"] ?? p.MPN ?? "";
      const k = [p.value, p.footprint, p.PARTNUMBER ?? mpn].join("\u0000");
      let r = groups.get(k);
      if (!r) {
        r = { refs: [], value: p.value, footprint: p.footprint, mpn, manufacturer: p["MANUFACTURER 1"] ?? p.Manufacturer ?? "", hay: "" };
        groups.set(k, r);
      }
      r.refs.push(ref);
    }
    const list = [...groups.values()];
    for (const r of list) {
      r.refs.sort(naturalCompare);
      r.hay = `${r.refs.join(" ")} ${r.value} ${r.footprint} ${r.mpn} ${r.manufacturer}`.toLowerCase();
    }
    return list.sort((a, b) => naturalCompare(a.refs[0], b.refs[0]));
  }, [model]);
  const shown = filter ? rows.filter((r) => r.hay.includes(filter.toLowerCase())) : rows;
  const sel = new Set(selection?.refs ?? []);
  const total = rows.reduce((n, r) => n + r.refs.length, 0);

  // a part selected anywhere (schematic, board, search) scrolls its line into view, also when
  // the panel opens with a selection; a line that is already fully visible stays where it is
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = list.current, row = box?.querySelector<HTMLElement>('tr[data-hot="true"]');
    if (!box || !row) return;
    const b = box.getBoundingClientRect(), r = row.getBoundingClientRect();
    const head = box.querySelector("thead")?.getBoundingClientRect().height ?? 0;
    if (r.top >= b.top + head && r.bottom <= b.bottom) return;
    box.scrollTo({ top: box.scrollTop + r.top - b.top - head - (b.height - head - r.height) / 2, behavior: "smooth" });
  }, [selection?.seq, filter]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flex h-full w-[min(44rem,92vw)] flex-col border-l border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 px-4 dark:border-zinc-800">
        <ListChecks size={16} className="text-sky-600 dark:text-sky-400" />
        <span className="text-sm font-semibold">Bill of materials</span>
        <span className="text-xs text-zinc-500">{rows.length} lines · {total} parts</span>
        <button
          onClick={() => setJump(!jump)}
          title={jump ? "Clicking a line jumps to its parts (click to only highlight)" : "Clicking a line only highlights its parts (click to jump)"}
          className={`ml-auto inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium ${jump ? "border-sky-500/50 bg-sky-500/15 text-sky-700 dark:text-sky-300" : "border-zinc-300 text-zinc-500 dark:border-zinc-700"}`}
        >
          <Crosshair size={13} /> Jump to part
        </button>
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter…"
          className="h-8 w-48 rounded-md border border-zinc-300 bg-zinc-50 px-2.5 text-sm outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950"
        />
        <button className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100" onClick={onClose} title="Close">
          <X size={16} />
        </button>
      </div>
      <div ref={list} className="min-h-0 flex-1 overflow-auto">
        <table className="w-full table-fixed text-left text-xs">
          <thead className="sticky top-0 z-10 bg-zinc-100 text-[10px] tracking-wider text-zinc-500 uppercase dark:bg-zinc-800/95">
            <tr>
              <th className="w-12 px-3 py-2 text-right">Qty</th>
              <th className="w-[34%] px-3 py-2">References</th>
              <th className="px-3 py-2">Value</th>
              <th className="px-3 py-2">Footprint</th>
              <th className="px-3 py-2">MPN</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => {
              const hot = r.refs.some((x) => sel.has(x));
              return (
                <tr
                  key={i}
                  data-hot={hot}
                  onClick={() => pick(r.refs)}
                  className={`cursor-pointer border-b border-zinc-100 align-top dark:border-zinc-800 ${hot ? "bg-amber-400/15" : "hover:bg-zinc-50 dark:hover:bg-zinc-800/60"}`}
                >
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums">{r.refs.length}</td>
                  <td className="px-3 py-1.5 font-mono break-words text-zinc-700 dark:text-zinc-300">
                    {r.refs.map((ref, k) => (
                      <span key={ref}>
                        <span
                          title={`Select only ${ref}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            pick([ref]);
                          }}
                          className={`rounded px-0.5 hover:bg-sky-500/20 hover:text-sky-700 dark:hover:text-sky-300 ${sel.has(ref) ? "bg-amber-400/25 font-semibold" : ""}`}
                        >
                          {ref}
                        </span>
                        {k < r.refs.length - 1 ? ", " : ""}
                      </span>
                    ))}
                  </td>
                  <td className="truncate px-3 py-1.5" title={r.value}>{r.value}</td>
                  <td className="truncate px-3 py-1.5 text-zinc-500" title={r.footprint}>{r.footprint}</td>
                  <td className="truncate px-3 py-1.5 font-mono" title={`${r.manufacturer} ${r.mpn}`}>{r.mpn}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
