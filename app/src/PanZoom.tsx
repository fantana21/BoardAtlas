import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import type { Box } from "./data";
import { baseBitmap, rasterize, type Bitmap } from "./raster";

export interface Focus {
  box: Box;
  seq: number;
}
export interface PanZoomHandle {
  fit: () => void;
  /** the zoom and the content point at the middle of the view */
  view: () => { c: [number, number]; z: number } | null;
  /** show content point c in the middle at zoom z (for locked views; does not call onView) */
  follow: (c: [number, number], z: number, immediate?: boolean) => void;
}

interface Props {
  w: number; // content size in mm (the SVG's viewBox)
  h: number;
  src: string | null;
  fitBox?: Box; // what "fit" shows (default: whole content)
  bitmapBox?: Box; // part of the picture to pre-render (default: fitBox or everything)
  // true: draw the picture from pre-rendered bitmaps (heavy pictures, e.g. the board);
  // false: let the browser draw the SVG itself (sharp at any zoom, fine for light pictures)
  raster?: boolean;
  pictures?: { src: string; box: Box; flipX: boolean; opacity?: number }[]; // ready bitmaps instead of `src`, each placed at its `box`, the last on top
  // paints a region of the picture instead of `src` (e.g. two versions as one); paintKey: what it shows
  paint?: ((box: Box, scale: number) => Promise<Bitmap>) | null;
  paintKey?: string;
  fitKey?: string | number; // refit when this changes
  focus?: Focus | null; // zoom to a box when focus.seq changes
  mirror?: boolean; // show mirrored (board back side)
  rotation?: number; // clockwise, multiples of 90
  imgClassName?: string;
  maxZoom?: number; // px per mm
  className?: string;
  onPick?: (x: number, y: number, tol: number) => void; // click, content coordinates
  hoverTest?: (x: number, y: number, tol: number) => boolean;
  // overlay in content coordinates; gets the settled zoom and the visible content area
  children?: (zoom: number, visible: Box) => ReactNode;
  handle?: Ref<PanZoomHandle>;
  onView?: (c: [number, number], z: number, immediate: boolean) => void; // the view changed
}

interface View {
  z: number; // px per mm
  x: number; // screen position of the content centre
  y: number;
}

const MAX_PX = 14000; // largest layer the browser has to rasterize; beyond that it is scaled
// settling re-renders: cheap with bitmaps, a full SVG repaint (~100-150 ms) without, so wait
// longer before repainting an SVG to do it once per gesture instead of between wheel notches
const SETTLE_MS_RASTER = 140;
const SETTLE_MS_SVG = 350;
const BASE_PX = 3072; // base bitmap size (longer side)
const BASE_PX_PAINTED = 2048; // ... of a painted picture (each paint is a few full-size passes)
const DETAIL_MAX_PX = 4_000_000; // pixel budget for the sharp patch drawn at deep zoom

// The content is drawn centred at (x, y), w*z by h*z, then mirrored/rotated around its centre.
function linear(rot: number, mirror: boolean) {
  const a = (rot * Math.PI) / 180, c = Math.round(Math.cos(a)), s = Math.round(Math.sin(a)), m = mirror ? -1 : 1;
  // screen = R · M · content ; R rotates clockwise on screen (y down)
  return {
    fwd: (dx: number, dy: number): [number, number] => [c * m * dx - s * dy, s * m * dx + c * dy],
    inv: (dx: number, dy: number): [number, number] => [m * (c * dx + s * dy), -s * dx + c * dy],
  };
}

/**
 * Pan/zoom view for one SVG picture plus an overlay.
 *
 * The SVG is rasterized once into a base bitmap; the browser never repaints the SVG itself.
 * While the user zooms or drags, only a CSS transform on the layer changes (GPU, no React
 * render). Shortly after the gesture ends the view is "settled": the layer is laid out at the
 * new size (cheap: it only scales bitmaps), the overlay is re-rendered for the new zoom and
 * visible area, and when zoomed in beyond the base bitmap's resolution a sharp patch of the
 * visible area is drawn once.
 */
