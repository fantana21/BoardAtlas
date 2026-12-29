// Lookups on the board, shared by the flat views and the 3D view: what lies where on each side, what
// a net's copper is, and what a click at a point selects.
import { segDist, type Box, type Footprint, type Model, type Pad, type Side } from "./data";
import { circlesPath, GridIndex, inBox, padsPath, polygonsPath, segmentsPath } from "./geom";

function inPolygon(x: number, y: number, pts: number[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) {
    const xi = pts[i], yi = pts[i + 1], xj = pts[j], yj = pts[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polyBox(pts: number[]): Box {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    x1 = Math.min(x1, pts[i]); x2 = Math.max(x2, pts[i]);
    y1 = Math.min(y1, pts[i + 1]); y2 = Math.max(y2, pts[i + 1]);
  }
  return [x1, y1, x2, y2];
}

/** Everything one board side needs for hit tests. */
export function sideIndex(model: Model, side: Side) {
  const b = model.data.board;
  const fps = b.footprints.filter((f) => f.side === side);
  const tracks = b.tracks.filter((t) => t[1] === side && t[0] >= 0);
  const vias = b.vias.filter((v) => v[0] >= 0);
  const zones = b.zones.filter((z) => z[1] === side && z[0] >= 0).map((z) => ({ net: z[0], pts: z[2], box: polyBox(z[2]) }));
  zones.sort((a, c) => (a.box[2] - a.box[0]) * (a.box[3] - a.box[1]) - (c.box[2] - c.box[0]) * (c.box[3] - c.box[1]));
  // pads on this side's copper, of any part (through-hole parts have them on both sides)
  const pads = b.footprints.flatMap((f) => f.pads.filter((p) => p[8].includes(side)).map((p) => ({ p, ref: f.ref })));
  const fpGrid = new GridIndex(5), trackGrid = new GridIndex(2), viaGrid = new GridIndex(2), padGrid = new GridIndex(2);
  fps.forEach((f, i) => fpGrid.add(i, f.box));
  pads.forEach(({ p }, i) => {
    const r = Math.max(p[5], p[6]) / 2;
    padGrid.add(i, [p[3] - r, p[4] - r, p[3] + r, p[4] + r]);
  });
  tracks.forEach((t, i) => {
    const r = t[6] / 2;
    trackGrid.add(i, [Math.min(t[2], t[4]) - r, Math.min(t[3], t[5]) - r, Math.max(t[2], t[4]) + r, Math.max(t[3], t[5]) + r]);
  });
  vias.forEach((v, i) => viaGrid.add(i, [v[1] - v[3] / 2, v[2] - v[3] / 2, v[1] + v[3] / 2, v[2] + v[3] / 2]));
  return { fps, tracks, vias, zones, pads, fpGrid, trackGrid, viaGrid, padGrid };
}
export type SideIndex = ReturnType<typeof sideIndex>;

/** A net's tracks, vias, pads and pours on one side, as a few combined paths, and their boxes. */
export function netHighlight(ix: SideIndex, side: Side, nets: Set<number>, footprints: Footprint[], withVias: boolean) {
  const byWidth = new Map<number, [number, number, number, number][]>();
  for (const t of ix.tracks) {
    if (!nets.has(t[0])) continue;
    const list = byWidth.get(t[6]) ?? [];
    list.push([t[2], t[3], t[4], t[5]]);
    byWidth.set(t[6], list);
  }
  const pads: Pad[] = [];
  for (const f of footprints) for (const p of f.pads) if (nets.has(p[0]) && p[8].includes(side)) pads.push(p);
  return {
    tracks: [...byWidth].map(([w, segs]) => [w, segmentsPath(segs)] as const),
    vias: withVias ? circlesPath(ix.vias.filter((v) => nets.has(v[0])).map((v) => [v[1], v[2], v[3] / 2])) : "",
    pads: padsPath(pads),
    zones: polygonsPath(ix.zones.filter((z) => nets.has(z.net)).map((z) => z.pts)),
    boxes: [
      ...ix.tracks.filter((t) => nets.has(t[0])).map((t): Box => [Math.min(t[2], t[4]), Math.min(t[3], t[5]), Math.max(t[2], t[4]), Math.max(t[3], t[5])]),
      ...pads.map((p): Box => [p[3], p[4], p[3], p[4]]),
    ],
  };
}

// what is under a board point on one side: a pad (the smallest one the point is on, within
// margin), the nearest track or via (within tol), the smallest part outline, a pour
export function hitPad(ix: SideIndex, x: number, y: number, margin: number) {
  let best: { ref: string; net: number } | null = null, area = Infinity;
  for (const i of ix.padGrid.near(x, y, margin)) {
    const { p, ref } = ix.pads[i];
    const [, , shape, px, py, w, h, a] = p, dx = x - px, dy = y - py;
    let on: boolean;
    if (shape === "circle") on = Math.hypot(dx, dy) <= w / 2 + margin;
    else {
      const r = (-a * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r); // into the pad's frame (as padsPath draws it)
      on = Math.abs(dx * c + dy * s) <= w / 2 + margin && Math.abs(-dx * s + dy * c) <= h / 2 + margin;
    }
    if (on && w * h < area) [area, best] = [w * h, { ref, net: p[0] }];
  }
  return best;
}
function hitPart(ix: SideIndex, x: number, y: number) {
  let ref: string | undefined, area = Infinity;
  for (const i of ix.fpGrid.near(x, y, 0)) {
    const f = ix.fps[i], [x1, y1, x2, y2] = f.box;
    if (inBox(f.box, x, y) && (x2 - x1) * (y2 - y1) < area) [area, ref] = [(x2 - x1) * (y2 - y1), f.ref];
  }
  return ref === undefined ? null : { ref, area };
}
function hitWire(ix: SideIndex, x: number, y: number, tol: number) {
  let net: number | undefined, bestD = tol;
  for (const i of ix.trackGrid.near(x, y, tol)) {
    const t = ix.tracks[i], d = segDist(x, y, t[2], t[3], t[4], t[5]) - t[6] / 2;
    if (d < bestD) [bestD, net] = [d, t[0]];
  }
  for (const i of ix.viaGrid.near(x, y, tol)) {
    const v = ix.vias[i], d = Math.hypot(x - v[1], y - v[2]) - v[3] / 2;
    if (d < bestD) [bestD, net] = [d, v[0]];
  }
  return net === undefined ? null : { net, d: bestD };
}
function hitPour(ix: SideIndex, x: number, y: number) {
  for (const z of ix.zones) if (inBox(z.box, x, y) && inPolygon(x, y, z.pts)) return z.net;
  return undefined;
}

/** What a click at a board point selects, as the selection filter (`pick`, see PICKS) allows: a pad
 * (its net, or its part), a track or via, a part's outline, a pour. Of several sides (seen through
 * the board) all count, the first one's pads first. */
export function hitBoard(ixs: SideIndex[], pick: string, x: number, y: number, tol: number): { ref?: string; net?: number } | null {
  const on = pick.split(",");
  if (on.includes("pads") || on.includes("parts")) {
    const pad = ixs.map((ix) => hitPad(ix, x, y, tol * 0.3)).find((h) => h !== null);
    if (pad && on.includes("pads") && pad.net >= 0) return { net: pad.net };
    if (pad && on.includes("parts")) return { ref: pad.ref };
  }
  if (on.includes("tracks")) {
    const wires = ixs.map((ix) => hitWire(ix, x, y, tol)).filter((w) => w !== null);
    if (wires.length) return { net: wires.reduce((a, w) => (w.d < a.d ? w : a)).net };
  }
  if (on.includes("parts")) {
    const parts = ixs.map((ix) => hitPart(ix, x, y)).filter((h) => h !== null);
    if (parts.length) return { ref: parts.reduce((a, h) => (h.area < a.area ? h : a)).ref };
  }
  if (on.includes("pours")) {
    for (const ix of ixs) {
      const net = hitPour(ix, x, y);
      if (net !== undefined) return { net };
    }
  }
  return null;
}
