// The picture diff: the older and the newer version of a schematic sheet or board side drawn as
// one, what both have in grey, what only the older has in red, what only the newer has in green,
// parts that changed framed yellow and parts that moved blue. Drawn by the normal schematic and
// board views (see PanZoom's paint), so selecting and cross-probing work as always.
import { GitCompare, X } from "lucide-react";
import { useEffect } from "react";
import { gunzipText, type Model } from "./data";
import type { Bitmap } from "./raster";
import { compareUrl, onServer, useServerVersions, VersionSelect } from "./server";
import { IconButton, Segmented } from "./ui";

type Box = [number, number, number, number];
type Side = "F" | "B";

/** The older version's drawings, put into a comparison page by the BoardAtlas server. */
interface Older {
  label: string;
  newer?: string; // the newer version's name, as the server calls it
  sheets: { name: string; file?: string; path: string; page: string; w: number; h: number; svg: number; symbols?: [string, number, number, number, number][];
           labels?: [number, string, string, number, number][] }[];
  board: { bbox: Box | null; sides: Record<Side, { layers: [string, number][]; w: number; h: number }> | null };
  footprints: [string, Side, Box][];
  svgs: string[];
}

declare global {
  interface Window {
    KV_OLD?: Older;
  }
}

export const canDiff = () => !!window.KV_OLD?.svgs?.length;

// ------------------------------------------------------------------ drawings as images
const images = new Map<string, Promise<HTMLImageElement | null>>();
/** Several SVGs of one page drawn on top of each other, as an image (null: nothing to draw). */
function drawing(older: boolean, ids: number[]): Promise<HTMLImageElement | null> {
  const key = `${older}:${ids.join(",")}`;
  let p = images.get(key);
  if (!p) {
    const source = older ? window.KV_OLD!.svgs : window.KV_SVGS!;
    p = ids.length === 0 ? Promise.resolve(null) : Promise.all(ids.map((i) => gunzipText(source[i]))).then(async (texts) => {
      let head = "";
      const bodies = texts.map((t) => {
        const start = t.indexOf("<svg"), end = t.indexOf(">", start) + 1;
        head ||= t.slice(start, end);
        return t.slice(end, t.lastIndexOf("</svg>"));
      });
      const img = new Image();
      img.src = URL.createObjectURL(new Blob([head + bodies.join("") + "</svg>"], { type: "image/svg+xml" }));
      await img.decode();
      return img;
    }).catch(() => null);
    images.set(key, p);
  }
  return p;
}

// lines in both versions, only in the older one, only in the newer one
const LOOK = {
  light: { bg: [255, 255, 255], same: [82, 82, 91], gone: [220, 38, 38], added: [5, 150, 105] },
  dark: { bg: [11, 13, 16], same: [161, 161, 170], gone: [248, 113, 113], added: [52, 211, 153] },
};
const YELLOW = [202, 138, 4]; // a part that changed (value, footprint, ...): framed only
const BLUE = [59, 130, 246]; // a part that moved (and changed nothing else)

/** A sheet's symbols keyed by reference and the how-manieth unit of it, to match them across versions. */
function keyed(symbols: [string, number, number, number, number][]): [string, string, Box][] {
  const seen = new Map<string, number>();
  return symbols.map(([r, x1, y1, x2, y2]) => {
    const k = seen.get(r) ?? 0;
    seen.set(r, k + 1);
    return [`${r}#${k}`, r, [x1, y1, x2, y2]];
  });
}

/** A connected piece of what is drawn in one version only (cells of half a millimetre: a word, a
 *  symbol, a line). */
interface Piece {
  old: boolean; // only in the older version (else only in the newer)
  cells: number[];
  x1: number; // pixels
  y1: number;
  x2: number;
  y2: number;
  ink: number; // its pixels
  done: boolean;
}

/** What only moved, or only got another value, is not red and green: it is drawn as it is now, and
 *  nothing is left where it was. Decided per piece as a whole, so no piece is cut in two.
 *  - A part that moved (the same symbol): the pieces about it that the other version has at its
 *    other place, shifted by its move (its body, pins, texts).
 *  - A part that changed a value (or another field): text-sized pieces about it.
 *  - Texts, labels and drawings dragged elsewhere on the sheet: a piece only in the older version
 *    that turns up, the same shape, only in the newer one. */
