import { ChevronLeft, ChevronRight, ChevronRight as Sep, FileText, Maximize, PanelLeft } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { boxUnion, grow, segDist, selectParts, selectSchNet, svgUrl, type Box, type Model, type Selection } from "./data";
import { circlesPath, segmentsPath } from "./geom";
import { Outline } from "./Outline";
import { PanZoom, type Focus, type PanZoomHandle } from "./PanZoom";
import { usePref } from "./prefs";
import { Floating, IconButton, PaneHeader, VectorToggle } from "./ui";

interface Props {
  model: Model;
  selection: Selection | null;
  onSelect: (s: Selection) => void;
  goto: { sheet: number; seq: number } | null; // navigation requests from the inspector
  dark: boolean;
  autoZoom: boolean;
  floating?: ReactNode; // card shown over the sheet (the inspector)
  vector: boolean;
  onToggleVector: () => void;
}

export function SchematicPane({ model, selection, onSelect, goto, dark, autoZoom, floating, vector, onToggleVector }: Props) {
  const sheets = model.data.schematic.sheets;
  const root = Math.max(0, sheets.findIndex((s) => s.parent === -1));
  const [cur, setCur] = useState(root);
  const [src, setSrc] = useState<string | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [outline, setOutline] = usePref<boolean>("outline", true);
  const pz = useRef<PanZoomHandle>(null);
  const sheet = sheets[cur];

  useEffect(() => {
    let live = true;
    setSrc(null);
    svgUrl(sheet.svg, dark).then((u) => live && setSrc(u));
    return () => {
      live = false;
    };
  }, [sheet.svg, dark]);

  useEffect(() => {
    if (goto) setCur(goto.sheet);
  }, [goto?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  const refs = useMemo(() => new Set(selection?.refs ?? []), [selection]);
  const nets = useMemo(() => new Set(selection?.schNets ?? []), [selection]);

  // which sheets contain the selection
  const hitSheets = useMemo(() => {
    const hit = new Set<number>();
    for (const r of refs) for (const l of model.refLoc.get(r) ?? []) hit.add(l.sheet);
    for (const n of nets) for (const s of model.netSheets.get(n) ?? []) hit.add(s);
    return hit;
  }, [refs, nets, model]);

  // follow selections made on the board or in the UI: open the sheet and zoom in
  useEffect(() => {
    if (!selection || selection.origin === "sch" || selection.jump === false || !hitSheets.size) return;
    const target = hitSheets.has(cur) ? cur : model.pageOrder.find((i) => hitSheets.has(i)) ?? cur;
    const sh = sheets[target];
    const boxes: Box[] = [];
    for (const [ref, ...b] of sh.symbols) if (refs.has(ref)) boxes.push(b as Box);
    for (const [n, x1, y1, x2, y2] of sh.wires) if (nets.has(n)) boxes.push([Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
    for (const [n, x, y] of sh.pins) if (nets.has(n)) boxes.push([x, y, x, y]);
    const u = boxUnion(boxes);
    setCur(target);
    if (u && autoZoom) setFocus({ box: grow(u, refs.size ? 40 : 25), seq: selection.seq });
  }, [selection?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  const netGeom = useMemo(() => {
    if (!nets.size) return null;
    return {
      wires: segmentsPath(sheet.wires.filter((w) => nets.has(w[0])).map((w) => [w[1], w[2], w[3], w[4]])),
      labels: sheet.labels.filter((l) => nets.has(l[0])).map((l) => [l[3], l[4]]),
      pins: sheet.pins.filter((p) => nets.has(p[0])).map((p) => [p[1], p[2]]),
    };
  }, [nets, sheet]);

  const hit = (x: number, y: number, tol: number) => {
    let best: { net?: number; ref?: string; sheet?: number } | null = null, bestD = tol;
    for (const [n, x1, y1, x2, y2] of sheet.wires) {
      const d = segDist(x, y, x1, y1, x2, y2);
      if (d < bestD) [bestD, best] = [d, { net: n }];
    }
    for (const [n, px, py] of sheet.pins) {
      const d = Math.hypot(x - px, y - py);
      if (d < bestD) [bestD, best] = [d, { net: n }];
    }
    for (const [n, kind, , lx, ly] of sheet.labels) {
      if (n < 0) continue;
      const d = Math.hypot(x - lx, y - ly) - (kind === "P" ? 3.5 : 2.5);
      if (d < bestD) [bestD, best] = [d, { net: n }];
    }
    if (best) return best;
    let area = Infinity;
    for (const [ref, x1, y1, x2, y2] of sheet.symbols) {
      if (x >= x1 - 0.5 && x <= x2 + 0.5 && y >= y1 - 0.5 && y <= y2 + 0.5 && (x2 - x1) * (y2 - y1) < area) {
        area = (x2 - x1) * (y2 - y1);
        best = { ref };
      }
    }
    if (best) return best;
    for (const [child, x1, y1, x2, y2] of sheet.sheetsyms) if (x >= x1 && x <= x2 && y >= y1 && y <= y2) return { sheet: child };
    return null;
  };

  const crumbs: number[] = [];
  for (let i = cur; i >= 0; i = sheets[i].parent) crumbs.unshift(i);
  const pos = model.pageOrder.indexOf(cur);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PaneHeader icon={<FileText size={15} />} title="Schematic">
        <IconButton title="Outline: pages, parts, labels" active={outline} onClick={() => setOutline(!outline)}>
          <PanelLeft size={14} />
        </IconButton>
        <nav className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-xs">
          {crumbs.map((i, k) => (
            <span key={i} className="flex min-w-0 items-center gap-1">
              {k > 0 && <Sep size={12} className="shrink-0 text-zinc-400 dark:text-zinc-600" />}
              <button
                className={`truncate rounded px-1.5 py-0.5 hover:bg-zinc-200 dark:hover:bg-zinc-800 ${i === cur ? "font-medium text-zinc-900 dark:text-zinc-100" : "text-zinc-500 dark:text-zinc-400"}`}
                onClick={() => setCur(i)}
              >
                {sheets[i].name}
              </button>
            </span>
          ))}
        </nav>
        <select
          className="h-7 max-w-56 rounded-md border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
          value={cur}
          onChange={(e) => setCur(+e.target.value)}
          title="Go to page (● = contains the selection)"
        >
          {model.pageOrder.map((i) => (
            <option key={i} value={i}>
              {hitSheets.has(i) ? "● " : ""}p.{sheets[i].page} {sheets[i].path === "/" ? "Top" : sheets[i].path}
            </option>
          ))}
        </select>
        <IconButton title="Previous page" disabled={pos <= 0} onClick={() => setCur(model.pageOrder[pos - 1])}>
          <ChevronLeft size={15} />
        </IconButton>
        <IconButton title="Next page" disabled={pos >= model.pageOrder.length - 1} onClick={() => setCur(model.pageOrder[pos + 1])}>
          <ChevronRight size={15} />
        </IconButton>
        <VectorToggle vector={vector} onToggle={onToggleVector} />
        <IconButton title="Fit sheet (or double-click)" onClick={() => pz.current?.fit()}>
          <Maximize size={14} />
        </IconButton>
      </PaneHeader>
      <div className="flex min-h-0 flex-1">
      {outline && (
        <Outline
          model={model}
          cur={cur}
          hitSheets={hitSheets}
          selection={selection}
          onSheet={setCur}
          onSelect={onSelect}
          onLabel={(s, x, y, net) => {
            setCur(s);
            setFocus({ box: [x - 35, y - 22, x + 35, y + 22], seq: Date.now() });
            if (net >= 0) onSelect(selectSchNet(model, net, "sch"));
          }}
        />
      )}
      <div className="relative min-h-0 min-w-0 flex-1 bg-zinc-200 dark:bg-zinc-950">
        <PanZoom
          handle={pz}
          w={sheet.w}
          h={sheet.h}
          src={src}
          fitKey={cur}
          focus={focus}
          maxZoom={25}
          imgClassName="sch-sheet"
          raster={!vector}
          hoverTest={(x, y, t) => !!hit(x, y, t)}
          onPick={(x, y, t) => {
            const h = hit(x, y, t);
            if (!h) return;
            if (h.ref) onSelect(selectParts([h.ref], "sch"));
            else if (h.net !== undefined) onSelect(selectSchNet(model, h.net, "sch"));
            else if (h.sheet !== undefined) setCur(h.sheet);
          }}
        >
          {(z) => (
            <>
              {sheet.symbols.map(([ref, x1, y1, x2, y2], i) =>
                refs.has(ref) ? (
                  <rect key={`s${i}`} x={x1 - 1} y={y1 - 1} width={x2 - x1 + 2} height={y2 - y1 + 2} rx={1}
                        className="fill-amber-400/15 stroke-amber-400" strokeWidth={2.5} vectorEffect="non-scaling-stroke" />
                ) : null,
              )}
              {netGeom && (
                <>
                  {/* nets in gold, like parts and the board (a shade deeper on light paper) */}
                  <path d={netGeom.wires} fill="none" className="stroke-amber-500 dark:stroke-amber-400" strokeWidth={4} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                  <path d={circlesPath(netGeom.labels.map(([x, y]) => [x, y, Math.max(1.2, 7 / z)]))}
                        className="fill-amber-400/25 stroke-amber-500 dark:stroke-amber-400" strokeWidth={2} vectorEffect="non-scaling-stroke" />
                  <path d={circlesPath(netGeom.pins.map(([x, y]) => [x, y, Math.max(0.5, 4 / z)]))} className="fill-amber-500 dark:fill-amber-400" />
                </>
              )}
            </>
          )}
        </PanZoom>
        {floating && <Floating id="inspector">{floating}</Floating>}
        <div className="pointer-events-none absolute right-2 bottom-2 rounded bg-zinc-900/60 px-2 py-0.5 text-[11px] text-zinc-200">
          p.{sheet.page} · {pos + 1}/{sheets.length}
        </div>
      </div>
      </div>
    </div>
  );
}
