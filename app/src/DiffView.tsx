import { ChevronLeft, ChevronRight, Maximize2, Minus, Plus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { gunzipText, type Model } from "./data";
import { compareUrl, onServer, useServerVersions, VersionSelect } from "./server";
import { Segmented } from "./ui";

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

// ------------------------------------------------------------------ the view
/** The older and the newer version's schematic sheet or board side overlaid: what both have in
 *  grey, what only the older has in red, what only the newer has in green. */
export function DiffView({ model, dark, onClose, show, focus, opened, onLink }: {
  model: Model; dark: boolean; onClose: () => void;
  show?: { where: string[]; seq: number } | null; // a changed drawing to show: ["sheet", path] or ["board", side, layer]
  focus?: { ref: string; seq: number } | null; // a part to zoom to, on the board
  opened?: Map<string, string>; // the link the page was opened with: what to show first
  onLink?: (parts: string[]) => void; // what is shown, for the address (key=value)
}) {
  const old = window.KV_OLD!;
  const d = model.data;
  const [what, setWhat] = useState<"sch" | "pcb">("sch");
  // both versions overlaid, or one of them alone (flipping between them shows what changed)
  const [look, setLook] = useState<"both" | "old" | "new">("both");
  useEffect(() => {
    const typing = (t: EventTarget | null) => t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement;
    const down = (e: KeyboardEvent) => {
      if (e.key !== " " || typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault(); // not a click of the button that has the focus
      if (!e.repeat) setLook((l) => (l === "old" ? "new" : "old"));
    };
    const up = (e: KeyboardEvent) => e.key === " " && !typing(e.target) && e.preventDefault();
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, []);
  const [side, setSide] = useState<Side>("F");
  const [layers, setLayers] = useState("cu,silk,edge");

  // the sheets of both versions, matched by their place in the hierarchy
  const sheets = useMemo(() => {
    const used = new Set<number>();
    const find = (s: (typeof d.schematic.sheets)[number]) => {
      let i = old.sheets.findIndex((o, j) => !used.has(j) && o.path === s.path);
      if (i < 0) i = old.sheets.findIndex((o, j) => !used.has(j) && o.name === s.name && (o.file ?? "") === (s.file ?? ""));
      if (i >= 0) used.add(i);
      return i;
    };
    const out: { label: string; newer: number; older: number }[] = model.pageOrder.map((i) => ({ label: model.pageName[i] ?? d.schematic.sheets[i].name, newer: i, older: find(d.schematic.sheets[i]) }));
    old.sheets.forEach((o, j) => !used.has(j) && out.push({ label: `${o.name || o.path} (only in ${old.label})`, newer: -1, older: j }));
    return out;
  }, [d, old, model]);
  const ch = d.changes;
  const added = useMemo(() => new Set(ch?.parts.added ?? []), [ch]);
  const changed = useMemo(() => new Set(Object.keys(ch?.parts.changed ?? {})), [ch]);
  const moved = useMemo(() => new Set((ch?.parts.moved ?? []).map(([r]) => r)), [ch]); // on the board
  const removed = useMemo(() => new Set(ch?.parts.removed ?? []), [ch]);
  // parts placed elsewhere on a sheet (how far), brought from another sheet (null), or drawn
  // differently ("other": another symbol, e.g. one that took over the reference): per sheet, by key
  const shifted = useMemo(() => {
    const before = new Set(old.sheets.flatMap((o) => (o.symbols ?? []).map(([r]) => r)));
    return sheets.map((s) => {
      const out = new Map<string, [number, number] | null | "other">();
      if (s.newer < 0) return out;
      const was = new Map(keyed(s.older >= 0 ? old.sheets[s.older].symbols ?? [] : []).map(([k, , b]) => [k, b]));
      for (const [k, r, [x1, y1, x2, y2]] of keyed(d.schematic.sheets[s.newer].symbols)) {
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
      return out;
    });
  }, [sheets, d, old, added]);
  // the parts that changed on a sheet: added, changed, moved on it, or removed from it
  const partsOn = (i: number) => {
    const s = sheets[i];
    const here = s.newer >= 0 ? keyed(d.schematic.sheets[s.newer].symbols).filter(([k, r]) => added.has(r) || changed.has(r) || shifted[i].has(k)) : [];
    const gone = s.older >= 0 ? (old.sheets[s.older].symbols ?? []).filter(([r]) => removed.has(r)) : [];
    return new Set([...here.map(([, r]) => r), ...gone.map(([r]) => r)]).size;
  };
  // which sheets changed: their own drawing, or parts on them, or they are in one version only
  const redrawn = useMemo(() => new Set((ch?.drawings ?? []).filter(([w]) => w[0] === "sheet" && w[1] !== "*").map(([w]) => w[1])), [ch]);
  const changedSheets = useMemo(() => sheets.map((s, i) => s.newer < 0 || s.older < 0
    || redrawn.has(d.schematic.sheets[s.newer].path) || partsOn(i) > 0),
  [sheets, redrawn, d, shifted]); // eslint-disable-line react-hooks/exhaustive-deps
  const [onlyChanged, setOnlyChanged] = useState(true);
  const [sheet, setSheet] = useState(() => Math.max(0, changedSheets.indexOf(true)));
  const nChanged = changedSheets.filter(Boolean).length;
  const all = !onlyChanged || nChanged === 0; // the arrows step through every sheet
  const step = (by: 1 | -1) => {
    for (let i = sheet + by; i >= 0 && i < sheets.length; i += by) {
      if (all || changedSheets[i]) return setSheet(i);
    }
  };
  const canStep = (by: 1 | -1) => {
    for (let i = sheet + by; i >= 0 && i < sheets.length; i += by) if (all || changedSheets[i]) return true;
    return false;
  };
  // no sheet changed but the board did: start there
  const boardChanged = !!ch && (ch.parts.moved.length > 0 || ch.routing.length > 0 || (ch.pours?.length ?? 0) > 0
    || ch.parts.added.length > 0 || ch.parts.removed.length > 0 || (ch.drawings ?? []).some(([w]) => w[0] === "board"));
  useEffect(() => {
    if (nChanged === 0 && boardChanged) setWhat("pcb");
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // what is drawn: the two images, how they lie (mm), and the area to fit
  const at = Math.min(sheet, sheets.length - 1);
  const pick = sheets[at];
  // the parts on the shown sheet that moved or changed: marked yellow only, not red and green
  const moves = useMemo(() => {
    if (what !== "sch" || pick.newer < 0 || pick.older < 0) return [];
    const here = new Set(keyed(d.schematic.sheets[pick.newer].symbols).map(([k]) => k));
    const out: Move[] = [];
    for (const [k, ref, box] of keyed(old.sheets[pick.older].symbols ?? [])) {
      const m = shifted[at].get(k);
      if (Array.isArray(m)) out.push({ box, dx: m[0], dy: m[1], moved: true, changed: changed.has(ref) });
      else if (m === undefined && here.has(k) && changed.has(ref)) out.push({ box, dx: 0, dy: 0, moved: false, changed: true });
    }
    // net labels put elsewhere: the same name and kind, each matched with the nearest one of the other version
    const was = new Map<string, [number, number][]>();
    for (const [, kind, text, x, y] of old.sheets[pick.older].labels ?? []) {
      const k = `${kind}|${text}`;
      was.set(k, [...(was.get(k) ?? []), [x, y]]);
    }
    const now = new Map<string, [number, number][]>();
    for (const [, kind, text, x, y] of d.schematic.sheets[pick.newer].labels ?? []) {
      const k = `${kind}|${text}`;
      now.set(k, [...(now.get(k) ?? []), [x, y]]);
    }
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
  }, [what, pick, at, shifted, old, d, changed]);
  const mirror = what === "pcb" && side === "B";
  const job = useMemo(() => {
    if (what === "sch") {
      const n = pick.newer >= 0 ? d.schematic.sheets[pick.newer] : null, o = pick.older >= 0 ? old.sheets[pick.older] : null;
      return {
        key: `sch:${pick.newer}:${pick.older}`,
        newer: n ? { ids: [n.svg], w: n.w, h: n.h } : null,
        older: o ? { ids: [o.svg], w: o.w, h: o.h } : null,
        fit: [0, 0, Math.max(n?.w ?? 0, o?.w ?? 0), Math.max(n?.h ?? 0, o?.h ?? 0)] as Box,
      };
    }
    const keys = layers.split(",");
    const ns = d.board.sides[side], os = old.board.sides?.[side];
    const ids = (ls: [string, number][]) => ls.filter(([k]) => keys.includes(k)).map(([, i]) => i);
    const bb = [d.board.bbox, old.board.bbox].filter(Boolean) as Box[];
    const m = 3;
    const box: Box = [Math.min(...bb.map((b) => b[0])) - m, Math.min(...bb.map((b) => b[1])) - m, Math.max(...bb.map((b) => b[2])) + m, Math.max(...bb.map((b) => b[3])) + m];
    return {
      key: `pcb:${side}:${layers}`,
      newer: { ids: ids(ns.layers), w: ns.w, h: ns.h },
      older: os ? { ids: ids(os.layers), w: os.w, h: os.h } : null,
      fit: (side === "B" ? [-box[2], box[1], -box[0], box[3]] : box) as Box,
    };
  }, [what, side, layers, pick, d, old]);

  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<[number, number]>([0, 0]); // device pixels
  const [view, setView] = useState<View | null>(null);
  const [drawn, setDrawn] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const dpr = window.devicePixelRatio || 1;

  useEffect(() => {
    const el = wrap.current!;
    const measure = () => setSize([Math.round(el.clientWidth * dpr), Math.round(el.clientHeight * dpr)]);
    measure(); // now too: observers wait for the page to be painted, which a hidden tab is not
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [dpr]);

  const pending = useRef<Box | null>(null); // an area to show once the drawing in question is up
  const pendingView = useRef<[number, number, number] | null>(null); // a link's area: left, top, width (mm)
  const fit = useCallback((box?: Box) => {
    if (!size[0]) return;
    const [x1, y1, x2, y2] = box ?? job.fit;
    const s = Math.min(size[0] / (x2 - x1), size[1] / (y2 - y1)) * 0.95;
    setView({ x: (x1 + x2) / 2 - size[0] / 2 / s, y: (y1 + y2) / 2 - size[1] / 2 / s, s });
  }, [job, size]);
  useEffect(() => {
    const pv = pendingView.current;
    if (pv && size[0]) {
      pendingView.current = null;
      setView({ x: pv[0], y: pv[1], s: size[0] / pv[2] });
      return;
    }
    const box = pending.current;
    pending.current = null;
    fit(box ?? undefined);
  }, [job.key, size[0] > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  // a link opens on what it shows: schematic sheet or board side and layers, one version or both, the area
  useEffect(() => {
    if (!opened) return;
    const w = opened.get("diff");
    if (w === "pcb" || w === "sch") setWhat(w);
    const sh = opened.get("dsheet");
    if (sh) {
      const i = sheets.findIndex((s) => (s.newer >= 0 ? d.schematic.sheets[s.newer].path : old.sheets[s.older].path) === sh);
      if (i >= 0) setSheet(i);
    }
    const sd = opened.get("side");
    if (sd === "F" || sd === "B") setSide(sd);
    const ly = opened.get("layers");
    if (ly && /^[a-z,]+$/.test(ly)) setLayers(ly);
    const lk = opened.get("look");
    if (lk === "old" || lk === "new") setLook(lk);
    const v = (opened.get("view") ?? "").split(",").map(Number);
    if (v.length === 3 && v.every(Number.isFinite) && v[2] > 0) pendingView.current = [v[0], v[1], v[2]];
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // the list of changes asks for a drawing or a part
  useEffect(() => {
    if (!show) return;
    const w = show.where;
    if (w[0] === "sheet") {
      setWhat("sch");
      const i = sheets.findIndex((s) => s.newer >= 0 && d.schematic.sheets[s.newer].path === w[1]);
      if (i >= 0) setSheet(i);
    } else {
      setWhat("pcb");
      if (w[1] === "F" || w[1] === "B") setSide(w[1]);
      if (w[2] && w[2] !== "*") setLayers(w[2] === "edge" ? "cu,silk,edge" : `${w[2]},edge`);
    }
  }, [show?.seq]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!focus) return;
    const f = d.board.footprints.find((x) => x.ref === focus.ref);
    const o = old.footprints.find((x) => x[0] === focus.ref);
    const s = f?.side ?? o?.[1], b = f?.box ?? o?.[2];
    if (!s || !b) return;
    const m = Math.max(4, b[2] - b[0], b[3] - b[1]);
    const area: Box = s === "B" ? [-b[2] - m, b[1] - m, -b[0] + m, b[3] + m] : [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
    if (what === "pcb" && side === s) fit(area);
    else {
      pending.current = area;
      setWhat("pcb");
      setSide(s);
    }
  }, [focus?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  // the address follows what is shown (once it is drawn: not at every step of a drag)
  useEffect(() => {
    if (!onLink) return;
    const enc = (s: string) => encodeURIComponent(s).replace(/%2F/g, "/");
    const parts = [`diff=${what}`];
    if (what === "sch") parts.push(`dsheet=${enc(pick.newer >= 0 ? d.schematic.sheets[pick.newer].path : old.sheets[pick.older].path)}`);
    else parts.push(`side=${side}`, `layers=${layers}`);
    if (look !== "both") parts.push(`look=${look}`);
    if (drawn && size[0]) parts.push(`view=${[drawn.x, drawn.y, size[0] / drawn.s].map((n) => n.toFixed(1)).join(",")}`);
    onLink(parts);
  }, [what, pick, side, layers, look, drawn]); // eslint-disable-line react-hooks/exhaustive-deps

  const srv = onServer();
  const versions = useServerVersions();

  // draw both versions of the visible area and blend them, once the view has settled
  useEffect(() => {
    if (!view || !size[0]) return;
    let live = true;
    const t = setTimeout(async () => {
      setBusy(true);
      const [W, H] = size;
      const paint = async (part: typeof job.newer) => {
        const c = document.createElement("canvas");
        c.width = W;
        c.height = H;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, W, H);
        const img = part ? await drawing(part === job.older, part.ids) : null;
        if (img && part) {
          ctx.setTransform(mirror ? -view.s : view.s, 0, 0, view.s, -view.x * view.s, -view.y * view.s);
          ctx.drawImage(img, 0, 0, part.w, part.h);
        }
        return ctx.getImageData(0, 0, W, H).data;
      };
      const [o, n] = await Promise.all([look !== "new" ? paint(job.older) : null, look !== "old" ? paint(job.newer) : null]);
      if (!live) return;
      if (o && n && what === "sch" && job.older && job.newer) {
        await quiet(o, n, W, H, view, moves, job.older, job.newer);
        if (!live) return;
      }
      const el = canvas.current!;
      el.width = W;
      el.height = H;
      const ctx = el.getContext("2d")!;
      const out = ctx.createImageData(W, H);
      blend(o ?? n!, n ?? o!, out.data, dark); // one version alone: all of it as "in both"
      ctx.putImageData(out, 0, 0);
      setDrawn(view);
      setBusy(false);
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [view, size, job, dark, mirror, moves, what, look]);

  // panning and zooming move the last picture at once; it is drawn again when they stop
  const drag = useRef<{ x: number; y: number; v: View } | null>(null);
  const zoom = (k: number, cx = size[0] / 2, cy = size[1] / 2) =>
    setView((v) => v && { s: v.s * k, x: v.x + cx / v.s - cx / (v.s * k), y: v.y + cy / v.s - cy / (v.s * k) });
  const shift = drawn && view ? {
    k: view.s / drawn.s, tx: (drawn.x - view.x) * view.s / dpr, ty: (drawn.y - view.y) * view.s / dpr,
  } : { k: 1, tx: 0, ty: 0 };

  // the parts that changed, framed (board: this side; sheets: the newer sheet's symbols)
  const frames = useMemo(() => {
    // in: where a frame shows (both overlaid, the older alone, the newer alone)
    type Frame = { box: Box; tone: string; dashed?: boolean; ref: string; in: string };
    const out: Frame[] = [];
    const yellow = YELLOW.join(","), blue = BLUE.join(",");
    const pal = dark ? LOOK.dark : LOOK.light; // the colours the drawing uses
    const push = (f: Omit<Frame, "in">, where = "both new") => out.push({ ...f, in: where });
    const what_ = (ref: string) => (ch?.parts.changed[ref] ?? []).map(([k, a, b]) => `${k}: ${a || "–"} → ${b || "–"}`).join("\n");
    const flip = (b: Box): Box => (mirror ? [-b[2], b[1], -b[0], b[3]] : b);
    if (what === "pcb") {
      for (const f of d.board.footprints) {
        if (f.side !== side) continue;
        if (added.has(f.ref)) push({ box: flip(f.box), tone: pal.added.join(","), ref: f.ref });
        else if (changed.has(f.ref)) push({ box: flip(f.box), tone: yellow, ref: `${f.ref}\n${what_(f.ref)}` });
        else if (moved.has(f.ref)) push({ box: flip(f.box), tone: blue, ref: `${f.ref}\nmoved` });
      }
      for (const [ref, s, box] of old.footprints) {
        if (s !== side) continue;
        if (removed.has(ref)) push({ box: flip(box), tone: pal.gone.join(","), dashed: true, ref }, "both old");
        else if (moved.has(ref)) push({ box: flip(box), tone: blue, dashed: true, ref: `${ref}\nwas here` }, "both old");
        else if (changed.has(ref)) push({ box: flip(box), tone: yellow, ref: `${ref}\n${what_(ref)}` }, "old");
      }
    } else {
      const n = pick.newer >= 0 ? d.schematic.sheets[pick.newer] : null;
      for (const [k, ref, box] of keyed(n?.symbols ?? [])) {
        if (added.has(ref)) push({ box, tone: pal.added.join(","), ref });
        else if (changed.has(ref) || shifted[at].has(k)) {
          const m = shifted[at].get(k);
          const went = m === undefined ? "" : m === "other" ? "drawn differently" : m ? "moved" : "moved from another sheet";
          push({ box, tone: changed.has(ref) || m === "other" ? yellow : blue, ref: [ref, what_(ref), went].filter(Boolean).join("\n") });
        }
      }
      for (const [k, ref, box] of keyed(pick.older >= 0 ? old.sheets[pick.older].symbols ?? [] : [])) {
        const m = shifted[at].get(k);
        if (removed.has(ref)) push({ box, tone: pal.gone.join(","), dashed: true, ref }, "both old");
        else if (changed.has(ref) || m === "other") push({ box, tone: yellow, ref: [ref, what_(ref)].filter(Boolean).join("\n") }, "old");
        else if (m) push({ box, tone: blue, ref: `${ref}\nmoved` }, "old");
      }
    }
    return out.filter((f) => f.in.split(" ").includes(look));
  }, [what, side, mirror, d, old, pick, at, ch, added, changed, moved, removed, shifted, look, dark]);
  const newer = old.newer || d.version || "this version";
  const alone = look === "old" ? old.label : newer; // the version shown alone
  const missing = (look === "old" && !job.older) || (look === "new" && !job.newer);

  const W = size[0] / dpr, H = size[1] / dpr;
  return (
    <div className="absolute inset-0 z-40 flex flex-col bg-white dark:bg-[#0b0d10]">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-900">
        <span className="text-sm font-semibold">Changes</span>
        {srv?.compare && (
          <span className="flex items-center gap-1.5">
            <VersionSelect value={srv.compare.a} versions={versions} title="The older version"
                           onChange={(id) => id !== srv.compare!.a && (location.href = compareUrl(id, srv.compare!.b))} />
            <span className="text-zinc-400">→</span>
            <VersionSelect value={srv.compare.b} versions={versions} title="The newer version"
                           onChange={(id) => id !== srv.compare!.b && (location.href = compareUrl(srv.compare!.a, id))} />
          </span>
        )}
        <Segmented<"sch" | "pcb"> value={what} onChange={setWhat} options={[{ value: "sch", label: "Schematic", title: "Schematic sheets" }, { value: "pcb", label: "Board", title: "Board sides" }]} />
        {what === "sch" ? (
          <span className="flex items-center gap-1">
            <button className="rounded p-1 enabled:hover:bg-zinc-200 disabled:opacity-30 dark:enabled:hover:bg-zinc-800" disabled={!canStep(-1)}
                    title={onlyChanged ? "The changed sheet before" : "The sheet before"} onClick={() => step(-1)}><ChevronLeft size={15} /></button>
            <select value={sheet} onChange={(e) => setSheet(Number(e.target.value))} title="The sheet shown (● changed)"
                    className="h-7 max-w-72 rounded-md border border-zinc-300 bg-white px-2 dark:border-zinc-700 dark:bg-zinc-900">
              {sheets.map((s, i) => {
                const n = partsOn(i);
                return (
                  <option key={i} value={i}>
                    {changedSheets[i] ? "● " : "\u2003"}{s.label}{s.older < 0 ? " (new)" : ""}{n ? ` · ${n} changed part${n === 1 ? "" : "s"}` : ""}
                  </option>
                );
              })}
            </select>
            <button className="rounded p-1 enabled:hover:bg-zinc-200 disabled:opacity-30 dark:enabled:hover:bg-zinc-800" disabled={!canStep(1)}
                    title={onlyChanged ? "The next changed sheet" : "The next sheet"} onClick={() => step(1)}><ChevronRight size={15} /></button>
            {nChanged ? (
              <label className="ml-1 flex items-center gap-1 text-zinc-500" title="The arrows step through the changed sheets only">
                <input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} /> changed only ({nChanged} of {sheets.length})
              </label>
            ) : (
              <span className="ml-1 text-zinc-500" title="The arrows step through every sheet">no sheet changed{boardChanged ? "; the board did" : ""}</span>
            )}
          </span>
        ) : (
          <>
            <Segmented<Side> value={side} onChange={setSide} options={[{ value: "F", label: "Front", title: "Board front" }, { value: "B", label: "Back", title: "Board back, seen from below" }]} />
            <select value={layers} onChange={(e) => setLayers(e.target.value)}
                    className="h-7 rounded-md border border-zinc-300 bg-white px-2 dark:border-zinc-700 dark:bg-zinc-900">
              <option value="cu,silk,edge">Copper, silkscreen, outline</option>
              <option value="cu,edge">Copper and outline</option>
              <option value="silk,edge">Silkscreen and outline</option>
              <option value="fab,edge">Fabrication drawing</option>
              <option value="mask,edge">Solder mask</option>
              <option value="crtyd,edge">Courtyards</option>
            </select>
          </>
        )}
        <Segmented<"both" | "old" | "new"> value={look} onChange={setLook} options={[
          { value: "both", label: "Overlay", title: "Both versions overlaid: what changed in red and green" },
          { value: "old", label: old.label, title: `${old.label} alone (Space flips between the two)` },
          { value: "new", label: newer, title: `${newer} alone (Space flips between the two)` },
        ]} />
        <span className="ml-2 flex items-center gap-3 text-zinc-500">
          {look === "both" ? (
            <>
              <Legend rgb={dark ? LOOK.dark.same : LOOK.light.same} text="in both" />
              <Legend rgb={(dark ? LOOK.dark : LOOK.light).gone} text={`only in ${old.label}`} />
              <Legend rgb={(dark ? LOOK.dark : LOOK.light).added} text={`only in ${newer}`} />
            </>
          ) : (
            <span>{alone} alone · <kbd className="rounded border border-zinc-300 px-1 dark:border-zinc-700">Space</kbd> flips</span>
          )}
          <Legend rgb={YELLOW} text="part changed" frame />
          <Legend rgb={BLUE} text="part moved" frame />
        </span>
        <span className="ml-auto flex items-center gap-1">
          {busy && <span className="mr-2 text-zinc-400">drawing…</span>}
          <button className="rounded p-1.5 hover:bg-zinc-200 dark:hover:bg-zinc-800" title="Zoom out" onClick={() => zoom(1 / 1.5)}><Minus size={14} /></button>
          <button className="rounded p-1.5 hover:bg-zinc-200 dark:hover:bg-zinc-800" title="Zoom in" onClick={() => zoom(1.5)}><Plus size={14} /></button>
          <button className="rounded p-1.5 hover:bg-zinc-200 dark:hover:bg-zinc-800" title="Fit" onClick={() => fit()}><Maximize2 size={14} /></button>
          <button className="ml-1 rounded p-1.5 hover:bg-zinc-200 dark:hover:bg-zinc-800" title="Close the changes" onClick={onClose}><X size={16} /></button>
        </span>
      </div>
      <div ref={wrap} className="relative min-h-0 flex-1 cursor-grab overflow-hidden active:cursor-grabbing"
           onWheel={(e) => {
             const r = wrap.current!.getBoundingClientRect();
             zoom(e.deltaY < 0 ? 1.25 : 1 / 1.25, (e.clientX - r.left) * dpr, (e.clientY - r.top) * dpr);
           }}
           onPointerDown={(e) => {
             if (!view) return;
             (e.target as Element).setPointerCapture(e.pointerId);
             drag.current = { x: e.clientX, y: e.clientY, v: view };
           }}
           onPointerMove={(e) => {
             const g = drag.current;
             if (g) setView({ ...g.v, x: g.v.x - ((e.clientX - g.x) * dpr) / g.v.s, y: g.v.y - ((e.clientY - g.y) * dpr) / g.v.s });
           }}
           onPointerUp={() => (drag.current = null)}
           onDoubleClick={() => fit()}>
        <canvas ref={canvas} className="absolute top-0 left-0 origin-top-left" style={{
          width: W, height: H, transform: `translate(${shift.tx}px, ${shift.ty}px) scale(${shift.k})`,
        }} />
        {look !== "both" && (
          <span className="pointer-events-none absolute top-3 left-3 z-10 rounded-md bg-zinc-900/85 px-2.5 py-1 text-sm font-semibold text-white shadow dark:bg-zinc-100/90 dark:text-zinc-900">
            {alone}{missing ? (what === "sch" ? ": not on this sheet" : ": nothing here") : ""}
          </span>
        )}
        {view && (
          <svg className="pointer-events-none absolute inset-0" width={W} height={H} viewBox={`${view.x} ${view.y} ${size[0] / view.s} ${size[1] / view.s}`}>
            {frames.map((f, i) => (
              <rect key={i} x={f.box[0] - 0.4} y={f.box[1] - 0.4} width={f.box[2] - f.box[0] + 0.8} height={f.box[3] - f.box[1] + 0.8}
                    fill={`rgba(${f.tone},0.06)`} stroke={`rgb(${f.tone})`} strokeWidth={1.5} vectorEffect="non-scaling-stroke"
                    strokeDasharray={f.dashed ? "4 3" : undefined}><title>{f.ref}</title></rect>
            ))}
          </svg>
        )}
      </div>
    </div>
  );
}

function Legend({ rgb, text, frame }: { rgb: number[]; text: string; frame?: boolean }) {
  const c = `rgb(${rgb.join(",")})`;
  return <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={frame ? { border: `1.5px solid ${c}` } : { background: c }} />{text}</span>;
}