async function quiet(o: Uint8ClampedArray, n: Uint8ClampedArray, W: number, H: number, v: View,
                     moves: Move[], older: Part, newer: Part) {
  const ink = (a: Uint8ClampedArray, i: number) => Math.min(a[i], a[i + 1], a[i + 2]) <= 224; // as blend: 0.12
  const only = (old: boolean, i: number) => (old ? ink(o, i) && !ink(n, i) : ink(n, i) && !ink(o, i));
  const same = (i: number) => {
    o[i] = n[i];
    o[i + 1] = n[i + 1];
    o[i + 2] = n[i + 2];
  };
  const c = Math.max(2, Math.round(0.5 * v.s)), cw = Math.ceil(W / c), chh = Math.ceil(H / c);
  const mm = (px: number) => px / v.s;

  // the pieces of either version alone
  const cut = (old: boolean): [Piece[], Int32Array] => {
    const id = new Int32Array(cw * chh), count = new Int32Array(cw * chh);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (!only(old, (y * W + x) * 4)) continue;
        const k = Math.floor(y / c) * cw + Math.floor(x / c);
        id[k] = -1;
        count[k]++;
      }
    }
    const pieces: Piece[] = [];
    for (let k0 = 0; k0 < id.length; k0++) {
      if (id[k0] !== -1) continue;
      const p: Piece = { old, cells: [], x1: W, y1: H, x2: 0, y2: 0, ink: 0, done: false };
      pieces.push(p);
      id[k0] = pieces.length;
      const queue = [k0];
      while (queue.length) {
        const k = queue.pop()!, cx = k % cw, cy = (k - cx) / cw;
        p.cells.push(k);
        p.ink += count[k];
        p.x1 = Math.min(p.x1, cx * c); p.y1 = Math.min(p.y1, cy * c);
        p.x2 = Math.max(p.x2, Math.min(W, cx * c + c) - 1); p.y2 = Math.max(p.y2, Math.min(H, cy * c + c) - 1);
        for (let ey = -1; ey <= 1; ey++) {
          for (let ex = -1; ex <= 1; ex++) {
            const X = cx + ex, Y = cy + ey;
            if (X >= 0 && Y >= 0 && X < cw && Y < chh && id[Y * cw + X] === -1) {
              id[Y * cw + X] = pieces.length;
              queue.push(Y * cw + X);
            }
          }
        }
      }
    }
    return [pieces, id];
  };
  const [gone, goneId] = cut(true), [come, comeId] = cut(false);
  const each = (p: Piece, f: (i: number, x: number, y: number) => void) => {
    for (const k of p.cells) {
      const cx = k % cw, cy = (k - cx) / cw;
      for (let y = cy * c; y < Math.min(H, cy * c + c); y++) {
        for (let x = cx * c; x < Math.min(W, cx * c + c); x++) {
          const i = (y * W + x) * 4;
          if (only(p.old, i)) f(i, x, y);
        }
      }
    }
  };
  const settle = (p: Piece) => {
    each(p, (i) => same(i));
    p.done = true;
  };
  const px = (b: Box, m: number) => [
    Math.max(0, Math.floor((b[0] - m - v.x) * v.s)), Math.max(0, Math.floor((b[1] - m - v.y) * v.s)),
    Math.min(W - 1, Math.ceil((b[2] + m - v.x) * v.s)), Math.min(H - 1, Math.ceil((b[3] + m - v.y) * v.s)),
  ];
  /** The pieces that reach into an area (mm). */
  const around = (pieces: Piece[], id: Int32Array, b: Box, m: number) => {
    const r = px(b, m), found = new Set<Piece>();
    if (r[0] > r[2] || r[1] > r[3]) return [];
    for (let cy = Math.floor(r[1] / c); cy <= Math.floor(r[3] / c); cy++) {
      for (let cx = Math.floor(r[0] / c); cx <= Math.floor(r[2] / c); cx++) {
        const k = id[cy * cw + cx];
        if (k > 0 && !pieces[k - 1].done) found.add(pieces[k - 1]);
      }
    }
    return [...found];
  };
  const w = (p: Piece) => mm(p.x2 - p.x1 + 1), h = (p: Piece) => mm(p.y2 - p.y1 + 1);
  // a text, a symbol or a drawing: not a bare line or a junction dot (rewiring stays red and green)
  const solid = (p: Piece, most: number) => Math.min(w(p), h(p)) >= 0.6 && Math.max(w(p), h(p)) >= 1.2
    && Math.max(w(p), h(p)) <= most && p.ink >= 0.06 * (p.x2 - p.x1 + 1) * (p.y2 - p.y1 + 1);

  // each version's whole sheet drawn once at this scale (if not too big), to look things up shifted
  const whole = new Map<HTMLImageElement, { d: Uint8ClampedArray; w: number; h: number } | null>();
  const sheetOf = (img: HTMLImageElement, part: Part) => {
    if (!whole.has(img)) {
      const sw = Math.ceil(part.w * v.s), sh = Math.ceil(part.h * v.s);
      if (sw * sh > 4e6) whole.set(img, null);
      else {
        const cv = document.createElement("canvas");
        cv.width = sw;
        cv.height = sh;
        const ctx = cv.getContext("2d", { willReadFrequently: true })!;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, sw, sh);
        ctx.drawImage(img, 0, 0, sw, sh);
        whole.set(img, { d: ctx.getImageData(0, 0, sw, sh).data, w: sw, h: sh });
      }
    }
    return whole.get(img)!;
  };
  /** The other version's drawing, shifted by (dx, dy) mm, over an area of the canvas (pixels). */
  const aside = (img: HTMLImageElement, part: Part, r: number[], dx: number, dy: number) => {
    const all = sheetOf(img, part);
    if (all) { // ink at or next to a canvas pixel, looked up in the whole sheet
      const ox = (v.x - dx) * v.s, oy = (v.y - dy) * v.s;
      return (x: number, y: number) => {
        const X0 = Math.round(x + ox), Y0 = Math.round(y + oy);
        for (const [ex, ey] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]]) {
          const X = X0 + ex, Y = Y0 + ey;
          if (X >= 0 && Y >= 0 && X < all.w && Y < all.h && ink(all.d, (Y * all.w + X) * 4)) return true;
        }
        return false;
      };
    }
    const pw = r[2] - r[0] + 1, ph = r[3] - r[1] + 1;
    const cv = document.createElement("canvas");
    cv.width = pw;
    cv.height = ph;
    const ctx = cv.getContext("2d", { willReadFrequently: true })!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, pw, ph);
    ctx.setTransform(v.s, 0, 0, v.s, (dx - v.x) * v.s - r[0], (dy - v.y) * v.s - r[1]);
    ctx.drawImage(img, 0, 0, part.w, part.h);
    const data = ctx.getImageData(0, 0, pw, ph).data;
    return (x: number, y: number) => { // ink at or next to a canvas pixel
      for (const [ex, ey] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const X = x + ex - r[0], Y = y + ey - r[1];
        if (X >= 0 && Y >= 0 && X < pw && Y < ph && ink(data, (Y * pw + X) * 4)) return true;
      }
      return false;
    };
  };

  // parts that moved
  const moved = moves.filter((m) => m.moved);
  if (moved.length) {
    const [imgO, imgN] = await Promise.all([drawing(true, older.ids), drawing(false, newer.ids)]);
    if (imgO && imgN) {
      for (const m of moved) {
        const at: Box = [m.box[0] + m.dx, m.box[1] + m.dy, m.box[2] + m.dx, m.box[3] + m.dy]; // the new place
        // the same part? its body's lines from the other version turn up at its other place
        const seen = (r: number[]) => r[0] <= r[2] && r[1] <= r[3];
        const [bodyAt, bodyImg, other, dx, dy, part] = seen(px(at, 0))
          ? [px(at, 0), imgO, n, m.dx, m.dy, older] as const : [px(m.box, 0), imgN, o, -m.dx, -m.dy, newer] as const;
        if (!seen(bodyAt) && !m.label) continue;
        const has = m.label ? () => false : aside(bodyImg, part, bodyAt, dx, dy);
        let body = 0, found = 0;
        for (let y = bodyAt[1]; y <= bodyAt[3]; y++) {
          for (let x = bodyAt[0]; x <= bodyAt[2]; x++) {
            if (!has(x, y)) continue;
            body++;
            let near = false;
            for (const [ex, ey] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]]) {
              const X = x + ex, Y = y + ey;
              if (X >= 0 && Y >= 0 && X < W && Y < H && ink(other, (Y * W + X) * 4)) near = true;
            }
            if (near) found++;
          }
        }
        if (!m.label && (body < 8 || found < 0.8 * body)) continue; // another part that took over the reference
        for (const [pieces, id, img, prt, b, sx, sy] of [
          [come, comeId, imgO, older, at, m.dx, m.dy], // here now: the older version had it at the old place
          [gone, goneId, imgN, newer, m.box, -m.dx, -m.dy], // here before: the newer version has it at the new place
        ] as const) {
          const ps = around(pieces, id, b, m.label ? 0.5 : 6); // (on screen: the drawing aside is at most the screen)
          if (!ps.length) continue;
          const r = [Math.min(...ps.map((p) => p.x1)), Math.min(...ps.map((p) => p.y1)), Math.max(...ps.map((p) => p.x2)), Math.max(...ps.map((p) => p.y2))];
          const there = aside(img, prt, r, sx, sy);
          for (const p of ps) {
            const hit: number[] = [];
            let all = 0;
            each(p, (i, x, y) => {
              all++;
              if (there(x, y)) hit.push(i, x, y);
            });
            if (hit.length / 3 >= 0.85 * all) settle(p);
            else if (hit.length) {
              // the part with lines that really changed attached (new wiring): only within its own
              // outline (pins included), what moved with it where all around moved too; outside it,
              // nothing (new wiring stays red and green, and no piece is cut but at the pins' ends)
              const box = px(b, 0.5);
              const inBox = (x: number, y: number) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
              // its strokes (8-connected): small ones (a letter, a dot) whole or not at all, wherever they are
              const anyHit = new Set<number>();
              for (let k = 0; k < hit.length; k += 3) anyHit.add(hit[k]);
              const mine = new Set<number>(), small = new Set<number>(), looked0 = new Set<number>();
              each(p, (i) => mine.add(i));
              for (const i0 of mine) {
                if (looked0.has(i0)) continue;
                looked0.add(i0);
                const stroke = [i0], queue = [i0];
                let x1 = W, y1 = H, x2 = 0, y2 = 0, moving = 0;
                while (queue.length) {
                  const i = queue.pop()!, x = (i / 4) % W, y = Math.floor(i / 4 / W);
                  x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y);
                  if (anyHit.has(i)) moving++;
                  for (let ey = -1; ey <= 1; ey++) {
                    for (let ex = -1; ex <= 1; ex++) {
                      const X = x + ex, Y = y + ey, j = (Y * W + X) * 4;
                      if (X >= 0 && Y >= 0 && X < W && Y < H && mine.has(j) && !looked0.has(j)) {
                        looked0.add(j);
                        stroke.push(j);
                        queue.push(j);
                      }
                    }
                  }
                }
                if (Math.max(mm(x2 - x1 + 1), mm(y2 - y1 + 1)) > 3) continue;
                for (const i of stroke) small.add(i);
                if (moving >= 0.85 * stroke.length) for (const i of stroke) same(i);
              }
              // larger strokes (its outline, with a line attached): within the outline only
              const matched = new Set<number>();
              for (let k = 0; k < hit.length; k += 3) if (inBox(hit[k + 1], hit[k + 2]) && !small.has(hit[k])) matched.add(hit[k]);
              const settled: number[] = [];
              for (let k = 0; k < hit.length; k += 3) {
                if (!matched.has(hit[k])) continue;
                let inked = 0, moving = 0;
                for (let ey = -2; ey <= 2; ey++) {
                  for (let ex = -2; ex <= 2; ex++) {
                    const X = hit[k + 1] + ex, Y = hit[k + 2] + ey;
                    if (X < 0 || Y < 0 || X >= W || Y >= H || !inBox(X, Y)) continue;
                    const j = (Y * W + X) * 4;
                    if (!only(p.old, j) || small.has(j)) continue;
                    inked++;
                    if (matched.has(j)) moving++;
                  }
                }
                if (moving >= 0.8 * inked) settled.push(hit[k]);
              }
              for (const i of settled) same(i);
              // specks left inside the outline
              const rest = new Set<number>();
              each(p, (i, x, y) => inBox(x, y) && !small.has(i) && rest.add(i));
              const looked = new Set<number>();
              for (const i0 of rest) {
                if (looked.has(i0)) continue;
                looked.add(i0);
                const speck = [i0], queue = [i0];
                while (queue.length && speck.length <= 6) {
                  const i = queue.pop()!, x = (i / 4) % W, y = Math.floor(i / 4 / W);
                  for (let ey = -1; ey <= 1; ey++) {
                    for (let ex = -1; ex <= 1; ex++) {
                      const X = x + ex, Y = y + ey, j = (Y * W + X) * 4;
                      if (X >= 0 && Y >= 0 && X < W && Y < H && rest.has(j) && !looked.has(j)) {
                        looked.add(j);
                        speck.push(j);
                        queue.push(j);
                      }
                    }
                  }
                }
                const edge = speck.some((i) => { const x = (i / 4) % W, y = Math.floor(i / 4 / W); return x <= box[0] || x >= box[2] || y <= box[1] || y >= box[3]; });
                if (speck.length <= 6 && !queue.length && !edge && settled.length) for (const i of speck) same(i);
              }
            }
          }
        }
      }
    }
  }

  // parts that changed a value (or another field): the texts about them as they are now
  for (const m of moves.filter((x) => x.changed)) {
    const at: Box = [m.box[0] + m.dx, m.box[1] + m.dy, m.box[2] + m.dx, m.box[3] + m.dy];
    for (const b of m.moved ? [at, m.box] : [at]) {
      const R = px(b, 15);
      for (const [pieces, id] of [[gone, goneId], [come, comeId]] as const) {
        for (const p of around(pieces, id, b, 10)) { // its value and reference can sit a few mm away
          // a text about it (a single narrow letter, like the 1 of 100nF, too)
          const letter = Math.max(w(p), h(p)) <= 2;
          if ((letter || solid(p, 25)) && p.x1 >= R[0] && p.y1 >= R[1] && p.x2 <= R[2] && p.y2 <= R[3]) settle(p);
        }
      }
    }
  }

  // texts, labels and drawings dragged elsewhere: the same shape, gone here and come there
  const left = gone.filter((p) => !p.done && solid(p, 60)), arrived = come.filter((p) => !p.done && solid(p, 60));
  if (!left.length || !arrived.length || left.length * arrived.length > 200000) return;
  const inkNear = (a: Uint8ClampedArray, x: number, y: number) => {
    for (const [ex, ey] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const X = x + ex, Y = y + ey;
      if (X >= 0 && Y >= 0 && X < W && Y < H && ink(a, (Y * W + X) * 4)) return true;
    }
    return false;
  };
  const fits = (p: Piece, to: Uint8ClampedArray, dx: number, dy: number) => {
    let all = 0, found = 0;
    each(p, (_, x, y) => {
      all++;
      if (inkNear(to, x + dx, y + dy)) found++;
    });
    return all >= 6 && found >= 0.9 * all;
  };
  for (const g of left) {
    const gw = g.x2 - g.x1, gh = g.y2 - g.y1, gx = (g.x1 + g.x2) / 2, gy = (g.y1 + g.y2) / 2;
    const candidates = arrived.filter((a) => !a.done && Math.abs(a.x2 - a.x1 - gw) <= Math.max(2 * c, 0.1 * gw)
      && Math.abs(a.y2 - a.y1 - gh) <= Math.max(2 * c, 0.1 * gh) && Math.abs(a.ink - g.ink) <= 0.2 * g.ink)
      .sort((a, b) => Math.hypot((a.x1 + a.x2) / 2 - gx, (a.y1 + a.y2) / 2 - gy) - Math.hypot((b.x1 + b.x2) / 2 - gx, (b.y1 + b.y2) / 2 - gy))
      .slice(0, 6);
    for (const a of candidates) {
      const dx = Math.round((a.x1 + a.x2) / 2 - gx), dy = Math.round((a.y1 + a.y2) / 2 - gy);
      if (!fits(g, n, dx, dy) || !fits(a, o, -dx, -dy)) continue;
      settle(g);
      settle(a);
      break;
    }
  }
}

