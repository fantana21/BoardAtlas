import { ChevronLeft, ChevronRight, ChevronRight as Sep, FileText, Maximize, PanelLeft } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { busNets, selectSchNets } from "./bus";
import { sheetBuses, type SheetBuses } from "./busGeom";
import { boxUnion, grow, segDist, selectParts, selectSchNet, sheetTip, svgUrl, type Box, type Marker, type Model, type Selection } from "./data";
import { DiffFrames, sheetDiff, type DiffLook, type DiffModel } from "./diff";
import { circlesPath, framesPath, segmentsPath } from "./geom";
import { Outline } from "./Outline";
import { PanZoom, type Focus, type PanZoomHandle } from "./PanZoom";
import { usePref } from "./prefs";
import { Floating, IconButton, PaneHeader, VectorToggle } from "./ui";

interface Props {
  model: Model;
  selection: Selection | null;
  onSelect: (s: Selection) => void;
  goto: { sheet: number; seq: number } | null; // navigation requests from the inspector
  start?: number | null; // the sheet to open first (from a link)
  onPage?: (sheet: number) => void; // the sheet shown now
  marker?: Marker | null; // a check's finding to show
  dark: boolean;
  autoZoom: boolean;
  floating?: ReactNode; // card shown over the sheet (the inspector)
  diff?: { dm: DiffModel; look: DiffLook } | null; // show the sheet's changes (the picture diff)
  vector: boolean;
  onToggleVector: () => void;
}

type Rect = [number, number, number, number]; // x0, y0, x1, y1 in px, relative to the view
const overlaps = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/** Where the floating card (the inspector) sits in its remembered place, in view pixels (it may reach past the view). */
function cardRect(area: HTMLElement | null): { card: Rect; W: number; H: number } | null {
  const el = area?.querySelector<HTMLElement>("[data-floating]");
  if (!area || !el) return null;
  const a = area.getBoundingClientRect(), c = el.getBoundingClientRect();
  let x0 = c.left - a.left, x1 = c.right - a.left;
  if (el.dataset.floating === "flipped") [x0, x1] = [a.width - x1, a.width - x0];
  return { card: [x0, c.top - a.top, x1, c.bottom - a.top], W: a.width, H: a.height };
}

/** The part of r inside a W x H view, or null. */
function clip(r: Rect, W: number, H: number): Rect | null {
  const c: Rect = [Math.max(r[0], 0), Math.max(r[1], 0), Math.min(r[2], W), Math.min(r[3], H)];
  return c[0] < c[2] && c[1] < c[3] ? c : null;
}

/**
 * The box to zoom to so that `b` is shown in the part of the view the card leaves free (beside,
 * below or above it) instead of under it. `tight` is the selection itself: when it is clear of
 * the card anyway, `b` is returned unchanged.
 */
function besideCard(b: Box, tight: Box, view: { card: Rect; W: number; H: number }, maxZoom: number): Box {
  const { card, W, H } = view;
  const bw = b[2] - b[0], bh = b[3] - b[1];
  const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
  const zFull = Math.min(W / bw, H / bh, maxZoom);
  const at = (x: number, y: number): [number, number] => [W / 2 + (x - cx) * zFull, H / 2 + (y - cy) * zFull];
  if (!overlaps([...at(tight[0], tight[1]), ...at(tight[2], tight[3])], card)) return b;
  const gap = 8;
  const free: Rect[] = [[0, 0, card[0] - gap, H], [card[2] + gap, 0, W, H], [0, card[3] + gap, W, H], [0, 0, W, card[1] - gap]];
  let best: Rect | null = null, z = 0;
  for (const r of free) {
    const rz = Math.min((r[2] - r[0]) / bw, (r[3] - r[1]) / bh, maxZoom);
    if (r[2] - r[0] > 60 && r[3] - r[1] > 60 && rz > z) [best, z] = [r, rz];
  }
  if (!best || z < zFull * 0.3) return b; // hardly any room beside it: show it whole, under the card
  const left = cx - (best[0] + best[2]) / 2 / z, top = cy - (best[1] + best[3]) / 2 / z;
  return [left, top, left + W / z, top + H / z];
}

