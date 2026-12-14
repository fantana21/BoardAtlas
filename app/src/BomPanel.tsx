import { Download, ScanSearch, Table2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { naturalCompare, selectParts, type Model, type Selection } from "./data";
import { usePref } from "./prefs";

interface Row {
  refs: string[];
  value: string;
  footprint: string;
  mpn: string;
  manufacturer: string;
  partNumber: string;
  dnp: boolean;
  hay: string;
}

const csvCell = (s: string) => (/[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** The bill of materials as a CSV file (UTF-8 with a byte order mark, so spreadsheets read it right). */
function downloadCsv(rows: Row[], name: string) {
  const head = ["Qty", "References", "Value", "Footprint", "Manufacturer", "MPN", "Part number", "DNP"];
  const lines = rows.map((r) => [String(r.refs.length), r.refs.join(", "), r.value, r.footprint, r.manufacturer, r.mpn, r.partNumber, r.dnp ? "DNP" : ""]);
  const text = "\ufeff" + [head, ...lines].map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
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
  const [rows, left] = useMemo(() => {
    const groups = new Map<string, Row>();
    let left = 0; // parts marked "not in the BOM"
    for (const [ref, p] of Object.entries(model.data.parts)) {
      if (p.in_bom === "no") {
        left++;
        continue;
      }
      const mpn = p["MANUFACTURER PART NUMBER 1"] ?? p.MPN ?? "", dnp = p.dnp === "yes";
      const k = [p.value, p.footprint, p.PARTNUMBER ?? mpn, dnp].join("\u0000");
      let r = groups.get(k);
      if (!r) {
        r = { refs: [], value: p.value, footprint: p.footprint, mpn, manufacturer: p["MANUFACTURER 1"] ?? p.Manufacturer ?? "",
              partNumber: p.PARTNUMBER ?? "", dnp, hay: "" };
        groups.set(k, r);
      }
      r.refs.push(ref);
    }
    const list = [...groups.values()];
    for (const r of list) {
      r.refs.sort(naturalCompare);
      r.hay = `${r.refs.join(" ")} ${r.value} ${r.footprint} ${r.mpn} ${r.manufacturer}${r.dnp ? " dnp" : ""}`.toLowerCase();
    }
    return [list.sort((a, b) => naturalCompare(a.refs[0], b.refs[0])), left] as const;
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
    <div className="flex h-full w-[min(40rem,55vw)] shrink-0 flex-col border-l border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-zinc-200 px-3 py-1.5 dark:border-zinc-800">
        <Table2 size={16} className="text-sky-600 dark:text-sky-400" />
        <span className="text-sm font-semibold whitespace-nowrap">Bill of materials</span>
        <span className="text-xs whitespace-nowrap text-zinc-500" title={left ? `${left} parts are marked "not in the BOM"` : undefined}>
          {rows.length} lines · {total} parts{left ? ` · ${left} left out` : ""}
        </span>
        <button
          onClick={() => setJump(!jump)}
          title={jump ? "Clicking a line zooms the views to its parts, as Auto zoom does (click to only highlight them)" : "Clicking a line only highlights its parts (click to zoom the views to them)"}
          className={`ml-auto inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap ${jump ? "border-sky-500/50 bg-sky-500/15 text-sky-700 dark:text-sky-300" : "border-zinc-300 text-zinc-500 dark:border-zinc-700"}`}
        >
          <ScanSearch size={13} /> Zoom to parts
        </button>
        <button
          onClick={() => downloadCsv(rows, `${[model.data.title, model.data.version].filter(Boolean).join(" ")} BOM.csv`)}
          title="Download every line as a CSV file (for a spreadsheet)"
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-zinc-300 px-2.5 text-xs font-medium text-zinc-600 hover:text-zinc-900 dark:border-zinc-700 dark:text-zinc-300 dark:hover:text-zinc-100"
        >
          <Download size={13} /> CSV
        </button>
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter…"
          className="h-8 w-40 rounded-md border border-zinc-300 bg-zinc-50 px-2.5 text-sm outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950"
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
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                    {r.dnp && <span className="mr-1 rounded bg-zinc-200 px-1 text-[9px] font-semibold text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300" title="Do not populate">DNP</span>}
                    {r.refs.length}
                  </td>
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
          {shown.length === 0 && <caption className="caption-bottom px-3 py-6 text-sm text-zinc-500">Nothing matches “{filter}”.</caption>}
        </table>
      </div>
    </div>
  );
}
