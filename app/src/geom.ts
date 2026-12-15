// Fast drawing and lookup helpers: highlights are drawn as a few combined SVG paths instead of
// thousands of elements, and hit tests look items up in a grid instead of scanning everything.
import type { Box, Pad } from "./data";

const n = (v: number) => (Math.round(v * 1000) / 1000).toString();

/** "M x1 y1 L x2 y2" for many segments in one path. */
export function segmentsPath(segs: Iterable<[number, number, number, number]>): string {
  const out: string[] = [];
  for (const [x1, y1, x2, y2] of segs) out.push(`M${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}`);
  return out.join("");
}

/** Filled circles in one path. */
export function circlesPath(circles: Iterable<[number, number, number]>): string {
  const out: string[] = [];
  for (const [cx, cy, r] of circles) {
    out.push(`M${n(cx - r)} ${n(cy)}a${n(r)} ${n(r)} 0 1 0 ${n(2 * r)} 0a${n(r)} ${n(r)} 0 1 0 ${n(-2 * r)} 0`);
  }
  return out.join("");
}

/** Frames around boxes ([x1, y1, x2, y2]), `pad` outside them, in one path. */
export function framesPath(boxes: Iterable<[number, number, number, number]>, pad: number): string {
  const out: string[] = [];
  for (const [x1, y1, x2, y2] of boxes) {
    out.push(`M${n(x1 - pad)} ${n(y1 - pad)}H${n(x2 + pad)}V${n(y2 + pad)}H${n(x1 - pad)}Z`);
  }
  return out.join("");
}

/** Closed polygons from flat point lists in one path. */
export function polygonsPath(polys: Iterable<number[]>): string {
  const out: string[] = [];
  for (const pts of polys) {
    if (pts.length < 6) continue;
    out.push(`M${n(pts[0])} ${n(pts[1])}`);
    for (let i = 2; i < pts.length; i += 2) out.push(`L${n(pts[i])} ${n(pts[i + 1])}`);
    out.push("Z");
  }
  return out.join("");
}

/** Pads (rotated rectangles, ovals as rectangles, circles) in one path. */
export function padsPath(pads: Iterable<Pad>): string {
  const out: string[] = [];
  for (const p of pads) {
    const [, , shape, x, y, w, h, a] = p;
    if (shape === "circle") {
      out.push(circlesPath([[x, y, w / 2]]));
      continue;
    }
    const r = (-a * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
    const pts = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].flatMap(([dx, dy]) => [x + dx * c - dy * s, y + dx * s + dy * c]);
    out.push(polygonsPath([pts]));
  }
  return out.join("");
}

export function inBox(b: Box, x: number, y: number, margin = 0) {
  return x >= b[0] - margin && x <= b[2] + margin && y >= b[1] - margin && y <= b[3] + margin;
}

export function boxesOverlap(a: Box, b: Box) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/** Uniform grid of item indexes by bounding box, for quick "what is near this point". */
export class GridIndex {
  private cells = new Map<number, number[]>();
  constructor(private size: number) {}

  private key(ix: number, iy: number) {
    return (ix + 32768) * 65536 + (iy + 32768);
  }

  add(i: number, b: Box) {
    const s = this.size;
    for (let ix = Math.floor(b[0] / s); ix <= Math.floor(b[2] / s); ix++) {
      for (let iy = Math.floor(b[1] / s); iy <= Math.floor(b[3] / s); iy++) {
        const k = this.key(ix, iy);
        const list = this.cells.get(k);
        if (list) list.push(i);
        else this.cells.set(k, [i]);
      }
    }
  }

  /** Indexes of items whose box may lie within `r` of (x, y); may contain duplicates. */
  near(x: number, y: number, r: number): number[] {
    const s = this.size, out: number[] = [];
    for (let ix = Math.floor((x - r) / s); ix <= Math.floor((x + r) / s); ix++) {
      for (let iy = Math.floor((y - r) / s); iy <= Math.floor((y + r) / s); iy++) {
        const list = this.cells.get(this.key(ix, iy));
        if (list) for (const i of list) out.push(i);
      }
    }
    return out;
  }
}
