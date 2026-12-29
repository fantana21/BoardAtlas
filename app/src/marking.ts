// What is printed on the chips: the part number on the flat top, as real ones are marked, in place of
// what the 3D model has there (makers' logos and the like). Worked out from the 3D data alone: the
// part is looked at from above on a fine grid, which gives its flat top, the marks on it, and where
// the text fits. A mark for pin 1 (a dot in a corner, a bar along an edge) stays.
import type { Footprint, Part } from "./data";
import type { Placed } from "./scene";

export interface Marking {
  part: number; // footprint index
  back: boolean;
  lines: string[];
  size: number; // font size, mm
  wide: number; // the longest line, in font sizes
  at: [number, number]; // middle of the text on the board, mm
  height: number; // of the printed face, in the 3D data's heights
  right: [number, number]; // the way the text runs, on the board (y down)
  down: [number, number]; // and to its next line
  room: [number, number]; // the free area the text is in: along `right` and `down`, mm
  face: number[]; // the face's colour (sRGB bytes)
  patches: [number, number][][]; // what covers the old marks: rectangles on the board
  plain: [number, number][]; // some places of the face with no mark, for its colour in a picture
}

/** Whether a part is one that carries its number: ICs, transistors, diodes, by its reference's letters. */
export const isChip = (ref: string) => /^(IC|U|Q|T|TR|D|V|VT|VD)\d/i.test(ref);

/** What to print on a part: the maker's part number, or the value where that is the same in short
 * or all there is. "" for none. */