const MAX_ZOOM = 25;

export function SchematicPane({ model, selection, onSelect, goto, start, onPage, marker, dark, autoZoom, floating, vector, onToggleVector, diff }: Props) {
  const sheets = model.data.schematic.sheets;
  const root = Math.max(0, sheets.findIndex((s) => s.parent === -1));
  const [cur, setCur] = useState(start ?? root);
  const curRef = useRef(cur); // the sheet as of the latest navigation request, before React re-renders
  curRef.current = cur;
  const [src, setSrc] = useState<string | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [outline, setOutline] = usePref<boolean>("outline", true);
  const pz = useRef<PanZoomHandle>(null);
  const area = useRef<HTMLDivElement>(null);
  const [flip, setFlip] = useState(false); // inspector shown on the left, off the selected part
  const sheet = sheets[cur];
  const sd = useMemo(() => (diff ? sheetDiff(model, diff.dm, cur, diff.look, dark) : null), [diff, model, cur, dark]);

  useEffect(() => {
    let live = true;
    setSrc(null);
    svgUrl(sheet.svg, dark).then((u) => live && setSrc(u));
    return () => {
      live = false;
    };
  }, [sheet.svg, dark]);

  useEffect(() => {
    if (!goto) return;
    curRef.current = goto.sheet;
    setCur(goto.sheet);
  }, [goto?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => onPage?.(cur), [cur]); // eslint-disable-line react-hooks/exhaustive-deps

  // a schematic finding or change: open its sheet and zoom to it
  useEffect(() => {
    if (marker?.where !== "sch" || marker.sheet === undefined) return;
    curRef.current = marker.sheet;
    setCur(marker.sheet);
    const u = marker.focus ?? boxUnion([...marker.pts.map(([x, y]): Box => [x, y, x, y]), ...(marker.boxes ?? [])]);
    if (u) setFocus({ box: grow(u, marker.pts.length ? 40 : 25), seq: marker.seq });
  }, [marker?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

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
    const now = curRef.current;
    const target = hitSheets.has(now) ? now : model.pageOrder.find((i) => hitSheets.has(i)) ?? now;
    const sh = sheets[target];
    const boxes: Box[] = [];
    for (const [ref, ...b] of sh.symbols) if (refs.has(ref)) boxes.push(b as Box);
    for (const [n, x1, y1, x2, y2] of sh.wires) if (nets.has(n)) boxes.push([Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
    for (const [n, x, y] of sh.pins) if (nets.has(n)) boxes.push([x, y, x, y]);
    const u = boxUnion(boxes);
    setCur(target);
    if (u && autoZoom) {
      const box = grow(u, refs.size ? 40 : 25), c = cardRect(area.current), over = c && clip(c.card, c.W, c.H);
      setFocus({ box: c && over ? besideCard(box, u, { ...c, card: over }, MAX_ZOOM) : box, seq: selection.seq });
    }
  }, [selection?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  // a part the inspector would cover where it is: show the inspector on the other side
  // (only while it sits over the sheet; moved over the board it stays where it is)
  useEffect(() => {
    if (!selection || !floating) {
      setFlip(false);
      return;
    }
    const id = requestAnimationFrame(() => {
      const v = pz.current?.view(), c = cardRect(area.current);
      if (!v || !c) return;
      const { card, W, H } = c;
      if (card[0] < 0 || card[2] > W || card[1] >= H) {
        setFlip(false);
        return;
      }
      const hits = sheet.symbols.filter((s) => refs.has(s[0])).map(([, x1, y1, x2, y2]): Rect =>
        [W / 2 + (x1 - v.c[0]) * v.z, H / 2 + (y1 - v.c[1]) * v.z, W / 2 + (x2 - v.c[0]) * v.z, H / 2 + (y2 - v.c[1]) * v.z]);
      const mirrored: Rect = [W - card[2], card[1], W - card[0], card[3]];
      setFlip(hits.some((r) => overlaps(r, card)) && !hits.some((r) => overlaps(r, mirrored)));
    });
    return () => cancelAnimationFrame(id);
  }, [selection?.seq, cur, focus?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  // the sheet's bus lines and entries, found in its picture (not in the design data)
  const [buses, setBuses] = useState<SheetBuses | null>(null);
  useEffect(() => {
    let live = true;
    setBuses(null);
    sheetBuses(model, cur).then((b) => live && setBuses(b));
    return () => {
      live = false;
    };
  }, [model, cur]);

  const netGeom = useMemo(() => {
    if (!nets.size) return null;
    return {
      wires: segmentsPath([
        ...sheet.wires.filter((w) => nets.has(w[0])).map((w): [number, number, number, number] => [w[1], w[2], w[3], w[4]]),
        ...(buses?.entries ?? []).filter((e) => e.net !== null && nets.has(e.net)).map((e) => e.seg),
      ]),
      // a bus whose nets are all selected
      buses: segmentsPath((buses?.lines ?? []).filter((l) => l.nets.length && l.nets.every((n) => nets.has(n))).map((l) => l.seg)),
      labels: sheet.labels.filter((l) => nets.has(l[0])).map((l) => [l[3], l[4]]),
      pins: sheet.pins.filter((p) => nets.has(p[0])).map((p) => [p[1], p[2]]),
    };
  }, [nets, sheet, buses]);

  // bus labels: the nets they stand for, worked out once per label
  const busCache = useMemo(() => new Map<string, number[]>(), [cur]);
  const bus = (text: string) => {
    let nets = busCache.get(text);
    if (!nets) busCache.set(text, (nets = busNets(model, cur, text)));
    return nets;
  };

  const hit = (x: number, y: number, tol: number) => {
    let best: { net?: number; ref?: string; sheet?: number; bus?: number[] } | null = null, bestD = tol;
    for (const [n, x1, y1, x2, y2] of sheet.wires) {
      const d = segDist(x, y, x1, y1, x2, y2);
      if (d < bestD) [bestD, best] = [d, { net: n }];
    }
    // a bus line: all its nets; a bus entry: the net of the wire it leads to
    for (const { seg, nets: carried } of buses?.lines ?? []) {
      const d = segDist(x, y, ...seg);
      if (d < bestD && carried.length) [bestD, best] = [d, { bus: carried }];
    }
    for (const e of buses?.entries ?? []) {
      const d = segDist(x, y, ...e.seg);
      if (d >= bestD) continue;
      if (e.net !== null) [bestD, best] = [d, { net: e.net }];
      else if (e.nets.length) [bestD, best] = [d, { bus: e.nets }];
    }
    for (const [n, px, py] of sheet.pins) {
      const d = Math.hypot(x - px, y - py);
      if (d < bestD) [bestD, best] = [d, { net: n }];
    }
    for (const [n, kind, text, lx, ly] of sheet.labels) {
      const d = Math.hypot(x - lx, y - ly) - (kind === "P" ? 3.5 : 2.5);
      if (d >= bestD) continue;
      if (n >= 0) [bestD, best] = [d, { net: n }];
      else if (bus(text).length) [bestD, best] = [d, { bus: bus(text) }]; // a bus label: all its nets
    }
    if (best) return best;
    // a bus label's text: its bus line is not in the data, so the text has to be clickable. It
    // runs from the anchor (where the label connects) along x or y, and the data does not say
    // which way: every way that does not lead into a symbol counts (~1.2 mm a character)
    const inSymbol = (px: number, py: number) => sheet.symbols.some(([, x1, y1, x2, y2]) => px >= x1 && px <= x2 && py >= y1 && py <= y2);
    let across = 1.3;
    for (const [n, kind, text, lx, ly] of sheet.labels) {
      if (n >= 0 || kind === "P" || !bus(text).length) continue;
      const len = 2 + text.length * 1.2;
      for (const [ux, uy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const along = (x - lx) * ux + (y - ly) * uy, off = Math.abs((x - lx) * uy - (y - ly) * ux);
        if (along < -0.5 || along > len || off > across || inSymbol(lx + 2 * ux, ly + 2 * uy)) continue;
        [across, best] = [off, { bus: bus(text) }];
      }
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
                title={sheetTip(model, i)}
              >
                {model.pageName[i]}
              </button>
            </span>
          ))}
        </nav>
        <select
          className="h-7 max-w-56 rounded-md border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
          value={cur}
          onChange={(e) => setCur(+e.target.value)}
          title={diff ? "Go to page (● = contains the selection; Δ = changed)" : "Go to page (● = contains the selection)"}
        >
          {model.pageOrder.map((i) => (
            <option key={i} value={i}>
              {hitSheets.has(i) ? "● " : ""}{diff?.dm.changedSheets.has(i) ? "Δ " : ""}p.{sheets[i].page} {model.pageName[i]}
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
      <div ref={area} className="relative min-h-0 min-w-0 flex-1 bg-zinc-200 dark:bg-zinc-950">
        <PanZoom
          handle={pz}
          w={sheet.w}
          h={sheet.h}
          src={src}
          paint={sd?.paint ?? null}
          paintKey={sd?.key}
          fitKey={cur}
          focus={focus}
          maxZoom={MAX_ZOOM}
          imgClassName="sch-sheet"
          raster={!vector}
          hoverTest={(x, y, t) => !!hit(x, y, t)}
          onPick={(x, y, t) => {
            const h = hit(x, y, t);
            if (!h) return;
            if (h.ref) onSelect(selectParts([h.ref], "sch"));
            else if (h.net !== undefined) onSelect(selectSchNet(model, h.net, "sch"));
            else if (h.bus) onSelect(selectSchNets(model, h.bus, "sch"));
            else if (h.sheet !== undefined) setCur(h.sheet);
          }}
        >
          {(z) => (
            <>
              {sd && <DiffFrames frames={sd.frames} />}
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
                  <path d={netGeom.buses} fill="none" className="stroke-amber-500 dark:stroke-amber-400" strokeWidth={6} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                  <path d={circlesPath(netGeom.labels.map(([x, y]) => [x, y, Math.max(1.2, 7 / z)]))}
                        className="fill-amber-400/25 stroke-amber-500 dark:stroke-amber-400" strokeWidth={2} vectorEffect="non-scaling-stroke" />
                  <path d={circlesPath(netGeom.pins.map(([x, y]) => [x, y, Math.max(0.5, 4 / z)]))} className="fill-amber-500 dark:fill-amber-400" />
                </>
              )}
              {marker?.where === "sch" && marker.sheet === cur && (
                <path d={circlesPath(marker.pts.map(([x, y]) => [x, y, Math.max(1.5, 14 / z)]))} fill="none"
                      className="stroke-red-500" strokeWidth={3} vectorEffect="non-scaling-stroke" />
              )}
              {marker?.where === "sch" && marker.sheet === cur && marker.boxes?.length ? (() => {
                const d = framesPath(marker.boxes, Math.max(0.5, 7 / z));
                const f = marker.focus && marker.boxes.length > 1 ? framesPath([marker.focus], Math.max(0.5, 7 / z)) : "";
                return (
                  <>
                    <path d={d} fill="none" stroke="#000" strokeOpacity={0.6} strokeWidth={5} vectorEffect="non-scaling-stroke" />
                    <path d={d} fill="none" stroke="#fff" strokeWidth={2} vectorEffect="non-scaling-stroke" />
                    {f && <path d={f} fill="none" stroke="#f59e0b" strokeWidth={3} vectorEffect="non-scaling-stroke" />}
                  </>
                );
              })() : null}
            </>
          )}
        </PanZoom>
        {sd?.missing && (
          <span className="pointer-events-none absolute top-3 left-3 rounded-md bg-zinc-900/85 px-2.5 py-1 text-xs font-semibold text-white shadow">
            This page is {sd.missing}
          </span>
        )}
        {floating && <Floating id="inspector" bounds="main" flip={flip} onMoved={() => setFlip(false)}>{floating}</Floating>}
        <div className="pointer-events-none absolute right-2 bottom-2 rounded bg-zinc-900/60 px-2 py-0.5 text-[11px] text-zinc-200">
          p.{sheet.page} · {pos + 1}/{sheets.length}
        </div>
      </div>
      </div>
    </div>
  );
}
