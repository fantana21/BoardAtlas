import { Cpu, Search, Spline } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { naturalCompare, selectBoardNet, selectParts, selectSchNet, type Model, type Selection } from "./data";

interface Entry {
  kind: "part" | "net" | "schnet";
  label: string;
  sub: string;
  hay: string; // lower-case text to search in
  id: number;
}

export function SearchBox({ model, onSelect }: { model: Model; onSelect: (s: Selection) => void }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  const entries = useMemo(() => {
    const d = model.data, out: Entry[] = [];
    const refs = [...new Set([...Object.keys(d.parts), ...model.fpByRef.keys()])].sort(naturalCompare);
    refs.forEach((ref, i) => {
      const p = d.parts[ref] ?? { value: "", footprint: "" };
      const mpn = p["MANUFACTURER PART NUMBER 1"] ?? p.MPN ?? "";
      out.push({ kind: "part", label: ref, sub: [p.value, p.footprint].filter(Boolean).join(" · "),
                 hay: `${ref} ${p.value} ${mpn} ${p.PARTNUMBER ?? ""}`.toLowerCase(), id: i });
    });
    d.board.nets.forEach((n, i) => {
      out.push({ kind: "net", label: n, sub: `${model.netPins.get(i)?.length ?? 0} pads`, hay: n.toLowerCase(), id: i });
    });
    const boardNames = new Set(d.board.nets.map((n) => n.toLowerCase()));
    d.schematic.nets.forEach((n, i) => {
      const last = n.split("/").pop()!.toLowerCase();
      if (n.startsWith("unconnected-") || boardNames.has(last)) return;
      out.push({ kind: "schnet", label: n, sub: "schematic net", hay: n.toLowerCase(), id: i });
    });
    return { list: out, refs };
  }, [model]);

  const results = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return [];
    const scored: [number, Entry][] = [];
    for (const e of entries.list) {
      const l = e.label.toLowerCase();
      const score = l === s ? 0 : l.startsWith(s) ? 1 : l.includes(s) ? 2 : e.hay.includes(s) ? 3 : -1;
      if (score >= 0) scored.push([score + (e.kind === "part" ? 0 : 0.5), e]);
    }
    scored.sort((a, b) => a[0] - b[0] || naturalCompare(a[1].label, b[1].label));
    return scored.slice(0, 60).map((x) => x[1]);
  }, [q, entries]);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement;
      if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") || (e.key === "/" && !typing)) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const pick = (e: Entry) => {
    if (e.kind === "part") onSelect(selectParts([entries.refs[e.id]], "ui"));
    else if (e.kind === "net") onSelect(selectBoardNet(model, e.id, "ui"));
    else onSelect(selectSchNet(model, e.id, "ui"));
    setOpen(false);
    input.current?.blur();
  };

  return (
    <div className="relative w-full max-w-xl">
      <Search size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-zinc-400" />
      <input
        ref={input}
        value={q}
        spellCheck={false}
        placeholder="Search parts, values, part numbers, nets…"
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, results.length - 1));
          else if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
          else if (e.key === "Enter" && results[active]) pick(results[active]);
          else if (e.key === "Escape") (e.target as HTMLInputElement).blur();
          else return;
          e.preventDefault();
        }}
        className="h-9 w-full rounded-lg border border-zinc-300 bg-zinc-50 pr-16 pl-9 text-sm text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-sky-500 focus:ring-2 focus:ring-sky-500/25 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500"
      />
      <kbd className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 rounded border border-zinc-300 px-1.5 text-[10px] text-zinc-400 dark:border-zinc-700">
        Ctrl K
      </kbd>
      {open && q.trim() && (
        <div className="absolute top-full right-0 left-0 z-50 mt-1.5 max-h-[60vh] overflow-auto rounded-xl border border-zinc-200 bg-white p-1 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
          {results.length === 0 && <div className="px-3 py-6 text-center text-sm text-zinc-500">Nothing found</div>}
          {results.map((e, i) => (
            <button
              key={`${e.kind}${e.id}`}
              onMouseDown={(ev) => ev.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(e)}
              className={`flex w-full items-center gap-3 rounded-lg px-2.5 py-1.5 text-left ${i === active ? "bg-sky-500/15" : ""}`}
            >
              <span className={`flex size-6 shrink-0 items-center justify-center rounded-md ${e.kind === "part" ? "bg-amber-400/15 text-amber-600 dark:text-amber-300" : "bg-fuchsia-500/15 text-fuchsia-600 dark:text-fuchsia-300"}`}>
                {e.kind === "part" ? <Cpu size={13} /> : <Spline size={13} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-sm text-zinc-900 dark:text-zinc-100">{e.label}</span>
                <span className="block truncate text-xs text-zinc-500">{e.sub}</span>
              </span>
              <span className="text-[10px] tracking-wide text-zinc-400 uppercase">{e.kind === "part" ? "part" : "net"}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
