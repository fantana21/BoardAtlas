import { ArrowDownToLine, ArrowLeftRight, ArrowUpToLine, Blend, Box as BoxIcon, CircuitBoard, Combine, FlipHorizontal2, Layers, Link2, Maximize, MousePointerClick, RotateCw, SunDim, Tag, Type } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { boxUnion, CAD_LAYERS, grow, pictureColours, renderedPicture, selectBoardNet, selectParts, stackedSvgUrl, type Box, type Footprint, type Marker, type Model, type Picture, type Selection, type Side } from "./data";
import { Board3D, type Board3DHandle } from "./Board3D";
import { hitBoard, netHighlight, sideIndex } from "./boardIndex";
import { BACK_OPACITY, LAYER_COLOURS, throughSvgUrl } from "./boardLayers";
import { boardDiff, DiffFrames, type DiffLook, type DiffModel } from "./diff";
import { boxesOverlap, circlesPath, framesPath, padsPath } from "./geom";
import { CAPS, FONT, ink, LINE, WEIGHT, type Marking } from "./marking";
import { PanZoom, uprightTransform, type Focus, type PanZoomHandle } from "./PanZoom";
import { usePref } from "./prefs";
import { has3D, partMarkings } from "./parts3d";
import { CheckRow, Dropdown, HIDE_FIRST, HIDE_SOON, IconButton, PaneHeader, Segmented, SliderRow, VectorToggle } from "./ui";

export type BoardMode = "F" | "B" | "FB";
// CAD: layer colours as in KiCad; render: KiCad ray-traced picture; 3d: the board in 3D, to turn
// ("real", the populated look of older viewers, is shown as CAD)
export type BoardLook = "cad" | "render" | "3d";

// what a click on the board can select, in the order it is tried
const PICKS: { key: string; label: string; title: string }[] = [
  { key: "pads", label: "Pads", title: "A click on a pad selects its net (otherwise its part)" },
  { key: "tracks", label: "Tracks and vias", title: "Their net" },
  { key: "parts", label: "Parts", title: "A click on a part's pads or anywhere in its outline" },
  { key: "pours", label: "Pours", title: "Copper zones: their net" },
];

interface Props {
  model: Model;
  selection: Selection | null;
  onSelect: (s: Selection) => void;
  mode: BoardMode;
  onMode: (m: BoardMode) => void;
  labels: boolean;
  onLabels: (on: boolean) => void;
  autoZoom: boolean;
  rotation: number;
  onRotate: () => void;
  mirrored: boolean; // the view mirrored left-right (both sides)
  onMirror: () => void;
  vector: boolean;
  onToggleVector: () => void;
  look: BoardLook;
  onLook: (l: BoardLook) => void;
  marker?: Marker | null; // a check's finding to show
  dark: boolean;
  diff?: { dm: DiffModel; look: DiffLook } | null; // show the changes (the picture diff, in the CAD look)
  // the list of changes asks for a side and layer, or the place of a part (also one that was removed)
  show?: { side?: Side; layer?: string; ref?: string; seq: number } | null;
}

