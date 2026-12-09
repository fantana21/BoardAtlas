import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { usePref } from "./prefs";

export function PaneHeader({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 bg-white px-3 dark:border-zinc-800 dark:bg-zinc-900">
      <span className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-700 uppercase dark:text-zinc-300">
        <span className="text-sky-600 dark:text-sky-400">{icon}</span>
        {title}
      </span>
      <span className="h-4 w-px bg-zinc-200 dark:bg-zinc-700" />
      {children}
    </div>
  );
}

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

/** A header button that opens a small panel below it; a click elsewhere closes it. */
export function Dropdown({ icon, label, title, children }: { icon: ReactNode; label: string; title: string; children: ReactNode }) {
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
      <IconButton title={title} active={open} onClick={() => setOpen(!open)}>
        {icon}
        <span className="text-[11px] font-medium">{label}</span>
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

export function Chip({ children, onClick, title, tone = "zinc" }: {
  children: ReactNode;
  onClick?: () => void;
  title?: string;
  tone?: "zinc" | "amber" | "fuchsia" | "cyan";
}) {
  const tones = {
    zinc: "border-zinc-300 bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700",
    amber: "border-amber-400/40 bg-amber-400/10 text-amber-700 hover:bg-amber-400/20 dark:text-amber-300",
    fuchsia: "border-fuchsia-500/40 bg-fuchsia-500/10 text-fuchsia-700 hover:bg-fuchsia-500/20 dark:text-fuchsia-300",
    cyan: "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 hover:bg-cyan-500/20 dark:text-cyan-300",
  };
  return (
    <button title={title} onClick={onClick} className={`inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${tones[tone]}`}>
      {children}
    </button>
  );
}

/**
 * A card floating over its (position: relative) parent, docked to the top-right corner and
 * draggable by any element marked data-drag-handle. The offset is remembered, and the card
 * is kept inside the parent.
 */
export function Floating({ id, children }: { id: string; children: ReactNode }) {
  const [pos, setPos] = usePref<string>(`float.${id}`, "12,12"); // right, top in px
  const [right, top] = pos.split(",").map(Number);
  const ref = useRef<HTMLDivElement>(null);

  const clamp = (r: number, t: number) => {
    const el = ref.current, parent = el?.parentElement;
    if (!el || !parent) return [r, t];
    const maxR = Math.max(0, parent.clientWidth - el.offsetWidth), maxT = Math.max(0, parent.clientHeight - el.offsetHeight);
    return [Math.min(Math.max(r, 0), maxR), Math.min(Math.max(t, 0), maxT)];
  };

  useEffect(() => {
    // keep it inside when the pane gets smaller
    const parent = ref.current?.parentElement;
    if (!parent) return;
    const ro = new ResizeObserver(() => {
      const [r, t] = clamp(right, top);
      if (r !== right || t !== top) setPos(`${Math.round(r)},${Math.round(t)}`);
    });
    ro.observe(parent);
    return () => ro.disconnect();
  });

  return (
    <div
      ref={ref}
      className="absolute z-20 flex"
      style={{ right, top, maxHeight: "calc(100% - 16px)" }}
      onPointerDown={(e) => {
        if (!(e.target as Element).closest("[data-drag-handle]") || (e.target as Element).closest("button, a, input, select")) return;
        e.preventDefault();
        const start = { x: e.clientX, y: e.clientY, r: right, t: top };
        const move = (ev: PointerEvent) => {
          const [r, t] = clamp(start.r - (ev.clientX - start.x), start.t + (ev.clientY - start.y));
          setPos(`${Math.round(r)},${Math.round(t)}`);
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
