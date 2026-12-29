// Design data written by the boardatlas command (src/boardatlas/viewer.py), plus lookup indexes and selection helpers.

export type Box = [number, number, number, number];
export type Side = "F" | "B";

export interface Sheet {
  name: string; // the sheet's name in its parent
  file?: string; // its schematic file, without .kicad_sch (missing in pages from older versions)
  path: string;
  page: string;
  parent: number;
  w: number;
  h: number;
  svg: number;
  symbols: [string, number, number, number, number][]; // ref, box
  pins: [number, number, number][]; // schematic net, x, y
  wires: [number, number, number, number, number][]; // schematic net, x1, y1, x2, y2
  sheetsyms: [number, number, number, number, number][]; // child sheet, box
  labels: [number, LabelKind, string, number, number][]; // schematic net (-1 = none), kind, text, x, y
}

// L = local label, G = global label, H = hierarchical label, P = power symbol
export type LabelKind = "L" | "G" | "H" | "P";
export interface LabelGroup {
  text: string;
  net: number;
  kinds: Set<LabelKind>;
  occ: { sheet: number; x: number; y: number }[];
}

export interface Part {
  value: string;
  footprint: string;
  side?: Side;
  dnp?: string; // "yes": not populated
  in_bom?: string; // "no": left out of the bill of materials
  [field: string]: string | undefined;
}

// net, pad number, shape, x, y, w, h, angle, copper sides ("F", "B" or "FB")
export type Pad = [number, string, string, number, number, number, number, number, string];
export interface Footprint {
  ref: string;
  side: Side;
  x: number;
  y: number;
  rot: number;
  box: Box;
  pads: Pad[];
  loose?: [number, number, number][]; // put back together from pads lying loose on the board: where each is (x, y, angle)
}
export type Track = [number, Side, number, number, number, number, number]; // net, side, x1, y1, x2, y2, width
export type Via = [number, number, number, number]; // net, x, y, diameter
export type Zone = [number, Side, number[]]; // net, side, flat outline points

export interface Data {
  title: string;
  version: string;
  generated: string;
  parts: Record<string, Part>;
  schematic: { nets: string[]; sheets: Sheet[]; busAliases?: Record<string, string[]> }; // aliases: name -> members
  board: {
    nets: string[];
    bbox: Box;
    // CAD layers ([key, SVG index], bottom to top) and the populated-look SVG
    sides: Record<Side, { layers: [string, number][]; real?: number; w: number; h: number }>; // real: older atlases' populated look
    renders: Partial<Record<Side, number>>; // ray-traced PNG per side (index into KV_IMGS)
    bare?: Partial<Record<Side, number>>; // the same without the parts (from 0.3.10)
    footprints: Footprint[];
    tracks: Track[];
    vias: Via[];
    zones: Zone[];
    copper?: Record<string, { len: Record<string, number>; vias: number }>; // routed copper per board net
    // the board's stackup: solder mask and silkscreen colours (KiCad's names or #RRGGBBAA), finish, thickness (mm)
    look?: { mask: Partial<Record<Side, string>>; silk: Partial<Record<Side, string>>; finish: string; thickness: number };
    // parts without a 3D model of their own, drawn as boxes where the export has no body for them: ref, x, y (centre), length, width, height, angle, side, colour
    standins?: [string, number, number, number, number, number, number, Side, string][];
    // the inner copper layers for the 3D view (from 0.3.10). Layers count from the front (0) to the back;
    // how deep each lies (0 to 1); tracks: net, layer, x1, y1, x2, y2, width; vias that do not go all the
    // way through: index in vias, first and last layer
    inner?: { depths: number[]; tracks: [number, number, number, number, number, number, number][]; spans: [number, number, number][] };
  };
  netMap: { schToBoard: number[]; boardToSch: Record<string, number[]> };
  // KiCad's DRC and ERC: severity, type, text, (ERC: sheet,) items [x, y, text] in board / sheet mm
  checks?: {
    drc: [string, string, string, [number, number, string][]][];
    erc: [string, string, string, number, [number, number, string][]][];
    counts: { drc: Record<string, number>; erc: Record<string, number> }; // all findings, per type
  };
  // what changed since an earlier version (boardatlas --compare)
  changes?: {
    since: string;
    parts: { added: string[]; removed: string[]; changed: Record<string, [string, string, string][]>; moved: [string, string][] };
    // rewired: [net, pads joined, pads left, old name if it changed]
    nets: { rewired: [string, string[], string[], string?][]; renamed: [string, string][]; added: string[]; removed: string[] };
    routing: [string, number, number][]; // net, old and new routed length
    // net, side, area before and after (mm²), where its outline changed (pages from 0.3.3 on)
    pours?: [string, string, number, number, Box[]?][];
    // drawings that changed: where (["sheet", path] or ["board", side, layer]; "*": most of them), shapes gone, added,
    // the change in words if simple, and the spots it changed at (largest first; pages from 0.3.3 on)
    drawings?: [string[], number, number, string?, Box[]?][];
  };
}