export function BoardPane({ model, selection, onSelect, mode, onMode, labels, onLabels, autoZoom, rotation, onRotate, mirrored, onMirror, vector, onToggleVector, look: wanted, onLook, marker, dark, diff, show }: Props) {
  const hasRender = Object.keys(model.data.board.renders ?? {}).length > 0;
  const has3d = has3D();
  const look: BoardLook = wanted === "render" && hasRender ? "render" : wanted === "3d" && has3d ? "3d" : "cad";
  const in3d = look === "3d";
  const view3d = useRef<Board3DHandle>(null);
  const wrap = useRef<HTMLDivElement>(null);
  // front and back next to each other or one above the other: whichever shows the board larger
  // (a wide board stacks, a tall one sits side by side), for the current rotation
  const [row, setRow] = useState(true);
  const bbox = model.data.board.bbox;
  useEffect(() => {
    const el = wrap.current!;
    const turned = rotation % 180 !== 0;
    const bw = Math.max(turned ? bbox[3] - bbox[1] : bbox[2] - bbox[0], 1);
    const bh = Math.max(turned ? bbox[2] - bbox[0] : bbox[3] - bbox[1], 1);
    const ro = new ResizeObserver(() => {
      const W = el.clientWidth, H = el.clientHeight;
      setRow(Math.min(W / 2 / bw, H / bh) >= Math.min(W / bw, H / 2 / bh));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [rotation, bbox]);
  // combined: front and back in one view, the far side faint underneath (as seen through the
  // board), looked at from the front or, flipped, from the back
  const [combine, setCombine] = usePref<boolean>("boardCombine", false);
  const [near, setNear] = usePref<Side>("boardCombineSide", "F");
  const through = mode === "FB" && look === "cad" && combine && !diff; // the changes are shown side by side
  const sides: Side[] = through ? [near] : mode === "FB" ? ["F", "B"] : [mode];
  const handles = { F: useRef<PanZoomHandle>(null), B: useRef<PanZoomHandle>(null) };
  // locked: both sides keep the same zoom and the same board point in the middle; the back is
  // drawn mirrored (seen from below), so it moves mirrored, as if looking through the board
  const [lock, setLock] = usePref<boolean>("boardLock", false);
  // dim: darken the board under the highlight, so only what is selected stands out
  const [dim, setDim] = usePref<boolean>("boardDim", false);
  // generated: in 3D, the bodies BoardAtlas gives parts without a 3D model
  const [generated, setGenerated] = usePref<boolean>("boardGenerated", true);
  // the chips' part numbers printed on them, in place of the makers' logos (worked out from the 3D data)
  const [numbers, setNumbers] = usePref<boolean>("boardNumbers", true);
  const prints = has3d && look !== "cad";
  const standins = model.data.board.standins?.length ?? 0;
  // how solid the parts and the board are drawn (%): 0 hides them. The board only in 3D; the parts
  // in the rendered look where the page has the pictures without them
  const [partOpacity, setPartOpacity] = usePref<number>("boardPartOpacity", 100);
  const [boardOpacity, setBoardOpacity] = usePref<number>("boardBoardOpacity", 100);
  const fades = in3d || (look === "render" && !!model.data.board.bare);
  // the CAD look's layers that are shown (comma-separated keys, see CAD_LAYERS)
  const [cadLayers, setCadLayers] = usePref<string>("boardLayers", CAD_LAYERS.filter((l) => l.on).map((l) => l.key).join(","));
  const shownLayers = cadLayers.split(",");
  // what a click selects (comma-separated keys, see PICKS)
  const [pick, setPick] = usePref<string>("boardPick", "tracks,parts,pours");
  const picks = pick.split(",");
  const setPickKey = (key: string, on: boolean) => setPick(PICKS.filter((p) => (p.key === key ? on : picks.includes(p.key))).map((p) => p.key).join(","));
  const setLayer = (key: string, on: boolean) =>
    setCadLayers(CAD_LAYERS.filter((l) => (l.key === key ? on : shownLayers.includes(l.key))).map((l) => l.key).join(","));
  const locked = lock && mode === "FB" && !through;
  const onView = (s: Side) =>
    locked ? (c: [number, number], z: number, immediate: boolean) => handles[s === "F" ? "B" : "F"].current?.follow(c, z, immediate) : undefined;
  // flipping the combined view keeps the same board point in the middle at the same zoom
  const flipView = useRef<{ c: [number, number]; z: number } | null>(null);
  const flip = () => {
    flipView.current = handles[near].current?.view() ?? null;
    setNear(near === "F" ? "B" : "F");
  };
  useEffect(() => {
    const v = flipView.current;
    flipView.current = null;
    if (v) handles[near].current?.follow(v.c, v.z, true);
  }, [near]); // eslint-disable-line react-hooks/exhaustive-deps
  // the list of changes asks for something: its side shown, in the CAD look, with its layer
  const [place, setPlace] = useState<{ side: Side; box: Box; seq: number } | null>(null);
  useEffect(() => {
    if (!show) return;
    let side = show.side, box: Box | undefined, gone = false;
    if (show.ref) {
      const f = model.data.board.footprints.find((x) => x.ref === show.ref);
      const o = diff?.dm.old.footprints.find((x) => x[0] === show.ref);
      side = f?.side ?? o?.[1];
      box = f?.box ?? o?.[2];
      gone = !f;
    }
    if (!side) return;
    if (mode !== "FB" && mode !== side) onMode(side);
    if (diff && look !== "cad") onLook("cad");
    if (show.layer && show.layer !== "*" && !shownLayers.includes(show.layer)) setLayer(show.layer, true);
    if (box && gone) setPlace({ side, box, seq: show.seq }); // not on this version: where it was
  }, [show?.seq]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!locked) return;
    const v = handles.F.current?.view();
    if (v) handles.B.current?.follow(v.c, v.z, true);
  }, [locked]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PaneHeader icon={<CircuitBoard size={15} />} title="Board">
        {!in3d && <Segmented<BoardMode>
          value={mode}
          onChange={onMode}
          options={[
            { value: "F", label: "Front", title: "Board front" },
            { value: "B", label: "Back", title: "Board back, seen from below (as when you turn the board over)" },
            { value: "FB", label: "Both", title: "Front and back" },
          ]}
        />}
        <span className="flex-1 truncate text-xs text-zinc-500 dark:text-zinc-400">
          {diff && look !== "cad" ? "changes are shown in the CAD look" : in3d ? "drag to turn · right-drag to move · wheel to zoom" : through ? (near === "F" ? "the back seen through" : "from below, the front seen through") : mode === "B" ? "seen from below" : ""}
          {rotation ? `${through || mode === "B" ? " · " : ""}rotated ${rotation}°` : ""}
          {mirrored ? `${through || mode === "B" || rotation ? " · " : ""}mirrored` : ""}
        </span>
        {(hasRender || has3d) && ( // with only the CAD look there is nothing to choose
          <Segmented<BoardLook>
            value={look}
            onChange={onLook}
            options={[
              { value: "cad", label: "CAD", title: "Layer colours as in KiCad" },
              ...(hasRender ? [{ value: "render" as const, label: "Rendered", title: "KiCad ray-traced picture (3D models where the parts have them)" }] : []),
              ...(has3d ? [{ value: "3d" as const, label: "3D", title: "The board in 3D, with the parts' 3D models: drag to turn it" }] : []),
            ]}
          />
        )}
        {look === "cad" && (
          <Dropdown icon={<Layers size={14} />} label="Layers" labelClassName={HIDE_SOON} title="Board layers shown in the CAD look">
            {CAD_LAYERS.map((l) => (
              <CheckRow key={l.key} checked={shownLayers.includes(l.key)} onChange={(on) => setLayer(l.key, on)}>
                <span className="flex w-6 shrink-0 gap-0.5">
                  {(l.key === "edge" || mode !== "FB" ? [mode === "B" ? "B" : "F"] as Side[] : ["F", "B"] as Side[]).map((s) => (
                    <span key={s} className="size-2.5 rounded-sm ring-1 ring-black/25 dark:ring-white/20" style={{ background: LAYER_COLOURS[l.key]?.[s] }}
                          title={l.key === "edge" ? undefined : s === "F" ? "front" : "back"} />
                  ))}
                </span>
                {l.label}
              </CheckRow>
            ))}
          </Dropdown>
        )}
        <Dropdown icon={<MousePointerClick size={14} />} label="Select" labelClassName={HIDE_FIRST} title="What a click on the board selects">
          {PICKS.map((p) => (
            <CheckRow key={p.key} checked={picks.includes(p.key)} onChange={(on) => setPickKey(p.key, on)}>
              <span title={p.title}>{p.label}</span>
            </CheckRow>
          ))}
        </Dropdown>
        {mode === "FB" && look === "cad" && !diff && (
          <IconButton title="Combine front and back in one view: the back drawn faint under the front, as seen through the board"
                      active={combine} onClick={() => setCombine(!combine)}>
            <Combine size={14} />
            <span className={`text-[11px] font-medium ${HIDE_FIRST}`}>Combine</span>
          </IconButton>
        )}
        {through && (
          <IconButton title={near === "F" ? "Seen from the front: flip to look from the back (the front seen through)"
                                          : "Seen from the back: flip to look from the front (the back seen through)"}
                      active={near === "B"} onClick={flip}>
            <ArrowLeftRight size={14} />
            <span className="font-mono text-[10px]">{near === "F" ? "F" : "B"}</span>
          </IconButton>
        )}
        {mode === "FB" && !through && !in3d && (
          <IconButton title="Lock front and back: same zoom, panning one moves the other (the back as seen through the board)"
                      active={lock} onClick={() => setLock(!lock)}>
            <Link2 size={14} />
            <span className={`text-[11px] font-medium ${HIDE_SOON}`}>Lock</span>
          </IconButton>
        )}
        {in3d && (
          <>
            <IconButton title="Look at the board from above" onClick={() => view3d.current?.view("above")}>
              <ArrowDownToLine size={14} />
              <span className={`text-[11px] font-medium ${HIDE_SOON}`}>Above</span>
            </IconButton>
            <IconButton title="Look at the board from below" onClick={() => view3d.current?.view("below")}>
              <ArrowUpToLine size={14} />
              <span className={`text-[11px] font-medium ${HIDE_SOON}`}>Below</span>
            </IconButton>
            {standins > 0 && (
              <IconButton title={`${generated ? "Hide" : "Show"} the generated bodies: a standard model of the package, or a simple shape, for the ${standins} part${standins > 1 ? "s" : ""} without a 3D model`}
                          active={generated} onClick={() => setGenerated(!generated)}>
                <BoxIcon size={14} />
                <span className={`text-[11px] font-medium ${HIDE_SOON}`}>Generated</span>
              </IconButton>
            )}
          </>
        )}
        {fades && (
          <Dropdown icon={<Blend size={14} />} label="Opacity" labelClassName={HIDE_SOON} marked={partOpacity < 100 || (in3d && boardOpacity < 100)}
                    title={in3d ? "How solid the parts and the board are drawn: see what is under the parts and inside the board" : "How solid the parts are drawn: see what is under them"}>
            <SliderRow label="Parts" title="Down to 0: hidden, and a click goes to the board under them" value={partOpacity} onChange={setPartOpacity} />
            {in3d && <SliderRow label="Board" title="A selected net stays, with its tracks and vias on the inner layers" value={boardOpacity} onChange={setBoardOpacity} />}
          </Dropdown>
        )}
        <IconButton title="Reference labels on the board" active={labels} onClick={() => onLabels(!labels)}>
          <Tag size={14} />
        </IconButton>
        {prints && (
          <IconButton title="Part numbers on the chips, as real ones are marked, in place of the makers' logos" active={numbers} onClick={() => setNumbers(!numbers)}>
            <Type size={14} />
          </IconButton>
        )}
        <IconButton title="Dim the board except what is highlighted" active={dim} onClick={() => setDim(!dim)}>
          <SunDim size={14} />
          <span className={`text-[11px] font-medium ${HIDE_SOON}`}>Dim</span>
        </IconButton>
        {!in3d && (
          <>
            <IconButton title="Rotate the board by 90°" onClick={onRotate}>
              <RotateCw size={14} />
              <span className="font-mono text-[10px]">{rotation}°</span>
            </IconButton>
            <IconButton title="Mirror the board left-right" active={mirrored} onClick={onMirror}>
              <FlipHorizontal2 size={14} />
            </IconButton>
          </>
        )}
        {look === "cad" && <VectorToggle vector={vector} onToggle={onToggleVector} />}
        <IconButton title="Fit board (or double-click)" onClick={() => (in3d ? view3d.current?.view("fit") : sides.forEach((s) => handles[s].current?.fit()))}>
          <Maximize size={14} />
        </IconButton>
      </PaneHeader>
      <div ref={wrap} className={`flex min-h-0 flex-1 gap-px bg-zinc-300 dark:bg-zinc-800 ${row ? "flex-row" : "flex-col"}`}>
        {in3d && <Board3D model={model} selection={selection} onSelect={onSelect} handle={view3d} dim={dim} labels={labels} numbers={numbers} generated={generated}
                           opacity={partOpacity / 100} boardOpacity={boardOpacity / 100} pick={pick} autoZoom={autoZoom} />}
        {!in3d && sides.map((s) => (
          <BoardSide key={through ? "combined" : s} side={s} model={model} selection={selection} onSelect={onSelect} labels={labels} numbers={prints && numbers} marker={marker}
                     autoZoom={autoZoom} rotation={rotation} flip={mirrored} vector={vector} look={look} handle={handles[s]}
                     locked={locked} onView={onView(s)} dim={dim} cadLayers={cadLayers} through={through} pick={pick}
                     dark={dark} diff={look === "cad" ? diff : null} partOpacity={partOpacity / 100} place={place?.side === s ? place : null} />
        ))}
      </div>
    </div>
  );
}

const other = (s: Side): Side => (s === "F" ? "B" : "F");

function NetHighlight({ paths }: { paths: ReturnType<typeof netHighlight> }) {
  return (
    <g className="fill-amber-400 stroke-amber-400">
      {paths.zones && <path d={paths.zones} className="fill-amber-400/25" strokeWidth={0.1} />}
      {paths.tracks.map(([w, d]) => (
        <path key={w} d={d} fill="none" strokeWidth={w} strokeLinecap="round" />
      ))}
      {paths.vias && <path d={paths.vias} stroke="none" />}
      {paths.pads && <path d={paths.pads} stroke="none" />}
    </g>
  );
}

function PartHighlight({ fps, pads, dashed }: { fps: Footprint[]; pads: string; dashed?: boolean }) {
  return (
    <g>
      <path d={pads} className="fill-amber-400" />
      {fps.map((f) => (
        <rect key={f.ref} x={f.box[0]} y={f.box[1]} width={f.box[2] - f.box[0]} height={f.box[3] - f.box[1]}
              className="fill-amber-400/10 stroke-amber-400" strokeWidth={2} vectorEffect="non-scaling-stroke"
              strokeDasharray={dashed ? "6 4" : undefined} />
      ))}
    </g>
  );
}

function BoardSide({ side, model, selection, onSelect, labels, numbers, autoZoom, rotation, flip, vector, look, handle, locked, onView, dim, cadLayers, through, pick, marker, dark, diff, partOpacity, place }: {
  side: Side; model: Model; selection: Selection | null; onSelect: (s: Selection) => void; labels: boolean; marker?: Marker | null;
  numbers: boolean; // print the chips' part numbers on them (rendered look)
  autoZoom: boolean; rotation: number; flip: boolean; vector: boolean; look: BoardLook; handle: RefObject<PanZoomHandle | null>;
  locked: boolean; onView?: (c: [number, number], z: number, immediate: boolean) => void; dim: boolean; cadLayers: string;
  through: boolean; // this side with the other seen through it (CAD look)
  pick: string; // what a click selects (see PICKS)
  dark: boolean;
  diff: { dm: DiffModel; look: DiffLook } | null | undefined; // draw the changes (CAD look)
  partOpacity: number; // of the parts in the rendered look, over the picture without them
  place: { box: Box; seq: number } | null; // show this place (a part that is no longer there)
}) {
  const b = model.data.board;
  const info = b.sides[side];
  const mirror = (side === "B") !== flip; // the back is seen from below; the mirror button turns both
  const [src, setSrc] = useState<string | null>(null);
  const [pictures, setPictures] = useState<Picture[]>([]); // rendered: without its parts (if the page has that) and with them
  const [focus, setFocus] = useState<Focus | null>(null);
  useEffect(() => {
    let live = true;
    setSrc(null);
    setPictures([]);
    const r = b.renders?.[side], bare = b.bare?.[side];
    if (look === "render" && r !== undefined)
      Promise.all((bare === undefined ? [r] : [bare, r]).map((i) => renderedPicture(i, side, b.bbox))).then((p) => live && setPictures(p));
    else {
      const shown = cadLayers.split(",");
      const ids = (s: Side) => b.sides[s].layers.filter(([key]) => shown.includes(key)).map(([, i]) => i);
      if (through) {
        // the far side under this one; the outline once, on top
        const far = b.sides[other(side)].layers.filter(([key]) => shown.includes(key) && key !== "edge").map(([, i]) => i);
        if (far.length || ids(side).length) throughSvgUrl(far, ids(side)).then((u) => live && setSrc(u));
      } else if (ids(side).length) stackedSvgUrl(ids(side)).then((u) => live && setSrc(u));
    }
    return () => {
      live = false;
    };
  }, [info, look, side, b, cadLayers, through]);

  // the numbers on the chips, on their faces' colours in the picture
  const [prints, setPrints] = useState<Print[]>([]);
  useEffect(() => {
    let live = true;
    if (numbers && look === "render") picturePrints(model, side).then((p) => live && setPrints(p)).catch(() => {}); // 3D data that cannot be read: the picture as it is
    else setPrints([]);
    return () => {
      live = false;
    };
  }, [numbers, look, side, model]);
  const printed = useMemo(() => new Map(prints.map((p) => [p.ref, p])), [prints]);

  const bd = useMemo(() => (diff && !through ? boardDiff(model, diff.dm, side, cadLayers.split(","), diff.look, dark) : null),
    [diff, through, model, side, cadLayers, dark]);
  useEffect(() => {
    if (place) setFocus({ box: grow(place.box, 8), seq: place.seq });
  }, [place?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  const idx = useMemo(() => sideIndex(model, side), [model, side]);
  const back = useMemo(() => (through ? sideIndex(model, other(side)) : null), [model, side, through]); // the side seen through the board
  // pre-render the board area plus a margin for parts overhanging the edge
  const bitmapBox = useMemo<Box>(() => [b.bbox[0] - 6, b.bbox[1] - 6, b.bbox[2] + 6, b.bbox[3] + 6], [b.bbox]);
  const refs = useMemo(() => new Set(selection?.refs ?? []), [selection]);
  const nets = useMemo(() => new Set(selection?.boardNets ?? []), [selection]);

  // highlight geometry, built once per selection as a few combined paths
  const netPaths = useMemo(() => (nets.size ? netHighlight(idx, side, nets, b.footprints, true) : null), [nets, idx, side, b]);
  const backNetPaths = useMemo(() => (nets.size && back ? netHighlight(back, other(side), nets, b.footprints, false) : null), [nets, back, b]);

  const partFps = useMemo(() => idx.fps.filter((f) => refs.has(f.ref)), [idx, refs]);
  const partPads = useMemo(() => padsPath(partFps.flatMap((f) => f.pads)), [partFps]);
  const backPartFps = useMemo(() => (back ? back.fps.filter((f) => refs.has(f.ref)) : []), [back, refs]);
  const backPartPads = useMemo(() => padsPath(backPartFps.flatMap((f) => f.pads)), [backPartFps]);

  // follow selections made in the schematic or the UI
  useEffect(() => {
    if (!autoZoom || !selection || selection.origin === "board" || selection.jump === false) return;
    // locked views zoom once: on the side with the selected parts, or the front for a net
    if (locked && (refs.size ? partFps.length === 0 : side === "B")) return;
    const boxes: Box[] = [...partFps, ...backPartFps].map((f) => f.box);
    if (netPaths) boxes.push(...netPaths.boxes);
    if (backNetPaths) boxes.push(...backNetPaths.boxes);
    const u = boxUnion(boxes);
    if (u) setFocus({ box: grow(u, refs.size ? 12 : 8, refs.size ? 4 : 1.3), seq: selection.seq });
  }, [selection?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  // a board finding or change: zoom to it (linked views: the front leads; else its own side)
  useEffect(() => {
    if (marker?.where !== "board" || (locked && side === "B") || (!locked && marker.side && marker.side !== side && !through)) return;
    const u = marker.focus ?? boxUnion([...marker.pts.map(([x, y]): Box => [x, y, x, y]), ...(marker.boxes ?? [])]);
    if (u) setFocus({ box: grow(u, 6), seq: marker.seq });
  }, [marker?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  // what a click selects; in the combined view both sides count
  const hit = (x: number, y: number, tol: number) => hitBoard(back ? [idx, back] : [idx], pick, x, y, tol);

  return (
    <div className="relative min-h-0 min-w-0 flex-1 bg-[#0b0d10]">
      <PanZoom
        handle={handle}
        onView={onView}
        w={info.w}
        h={info.h}
        src={src}
        mirror={mirror}
        rotation={rotation}
        fitBox={b.bbox}
        bitmapBox={bitmapBox}
        raster={!vector}
        pictures={pictures.map((p, i) => (i ? { ...p, opacity: partOpacity } : p))}
        paint={bd?.paint ?? null}
        paintKey={bd?.key}
        focus={focus}
        maxZoom={80}
        hoverTest={(x, y, t) => !!hit(x, y, t)}
        onPick={(x, y, t) => {
          const h = hit(x, y, t);
          if (h?.ref) onSelect(selectParts([h.ref], "board"));
          else if (h?.net !== undefined) onSelect(selectBoardNet(model, h.net, "board"));
        }}
      >
        {(z, visible) => (
          <>
            {bd && <DiffFrames frames={bd.frames} />}
            {prints.length > 0 && partOpacity > 0 && <Numbers prints={prints} labels={labels} opacity={partOpacity} />}
            {dim && (refs.size > 0 || nets.size > 0) && (
              <rect x={-info.w} y={-info.h} width={info.w * 3} height={info.h * 3} fill="#000" opacity={0.7} />
            )}
            {/* the far side's highlight faint and its parts dashed, under this side's */}
            {backNetPaths && <g opacity={BACK_OPACITY + 0.2}><NetHighlight paths={backNetPaths} /></g>}
            {backPartFps.length > 0 && <g opacity={BACK_OPACITY + 0.2}><PartHighlight fps={backPartFps} pads={backPartPads} dashed /></g>}
            {netPaths && <NetHighlight paths={netPaths} />}
            {partFps.length > 0 && <PartHighlight fps={partFps} pads={partPads} />}
            {labels && back && <Labels fps={back.fps} z={z} visible={visible} upright={uprightTransform(rotation, mirror)} refs={refs} faint />}
            {labels && <Labels fps={idx.fps} z={z} visible={visible} upright={uprightTransform(rotation, mirror)} refs={refs}
                                printed={partOpacity > 0 ? printed : undefined} turned={(m) => reading(m, rotation, mirror)} />}
            {/* a finding: a white ring with a dark halo, seen on every layer colour */}
            {marker?.where === "board" && (!marker.side || marker.side === side || through) && (() => {
              const d = circlesPath(marker.pts.map(([x, y]) => [x, y, Math.max(0.3, 16 / z)]))
                + framesPath(marker.boxes ?? [], Math.max(0.2, 7 / z));
              const f = marker.focus && (marker.boxes?.length ?? 0) > 1 ? framesPath([marker.focus], Math.max(0.2, 7 / z)) : "";
              return (
                <>
                  <path d={d} fill="none" stroke="#000" strokeOpacity={0.75} strokeWidth={6} vectorEffect="non-scaling-stroke" />
                  <path d={d} fill="none" stroke="#fff" strokeWidth={2.5} vectorEffect="non-scaling-stroke" />
                  {f && <path d={f} fill="none" stroke="#f59e0b" strokeWidth={3} vectorEffect="non-scaling-stroke" />}
                </>
              );
            })()}
          </>
        )}
      </PanZoom>
      <div className="pointer-events-none absolute top-2 left-2 rounded bg-black/55 px-2 py-0.5 text-[11px] font-medium tracking-wide text-zinc-200">
        {through ? (side === "F" ? "FRONT · BACK SEEN THROUGH" : "BACK · FRONT SEEN THROUGH") : side === "F" ? "FRONT" : "BACK"}
      </div>
    </div>
  );
}

/** A part's printed number, with its face's colour in the picture. */
interface Print {
  mark: Marking;
  face: number[];
  ref: string;
}

const pictured = new WeakMap<Model, Partial<Record<Side, Promise<Print[]>>>>();
/** What is printed on the parts in a side's rendered picture; worked out once. */
function picturePrints(model: Model, side: Side): Promise<Print[]> {
  const known = pictured.get(model) ?? {};
  pictured.set(model, known);
  return (known[side] ??= (async () => {
    const b = model.data.board, r = b.renders?.[side];
    if (r === undefined) return [];
    const marks = (await partMarkings(model)).filter((m) => m.back === (side === "B"));
    const faces = await pictureColours(r, side, b.bbox, marks.map((m) => (m.plain.length ? m.plain : [m.at])));
    return marks.map((mark, i) => ({ mark, face: faces[i], ref: b.footprints[mark.part].ref }));
  })());
}

/** Which way a label along the text on a part runs, so that it can be read in this view whichever
 * way the part lies: from the left or from below. */
function reading(m: Marking, rotation: number, mirror: boolean): { right: [number, number]; down: [number, number] } {
  const a = (rotation * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const seen = ([x, y]: [number, number]): [number, number] => [(mirror ? -x : x) * c - y * s, (mirror ? -x : x) * s + y * c];
  const flip = (v: [number, number], on: boolean): [number, number] => (on ? [-v[0], -v[1]] : v);
  const r = seen(m.right), right = flip(m.right, r[0] < -0.01 || (r[0] < 0.01 && r[1] > 0));
  const [rx, ry] = seen(right), d = seen(m.down);
  return { right, down: flip(m.down, -ry * d[0] + rx * d[1] < 0) };
}
/** With the references shown, a part's own takes this much of the room its number is in. */
const REF_ROOM = 0.36;
const share = (m: Marking) => {
  const tall = ((m.lines.length - 1) * LINE + CAPS) * m.size, ref = Math.min(REF_ROOM * m.room[1], 2.2);
  return { ref, scale: Math.min(1, ((m.room[1] - ref) * 0.86) / tall) };
};

/** The chips' numbers in the rendered look, over patches that hide what the picture has there. */
const Numbers = memo(function Numbers({ prints, labels, opacity }: { prints: Print[]; labels: boolean; opacity: number }) {
  return (
    <g opacity={opacity} style={{ fontFamily: FONT, fontWeight: WEIGHT }}>
      {prints.map(({ mark: m, face, ref }) => {
        const { right, down } = m, { ref: over, scale } = labels ? share(m) : { ref: 0, scale: 1 };
        const x = m.at[0] + (down[0] * over) / 2, y = m.at[1] + (down[1] * over) / 2;
        return (
          <g key={ref}>
            {m.patches.length > 0 && <path d={m.patches.map((p) => `M${p.map((q) => q.map((v) => v.toFixed(3)).join(" ")).join("L")}Z`).join("")} fill={`rgb(${face.join()})`} />}
            <g transform={`matrix(${right.join()},${down.join()},${x},${y})`} fill={`rgb(${ink(face).join()})`} fontSize={m.size * scale} textAnchor="middle">
              {m.lines.map((l, i) => (
                <text key={i} y={((i - (m.lines.length - 1) / 2) * LINE + CAPS / 2) * m.size * scale}>{l}</text>
              ))}
            </g>
          </g>
        );
      })}
    </g>
  );
});

// faint: the far side's labels in the combined view; printed: the parts with their number on them,
// which have the reference over it, along with it
function Labels({ fps, z, visible, upright, refs, faint, printed, turned }: {
  fps: Footprint[]; z: number; visible: Box; upright: string; refs: Set<string>; faint?: boolean;
  printed?: Map<string, Print>; turned?: (m: Marking) => { right: [number, number]; down: [number, number] };
}) {
  return (
    <g className="font-mono" style={{ paintOrder: "stroke" }}>
      {fps.map((f) => {
        const w = f.box[2] - f.box[0], h = f.box[3] - f.box[1];
        const m = printed?.get(f.ref)?.mark, over = m ? share(m).ref : 0;
        const size = m ? over * 0.95 : Math.min(Math.max(Math.min(w, h) * 0.38, 0.25), 2.2);
        const sel = refs.has(f.ref);
        if ((size * z < 7 && !sel) || !boxesOverlap(f.box, visible)) return null; // unreadable or off screen
        let cx = (f.box[0] + f.box[2]) / 2, cy = (f.box[1] + f.box[3]) / 2, way = upright;
        if (m && turned) {
          const { right, down } = turned(m), up = (m.room[1] - over) / 2;
          [cx, cy] = [m.at[0] - m.down[0] * up, m.at[1] - m.down[1] * up]; // over the text, as that lies
          way = `matrix(${right.join()},${down.join()},0,0)`;
        }
        return (
          <text
            key={f.ref}
            transform={`translate(${cx} ${cy}) ${way}`}
            fontSize={sel ? Math.max(size, 11 / z) : size}
            textAnchor="middle"
            dominantBaseline="central"
            className={sel ? "fill-amber-300 font-bold" : faint ? "fill-cyan-200/60" : "fill-white/85"}
            stroke="#000"
            strokeOpacity={0.75}
            strokeWidth={size * 0.18}
          >
            {f.ref}
          </text>
        );
      })}
    </g>
  );
}