/** Two drawings of the same area as one: each pixel by how much ink it has in either. */
function blend(older: Uint8ClampedArray, newer: Uint8ClampedArray, out: Uint8ClampedArray, dark: boolean) {
  const { bg, same, gone, added } = dark ? LOOK.dark : LOOK.light;
  for (let i = 0; i < out.length; i += 4) {
    let o = 1 - Math.min(older[i], older[i + 1], older[i + 2]) / 255;
    let n = 1 - Math.min(newer[i], newer[i + 1], newer[i + 2]) / 255;
    if (o < 0.12) o = 0; // paper tints and faint fills are not lines
    if (n < 0.12) n = 0;
    const s = Math.min(o, n), ro = o - s, rn = n - s;
    for (let c = 0; c < 3; c++) {
      let v = bg[c] + (same[c] - bg[c]) * s;
      v += (gone[c] - v) * ro;
      v += (added[c] - v) * rn;
      out[i + c] = v;
    }
    out[i + 3] = 255;
  }
}

/** A part on both versions of a sheet: where it was, how far it moved, whether it changed. */
interface Move {
  box: Box;
  dx: number;
  dy: number;
  moved: boolean;
  changed: boolean;
  label?: boolean; // a net label, not a part: the same name, elsewhere
}

interface Part {
  ids: number[];
  w: number;
  h: number;
}

