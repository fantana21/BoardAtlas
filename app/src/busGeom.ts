import { busNets } from "./bus";
import { gunzipText, segDist, type Model } from "./data";

type Seg = [number, number, number, number];

/** A sheet's buses: their lines (with the nets each one carries) and their entries. */
export interface SheetBuses {
  lines: { seg: Seg; nets: number[] }[];
  entries: { seg: Seg; net: number | null; nets: number[] }[]; // net: the wire it leads to
}

const EPS = 0.02; // mm: points that touch

/** Line segments drawn in each stroke style ("color width") of a sheet SVG. */
function segmentsByStyle(svg: string) {
  const out = new Map<string, Seg[]>();
  // KiCad draws lines as <path d="M x y L x y"> inside <g style="...stroke:#rrggbb; stroke-width:w...">
  for (const g of svg.matchAll(/<g style="([^"]*)"\s*>([\s\S]*?)<\/g>/g)) {
    const color = /stroke:(#[0-9A-Fa-f]{6})/.exec(g[1])?.[1], width = /stroke-width:([\d.]+)/.exec(g[1])?.[1];
    if (!color || !width || g[2].includes("<text")) continue; // not text strokes
    const key = `${color.toUpperCase()} ${width}`, list = out.get(key) ?? [];
    for (const m of g[2].matchAll(/M\s*([-\d.]+)[ ,]([-\d.]+)\s*L\s*([-\d.]+)[ ,]([-\d.]+)/g)) list.push([+m[1], +m[2], +m[3], +m[4]]);
    if (list.length) out.set(key, list);
  }
  return out;
}

const onSeg = (x: number, y: number, s: Seg) => segDist(x, y, s[0], s[1], s[2], s[3]) < EPS;

/**
 * The buses of one sheet, found in its SVG (the design data has no bus lines): stroke styles
 * wider than wires that run through bus labels are bus styles (a sheet can draw some buses in
 * their own colour and width); lines touching each other form a bus, which carries the nets of
 * the bus labels on it. Entries are the short diagonal lines in
 * the wire style that are not wires, from a bus to a wire.
 */
async function load(model: Model, sheet: number): Promise<SheetBuses> {
  const sh = model.data.schematic.sheets[sheet];
  const empty: SheetBuses = { lines: [], entries: [] };
  const busLabels = sh.labels.filter((l) => l[0] < 0);
  if (!busLabels.length) return empty;
  const styles = segmentsByStyle(await gunzipText(window.KV_SVGS![sh.svg]));

  // the wire style: the one most of the sheet's wires are drawn in
  const wireKey = (pt: number[]) => `${pt[0].toFixed(2)},${pt[1].toFixed(2)},${pt[2].toFixed(2)},${pt[3].toFixed(2)}`;
  const wireSet = new Set(sh.wires.flatMap(([, ...w]) => [wireKey(w), wireKey([w[2], w[3], w[0], w[1]])]));
  let wireStyle = "", wireHits = 0;
  for (const [key, segs] of styles) {
    const hits = segs.filter((s) => wireSet.has(wireKey(s))).length;
    if (hits > wireHits) [wireStyle, wireHits] = [key, hits];
  }
  // bus styles: wider than wires, through a bus label's anchor
  const wireWidth = wireStyle ? +wireStyle.split(" ")[1] : 0.1524;
  const segs = [...styles]
    .filter(([key, list]) => +key.split(" ")[1] > wireWidth && busLabels.some(([, , , x, y]) => list.some((s) => onSeg(x, y, s))))
    .flatMap(([, list]) => list);
  if (!segs.length) return empty;

  // buses: lines that touch (end to end, or an end on another line), with the labels on them
  const parent = segs.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const a = segs[i], b = segs[j];
      if (onSeg(a[0], a[1], b) || onSeg(a[2], a[3], b) || onSeg(b[0], b[1], a) || onSeg(b[2], b[3], a)) parent[find(i)] = find(j);
    }
  }
  // entries: diagonal lines in the wire style that are not wires, from a bus to a wire
  const found: { seg: Seg; net: number | null; bus: number }[] = [];
  for (const s of styles.get(wireStyle) ?? []) {
    if (wireSet.has(wireKey(s)) || Math.abs(s[2] - s[0]) < EPS || Math.abs(s[3] - s[1]) < EPS) continue;
    for (const [bx, by, wx, wy] of [[s[0], s[1], s[2], s[3]], [s[2], s[3], s[0], s[1]]]) {
      const i = segs.findIndex((b) => onSeg(bx, by, b));
      if (i < 0) continue;
      const wire = sh.wires.find(([, x1, y1, x2, y2]) => segDist(wx, wy, x1, y1, x2, y2) < EPS);
      found.push({ seg: s, net: wire ? wire[0] : null, bus: find(i) });
      break;
    }
  }

  // a bus carries the nets of its labels and of the wires its entries lead to
  const nets = new Map<number, Set<number>>();
  const add = (bus: number, list: Iterable<number>) => {
    const set = nets.get(bus) ?? new Set<number>();
    for (const n of list) set.add(n);
    nets.set(bus, set);
  };
  for (const [, , text, x, y] of busLabels) {
    const i = segs.findIndex((s) => onSeg(x, y, s));
    if (i >= 0) add(find(i), busNets(model, sheet, text));
  }
  for (const e of found) if (e.net !== null) add(e.bus, [e.net]);
  const netsOf = (bus: number) => [...(nets.get(bus) ?? [])];
  return {
    lines: segs.map((seg, i) => ({ seg, nets: netsOf(find(i)) })),
    entries: found.map((e) => ({ seg: e.seg, net: e.net, nets: netsOf(e.bus) })),
  };
}

const cache = new WeakMap<Model, Map<number, Promise<SheetBuses>>>();
export function sheetBuses(model: Model, sheet: number): Promise<SheetBuses> {
  let m = cache.get(model);
  if (!m) cache.set(model, (m = new Map()));
  let p = m.get(sheet);
  if (!p) m.set(sheet, (p = load(model, sheet)));
  return p;
}
