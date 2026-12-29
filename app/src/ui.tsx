import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from "react";
import { usePref } from "./prefs";

/** A pane's header. It is a container: as the pane narrows, button labels give way (HIDE_FIRST,
 *  HIDE_SOON), and when it is narrower still, the controls wrap onto a second line. */
export function PaneHeader({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="@container shrink-0 border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex min-h-10 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1">
        <span className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-700 uppercase dark:text-zinc-300">
          <span className="text-sky-600 dark:text-sky-400">{icon}</span>
          {title}
        </span>
        <span className="h-4 w-px bg-zinc-200 dark:bg-zinc-700" />
        {children}
      </div>
    </div>
  );
}

/** Labels of header buttons: the less needed go first as the pane narrows, then the rest (the icons stay). */
export const HIDE_FIRST = "hidden @5xl:inline";
export const HIDE_SOON = "hidden @4xl:inline";

export function IconButton({ active, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return (
    <button
      {...rest}
      className={`inline-flex h-7 min-w-7 items-center justify-center gap-1.5 rounded-md px-1.5 text-xs transition-colors disabled:opacity-35 ${
        active
          ? "bg-sky-600 text-white hover:bg-sky-500 dark:bg-sky-500/90 dark:hover:bg-sky-500"
          : "text-zinc-600 hover:bg-zinc-200 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
      } ${className ?? ""}`}
    />
  );
}

/** A header button that opens a small panel below it; a click elsewhere closes it. marked: lit
 *  also when closed (something in it is not as usual). */
export function Dropdown({ icon, label, labelClassName, title, marked, children }: {
  icon: ReactNode; label: string; labelClassName?: string; title: string; marked?: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <IconButton title={title} active={open || marked} onClick={() => setOpen(!open)}>
        {icon}
        <span className={`text-[11px] font-medium ${labelClassName ?? ""}`}>{label}</span>
      </IconButton>
      {open && (
        <div className="absolute top-full right-0 z-30 mt-1 min-w-44 rounded-lg border border-zinc-200 bg-white p-1 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
          {children}
        </div>
      )}
    </div>
  );
}

/** A row with a checkbox, for dropdown panels. */
export function CheckRow({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="accent-sky-600" />
      {children}
    </label>
  );
}

/** A row with a slider from 0 to 100 %, for dropdown panels. */
export function SliderRow({ label, title, value, onChange }: { label: string; title: string; value: number; onChange: (v: number) => void }) {
  return (
    <label title={title} className="flex items-center gap-2 px-2 py-1.5 text-xs text-zinc-700 dark:text-zinc-300">
      <span className="w-10">{label}</span>
      <input type="range" min={0} max={100} step={5} value={value} onChange={(e) => onChange(+e.target.value)} className="w-32 cursor-pointer accent-sky-600" />
      <span className="w-9 text-right font-mono text-[11px] text-zinc-500 dark:text-zinc-400">{value} %</span>
    </label>
  );
}

export function Segmented<T extends string>({ value, onChange, options }: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode; title: string }[];
}) {
  return (
    <div className="inline-flex h-8 items-center rounded-lg border border-zinc-200 bg-zinc-100 p-0.5 dark:border-zinc-800 dark:bg-zinc-900">
      {options.map((o) => (
        <button
          key={o.value}
          title={o.title}
          onClick={() => onChange(o.value)}
          className={`inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
            o.value === value
              ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-white"
              : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export type ChipTone = "zinc" | "amber" | "fuchsia" | "cyan";

export function Chip({ children, onClick, title, tone = "zinc", className }: {
  children: ReactNode;
  onClick?: () => void;
  title?: string;
  tone?: ChipTone;
  className?: string;
}) {
  const tones = {
    zinc: "border-zinc-300 bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700",
    amber: "border-amber-400/40 bg-amber-400/10 text-amber-700 hover:bg-amber-400/20 dark:text-amber-300",
    fuchsia: "border-fuchsia-500/40 bg-fuchsia-500/10 text-fuchsia-700 hover:bg-fuchsia-500/20 dark:text-fuchsia-300",
    cyan: "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 hover:bg-cyan-500/20 dark:text-cyan-300",
  };
  return (
    <button title={title} onClick={onClick} className={`inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${tones[tone]} ${className ?? ""}`}>
      {children}
    </button>
  );
}

/**
 * A card floating over the page, docked to the top-right corner of its parent and draggable
 * by any element marked data-drag-handle, also past the parent: anywhere inside the ancestor
 * matched by `bounds` (default: the parent), e.g. over the neighbouring pane. The place is
 * remembered as an offset from the parent's top-right corner; a smaller window moves the card
 * in for as long as it is small, without forgetting the place.
 *
 * It is position: fixed, so the parent's overflow does not clip it (an ancestor with a
 * transform or filter would).
 *
 * flip: show it mirrored to the parent's left side (same offset) without changing the
 * remembered place, e.g. while it would cover the selection; dragging it from there calls
 * onMoved and remembers the new place.
 */
export function Floating({ id, bounds, flip = false, onMoved, children }: {
  id: string;
  bounds?: string;
  flip?: boolean;
  onMoved?: () => void;
  children: ReactNode;
}) {
  const [pos, setPos] = usePref<string>(`float.${id}`, "12,12"); // right, top in px from the parent's top-right corner
  const [right, top] = pos.split(",").map(Number);
  const ref = useRef<HTMLDivElement>(null);
  const [, relayout] = useReducer((n: number) => n + 1, 0);

  const frame = () => {
    const el = ref.current, home = el?.parentElement, area = bounds ? home?.closest(bounds) : home;
    return el && home && area ? { el, home: home.getBoundingClientRect(), area: area.getBoundingClientRect() } : null;
  };
  type Frame = NonNullable<ReturnType<typeof frame>>;
  // where the card is shown for a wished left/top (viewport px): inside the bounds
  const clamp = (f: Frame, x: number, y: number) => [
    Math.min(Math.max(x, f.area.left), Math.max(f.area.left, f.area.right - f.el.offsetWidth)),
    Math.min(Math.max(y, f.area.top), Math.max(f.area.top, f.area.bottom - f.el.offsetHeight)),
  ];
  const remember = (f: Frame, x: number, y: number) =>
    setPos(`${Math.round(f.home.right - x - f.el.offsetWidth)},${Math.round(y - f.home.top)}`);

  useLayoutEffect(() => {
    // measured: place it before the first paint, and again when the panes or the card change size
    const el = ref.current, home = el?.parentElement, area = bounds ? home?.closest(bounds) : home;
    if (!el || !home || !area) return;
    relayout();
    const ro = new ResizeObserver(() => relayout());
    for (const e of [el, home, area]) ro.observe(e);
    return () => ro.disconnect();
  }, [bounds]);

  const f = frame();
  let style: CSSProperties = { visibility: "hidden" };
  if (f) {
    const [left, y] = clamp(f, flip ? f.home.left + right : f.home.right - right - f.el.offsetWidth, f.home.top + top);
    style = { left, top: y, maxHeight: f.area.height - 16, maxWidth: f.area.width - 16 };
  }

  return (
    <div
      ref={ref}
      data-floating={flip ? "flipped" : ""}
      className="fixed z-20 flex"
      style={style}
      onPointerDown={(e) => {
        if (!(e.target as Element).closest("[data-drag-handle]") || (e.target as Element).closest("button, a, input, select")) return;
        const f0 = frame();
        if (!f0) return;
        e.preventDefault();
        const shown = f0.el.getBoundingClientRect(); // continue from where it is shown
        if (flip) {
          remember(f0, shown.left, shown.top);
          onMoved?.();
        }
        const start = { x: e.clientX, y: e.clientY };
        const move = (ev: PointerEvent) => {
          const f1 = frame();
          if (f1) remember(f1, ...(clamp(f1, shown.left + ev.clientX - start.x, shown.top + ev.clientY - start.y) as [number, number]));
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
    >
      {children}
    </div>
  );
}

/** Switch between drawing a view as vector SVG (sharp, slower) or from bitmaps (smooth). */
export function VectorToggle({ vector, onToggle }: { vector: boolean; onToggle: () => void }) {
  return (
    <IconButton
      active={vector}
      onClick={onToggle}
      title={vector
        ? "HD: drawn as vectors, sharp at any zoom but slower to zoom. Click for smooth zooming (bitmaps)."
        : "Smooth zooming from bitmaps, sharpened after you stop. Click for HD (vectors, sharp at any zoom)."}
    >
      <span className="font-mono text-[10px] font-semibold">HD</span>
    </IconButton>
  );
}