interface View {
  x: number; // drawing mm at the canvas's left edge
  y: number;
  s: number; // device pixels per mm
}

// ------------------------------------------------------------------ what changed, once per page
export type DiffLook = "both" | "old" | "new"; // both overlaid, or one version alone

type Shift = [number, number] | null | "other"; // moved by, brought from another sheet, drawn differently

/** What changed between the two versions, worked out once: the sheets matched by their place in
 *  the hierarchy, and the parts by what happened to them. */
export interface DiffModel {
  old: Older;
  older: Map<number, number>; // newer sheet -> the older version's sheet (-1: new)
  added: Set<string>;
  changed: Set<string>;
  moved: Set<string>; // on the board
  removed: Set<string>;
  shifted: Map<number, Map<string, Shift>>; // per newer sheet, by symbol key
  changedSheets: Set<number>; // newer sheets that changed
  onlyOld: string[]; // sheets the newer version does not have
}

export function diffModel(model: Model): DiffModel {
  const old = window.KV_OLD!, d = model.data, ch = d.changes;
  const used = new Set<number>(), older = new Map<number, number>();
  const sheetsInOrder = model.pageOrder;
  for (const i of sheetsInOrder) {
    const s = d.schematic.sheets[i];
    let j = old.sheets.findIndex((o, k) => !used.has(k) && o.path === s.path);
    if (j < 0) j = old.sheets.findIndex((o, k) => !used.has(k) && o.name === s.name && (o.file ?? "") === (s.file ?? ""));
    if (j >= 0) used.add(j);
    older.set(i, j);
  }
  const added = new Set(ch?.parts.added ?? []), changed = new Set(Object.keys(ch?.parts.changed ?? {}));
  const moved = new Set((ch?.parts.moved ?? []).map(([r]) => r)), removed = new Set(ch?.parts.removed ?? []);
  // parts placed elsewhere on a sheet (how far), brought from another sheet (null), or drawn
  // differently ("other": another symbol, e.g. one that took over the reference)
  const before = new Set(old.sheets.flatMap((o) => (o.symbols ?? []).map(([r]) => r)));
  const shifted = new Map<number, Map<string, Shift>>();
  for (const [i, j] of older) {
    const out = new Map<string, Shift>();
    const was = new Map(keyed(j >= 0 ? old.sheets[j].symbols ?? [] : []).map(([k, , b]) => [k, b]));
    for (const [k, r, [x1, y1, x2, y2]] of keyed(d.schematic.sheets[i].symbols)) {
      if (added.has(r)) continue;
      const b = was.get(k);
      if (!b) {
        if (before.has(r)) out.set(k, null);
        continue;
      }
      const dx = (x1 + x2 - b[0] - b[2]) / 2, dy = (y1 + y2 - b[1] - b[3]) / 2;
      const w = x2 - x1, h = y2 - y1, wb = b[2] - b[0], hb = b[3] - b[1];
      const same = Math.abs(w - wb) <= 0.05 && Math.abs(h - hb) <= 0.05, turned = Math.abs(w - hb) <= 0.05 && Math.abs(h - wb) <= 0.05;
      if (!same && !turned) out.set(k, "other");
      else if (Math.max(Math.abs(dx), Math.abs(dy)) > 0.01 || !same) out.set(k, [dx, dy]);
    }
    shifted.set(i, out);
  }
  // which sheets changed: their own drawing, parts on them, or they are new
  const redrawn = new Set((ch?.drawings ?? []).filter(([w]) => w[0] === "sheet" && w[1] !== "*").map(([w]) => w[1]));
  const changedSheets = new Set<number>();
  for (const [i, j] of older) {
    const s = d.schematic.sheets[i];
    const parts = keyed(s.symbols).some(([k, r]) => added.has(r) || changed.has(r) || shifted.get(i)!.has(k))
      || (j >= 0 && (old.sheets[j].symbols ?? []).some(([r]) => removed.has(r)));
    if (j < 0 || redrawn.has(s.path) || parts) changedSheets.add(i);
  }
  const onlyOld = old.sheets.filter((_, k) => !used.has(k)).map((o) => o.name || o.path);
  return { old, older, added, changed, moved, removed, shifted, changedSheets, onlyOld };
}