export function partNumber(p: Part | undefined): string {
  if (!p) return "";
  // without a wildcard for the packing at its end; none that stands for a field or has a wildcard inside
  const clean = (s: string | undefined) => {
    const t = (s ?? "").trim().replace(/[-/ ]*[?*]+$/, "").replace(/\s+/g, " ");
    return /[?*]|\$\{/.test(t) || !/[\p{L}\p{N}]/u.test(t) ? "" : t;
  };
  const mpn = clean(p["MANUFACTURER PART NUMBER 1"]) || clean(p.MPN), value = clean(p.value);
  return !mpn || (value.length > 3 && mpn.toLowerCase().startsWith(value.toLowerCase())) ? value : mpn;
}

export const FONT = "ui-sans-serif, system-ui, sans-serif", WEIGHT = 500;
export const LINE = 1.12; // from line to line, in font sizes
export const CAPS = 0.74; // how tall a line is
const SMALLEST = 0.3, LARGEST = 2.2, SHARE = 0.25; // font sizes: mm, and of the face's shorter side

/** The ways to set a text in one to three lines, and how good each is (1: as it is). */
export function settings(text: string): { lines: string[]; good: number }[] {
  const out = [{ lines: [text], good: 1 }];
  // where it may break: after a separator, better than between letters and digits, better than anywhere
  const cuts: [number, number][] = [];
  if (text.length < 7) return out; // short ones stay in one piece
  for (let i = 2; i <= text.length - 2; i++) {
    const a = text[i - 1], c = text[i];
    const good = /[-_/ .,#+]/.test(a) && !/[-_/ .,#+]/.test(c) ? 0.75 : /\d/.test(a) !== /\d/.test(c) && /[\p{L}\p{N}]/u.test(a + c) ? 0.68 : 0.5;
    cuts.push([i, good]);
  }
  const piece = (from: number, to?: number) => text.slice(from, to).trim();
  for (const [i, g] of cuts) {
    out.push({ lines: [piece(0, i), piece(i)], good: g });
    for (const [j, h] of cuts) if (j >= i + 2) out.push({ lines: [piece(0, i), piece(i, j), piece(j)], good: 0.65 * Math.min(g, h) });
  }
  return out;
}

/** What a part looks like from its outer side: a grid of heights and colours in its own axes. */
interface Relief {
  nx: number;
  ny: number;
  cell: number;
  x0: number; // the grid's corner, from the part's place
  y0: number;
  height: Float32Array; // outwards from the board's middle; -Infinity: nothing
  colour: Int32Array;
}

function relief(pieces: { pos: ArrayLike<number>; idx: ArrayLike<number> | null; m: number[]; rgb: number }[]): Relief | null {
  // the points in the part's axes: x, y on the board, z outwards
  const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  const all = pieces.map(({ pos, m }) => {
    const P = new Float32Array(pos.length);
    for (let i = 0; i < pos.length; i += 3)
      for (let k = 0; k < 3; k++) {
        const v = (P[i + k] = m[k] * pos[i] + m[3 + k] * pos[i + 1] + m[6 + k] * pos[i + 2] + m[9 + k]);
        if (k < 2) {
          if (v < lo[k]) lo[k] = v;
          if (v > hi[k]) hi[k] = v;
        }
      }
    return P;
  });
  const L = hi[0] - lo[0], W = hi[1] - lo[1];
  if (!(Math.min(L, W) > 0.4)) return null;
  const cell = Math.max(Math.min(L, W) / 80, Math.max(L, W) / 240);
  const nx = Math.ceil(L / cell), ny = Math.ceil(W / cell);
  const height = new Float32Array(nx * ny).fill(-Infinity), colour = new Int32Array(nx * ny).fill(-1);
  pieces.forEach(({ idx, rgb }, n) => {
    const P = all[n], count = idx ? idx.length : P.length / 3;
    for (let t = 0; t + 2 < count; t += 3) {
      const a = (idx ? idx[t] : t) * 3, b = (idx ? idx[t + 1] : t + 1) * 3, c = (idx ? idx[t + 2] : t + 2) * 3;
      const ax = (P[a] - lo[0]) / cell - 0.5, ay = (P[a + 1] - lo[1]) / cell - 0.5;
      const bx = (P[b] - lo[0]) / cell - 0.5, by = (P[b + 1] - lo[1]) / cell - 0.5;
      const cx = (P[c] - lo[0]) / cell - 0.5, cy = (P[c + 1] - lo[1]) / cell - 0.5;
      const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
      if (Math.abs(area) < 1e-9) continue; // upright
      const x1 = Math.max(0, Math.ceil(Math.min(ax, bx, cx))), x2 = Math.min(nx - 1, Math.floor(Math.max(ax, bx, cx)));
      const y1 = Math.max(0, Math.ceil(Math.min(ay, by, cy))), y2 = Math.min(ny - 1, Math.floor(Math.max(ay, by, cy)));
      for (let y = y1; y <= y2; y++)
        for (let x = x1; x <= x2; x++) {
          const u = ((bx - x) * (cy - y) - (cx - x) * (by - y)) / area, v = ((cx - x) * (ay - y) - (ax - x) * (cy - y)) / area, w = 1 - u - v;
          if (u < -1e-4 || v < -1e-4 || w < -1e-4) continue;
          const z = u * P[a + 2] + v * P[b + 2] + w * P[c + 2], at = y * nx + x;
          if (z > height[at] + 1e-4) {
            height[at] = z;
            colour[at] = rgb;
          }
        }
    }
  });
  return { nx, ny, cell, x0: lo[0], y0: lo[1], height, colour };
}

interface Face {
  z: number;
  top: number; // of the marks on it
  colour: number;
  usable: Uint8Array; // where text may go
  old: Uint8Array; // the marks to cover
  plain: Uint8Array;
  short: number; // its shorter side, in cells
}

/** Marks lie flat on the face or stand out of it (or are cut into it) by no more than this, mm. */
const MARK = 0.16;

/** The flat face at a height, with its marks sorted into those to cover and those that stay. */
function faceAt(r: Relief, z: number): Face {
  const { nx, ny, height, colour } = r, n = nx * ny;
  const counts = new Map<number, number>();
  const level = new Uint8Array(n);
  for (let i = 0; i < n; i++)
    if (Math.abs(height[i] - z) < 0.012) {
      level[i] = 1;
      counts.set(colour[i], (counts.get(colour[i]) ?? 0) + 1);
    }
  const main = [...counts].sort((p, q) => q[1] - p[1])[0][0];
  const plain = new Uint8Array(n), odd = new Uint8Array(n);
  for (let i = 0; i < n; i++)
    if (level[i] && colour[i] === main) plain[i] = 1;
    else if (Math.abs(height[i] - z) < MARK) odd[i] = 1;
  const usable = plain.slice(), old = new Uint8Array(n);
  // the marks, piece by piece
  const seen = new Uint8Array(n), marks: { cells: number[]; box: number[]; edge: boolean }[] = [];
  for (let s = 0; s < n; s++) {
    if (!odd[s] || seen[s]) continue;
    const cells = [s], box = [nx, ny, -1, -1];
    let edge = false;
    seen[s] = 1;
    for (let q = 0; q < cells.length; q++) {
      const x = cells[q] % nx, y = (cells[q] - x) / nx;
      box[0] = Math.min(box[0], x);
      box[1] = Math.min(box[1], y);
      box[2] = Math.max(box[2], x);
      box[3] = Math.max(box[3], y);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const u = x + dx, v = y + dy, k = v * nx + u;
          if (u < 0 || v < 0 || u >= nx || v >= ny || (!plain[k] && !odd[k])) edge = true; // it reaches the face's rim
          else if (odd[k] && !seen[k]) {
            seen[k] = 1;
            cells.push(k);
          }
        }
    }
    marks.push({ cells, box, edge });
  }
  // the face's own extent
  const ext = [nx, ny, -1, -1];
  for (let i = 0; i < n; i++)
    if (plain[i]) {
      const x = i % nx, y = (i - x) / nx;
      ext[0] = Math.min(ext[0], x);
      ext[1] = Math.min(ext[1], y);
      ext[2] = Math.max(ext[2], x);
      ext[3] = Math.max(ext[3], y);
    }
  const fw = ext[2] - ext[0] + 1, fh = ext[3] - ext[1] + 1, short = Math.min(fw, fh);
  let top = z;
  for (const m of marks) {
    if (m.edge) continue; // a rounded rim, a bar along the edge
    const [x1, y1, x2, y2] = m.box, w = x2 - x1 + 1, h = y2 - y1 + 1, size = Math.max(w, h);
    const inX = Math.min((x1 + x2 + 1) / 2 - ext[0], ext[2] + 1 - (x1 + x2 + 1) / 2), inY = Math.min((y1 + y2 + 1) / 2 - ext[1], ext[3] + 1 - (y1 + y2 + 1) / 2);
    const alone = marks.every((o) => o === m || o.edge || o.box[0] > x2 + size / 2 || o.box[2] < x1 - size / 2 || o.box[1] > y2 + size / 2 || o.box[3] < y1 - size / 2);
    const dot = size < 0.3 * short && Math.min(w, h) > 0.7 * size && inX < 0.3 * fw && inY < 0.4 * fh && alone;
    const bar = (w > 0.75 * fw && h < 0.35 * fh) || (h > 0.75 * fh && w < 0.35 * fw);
    if (dot || (bar && Math.min(inX, inY) < 0.25 * Math.min(fw, fh))) continue;
    for (const c of m.cells) {
      old[c] = usable[c] = 1;
      if (height[c] > top) top = height[c];
    }
  }
  return { z, top, colour: main, usable, old, plain, short };
}

interface Way { lines: string[]; good: number; wide: number }

/** The settings worth trying: none that another one beats in both width and looks. */
function worthwhile(text: string, width: (s: string) => number): Way[] {
  const out: Way[] = [];
  const all = settings(text).map((s): Way => ({ ...s, wide: Math.max(...s.lines.map(width)) })).sort((p, q) => p.wide - q.wide || q.good - p.good);
  for (const w of all) if (!out.some((o) => o.lines.length === w.lines.length && o.good >= w.good)) out.push(w);
  return out;
}

interface Fit { score: number; size: number; way: Way; x: number; y: number; w: number; h: number }

/** The best text on a face: which lines, how large, and where (in cells). Turned: it runs along the
 * grid's second axis. */
function fitText(r: Relief, { usable, short }: Face, ways: Way[], turned: boolean): Fit | null {
  const { nx, ny, cell } = r, largest = Math.min(LARGEST, SHARE * short * cell);
  let best: Fit | null = null;
  const known = new Map<number, { score: number; size: number; way: Way } | null>(); // by the free area's size
  const inside = (w: number, h: number) => {
    const key = w * 1024 + h;
    let q = known.get(key);
    if (q !== undefined) return q;
    q = null;
    const along = (turned ? h : w) * cell, across = (turned ? w : h) * cell;
    for (const way of ways) {
      const size = Math.min((along * 0.88) / way.wide, (across * 0.76) / ((way.lines.length - 1) * LINE + CAPS), largest);
      const score = size * way.good;
      if (size >= SMALLEST && (!q || score > q.score)) q = { score, size, way };
    }
    known.set(key, q);
    return q;
  };
  // all free rectangles that cannot grow (by the bars over each row)
  const bars = new Int32Array(nx), stack = new Int32Array(nx + 1), far = Math.hypot(nx, ny);
  for (let y = 0; y < ny; y++) {
    let deep = 0;
    for (let x = 0; x < nx; x++) bars[x] = usable[y * nx + x] ? bars[x] + 1 : 0;
    for (let x = 0; x <= nx; x++) {
      const bar = x < nx ? bars[x] : 0;
      while (deep && bars[stack[deep - 1]] >= bar) {
        const h = bars[stack[--deep]], from = deep ? stack[deep - 1] + 1 : 0, w = x - from;
        if (h < 3 || w < 3 || (y + 1 < ny && grows(usable, (y + 1) * nx + from, w))) continue;
        const q = inside(w, h);
        if (!q) continue;
        // rather in the middle, and with room above and below
        const score = q.score * (1 - (0.3 * Math.hypot(from + w / 2 - nx / 2, y + 1 - h / 2 - ny / 2)) / far) * (1 + (0.25 * (turned ? w : h)) / short);
        if (!best || score > best.score) best = { ...q, score, x: from, y: y + 1 - h, w, h };
      }
      stack[deep++] = x;
    }
  }
  return best;
}

/** Whether all these cells are free. */
function grows(usable: Uint8Array, from: number, n: number): boolean {
  for (let i = from; i < from + n; i++) if (!usable[i]) return false;
  return true;
}

/** The cells to cover as few rectangles, in cells: x, y, width, height. */
function rectangles(on: Uint8Array, nx: number, ny: number): number[][] {
  const out: number[][] = [], left = on.slice();
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++) {
      if (!left[y * nx + x]) continue;
      let w = 1, h = 1;
      while (x + w < nx && left[y * nx + x + w]) w++;
      grow: for (; y + h < ny; h++) for (let k = 0; k < w; k++) if (!left[(y + h) * nx + x + k]) break grow;
      for (let j = 0; j < h; j++) left.fill(0, (y + j) * nx + x, (y + j) * nx + x + w);
      out.push([x, y, w, h]);
    }
  return out;
}

