import { Check, Download, ExternalLink, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { MAPPINGS, mappingText, openUrl, renderUrl, systemsApi, type Fit, type Mapping, type MateInfo, type PartView } from "./api";
import { card, quiet, Skeleton } from "./ui";

type Pt = [number, number];
/** Where board mm land in a picture of one side: the picture, its size, and the mapping. */
interface Picture {
  src: string | null; // null: no ray-traced picture, the pads are drawn on their own
  w: number;
  h: number;
  at: (x: number, y: number) => Pt;
}

const pictures = new Map<string, Promise<Picture>>();
/** The side's ray-traced picture placed on the board, as the viewer does: the board's pixels are
 *  found from the picture's transparency and matched to the board outline's box. The back is
 *  shown as KiCad renders it, seen from below (mirrored left-right). */
function picture(version: number | undefined, part: PartView): Promise<Picture> {
  const back = part.side === "B";
  const plain: Picture = { src: null, w: 0, h: 0, at: (x, y) => [back ? -x : x, y] };
  if (!version || !part.bbox || !part.renders.includes(part.side)) return Promise.resolve(plain);
  const key = `${version}:${part.side}`;
  let p = pictures.get(key);
  if (!p) {
    const bbox = part.bbox;
    p = (async () => {
      const img = new Image();
      img.src = renderUrl(version, part.side);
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
      const sx = (x2 - x1 + 1) / (bbox[2] - bbox[0]), sy = (y2 - y1 + 1) / (bbox[3] - bbox[1]);
      return {
        src: img.src, w: W, h: H,
        at: (x: number, y: number): Pt => [back ? x2 - (x - bbox[0]) * sx : x1 + (x - bbox[0]) * sx, y1 + (y - bbox[1]) * sy],
      };
    })().catch(() => plain);
    pictures.set(key, p);
  }
  return p;
}

function corners(p: PartView["pads"][number]): Pt[] {
  const [, x, y, w, h, shape, angle] = p;
  if (shape === "circle") return [...Array(12)].map((_, i) => [x + (w / 2) * Math.cos((i * Math.PI) / 6), y + (w / 2) * Math.sin((i * Math.PI) / 6)]);
  const r = (-angle * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  return [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([dx, dy]) => [x + dx * c - dy * s, y + dx * s + dy * c]);
}

const tone = (agree: number | null | undefined, net: string | null) =>
  !net ? "rgba(161,161,170,0.25)" : agree == null ? "rgba(161,161,170,0.75)" : agree >= 0.5 ? "rgba(16,185,129,0.8)" : "rgba(239,68,68,0.9)";

/** One connector cut out of its board's picture, its pads coloured by whether the nets agree. */
function PartPicture({ part, version, agree, lit, onPick }: {
  part: PartView; version?: number; agree: Map<string, number | null>; lit: string | null; onPick: (pin: string) => void;
}) {
  const [pic, setPic] = useState<Picture | null>(null);
  useEffect(() => {
    let live = true;
    picture(version, part).then((p) => live && setPic(p));
    return () => {
      live = false;
    };
  }, [version, part]);
  if (!pic) return <Skeleton className="aspect-[4/3] w-full" />;

  const m = 2.5; // mm around the part
  const box = part.box;
  const edge = [pic.at(box[0] - m, box[1] - m), pic.at(box[2] + m, box[3] + m)];
  const vx = Math.min(edge[0][0], edge[1][0]), vy = Math.min(edge[0][1], edge[1][1]);
  const vw = Math.abs(edge[1][0] - edge[0][0]), vh = Math.abs(edge[1][1] - edge[0][1]);
  const unit = Math.max(vw, vh) / 100; // stroke and text sizes, whatever the picture's scale
  const pads = part.pads.filter((p) => p[0] !== "" || p[7]);
  const first = pads.find((p) => p[0] === "1");
  const numbers = pads.map((p) => Number(p[0])).filter((n) => Number.isFinite(n) && n > 0);
  const last = numbers.length ? pads.find((p) => p[0] === String(Math.max(...numbers))) : undefined;
  const label = (p: PartView["pads"][number], text: string, color: string) => {
    const [x, y] = pic.at(p[1], p[2]);
    return (
      <g>
        <circle cx={x} cy={y} r={unit * 3.2} fill="none" stroke={color} strokeWidth={unit * 0.7} />
        <text x={x} y={y - unit * 4.5} fontSize={unit * 5} fontWeight={700} textAnchor="middle" fill={color}
              stroke="rgba(0,0,0,0.7)" strokeWidth={unit * 0.8} paintOrder="stroke">{text}</text>
      </g>
    );
  };
  return (
    <figure>
      <svg viewBox={`${vx} ${vy} ${vw} ${vh}`} className="block max-h-80 w-full rounded-xl bg-zinc-900" preserveAspectRatio="xMidYMid meet">
        {pic.src && <image href={pic.src} x={0} y={0} width={pic.w} height={pic.h} />}
        {pads.map((p, i) => (
          <polygon key={i} points={corners(p).map(([x, y]) => pic.at(x, y).join(",")).join(" ")}
                   fill={tone(agree.get(p[0]), p[7])} stroke={p[0] === lit ? "#fff" : "rgba(0,0,0,0.5)"}
                   strokeWidth={p[0] === lit ? unit * 0.9 : unit * 0.15} className="cursor-pointer" onClick={() => onPick(p[0])}>
            <title>{`pin ${p[0] || "(no number)"} · ${p[7] ?? "not connected"}`}</title>
          </polygon>
        ))}
        {first && label(first, "1", "#facc15")}
        {last && last !== first && label(last, last[0], "#e4e4e7")}
        {lit && lit !== "1" && pads.filter((p) => p[0] === lit).slice(0, 1).map((p) => <g key="lit">{label(p, p[0], "#fff")}</g>)}
      </svg>
      <figcaption className="mt-1.5 text-xs text-zinc-500">
        {part.side === "B" ? "Back, seen from below" : "Front"}{pic.src ? " · KiCad's ray-traced picture" : " · pads only (no picture in this atlas)"}
      </figcaption>
    </figure>
  );
}

/** Two connectors side by side, to check by eye how they meet: pictures of both with pin 1
 *  marked, how well each mapping fits, and the pins under the one picked. */
export function MateView({ slug, a, b, order, chip, onUse, onClose }: {
  slug: string; a: string; b: string; order: string[];
  chip: (board: string) => React.ReactNode;
  onUse?: (pins: Mapping) => void; onClose: () => void;
}) {
  const [info, setInfo] = useState<MateInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<Mapping | null>(null);
  const [lit, setLit] = useState<{ a: string; b: string } | null>(null);
  const [onlyBad, setOnlyBad] = useState(false);
  useEffect(() => {
    systemsApi.mate(slug, a, b).then((i) => {
      setInfo(i);
      setPick((i.saved && MAPPINGS.some((m) => m.pins === i.saved) ? i.saved : i.fits[0].pins) as Mapping);
    }, (e) => setError(String(e instanceof Error ? e.message : e)));
  }, [slug, a, b]);
  const fit: Fit | undefined = info?.fits.find((f) => f.pins === pick);
  const [agreeA, agreeB] = useMemo(() => {
    const ma = new Map<string, number | null>(), mb = new Map<string, number | null>();
    for (const r of fit?.rows ?? []) {
      ma.set(r.a, r.agree);
      mb.set(r.b, r.agree);
    }
    return [ma, mb];
  }, [fit]);
  void order;

  if (error) return <div className={`${card} p-4 text-sm text-red-600 dark:text-red-400`}>{error}</div>;
  if (!info || !fit) return <Skeleton className="h-96" />;
  const rows = fit.rows.filter((r) => !onlyBad || (r.agree != null && r.agree < 0.5));
  const bad = fit.rows.filter((r) => r.agree != null && r.agree < 0.5).length;
  const pickA = (pin: string) => setLit({ a: pin, b: fit.rows.find((r) => r.a === pin)?.b ?? "" });
  const pickB = (pin: string) => setLit({ b: pin, a: fit.rows.find((r) => r.b === pin)?.a ?? "" });
  const end = (p: PartView) => (
    <div className="flex items-center gap-2 text-sm">
      {chip(p.board)}<span className="font-mono font-medium">{p.ref}</span>
      <span className="truncate text-xs text-zinc-500">{p.value}</span>
      {info.versions[p.board] && (
        <a href={`${openUrl(info.versions[p.board])}#part=${encodeURIComponent(p.ref)}`} target="_blank" rel="noreferrer"
           className="ml-auto text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100" title="Open in this board's atlas"><ExternalLink size={13} /></a>
      )}
    </div>
  );

  return (
    <div className={`${card} mt-2 p-4`}>
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold">Check this connection</h3>
        <span className="text-xs text-zinc-500">Pin 1 is ringed in yellow. Pads are green where the nets agree, red where they do not, grey where a side has no net.</span>
        <button onClick={onClose} className="ml-auto text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100" title="Close"><X size={16} /></button>
      </div>
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        <div>{end(info.a)}<div className="mt-2"><PartPicture part={info.a} version={info.versions[info.a.board]} agree={agreeA} lit={lit?.a ?? null} onPick={pickA} /></div></div>
        <div>{end(info.b)}<div className="mt-2"><PartPicture part={info.b} version={info.versions[info.b.board]} agree={agreeB} lit={lit?.b ?? null} onPick={pickB} /></div></div>
      </div>

      <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {info.fits.map((f) => {
          const on = f.pins === pick;
          return (
            <button key={f.pins} onClick={() => setPick(f.pins)}
                    className={`rounded-xl border p-3 text-left transition ${on ? "border-zinc-900 bg-zinc-50 dark:border-zinc-300 dark:bg-zinc-800/60" : "border-zinc-200 hover:border-zinc-300 dark:border-zinc-800 dark:hover:border-zinc-700"}`}>
              <div className="flex items-center gap-2 text-sm font-medium">
                {mappingText(f.pins)}
                <span className="font-mono text-xs text-zinc-500">{f.example}</span>
                {info.saved === f.pins && <span className="ml-auto rounded bg-zinc-900 px-1.5 text-[10px] font-semibold text-white uppercase dark:bg-zinc-100 dark:text-zinc-900">in use</span>}
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
                <div className={`h-full rounded-full ${(f.score ?? 0) >= 0.8 ? "bg-emerald-500" : (f.score ?? 0) >= 0.5 ? "bg-amber-500" : "bg-red-500"}`} style={{ width: `${Math.round((f.score ?? 0) * 100)}%` }} />
              </div>
              <p className="mt-1.5 text-xs text-zinc-500">
                {f.score == null ? "no signals to compare" : `${Math.round(f.score * 100)}% of ${f.compared} signals agree`}
                {f.supplies > 0 && <span className="whitespace-nowrap" title="Supplies and grounds are not part of the score: they meet under most mappings"> · {f.supplies_agree} of {f.supplies} supplies</span>}
              </p>
            </button>
          );
        })}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
        <span className="font-medium">{mappingText(fit.pins)}</span>
        <span className="text-zinc-500">{bad ? `${bad} pin${bad === 1 ? "" : "s"} where the names do not agree` : "every named signal agrees"}</span>
        <label className="ml-auto flex items-center gap-1.5 text-xs text-zinc-500"><input type="checkbox" checked={onlyBad} onChange={(e) => setOnlyBad(e.target.checked)} className="accent-zinc-900 dark:accent-zinc-100" /> Only disagreements</label>
        <button className={quiet} onClick={() => {
          const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
          const head = [`${a} pin`, `${a} net`, `${b} pin`, `${b} net`, "names agree"];
          const lines = fit.rows.map((r) => [r.a, r.a_net ?? "", r.b, r.b_net ?? "", r.agree == null ? "" : r.agree >= 0.5 ? "yes" : "no"].map(cell).join(","));
          const link = document.createElement("a");
          link.href = URL.createObjectURL(new Blob(["\ufeff" + [head.join(","), ...lines].join("\n")], { type: "text/csv" }));
          link.download = `${a}_${b}_${fit.pins}.csv`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 5000);
        }} title="These pins as CSV"><Download size={14} /> CSV</button>
        {onUse && info.saved !== fit.pins && <button className={quiet} onClick={() => onUse(fit.pins)}><Check size={14} /> Use {mappingText(fit.pins).toLowerCase()}</button>}
      </div>
      <div className="mt-2 max-h-80 overflow-auto rounded-xl border border-zinc-200 dark:border-zinc-800">
        <table className="w-full text-left text-[13px]">
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
            {rows.map((r) => {
              const on = lit?.a === r.a;
              const ok = r.agree == null ? null : r.agree >= 0.5;
              return (
                <tr key={`${r.a}-${r.b}`} onMouseEnter={() => setLit({ a: r.a, b: r.b })}
                    className={`[&>td]:px-3 [&>td]:py-1.5 ${on ? "bg-zinc-100 dark:bg-zinc-800" : ""}`}>
                  <td className={`w-6 ${ok === null ? "text-zinc-300" : ok ? "text-emerald-600" : "text-red-600 dark:text-red-400"}`}>{ok === null ? "·" : ok ? "✓" : "✗"}</td>
                  <td className="w-12 font-mono font-medium">{r.a}</td>
                  <td className="font-mono">{r.a_net ?? <span className="text-zinc-400">–</span>}</td>
                  <td className="w-6 text-zinc-300">⇄</td>
                  <td className="w-12 font-mono font-medium">{r.b}</td>
                  <td className="font-mono">{r.b_net ?? <span className="text-zinc-400">–</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