/** A place to show (a check's finding): points on the board, or on a schematic sheet. */
export interface Marker {
  where: "board" | "sch";
  sheet?: number;
  pts: [number, number][];
  boxes?: Box[]; // spots to frame (where a drawing or pour changed)
  focus?: Box; // where to zoom, else to all of them
  side?: Side; // on the board: only this side
  key: string; // which finding
  seq: number;
}

export interface Model {
  data: Data;
  refLoc: Map<string, { sheet: number; box: Box }[]>; // where each part's symbol units are
  netSheets: Map<number, Set<number>>; // schematic net -> sheets it appears on
  fpByRef: Map<string, Footprint>;
  netPins: Map<number, string[]>; // board net -> "REF.pad"
  pageOrder: number[]; // sheet indexes sorted by page number
  pageName: string[]; // what the page is called: its file name, plus the sheet name where pages share a file
  tree: { sheet: number; depth: number }[]; // sheets in hierarchy order
  labelGroups: LabelGroup[]; // labels grouped by name
}

declare global {
  interface Window {
    KV_DATA?: string;
    KV_SVGS?: string[];
    KV_IMGS?: string[];
    // put in by the BoardAtlas server: which project and version this is, on a comparison both versions
    KV_SERVER?: { project: string; id: number; label: string; compare?: { a: number; b: number } };
  }
}

