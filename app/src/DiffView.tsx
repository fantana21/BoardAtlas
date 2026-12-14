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
  sheets: { name: string; file?: string; path: string; page: string; w: number; h: number; svg: number; symbols?: [string, number, number, number, number][] }[];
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

interface View {
  x: number; // drawing mm at the canvas's left edge
  y: number;
  s: number; // device pixels per mm
}

// ------------------------------------------------------------------ the view
/** The older and the newer version's schematic sheet or board side overlaid: what both have in
 *  grey, what only the older has in red, what only the newer has in green. */
export function DiffView({ model, dark, onClose, show, focus }: {
  model: Model; dark: boolean; onClose: () => void;
  show?: { where: string[]; seq: number } | null; // a changed drawing to show: ["sheet", path] or ["board", side, layer]
  focus?: { ref: string; seq: number } | null; // a part to zoom to, on the board
}) {
  const old = window.KV_OLD!;
  const d = model.data;
  const [what, setWhat] = useState<"sch" | "pcb">("sch");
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
  const moved = useMemo(() => new Set((ch?.parts.moved ?? []).map(([r]) => r)), [ch]);
  const removed = useMemo(() => new Set(ch?.parts.removed ?? []), [ch]);
  const marks = (refs: string[]) => refs.filter((r) => added.has(r) || changed.has(r) || moved.has(r)).length;
  // which sheets changed: their own drawing, or parts on them, or they are in one version only
  const redrawn = useMemo(() => new Set((ch?.drawings ?? []).filter(([w]) => w[0] === "sheet" && w[1] !== "*").map(([w]) => w[1])), [ch]);
  const changedSheets = useMemo(() => sheets.map((s) => s.newer < 0 || s.older < 0
    || redrawn.has(d.schematic.sheets[s.newer].path) || marks(d.schematic.sheets[s.newer].symbols.map(([r]) => r)) > 0),
  [sheets, redrawn, d]); // eslint-disable-line react-hooks/exhaustive-deps
  const [onlyChanged, setOnlyChanged] = useState(true);
  const [sheet, setSheet] = useState(() => Math.max(0, changedSheets.indexOf(true)));
  const step = (by: 1 | -1) => {
    for (let i = sheet + by; i >= 0 && i < sheets.length; i += by) {
      if (!onlyChanged || changedSheets[i]) return setSheet(i);
    }
  };
  const canStep = (by: 1 | -1) => {
    for (let i = sheet + by; i >= 0 && i < sheets.length; i += by) if (!onlyChanged || changedSheets[i]) return true;
    return false;
  };
  const nChanged = changedSheets.filter(Boolean).length;

  // what is drawn: the two images, how they lie (mm), and the area to fit
  const pick = sheets[Math.min(sheet, sheets.length - 1)];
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
  const fit = useCallback((box?: Box) => {
    if (!size[0]) return;
    const [x1, y1, x2, y2] = box ?? job.fit;
    const s = Math.min(size[0] / (x2 - x1), size[1] / (y2 - y1)) * 0.95;
    setView({ x: (x1 + x2) / 2 - size[0] / 2 / s, y: (y1 + y2) / 2 - size[1] / 2 / s, s });
  }, [job, size]);
  useEffect(() => {
    const box = pending.current;
    pending.current = null;
    fit(box ?? undefined);
  }, [job.key, size[0] > 0]); // eslint-disable-line react-hooks/exhaustive-deps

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
      const [o, n] = await Promise.all([paint(job.older), paint(job.newer)]);
      if (!live) return;
      const el = canvas.current!;
      el.width = W;
      el.height = H;
      const ctx = el.getContext("2d")!;
      const out = ctx.createImageData(W, H);
      blend(o, n, out.data, dark);
      ctx.putImageData(out, 0, 0);
      setDrawn(view);
      setBusy(false);
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [view, size, job, dark, mirror]);

  // panning and zooming move the last picture at once; it is drawn again when they stop
  const drag = useRef<{ x: number; y: number; v: View } | null>(null);
  const zoom = (k: number, cx = size[0] / 2, cy = size[1] / 2) =>
    setView((v) => v && { s: v.s * k, x: v.x + cx / v.s - cx / (v.s * k), y: v.y + cy / v.s - cy / (v.s * k) });
  const shift = drawn && view ? {
    k: view.s / drawn.s, tx: (drawn.x - view.x) * view.s / dpr, ty: (drawn.y - view.y) * view.s / dpr,
  } : { k: 1, tx: 0, ty: 0 };

  // the parts that changed, framed (board: this side; sheets: the newer sheet's symbols)
  const frames = useMemo(() => {
    const out: { box: Box; tone: string; dashed?: boolean; ref: string }[] = [];
    const flip = (b: Box): Box => (mirror ? [-b[2], b[1], -b[0], b[3]] : b);
    if (what === "pcb") {
      for (const f of d.board.footprints) {
        if (f.side !== side) continue;
        if (added.has(f.ref)) out.push({ box: flip(f.box), tone: LOOK.light.added.join(","), ref: f.ref });
        else if (changed.has(f.ref)) out.push({ box: flip(f.box), tone: "217,119,6", ref: f.ref });
        else if (moved.has(f.ref)) out.push({ box: flip(f.box), tone: LOOK.light.added.join(","), ref: f.ref });
      }
      for (const [ref, s, box] of old.footprints) {
        if (s === side && (removed.has(ref) || moved.has(ref))) out.push({ box: flip(box), tone: LOOK.light.gone.join(","), dashed: true, ref });
      }
    } else {
      const n = pick.newer >= 0 ? d.schematic.sheets[pick.newer] : null;
      for (const [ref, x1, y1, x2, y2] of n?.symbols ?? []) {
        if (added.has(ref)) out.push({ box: [x1, y1, x2, y2], tone: LOOK.light.added.join(","), ref });
        else if (changed.has(ref)) out.push({ box: [x1, y1, x2, y2], tone: "217,119,6", ref });
      }
      for (const [ref, x1, y1, x2, y2] of pick.older >= 0 ? old.sheets[pick.older].symbols ?? [] : []) {
        if (removed.has(ref)) out.push({ box: [x1, y1, x2, y2], tone: LOOK.light.gone.join(","), dashed: true, ref });
      }
    }
    return out;
  }, [what, side, mirror, d, old, pick, added, changed, moved, removed]);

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
                const n = s.newer >= 0 ? marks(d.schematic.sheets[s.newer].symbols.map(([r]) => r)) : 0;
                return (
                  <option key={i} value={i}>
                    {changedSheets[i] ? "● " : "\u2003"}{s.label}{s.older < 0 ? " (new)" : ""}{n ? ` · ${n} changed part${n === 1 ? "" : "s"}` : ""}
                  </option>
                );
              })}
            </select>
            <button className="rounded p-1 enabled:hover:bg-zinc-200 disabled:opacity-30 dark:enabled:hover:bg-zinc-800" disabled={!canStep(1)}
                    title={onlyChanged ? "The next changed sheet" : "The next sheet"} onClick={() => step(1)}><ChevronRight size={15} /></button>
            <label className="ml-1 flex items-center gap-1 text-zinc-500" title="The arrows step through the changed sheets only">
              <input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} /> changed only ({nChanged} of {sheets.length})
            </label>
          </span>
        ) : (
          <>
            <Segmented<Side> value={side} onChange={setSide} options={[{ value: "F", label: "Front", title: "Board front" }, { value: "B", label: "Back", title: "Board back (mirrored)" }]} />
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
        <span className="ml-2 flex items-center gap-3 text-zinc-500">
          <Legend rgb={dark ? LOOK.dark.same : LOOK.light.same} text="in both" />
          <Legend rgb={LOOK.light.gone} text={`only in ${old.label}`} />
          <Legend rgb={LOOK.light.added} text={`only in ${old.newer || d.version || "this version"}`} />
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

function Legend({ rgb, text }: { rgb: number[]; text: string }) {
  return <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={{ background: `rgb(${rgb.join(",")})` }} />{text}</span>;
}