type Print = { lines: string[]; size: number; wide: number; cx: number; cy: number; w: number; h: number; z: number; colour: number; rects: number[][]; plain: [number, number][] };

/** The flat faces at the heights with the most to see (in steps of 0.02 mm). */
function faces(r: Relief): Face[] {
  const bins = new Map<number, [number, number]>(); // how many cells, and their heights' sum
  for (const z of r.height) {
    if (z === -Infinity) continue;
    const k = Math.round(z * 50), b = bins.get(k);
    if (b) {
      b[0]++;
      b[1] += z;
    } else bins.set(k, [1, z]);
  }
  const most = [...bins.values()].sort((p, q) => q[0] - p[0]);
  return most.slice(0, 4).filter(([n]) => n > most[0][0] * 0.1).map(([n, sum]) => faceAt(r, sum / n));
}

function print(r: Relief, all: Face[], text: string, turned: boolean, measure: (s: string) => number): Print | null {
  if (!dark(all[0].colour)) return null; // mostly a lens, a window, a metal lid
  const { nx, ny, cell } = r;
  const ways = worthwhile(text, measure);
  let best: { fit: Fit; face: Face } | null = null;
  for (const face of all) {
    if (!dark(face.colour)) continue;
    const fit = fitText(r, face, ways, turned);
    if (fit && (!best || fit.score > best.fit.score * 1.02)) best = { fit, face };
  }
  if (!best) return null;
  const { fit, face } = best;
  // the marks, wider than seen (their thinnest strokes fall between the cells), as far as the face goes
  const wide = new Uint8Array(nx * ny), by = Math.min(4, Math.max(1, Math.round(0.25 / cell)));
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++)
      if (face.old[y * nx + x])
        for (let v = Math.max(0, y - by); v <= Math.min(ny - 1, y + by); v++) for (let u = Math.max(0, x - by); u <= Math.min(nx - 1, x + by); u++) if (face.usable[v * nx + u]) wide[v * nx + u] = 1;
  // where the face shows its plain colour: spread over it, away from marks and rims
  const spots: [number, number][] = [], calm = (x: number, y: number) => {
    for (let v = y - 2; v <= y + 2; v++) for (let u = x - 2; u <= x + 2; u++) if (u < 0 || v < 0 || u >= nx || v >= ny || !face.plain[v * nx + u] || wide[v * nx + u]) return false;
    return true;
  };
  const step = Math.max(1, Math.floor(Math.min(nx, ny) / 12));
  for (let y = step >> 1; y < ny; y += step) for (let x = step >> 1; x < nx; x += step) if (calm(x, y)) spots.push([r.x0 + (x + 0.5) * cell, r.y0 + (y + 0.5) * cell]);
  return {
    lines: fit.way.lines, size: fit.size, wide: fit.way.wide, cx: r.x0 + (fit.x + fit.w / 2) * cell, cy: r.y0 + (fit.y + fit.h / 2) * cell, w: fit.w * cell, h: fit.h * cell,
    z: face.top, colour: face.colour, rects: rectangles(wide, nx, ny).map(([x, y, w, h]) => [r.x0 + x * cell, r.y0 + y * cell, w * cell, h * cell]), plain: spots,
  };
}