export async function gunzipBytes(b64: string): Promise<ArrayBuffer> {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

export async function gunzipText(b64: string): Promise<string> {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

// ------------------------------------------------------------------ SVG images
// Schematic sheets are drawn for white paper. For dark mode their colours are
// rewritten: lines, text and dark fills become bright (same hue), light fills
// become dark tints, and the paper becomes dark grey.
const PAPER = "F5F4EF";

function hexToHsl(hex: string): [number, number, number] {
  const n = parseInt(hex, 16), r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return "#" + [r, g, b].map((v) => Math.round((v + m) * 255).toString(16).padStart(2, "0")).join("");
}

export function darkColor(hex: string, kind: string): string {
  if (hex.toUpperCase() === PAPER) return "#1b1d22";
  const [h, s, l] = hexToHsl(hex);
  if (kind === "stroke" || l < 0.5) {
    return hslToHex(h, s * 0.8, Math.min(0.86, Math.max(0.64, l < 0.5 ? 1 - l : l)));
  }
  return hslToHex(h, Math.min(s, 0.5), Math.min(0.24, Math.max(0.1, (1 - l) * 0.9 + 0.05)));
}

function recolor(svg: string): string {
  const seen = new Map<string, string>();
  return svg.replace(/(fill|stroke):#([0-9A-Fa-f]{6})/g, (_, kind: string, hex: string) => {
    const k = kind + hex;
    let v = seen.get(k);
    if (!v) seen.set(k, (v = darkColor(hex, kind)));
    return `${kind}:${v}`;
  });
}

const svgCache = new Map<string, Promise<string>>();
export function svgUrl(i: number, dark = false): Promise<string> {
  const key = `${i}:${dark}`;
  let p = svgCache.get(key);
  if (!p) {
    p = gunzipText(window.KV_SVGS![i]).then((t) =>
      URL.createObjectURL(new Blob([dark ? recolor(t) : t], { type: "image/svg+xml" })),
    );
    svgCache.set(key, p);
  }
  return p;
}

// The CAD look's layers (keys as written by the boardatlas command) and which are on by default.
// Fabrication drawings carry every part's value and overlap the silkscreen, so they start hidden.
export const CAD_LAYERS: { key: string; label: string; on: boolean }[] = [
  { key: "cu", label: "Copper", on: true },
  { key: "mask", label: "Solder mask", on: false },
  { key: "fab", label: "Fabrication", on: false },
  { key: "silk", label: "Silkscreen", on: true },
  { key: "crtyd", label: "Courtyard", on: false },
  { key: "edge", label: "Board edge", on: true },
];

const stackCache = new Map<string, Promise<string>>();
/** Several SVGs of the same page drawn on top of each other (in the given order), as one image. */
export function stackedSvgUrl(ids: number[]): Promise<string> {
  const key = ids.join(",");
  let p = stackCache.get(key);
  if (!p) {
    p = Promise.all(ids.map((i) => gunzipText(window.KV_SVGS![i]))).then((texts) => {
      let head = "";
      const bodies = texts.map((t) => {
        const start = t.indexOf("<svg"), end = t.indexOf(">", start) + 1;
        head ||= t.slice(start, end);
        return t.slice(end, t.lastIndexOf("</svg>")).replace(/<title>[\s\S]*?<\/title>|<desc>[\s\S]*?<\/desc>/g, "");
      });
      return URL.createObjectURL(new Blob([head + bodies.join("") + "</svg>"], { type: "image/svg+xml" }));
    });
    stackCache.set(key, p);
  }
  return p;
}

export interface Picture {
  src: string;
  box: Box; // where the image lies, in board mm
  flipX: boolean;
}

const renderCache = new Map<string, Promise<Picture>>();
/**
 * A ray-traced board picture, placed on the board: the board's pixels are found from the
 * image's transparency and matched to the board outline's box. KiCad renders the bottom as
 * seen from below (mirrored left-right); it is flipped back to board coordinates here.
 */
export function renderedPicture(i: number, side: Side, board: Box): Promise<Picture> {
  const key = `${i}:${side}`;
  let p = renderCache.get(key);
  if (!p) {
    p = (async () => {
      const bin = Uint8Array.from(atob(window.KV_IMGS![i]), (c) => c.charCodeAt(0));
      const src = URL.createObjectURL(new Blob([bin], { type: "image/png" }));
      const img = new Image();
      img.src = src;
      await img.decode();
      const W = img.naturalWidth, H = img.naturalHeight;
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      const ctx = c.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0);
      const a = ctx.getImageData(0, 0, W, H).data;
      let x1 = W, y1 = H, x2 = 0, y2 = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (a[(y * W + x) * 4 + 3] > 8) {
            if (x < x1) x1 = x;
            if (x > x2) x2 = x;
            if (y < y1) y1 = y;
            if (y > y2) y2 = y;
          }
        }
      }
      const flipX = side === "B";
      const fx1 = flipX ? W - 1 - x2 : x1, fx2 = flipX ? W - 1 - x1 : x2;
      const sx = (board[2] - board[0]) / (fx2 - fx1 + 1), sy = (board[3] - board[1]) / (y2 - y1 + 1);
      const box: Box = [board[0] - fx1 * sx, board[1] - y1 * sy, board[0] + (W - fx1) * sx, board[1] + (H - y1) * sy];
      return { src, box, flipX };
    })();
    renderCache.set(key, p);
  }
  return p;
}

/** A rendered picture's colours at places on the board (mm), the middle one of each list: what the
 * faces of the parts there look like. */
export async function pictureColours(i: number, side: Side, board: Box, places: [number, number][][]): Promise<number[][]> {
  const { src, box, flipX } = await renderedPicture(i, side, board);
  const img = new Image();
  img.src = src;
  await img.decode();
  const c = document.createElement("canvas"), W = (c.width = img.naturalWidth), H = (c.height = img.naturalHeight);
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);
  const a = ctx.getImageData(0, 0, W, H).data;
  return places.map((list) => {
    const seen = list.map(([x, y]) => {
      const fx = Math.floor(((x - box[0]) / (box[2] - box[0])) * W), py = Math.min(H - 1, Math.max(0, Math.floor(((y - box[1]) / (box[3] - box[1])) * H)));
      const at = (py * W + Math.min(W - 1, Math.max(0, flipX ? W - 1 - fx : fx))) * 4;
      return [a[at], a[at + 1], a[at + 2]];
    });
    return [0, 1, 2].map((k) => seen.map((s) => s[k]).sort((p, q) => p - q)[seen.length >> 1]);
  });
}