export function PanZoom(p: Props) {
  const box = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [settled, setSettled] = useState<View>({ z: 0, x: 0, y: 0 });
  const live = useRef<View>(settled); // what the user sees right now
  const size = useRef({ w: 0, h: 0 });
  // still showing the fitted overview (no zoom, pan or focus since): refit when the size changes
  const fitted = useRef(true);
  // a focus asked for before the first layout (a link opened with a selection): shown once the size is known
  const pending = useRef<Box | null>(null);
  const maxZoom = p.maxZoom ?? 30;
  const rot = ((p.rotation ?? 0) % 360 + 360) % 360;
  const mirror = !!p.mirror;
  const L = useMemo(() => linear(rot, mirror), [rot, mirror]);
  const settleTimer = useRef(0);
  const frame = useRef(0);
  const [base, setBase] = useState<Bitmap | null>(null);
  const [detail, setDetail] = useState<Bitmap | null>(null);
  const bitmapBox = p.bitmapBox ?? p.fitBox ?? ([0, 0, p.w, p.h] as Box);
  const bitmapKey = bitmapBox.join(",");
  const painted = !!p.paint;
  const raster = painted || p.raster !== false;
  const shown = painted ? p.paintKey ?? "painted" : p.src; // what the bitmaps are of

  // layout size of the layer; capped so huge zooms do not create giant rasters
  const layoutZoom = (z: number) => Math.min(z, MAX_PX / Math.max(p.w, p.h));

  const applyLive = useCallback(() => {
    frame.current = 0;
    const el = layer.current;
    if (!el) return;
    const v = live.current, s = settled;
    const lz = layoutZoom(s.z) || 1;
    el.style.transform =
      `translate(${v.x - s.x}px, ${v.y - s.y}px) scale(${v.z / lz}) rotate(${rot}deg) scaleX(${mirror ? -1 : 1})`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled, rot, mirror, p.w, p.h]);

  // what onView reports, read through a ref so setLive keeps its identity
  const geo = useRef({ L, w: p.w, h: p.h, onView: p.onView });
  geo.current = { L, w: p.w, h: p.h, onView: p.onView };
  const centre = (v: View): [number, number] | null => {
    const { w: W, h: H } = size.current, g = geo.current;
    if (!W || !v.z) return null;
    const [dx, dy] = g.L.inv((W / 2 - v.x) / v.z, (H / 2 - v.y) / v.z);
    return [g.w / 2 + dx, g.h / 2 + dy];
  };

  const settle = useCallback(() => {
    window.clearTimeout(settleTimer.current);
    setSettled({ ...live.current });
  }, []);

  const setLive = useCallback(
    (v: View, immediate = false, quiet = false) => {
      live.current = v;
      if (!quiet && geo.current.onView) {
        const c = centre(v);
        if (c) geo.current.onView(c, v.z, immediate);
      }
      if (immediate) {
        settle();
        return;
      }
      if (!frame.current) frame.current = requestAnimationFrame(applyLive);
      window.clearTimeout(settleTimer.current);
      settleTimer.current = window.setTimeout(settle, raster ? SETTLE_MS_RASTER : SETTLE_MS_SVG);
    },
    [applyLive, settle, raster], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // after every settle (re-render) the transform is relative to the new layout; set it before
  // the browser paints, so the picture does not jump for a frame
  useLayoutEffect(() => {
    applyLive();
  }, [applyLive]);

  const fitTo = useCallback(
    (b: Box, pad = 1.04) => {
      const { w: W, h: H } = size.current;
      if (!W || !H) return;
      let bw = Math.max(b[2] - b[0], 1e-3), bh = Math.max(b[3] - b[1], 1e-3);
      if (rot % 180) [bw, bh] = [bh, bw];
      const z = Math.min(W / (bw * pad), H / (bh * pad), maxZoom);
      const [dx, dy] = L.fwd((b[0] + b[2]) / 2 - p.w / 2, (b[1] + b[3]) / 2 - p.h / 2);
      setLive({ z, x: W / 2 - dx * z, y: H / 2 - dy * z }, true);
    },
    [rot, L, p.w, p.h, maxZoom, setLive],
  );
  const fitAll = useCallback(() => {
    fitTo(p.fitBox ?? [0, 0, p.w, p.h]);
    fitted.current = true;
  }, [fitTo, p.fitBox, p.w, p.h]);
  useImperativeHandle(p.handle, () => ({
    fit: fitAll,
    view: () => {
      const c = centre(live.current);
      return c && { c, z: live.current.z };
    },
    follow: (c, z, immediate = false) => {
      const { w: W, h: H } = size.current;
      if (!W) return;
      const [ex, ey] = L.fwd(c[0] - p.w / 2, c[1] - p.h / 2);
      fitted.current = false;
      setLive({ z, x: W / 2 - ex * z, y: H / 2 - ey * z }, immediate, true);
    },
  }), [fitAll, L, p.w, p.h, setLive]); // eslint-disable-line react-hooks/exhaustive-deps

  // size tracking: first layout fits, later resizes keep the centre in place
  useEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => {
      const W = el.clientWidth, H = el.clientHeight;
      const old = size.current;
      size.current = { w: W, h: H };
      if (!old.w && pending.current) {
        fitTo(pending.current, 1);
        pending.current = null;
        fitted.current = false;
      } else if (!old.w || !live.current.z || fitted.current) fitAll();
      else {
        const v = live.current;
        setLive({ ...v, x: v.x + (W - old.w) / 2, y: v.y + (H - old.h) / 2 }, true);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitAll, fitTo, setLive]);

  useEffect(() => {
    if (size.current.w) fitAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.fitKey, mirror, rot]);

  useEffect(() => {
    if (p.focus) {
      if (!size.current.w) pending.current = p.focus.box;
      else fitTo(p.focus.box, 1);
      fitted.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.focus?.seq]);

  // wheel zoom around the cursor (non-passive so the page does not scroll)
  useEffect(() => {
    const el = box.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const cx = e.clientX - r.left, cy = e.clientY - r.top;
      const v = live.current;
      const z = Math.min(maxZoom, Math.max(0.05, v.z * Math.exp(-e.deltaY * 0.0015)));
      fitted.current = false;
      setLive({ z, x: cx - ((cx - v.x) / v.z) * z, y: cy - ((cy - v.y) / v.z) * z });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [maxZoom, setLive]);

  const toContent = useCallback(
    (cx: number, cy: number) => {
      const r = box.current!.getBoundingClientRect();
      const v = live.current;
      const [dx, dy] = L.inv((cx - r.left - v.x) / v.z, (cy - r.top - v.y) / v.z);
      return [p.w / 2 + dx, p.h / 2 + dy, 6 / v.z] as const;
    },
    [L, p.w, p.h],
  );

  // visible content area at the settled view, for culling overlay items
  const visible = useMemo<Box>(() => {
    const { w: W, h: H } = size.current;
    const s = settled;
    if (!s.z || !W) return [0, 0, p.w, p.h];
    const pts = [[0, 0], [W, 0], [0, H], [W, H]].map(([sx, sy]) => {
      const [dx, dy] = L.inv((sx - s.x) / s.z, (sy - s.y) / s.z);
      return [p.w / 2 + dx, p.h / 2 + dy];
    });
    const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }, [settled, L, p.w, p.h]);

  useEffect(() => {
    let live = true;
    setBase(null);
    setDetail(null);
    if (p.paint) {
      const scale = BASE_PX_PAINTED / Math.max(bitmapBox[2] - bitmapBox[0], bitmapBox[3] - bitmapBox[1]);
      p.paint(bitmapBox, scale).then((b) => live && setBase(b));
    } else if (p.src && raster) baseBitmap(p.src, p.w, bitmapBox, BASE_PX).then((b) => live && setBase(b));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, p.w, bitmapKey, raster]);

  useEffect(() => {
    const want = layoutZoom(settled.z) * (window.devicePixelRatio || 1);
    if (!shown || !base || !raster || want <= base.scale * 1.25) {
      setDetail(null);
      return;
    }
    const v = visible, b = bitmapBox;
    const mx = (v[2] - v[0]) * 0.1, my = (v[3] - v[1]) * 0.1;
    const r: Box = [Math.max(b[0], v[0] - mx), Math.max(b[1], v[1] - my), Math.min(b[2], v[2] + mx), Math.min(b[3], v[3] + my)];
    if (r[2] <= r[0] || r[3] <= r[1]) return;
    const scale = Math.min(want, Math.sqrt(DETAIL_MAX_PX / ((r[2] - r[0]) * (r[3] - r[1]))));
    const src = p.src, paint = p.paint;
    let live = true;
    const id = window.setTimeout(() => (paint ? paint(r, scale) : rasterize(src!, p.w, r, scale)).then((b) => live && setDetail(b)), 120);
    return () => {
      live = false;
      window.clearTimeout(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled, base]);

  const { children } = p;
  const overlay = useMemo(() => (settled.z ? children?.(settled.z, visible) : null), [children, settled.z, visible]);

  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const hover = useRef<{ x: number; y: number } | null>(null);
  const hoverFrame = useRef(0);
  const [cursor, setCursor] = useState("grab");

  const lz = layoutZoom(settled.z);
  const W = p.w * lz, H = p.h * lz;
  return (
    <div
      ref={box}
      className={`relative h-full w-full touch-none select-none overflow-hidden ${p.className ?? ""}`}
      style={{ cursor }}
      onPointerDown={(e) => {
        const v = live.current;
        drag.current = { x: e.clientX, y: e.clientY, vx: v.x, vy: v.y, moved: false };
        try {
          (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
        } catch {
          /* pointer already gone (or synthetic): dragging still works inside the view */
        }
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d) {
          const dx = e.clientX - d.x, dy = e.clientY - d.y;
          if (!d.moved && Math.hypot(dx, dy) < 4) return;
          if (!d.moved) setCursor("grabbing");
          d.moved = true;
          fitted.current = false;
          setLive({ ...live.current, x: d.vx + dx, y: d.vy + dy });
        } else if (p.hoverTest && settled.z) {
          // at most one hit test per frame
          hover.current = { x: e.clientX, y: e.clientY };
          if (!hoverFrame.current) {
            hoverFrame.current = requestAnimationFrame(() => {
              hoverFrame.current = 0;
              const h = hover.current;
              if (h && !drag.current) setCursor(p.hoverTest!(...toContent(h.x, h.y)) ? "pointer" : "grab");
            });
          }
        }
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        drag.current = null;
        if (d?.moved) {
          setCursor("grab");
          settle();
        } else if (d && p.onPick && settled.z) p.onPick(...toContent(e.clientX, e.clientY));
      }}
      onDoubleClick={fitAll}
    >
      {settled.z > 0 && (
        <div
          ref={layer}
          className="pointer-events-none absolute will-change-transform"
          style={{ left: settled.x - W / 2, top: settled.y - H / 2, width: W, height: H, transformOrigin: "50% 50%" }}
        >
          {p.pictures?.map((q) => (
            <img key={q.src} src={q.src} alt="" draggable={false} className="absolute max-w-none"
                 style={{ left: q.box[0] * lz, top: q.box[1] * lz, width: (q.box[2] - q.box[0]) * lz, opacity: q.opacity,
                          height: (q.box[3] - q.box[1]) * lz, transform: q.flipX ? "scaleX(-1)" : undefined }} />
          ))}
          {!raster && p.src && (
            <img src={p.src} alt="" draggable={false} decoding="async"
                 className={`absolute inset-0 h-full w-full max-w-none ${p.imgClassName ?? ""}`} />
          )}
          {raster && base && <CanvasHolder bm={base} lz={lz} className={painted ? undefined : p.imgClassName} />}
          {raster && base && detail && <CanvasHolder bm={detail} lz={lz} />}
          <svg className="absolute inset-0 h-full w-full overflow-visible" viewBox={`0 0 ${p.w} ${p.h}`} preserveAspectRatio="none">
            {overlay}
          </svg>
        </div>
      )}
      {shown && raster && !base && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-zinc-500">{painted ? "comparing…" : "rendering…"}</div>
      )}
    </div>
  );
}

/** Places a bitmap's canvas over its area of the picture, at the current layout zoom. */
function CanvasHolder({ bm, lz, className }: { bm: Bitmap; lz: number; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const c = bm.canvas;
    c.style.width = "100%";
    c.style.height = "100%";
    c.style.display = "block";
    ref.current!.replaceChildren(c);
  }, [bm]);
  const [x1, y1, x2, y2] = bm.box;
  return (
    <div ref={ref} className={`absolute ${className ?? ""}`}
         style={{ left: x1 * lz, top: y1 * lz, width: (x2 - x1) * lz, height: (y2 - y1) * lz }} />
  );
}

// Keeps text upright and unmirrored inside a rotated/mirrored PanZoom.
export function uprightTransform(rotation: number, mirror: boolean): string {
  return `${mirror ? "scale(-1 1) " : ""}rotate(${-rotation})`;
}