const dark = (rgb: number) => ((rgb >> 16) & 255) * 0.3 + ((rgb >> 8) & 255) * 0.59 + (rgb & 255) * 0.11 < 140;

/** The way a chip's text runs, seen from its outer side in its own axes (y down): along its two rows
 * of pins with pin 1 at the left; else along its longer side with pin 1 at the left, or on a square
 * one with pin 1 at the upper left. */
export function reads(pins: { name: string; x: number; y: number }[], length: number, width: number): [number, number] {
  if (!pins.length) return length >= width ? [1, 0] : [0, -1];
  const mid = (k: "x" | "y") => (Math.min(...pins.map((p) => p[k])) + Math.max(...pins.map((p) => p[k]))) / 2;
  const cx = mid("x"), cy = mid("y"), at = pins.map((p) => [p.x - cx, p.y - cy]);
  const [ox, oy] = at[Math.max(0, pins.findIndex((p) => /^A?0*1$/i.test(p.name)))]; // pin 1
  const farX = Math.max(...at.map(([x]) => Math.abs(x))), farY = Math.max(...at.map(([, y]) => Math.abs(y)));
  const rim = at.filter(([x, y]) => Math.abs(x) > 0.4 * farX || Math.abs(y) > 0.4 * farY); // not the pad under it
  const share = (k: 0 | 1, far: number) => rim.filter((p) => Math.abs(p[k]) > 0.75 * far).length / Math.max(rim.length, 1);
  const inX = share(1, farY) > 0.9, inY = share(0, farX) > 0.9; // all pins at the upper and lower side: rows along x
  let along: 0 | 1 | null = null;
  if (pins.length === 2) along = farX >= farY ? 0 : 1;
  else if (inX !== inY) along = inX ? 0 : 1;
  else if (Math.max(length, width) > 1.15 * Math.min(length, width)) along = length > width ? 0 : 1;
  if (along === 0) return [ox > 0 ? -1 : 1, 0];
  if (along === 1) return [0, oy > 0 ? -1 : 1];
  return ox <= 0 ? (oy <= 0 ? [1, 0] : [0, -1]) : oy <= 0 ? [0, 1] : [-1, 0];
}