export async function loadModel(): Promise<Model | null> {
  if (!window.KV_DATA) return null;
  const data: Data = JSON.parse(await gunzipText(window.KV_DATA));
  const refLoc = new Map<string, { sheet: number; box: Box }[]>();
  const netSheets = new Map<number, Set<number>>();
  const addNet = (n: number, s: number) => {
    let set = netSheets.get(n);
    if (!set) netSheets.set(n, (set = new Set()));
    set.add(s);
  };
  data.schematic.sheets.forEach((sh, i) => {
    for (const [ref, x1, y1, x2, y2] of sh.symbols) {
      const list = refLoc.get(ref) ?? [];
      list.push({ sheet: i, box: [x1, y1, x2, y2] });
      refLoc.set(ref, list);
    }
    for (const w of sh.wires) addNet(w[0], i);
    for (const p of sh.pins) addNet(p[0], i);
  });
  const fpByRef = new Map(data.board.footprints.map((f) => [f.ref, f]));
  const netPins = new Map<number, string[]>();
  for (const f of data.board.footprints) {
    for (const p of f.pads) {
      if (p[0] < 0) continue;
      const list = netPins.get(p[0]) ?? [];
      list.push(`${f.ref}.${p[1]}`);
      netPins.set(p[0], list);
    }
  }
  for (const list of netPins.values()) list.sort(naturalCompare);
  const pageOrder = data.schematic.sheets
    .map((_, i) => i)
    .sort((a, b) => naturalCompare(data.schematic.sheets[a].page, data.schematic.sheets[b].page));
  const sheets = data.schematic.sheets;
  const kids = new Map<number, number[]>();
  sheets.forEach((s, i) => s.parent >= 0 && kids.set(s.parent, [...(kids.get(s.parent) ?? []), i]));
  const tree: { sheet: number; depth: number }[] = [];
  const walk = (i: number, depth: number) => {
    tree.push({ sheet: i, depth });
    for (const c of (kids.get(i) ?? []).sort((a, b) => naturalCompare(sheets[a].page, sheets[b].page))) walk(c, depth + 1);
  };
  sheets.forEach((s, i) => s.parent === -1 && walk(i, 0));
  const groups = new Map<string, LabelGroup>();
  sheets.forEach((s, i) => {
    for (const [net, kind, text, x, y] of s.labels) {
      let g = groups.get(text);
      if (!g) groups.set(text, (g = { text, net: -1, kinds: new Set(), occ: [] }));
      if (g.net < 0 && net >= 0) g.net = net;
      g.kinds.add(kind);
      g.occ.push({ sheet: i, x, y });
    }
  });
  const labelGroups = [...groups.values()].sort((a, b) => naturalCompare(a.text, b.text));
  // pages are named after their document (the file name, as in the title block), not the sheet symbol
  const files = new Map<string, number>();
  for (const s of sheets) if (s.file) files.set(s.file, (files.get(s.file) ?? 0) + 1);
  const pageName = sheets.map((s) => (!s.file ? s.name : files.get(s.file)! > 1 ? `${s.file} (${s.name})` : s.file));
  return { data, refLoc, netSheets, fpByRef, netPins, pageOrder, pageName, tree, labelGroups };
}

// Tooltip for a page: where its sheet sits in the hierarchy (the sheet names)
export const sheetTip = (model: Model, i: number) => {
  const path = model.data.schematic.sheets[i].path;
  return path === "/" ? "Top sheet" : `Sheet ${path}`;
};

/** A board net's routed copper: track length per copper layer (front, inner layers, back) and vias. */
export function netCopper(m: Model, b: number): { total: number; layers: [string, number][]; vias: number } | null {
  const c = m.data.board.copper?.[b];
  if (!c) return null;
  const rank = (l: string) => (l === "F.Cu" ? -1 : l === "B.Cu" ? 999 : parseInt(l.slice(2)) || 500);
  const layers = Object.entries(c.len).sort(([a], [b]) => rank(a) - rank(b));
  return { total: layers.reduce((s, [, v]) => s + v, 0), layers, vias: c.vias };
}

export const mm = (v: number) => `${v < 10 ? v.toFixed(2) : v.toFixed(1)} mm`;

export const naturalCompare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

// ------------------------------------------------------------------ selection
export type Origin = "sch" | "board" | "ui";
export interface Selection {
  refs: string[];
  schNets: number[];
  boardNets: number[];
  origin: Origin;
  seq: number;
  jump?: boolean; // false: highlight only, the views stay where they are
}

let seq = 0;
export function selectParts(refs: string[], origin: Origin): Selection {
  return { refs: [...new Set(refs)], schNets: [], boardNets: [], origin, seq: ++seq };
}