/** The parts and net labels on a sheet that moved or changed: settled as such, not red and green. */
function sheetMoves(model: Model, dm: DiffModel, sheet: number): Move[] {
  const d = model.data, j = dm.older.get(sheet) ?? -1;
  if (j < 0) return [];
  const shifted = dm.shifted.get(sheet)!;
  const here = new Set(keyed(d.schematic.sheets[sheet].symbols).map(([k]) => k));
  const out: Move[] = [];
  for (const [k, ref, box] of keyed(dm.old.sheets[j].symbols ?? [])) {
    const m = shifted.get(k);
    if (Array.isArray(m)) out.push({ box, dx: m[0], dy: m[1], moved: true, changed: dm.changed.has(ref) });
    else if (m === undefined && here.has(k) && dm.changed.has(ref)) out.push({ box, dx: 0, dy: 0, moved: false, changed: true });
  }
  // net labels put elsewhere: the same name and kind, each matched with the nearest one of the other version
  const group = (labels: [number, string, string, number, number][]) => {
    const g = new Map<string, [number, number][]>();
    for (const [, kind, text, x, y] of labels) g.set(`${kind}|${text}`, [...(g.get(`${kind}|${text}`) ?? []), [x, y]]);
    return g;
  };
  const was = group(dm.old.sheets[j].labels ?? []), now = group(d.schematic.sheets[sheet].labels ?? []);
  for (const [k, before] of was) {
    const after = now.get(k);
    if (!after || after.length !== before.length) continue; // added or removed ones: red and green
    const left = [...after];
    for (const [x, y] of before) {
      left.sort((a, b) => Math.hypot(a[0] - x, a[1] - y) - Math.hypot(b[0] - x, b[1] - y));
      const [nx, ny] = left.shift()!;
      if (Math.hypot(nx - x, ny - y) < 0.05) continue;
      const reach = Math.max(2, k.length * 1.0 + 1); // mm: the label's text, whichever way it runs
      out.push({ box: [x - reach, y - reach, x + reach, y + reach], dx: nx - x, dy: ny - y, moved: true, changed: false, label: true });
    }
  }
  return out;
}