/** What to print on every chip that has room for it. `measure`: a text's width at font size 1. */
export function markings(footprints: Footprint[], parts: Record<string, Part>, placed: Placed[], measure: (s: string) => number): Marking[] {
  const byPart = new Map<number, Placed[]>();
  for (const p of placed) if (p.part > 0) byPart.set(p.part, [...(byPart.get(p.part) ?? []), p]);
  const meshes = new Map<ArrayLike<number>, number>(), shapes = new Map<string, { r: Relief; all: Face[] } | null>(), known = new Map<string, Print | null>(), widths = new Map<string, number>();
  const width = (s: string) => {
    let w = widths.get(s);
    if (w === undefined) widths.set(s, (w = measure(s)));
    return w;
  };
  const out: Marking[] = [];
  for (const [part, pieces] of byPart) {
    const f = footprints[part - 1], text = isChip(f.ref) ? partNumber(parts[f.ref]) : "";
    if (!text) continue;
    const back = f.side === "B";
    // the part's axes on the board, the first the one closest to the board's x
    const a = ((((f.rot + 45) % 90) + 90) % 90 - 45) * (Math.PI / 180), c = Math.cos(a), s = Math.sin(a);
    const u: [number, number] = [c, -s], v: [number, number] = [s, c];
    const local = pieces.map((p) => {
      const m = p.m, col = (k: number, w: number) => {
        const x = m[k * 4] - w * f.x, y = m[k * 4 + 2] - w * f.y, z = m[k * 4 + 1];
        return [x * u[0] + y * u[1], x * v[0] + y * v[1], back ? -z : z];
      };
      let id = meshes.get(p.pos);
      if (id === undefined) meshes.set(p.pos, (id = meshes.size));
      return { id, pos: p.pos, idx: p.idx, m: [...col(0, 0), ...col(1, 0), ...col(2, 0), ...col(3, 1)], rgb: (p.rgb[0] << 16) | (p.rgb[1] << 8) | p.rgb[2] };
    });
    // parts of a kind are looked at once
    const kind = local.map((l) => `${l.id}:${l.rgb}:${l.m.map((x) => Math.round(x * 200)).join()}`).join("|");
    let look = shapes.get(kind);
    if (look === undefined) {
      const r = relief(local);
      shapes.set(kind, (look = r && { r, all: faces(r) }));
    }
    if (!look) continue;
    // on the back, seen from below: x the other way round
    const side = back ? -1 : 1, pins = f.pads.map((q) => ({ name: q[1], x: side * ((q[3] - f.x) * u[0] + (q[4] - f.y) * u[1]), y: (q[3] - f.x) * v[0] + (q[4] - f.y) * v[1] }));
    const [rx, ry] = reads(pins, look.r.nx, look.r.ny), key = `${text}|${ry !== 0}|${kind}`;
    let p = known.get(key);
    if (p === undefined) known.set(key, (p = print(look.r, look.all, text, ry !== 0, width)));
    if (!p) continue;
    const on = (x: number, y: number): [number, number] => [f.x + x * u[0] + y * v[0], f.y + x * u[1] + y * v[1]];
    const way = (x: number, y: number): [number, number] => [x * side * u[0] + y * v[0], x * side * u[1] + y * v[1]];
    const right = way(rx, ry), down = way(-ry, rx);
    out.push({
      part: part - 1, back, lines: p.lines, size: p.size, wide: p.wide, at: on(p.cx, p.cy), height: back ? -p.z : p.z, right, down, room: ry ? [p.h, p.w] : [p.w, p.h],
      face: [(p.colour >> 16) & 255, (p.colour >> 8) & 255, p.colour & 255],
      patches: p.rects.map(([x, y, w, h]) => [on(x, y), on(x + w, y), on(x + w, y + h), on(x, y + h)]), plain: p.plain.map(([x, y]) => on(x, y)),
    });
  }
  return out;
}

/** The colour to print in on a face of this colour (sRGB bytes): a laser's light grey. */
export const ink = (face: number[]) => (face[0] * 0.3 + face[1] * 0.59 + face[2] * 0.11 > 80 ? [234, 234, 230] : [204, 204, 199]);