export function selectSchNet(m: Model, n: number, origin: Origin): Selection {
  const b = m.data.netMap.schToBoard[n];
  const sch = b >= 0 ? m.data.netMap.boardToSch[b] ?? [] : [];
  return { refs: [], schNets: [...new Set([n, ...sch])], boardNets: b >= 0 ? [b] : [], origin, seq: ++seq };
}

export function selectBoardNet(m: Model, b: number, origin: Origin): Selection {
  return { refs: [], schNets: m.data.netMap.boardToSch[b] ?? [], boardNets: [b], origin, seq: ++seq };
}

// ------------------------------------------------------------------ links
// The address keeps the page and the selection (#page=20&part=IC3&net=GND), so a link opens the same view.
export function linkHash(m: Model, sel: Selection | null, sheet: number, extra: string[] = []): string {
  const p: string[] = [];
  const add = (key: string, value: string) => p.push(`${key}=${encodeURIComponent(value).replace(/%2F/g, "/")}`);
  const root = m.data.schematic.sheets.findIndex((s) => s.parent === -1);
  if (sheet !== root) add("page", m.data.schematic.sheets[sheet].page);
  if (sel) {
    for (const r of sel.refs) add("part", r);
    // schematic names read better (the board's may be made up, like NetC10_1); one name per connected net
    const coveredSch = new Set<number>(), coveredBoard = new Set<number>();
    for (const n of sel.schNets) {
      if (coveredSch.has(n)) continue;
      add("net", m.data.schematic.nets[n]);
      const b = m.data.netMap.schToBoard[n];
      if (b >= 0) {
        coveredBoard.add(b);
        for (const x of m.data.netMap.boardToSch[b] ?? []) coveredSch.add(x);
      }
    }
    for (const b of sel.boardNets) if (!coveredBoard.has(b)) add("net", m.data.board.nets[b]);
  }
  p.push(...extra); // the changes view's (key=value, encoded)
  return p.length ? `#${p.join("&")}` : "";
}

/** A link's keys, each with its first value (decoded). */
export function hashParams(hash: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of hash.replace(/^#/, "").split("&")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    try {
      if (!out.has(part.slice(0, i))) out.set(part.slice(0, i), decodeURIComponent(part.slice(i + 1)));
    } catch {
      /* not a link of ours */
    }
  }
  return out;
}

export function parseLink(m: Model, hash: string): { sheet: number | null; selection: Selection | null } {
  // decoded by hand: in a typed link "+3V3" means plus, not a space as URLSearchParams would read it
  const p = new Map<string, string[]>();
  for (const part of hash.replace(/^#/, "").split("&")) {
    const i = part.indexOf("="), key = i < 0 ? part : part.slice(0, i);
    let value = i < 0 ? "" : part.slice(i + 1);
    try {
      value = decodeURIComponent(value);
    } catch {
      continue;
    }
    p.set(key, [...(p.get(key) ?? []), value]);
  }
  const all = (key: string) => p.get(key) ?? [];
  const page = all("page")[0] ?? null;
  const sheet = page === null ? -1 : m.data.schematic.sheets.findIndex((s) => s.page === page);
  const refs = [...new Set(all("part"))].filter((r) => m.refLoc.has(r) || m.fpByRef.has(r));
  const schNets = new Set<number>(), boardNets = new Set<number>();
  for (const name of all("net")) {
    if (!name) continue;
    const b = m.data.board.nets.indexOf(name), n = m.data.schematic.nets.indexOf(name);
    const s = n >= 0 ? selectSchNet(m, n, "ui") : b >= 0 ? selectBoardNet(m, b, "ui") : null;
    s?.schNets.forEach((x) => schNets.add(x));
    s?.boardNets.forEach((x) => boardNets.add(x));
  }
  const selection: Selection | null = refs.length || schNets.size || boardNets.size
    ? { refs, schNets: [...schNets], boardNets: [...boardNets], origin: "ui", seq: ++seq }
    : null;
  return { sheet: sheet >= 0 ? sheet : null, selection };
}

export function boxUnion(boxes: Box[]): Box | null {
  if (!boxes.length) return null;
  return boxes.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
}

export function grow(b: Box, minSize: number, factor = 1.6): Box {
  const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
  const w = Math.max((b[2] - b[0]) * factor, minSize), h = Math.max((b[3] - b[1]) * factor, minSize);
  return [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
}

export function segDist(x: number, y: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1, dy = y2 - y1, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / L)) : 0;
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}