/** Paints a region of the two versions as one picture, for PanZoom (its base and sharp bitmaps). */
export type Painter = (box: Box, scale: number) => Promise<Bitmap>;

function painter(older: Part | null, newer: Part | null, look: DiffLook, dark: boolean, moves: Move[] | null): Painter {
  return async (box, scale) => {
    const W = Math.max(1, Math.round((box[2] - box[0]) * scale)), H = Math.max(1, Math.round((box[3] - box[1]) * scale));
    const paint = async (part: Part | null, isOld: boolean) => {
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      const ctx = c.getContext("2d", { willReadFrequently: true })!;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, W, H);
      const img = part ? await drawing(isOld, part.ids) : null;
      if (img && part) {
        ctx.setTransform(scale, 0, 0, scale, -box[0] * scale, -box[1] * scale);
        ctx.drawImage(img, 0, 0, part.w, part.h);
      }
      return ctx.getImageData(0, 0, W, H).data;
    };
    const [o, n] = await Promise.all([look !== "new" ? paint(older, true) : null, look !== "old" ? paint(newer, false) : null]);
    if (o && n && moves?.length && older && newer) await quiet(o, n, W, H, { x: box[0], y: box[1], s: scale }, moves, older, newer);
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d")!;
    const out = ctx.createImageData(W, H);
    blend(o ?? n!, n ?? o!, out.data, dark); // one version alone: all of it as "in both"
    ctx.putImageData(out, 0, 0);
    return { canvas, box, scale };
  };
}

/** A changed part's frame: where, in which colour, dashed where it was (older version). */
export interface Frame {
  box: Box;
  tone: string; // r,g,b
  dashed?: boolean;
  title: string;
}

const describe = (model: Model, ref: string) =>
  (model.data.changes?.parts.changed[ref] ?? []).map(([k, a, b]) => `${k}: ${a || "–"} → ${b || "–"}`).join("\n");

/** How a schematic sheet is drawn in the diff: the painter, what it depends on, and the frames. */
export function sheetDiff(model: Model, dm: DiffModel, sheet: number, look: DiffLook, dark: boolean) {
  const d = model.data, j = dm.older.get(sheet) ?? -1, n = d.schematic.sheets[sheet], o = j >= 0 ? dm.old.sheets[j] : null;
  const older: Part | null = o ? { ids: [o.svg], w: o.w, h: o.h } : null, newer: Part = { ids: [n.svg], w: n.w, h: n.h };
  const frames: Frame[] = [];
  const pal = dark ? LOOK.dark : LOOK.light, yellow = YELLOW.join(","), blue = BLUE.join(",");
  const shifted = dm.shifted.get(sheet) ?? new Map<string, Shift>();
  if (look !== "old")
    for (const [k, ref, box] of keyed(n.symbols)) {
      if (dm.added.has(ref)) frames.push({ box, tone: pal.added.join(","), title: `${ref}: added` });
      else if (dm.changed.has(ref) || shifted.has(k)) {
        const m = shifted.get(k);
        const went = m === undefined ? "" : m === "other" ? "drawn differently" : m ? "moved" : "moved from another sheet";
        frames.push({ box, tone: dm.changed.has(ref) || m === "other" ? yellow : blue, title: [ref, describe(model, ref), went].filter(Boolean).join("\n") });
      }
    }
  if (look !== "new")
    for (const [k, ref, box] of keyed(o?.symbols ?? [])) {
      const m = shifted.get(k);
      if (dm.removed.has(ref)) frames.push({ box, tone: pal.gone.join(","), dashed: true, title: `${ref}: removed` });
      else if (look === "old" && (dm.changed.has(ref) || m === "other")) frames.push({ box, tone: yellow, title: [ref, describe(model, ref)].filter(Boolean).join("\n") });
      else if (look === "old" && m) frames.push({ box, tone: blue, title: `${ref}: moved` });
    }
  return {
    key: `sch:${sheet}:${look}:${dark}`,
    paint: painter(older, newer, look, dark, look === "both" ? sheetMoves(model, dm, sheet) : null),
    frames,
    missing: (look === "old" && !older) ? "not in the older version" : "",
  };
}

/** How a board side is drawn in the diff (the CAD layers shown), and the frames of its parts. */
export function boardDiff(model: Model, dm: DiffModel, side: Side, layers: string[], look: DiffLook, dark: boolean) {
  const d = model.data, ns = d.board.sides[side], os = dm.old.board.sides?.[side];
  const ids = (ls: [string, number][]) => ls.filter(([k]) => layers.includes(k)).map(([, i]) => i);
  const frames: Frame[] = [];
  const pal = dark ? LOOK.dark : LOOK.light, yellow = YELLOW.join(","), blue = BLUE.join(",");
  if (look !== "old")
    for (const f of d.board.footprints) {
      if (f.side !== side) continue;
      if (dm.added.has(f.ref)) frames.push({ box: f.box, tone: pal.added.join(","), title: `${f.ref}: added` });
      else if (dm.changed.has(f.ref)) frames.push({ box: f.box, tone: yellow, title: `${f.ref}\n${describe(model, f.ref)}` });
      else if (dm.moved.has(f.ref)) frames.push({ box: f.box, tone: blue, title: `${f.ref}: moved` });
    }
  if (look !== "new")
    for (const [ref, s, box] of dm.old.footprints) {
      if (s !== side) continue;
      if (dm.removed.has(ref)) frames.push({ box, tone: pal.gone.join(","), dashed: true, title: `${ref}: removed` });
      else if (dm.moved.has(ref)) frames.push({ box, tone: blue, dashed: true, title: `${ref}: was here` });
      else if (look === "old" && dm.changed.has(ref)) frames.push({ box, tone: yellow, title: `${ref}\n${describe(model, ref)}` });
    }
  return {
    key: `pcb:${side}:${layers.join(",")}:${look}:${dark}`,
    paint: painter(os ? { ids: ids(os.layers), w: os.w, h: os.h } : null, { ids: ids(ns.layers), w: ns.w, h: ns.h }, look, dark, null),
    frames,
  };
}

/** The frames, for a view's overlay (content mm). */
export function DiffFrames({ frames }: { frames: Frame[] }) {
  return (
    <>
      {frames.map((f, i) => (
        <rect key={`d${i}`} x={f.box[0] - 0.4} y={f.box[1] - 0.4} width={f.box[2] - f.box[0] + 0.8} height={f.box[3] - f.box[1] + 0.8}
              fill={`rgba(${f.tone},0.06)`} stroke={`rgb(${f.tone})`} strokeWidth={1.5} vectorEffect="non-scaling-stroke"
              strokeDasharray={f.dashed ? "4 3" : undefined}><title>{f.title}</title></rect>
      ))}
    </>
  );
}

// ------------------------------------------------------------------ the bar above the views
/** Which versions are compared, both overlaid or one alone (Space flips), what the colours mean. */
export function DiffBar({ model, dm, look, onLook, dark, onClose }: {
  model: Model; dm: DiffModel; look: DiffLook; onLook: (l: DiffLook) => void; dark: boolean; onClose: () => void;
}) {
  const old = dm.old, d = model.data;
  useEffect(() => {
    const typing = (t: EventTarget | null) => t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement;
    const down = (e: KeyboardEvent) => {
      if (e.key !== " " || typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault(); // not a click of the button that has the focus
      if (!e.repeat) onLook(look === "old" ? "new" : "old");
    };
    const up = (e: KeyboardEvent) => e.key === " " && !typing(e.target) && e.preventDefault();
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [look, onLook]);
  const srv = onServer();
  const versions = useServerVersions();
  const newer = old.newer || d.version || "this version";
  const pal = dark ? LOOK.dark : LOOK.light;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-zinc-200 bg-white px-3 py-1.5 text-xs dark:border-zinc-800 dark:bg-zinc-900">
      <span className="flex items-center gap-1.5 font-semibold"><GitCompare size={14} className="text-sky-500" /> Changes</span>
      {srv?.compare ? (
        <span className="flex items-center gap-1.5">
          <VersionSelect value={srv.compare.a} versions={versions} title="The older version"
                         onChange={(id) => id !== srv.compare!.a && (location.href = compareUrl(id, srv.compare!.b) + location.hash)} />
          <span className="text-zinc-400">→</span>
          <VersionSelect value={srv.compare.b} versions={versions} title="The newer version"
                         onChange={(id) => id !== srv.compare!.b && (location.href = compareUrl(srv.compare!.a, id) + location.hash)} />
        </span>
      ) : (
        <span className="text-zinc-500">{old.label} → {newer}</span>
      )}
      <Segmented<DiffLook> value={look} onChange={onLook} options={[
        { value: "both", label: "Overlay", title: "Both versions overlaid: what changed in red and green" },
        { value: "old", label: old.label, title: `${old.label} alone (Space flips between the two)` },
        { value: "new", label: newer, title: `${newer} alone (Space flips between the two)` },
      ]} />
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-zinc-500">
        {look === "both" ? (
          <>
            <Legend rgb={pal.same} text="in both" />
            <Legend rgb={pal.gone} text={`only in ${old.label}`} />
            <Legend rgb={pal.added} text={`only in ${newer}`} />
          </>
        ) : (
          <span>{look === "old" ? old.label : newer} alone · <kbd className="rounded border border-zinc-300 px-1 dark:border-zinc-700">Space</kbd> flips</span>
        )}
        <Legend rgb={YELLOW} text="part changed" frame />
        <Legend rgb={BLUE} text="part moved" frame />
        <span title="Pages with changes are marked in the schematic's page list; the board shows them in its CAD look">
          {dm.changedSheets.size} of {d.schematic.sheets.length} pages changed
          {dm.onlyOld.length ? ` · ${dm.onlyOld.length} only in ${old.label}: ${dm.onlyOld.join(", ")}` : ""}
        </span>
      </span>
      <span className="ml-auto">
        <IconButton title="Close the changes" onClick={onClose}><X size={15} /></IconButton>
      </span>
    </div>
  );
}

function Legend({ rgb, text, frame }: { rgb: number[]; text: string; frame?: boolean }) {
  const c = `rgb(${rgb.join(",")})`;
  return <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={frame ? { border: `1.5px solid ${c}` } : { background: c }} />{text}</span>;
}
