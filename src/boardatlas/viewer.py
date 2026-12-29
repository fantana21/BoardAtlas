"""BoardAtlas: one self-contained HTML file with a KiCad project's schematic and board,
cross-probed.

    boardatlas PROJECT.kicad_pro -o atlas.html [--title TEXT]

The page itself is the React app in app/ (built with `npm run build` into
src/boardatlas/template/index.html, which ships with the package). This module fills
it with the design data:

* schematic: every sheet as SVG from kicad-cli, plus symbol outlines, pins and wires
  parsed from the .kicad_sch files and the nets from kicad-cli's netlist;
* board: front and back as SVG from kicad-cli, plus footprints, pads, tracks, vias
  and poured copper parsed from the .kicad_pcb file, for highlighting and hit tests;
  optionally KiCad's ray-traced pictures of both sides.

Parts match by reference. Nets match through the pins they connect (reference +
pin number), because schematic and board net names differ ("/MCU1/SDA" vs. "SDA").
Only kicad-cli (KiCad 10) and Python are needed; the page opens offline in any
current browser.
"""
from __future__ import annotations

import argparse
import base64
import gzip
import html as html_text
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from collections import Counter, defaultdict
from collections.abc import Callable
from struct import error as struct_error
from pathlib import Path

from boardatlas import __version__, packages
from boardatlas.compare import compare, drawing_changes, is_empty, markdown as changes_markdown, read_atlas, svgs_of
from boardatlas.kicad import KiCadCli, child, children, find_kicad_bin, log, parse_sexpr

TEMPLATE = Path(__file__).resolve().parent / "template" / "index.html"
PLACEHOLDER = "<!--KV_DATA-->"

# --------------------------------------------------------------------------
# S-expression reading
# --------------------------------------------------------------------------
def xy(node) -> tuple[float, float]:
    return float(node[1]), float(node[2])


def prop(node: list, name: str) -> str | None:
    for p in children(node, "property"):
        if len(p) > 2 and p[1] == name:
            return p[2]
    return None


def r3(v: float) -> float:
    return round(v, 3)


# --------------------------------------------------------------------------
# Schematic
# --------------------------------------------------------------------------
PART_FIELDS = ["Description", "ALTIUM_VALUE", "PARTNUMBER", "MANUFACTURER 1", "MANUFACTURER PART NUMBER 1",
               "MANUFACTURER 2", "MANUFACTURER PART NUMBER 2", "Manufacturer", "MPN", "Datasheet"]


def lib_geometry(libsym: list, libs: dict) -> dict:
    """{unit: {"pts": [(x, y)...], "pins": [(number, x, y)]}} in library coordinates (y up)."""
    ext = child(libsym, "extends")
    if ext and ext[1] in libs:
        return lib_geometry(libs[ext[1]], libs)
    units: dict[int, dict] = {}
    for sub in children(libsym, "symbol"):
        m = re.search(r"_(\d+)_(\d+)$", sub[1])
        if not m or int(m.group(2)) > 1:  # unit, body style (0 = common, 1 = normal)
            continue
        g = units.setdefault(int(m.group(1)), {"pts": [], "pins": []})
        for it in sub[2:]:
            if not isinstance(it, list) or not it:
                continue
            k = it[0]
            if k == "rectangle":
                g["pts"] += [xy(child(it, "start")), xy(child(it, "end"))]
            elif k in ("polyline", "bezier"):
                g["pts"] += [xy(p) for p in children(child(it, "pts"), "xy")]
            elif k == "circle":
                (cx, cy), r = xy(child(it, "center")), float(child(it, "radius")[1])
                g["pts"] += [(cx - r, cy - r), (cx + r, cy + r)]
            elif k == "arc":
                g["pts"] += [xy(child(it, n)) for n in ("start", "mid", "end") if child(it, n)]
            elif k == "pin":
                at = child(it, "at")
                x, y = float(at[1]), float(at[2])
                a = math.radians(float(at[3])) if len(at) > 3 else 0.0
                length = float(child(it, "length")[1]) if child(it, "length") else 0.0
                number = child(it, "number")
                g["pts"] += [(x, y), (x + length * math.cos(a), y + length * math.sin(a))]
                g["pins"].append((number[1] if number else "", x, y))
    return units


def placement(at: list, mirror: str | None):
    """Map library coordinates (y up) of a placed symbol to sheet coordinates (y down).

    The shape is rotated counter-clockwise by the placement angle, then mirrored
    along the sheet's axes. Measured on this design with check_placement(): CCW vs.
    CW puts 91% vs. 49% of pins on a wire, and rotate-then-mirror beats
    mirror-then-rotate on the mirrored parts.
    """
    x0, y0 = float(at[1]), float(at[2])
    a = math.radians(float(at[3]) if len(at) > 3 else 0.0)
    c, s = round(math.cos(a), 9), round(math.sin(a), 9)

    def f(px: float, py: float) -> tuple[float, float]:
        x, y = px, -py  # library y points up, the sheet's y points down
        x, y = x * c + y * s, -x * s + y * c
        if mirror == "x":
            y = -y
        elif mirror == "y":
            x = -x
        return x0 + x, y0 + y

    return f


def key(x: float, y: float) -> tuple[int, int]:
    return round(x * 100), round(y * 100)  # 0.01 mm grid for coincidence tests


def resolve_vars(text: str, fields: dict) -> str:
    return re.sub(r"\$\{([^}]+)\}", lambda m: fields.get(m.group(1), m.group(0)), text or "")


class Sheet:
    def __init__(self, name: str, names: list[str], file: str, page: str, inst_path: str):
        self.name, self.names, self.file, self.page, self.inst_path = name, names, file, page, inst_path
        self.symbols: list = []      # [ref, x1, y1, x2, y2]
        self.pins: list = []         # [ref, number, x, y]
        self.wires: list = []        # [x1, y1, x2, y2]
        self.labels: list = []       # [kind, text, x, y]
        self.power: list = []        # [net name, x, y] (power symbol pins)
        self.junctions: list = []
        self.no_connects: list = []
        self.sheetsyms: list = []    # [child index, x1, y1, x2, y2]
        self.parent = -1


def load_schematic(root: Path, aliases: dict | None = None) -> tuple[list[Sheet], dict]:
    """Sheets in hierarchy order, and part details {ref: {...}} from the symbols' fields.
    Bus aliases kept in the sheets (KiCad 6 to 9) go into `aliases` {name: [members]}."""
    cache: dict[str, list] = {}
    parts: dict[str, dict] = {}
    unit_of: dict[str, int] = {}  # the unit each part's details are from

    def tree(file: str) -> list:
        if file not in cache:
            cache[file] = parse_sexpr((root.parent / file).read_text(encoding="utf-8"))
        return cache[file]

    sheets: list[Sheet] = []
    root_tree = tree(root.name)
    root_uuid = child(root_tree, "uuid")[1]
    root_page = "1"
    si = child(root_tree, "sheet_instances")
    if si is not None:
        for p in children(si, "path"):
            if p[1] == "/" and child(p, "page"):
                root_page = child(p, "page")[1]

    def walk(file: str, names: list[str], inst_path: str, page: str, parent: int) -> int:
        t = tree(file)
        sh = Sheet(names[-1] if names else "Top", names, file, page, inst_path)
        sh.parent = parent
        idx = len(sheets)
        sheets.append(sh)
        if aliases is not None:
            for a in children(t, "bus_alias"):
                members = child(a, "members")
                aliases[a[1]] = list(members[1:]) if members else []
        lib_node = child(t, "lib_symbols")
        libs = {c[1]: c for c in children(lib_node, "symbol")} if lib_node else {}
        geo_cache: dict[str, dict] = {}
        for sym in children(t, "symbol"):
            lib_id = child(sym, "lib_name") or child(sym, "lib_id")
            libsym = libs.get(lib_id[1]) if lib_id else None
            if libsym is None:
                continue
            if lib_id[1] not in geo_cache:
                geo_cache[lib_id[1]] = lib_geometry(libsym, libs)
            geo = geo_cache[lib_id[1]]
            unit = int(child(sym, "unit")[1]) if child(sym, "unit") else 1
            ref = prop(sym, "Reference") or "?"
            inst = child(sym, "instances")
            if inst is not None:
                for proj in children(inst, "project"):
                    for p in children(proj, "path"):
                        if p[1] == inst_path:
                            ref = child(p, "reference")[1] if child(p, "reference") else ref
                            unit = int(child(p, "unit")[1]) if child(p, "unit") else unit
            mirror = child(sym, "mirror")
            f = placement(child(sym, "at"), mirror[1] if mirror else None)
            geos = [geo.get(0, {"pts": [], "pins": []}), geo.get(unit, {"pts": [], "pins": []})]
            pts = [f(x, y) for g in geos for x, y in g["pts"]]
            is_power = child(libsym, "power") is not None or ref.startswith("#")
            for g in geos:
                for number, x, y in g["pins"]:
                    px, py = f(x, y)
                    if is_power:
                        sh.power.append([prop(sym, "Value") or "", px, py])
                    else:
                        sh.pins.append([ref, number, px, py])
            if is_power:
                continue
            if pts:
                xs, ys = [p[0] for p in pts], [p[1] for p in pts]
                sh.symbols.append([ref, min(xs), min(ys), max(xs), max(ys)])
            if unit < unit_of.get(ref, sys.maxsize):  # the lowest, wherever the file has it: units can differ
                unit_of[ref] = unit
                fields = {p[1]: p[2] for p in children(sym, "property") if len(p) > 2}
                info = {"value": resolve_vars(fields.get("Value", ""), fields),
                        "footprint": fields.get("Footprint", "")}
                for name in PART_FIELDS:
                    if fields.get(name, "").strip() and fields[name] not in ("~",):
                        info[name] = resolve_vars(fields[name], fields)
                if (child(sym, "dnp") or [None, "no"])[1] == "yes":
                    info["dnp"] = "yes"  # do not populate
                if (child(sym, "in_bom") or [None, "yes"])[1] == "no":
                    info["in_bom"] = "no"
                parts[ref] = info
        for w in children(t, "wire"):
            (x1, y1), (x2, y2) = [xy(p) for p in children(child(w, "pts"), "xy")][:2]
            sh.wires.append([x1, y1, x2, y2])
        for j in children(t, "junction"):
            sh.junctions.append(xy(child(j, "at")))
        for nc in children(t, "no_connect"):
            sh.no_connects.append(xy(child(nc, "at")))
        for kind in ("label", "global_label", "hierarchical_label"):
            for lb in children(t, kind):
                x, y = xy(child(lb, "at"))
                sh.labels.append([kind, lb[1], x, y])
        for s in children(t, "sheet"):
            sname, sfile = prop(s, "Sheetname") or prop(s, "Sheet name"), prop(s, "Sheetfile") or prop(s, "Sheet file")
            suuid = child(s, "uuid")[1]
            spage = "?"
            inst = child(s, "instances")
            if inst is not None:
                for proj in children(inst, "project"):
                    for p in children(proj, "path"):
                        if p[1] == inst_path and child(p, "page"):
                            spage = child(p, "page")[1]
            (x, y), (w, h) = xy(child(s, "at")), xy(child(s, "size"))
            ci = walk(sfile, names + [sname], f"{inst_path}/{suuid}", spage, idx)
            sh.sheetsyms.append([ci, x, y, x + w, y + h])
        return idx

    walk(root.name, [], f"/{root_uuid}", root_page, -1)
    return sheets, parts


def project_bus_aliases(pro: Path) -> dict:
    """Bus aliases kept in the project file (KiCad 10): {name: [members]}."""
    try:
        found = json.loads(pro.read_text(encoding="utf-8")).get("schematic", {}).get("bus_aliases", {})
    except (OSError, ValueError):
        return {}
    return {k: [str(m) for m in v] for k, v in found.items() if isinstance(v, list)} if isinstance(found, dict) else {}


def check_placement(sheets: list[Sheet]) -> float:
    """Share of component pins on a wire end, junction, label, no-connect, power pin or other pin."""
    hits = total = 0
    for sh in sheets:
        spots = Counter()
        for x1, y1, x2, y2 in sh.wires:
            spots[key(x1, y1)] += 1
            spots[key(x2, y2)] += 1
        for x, y in sh.junctions + sh.no_connects:
            spots[key(x, y)] += 1
        for _, _, x, y in sh.labels:
            spots[key(x, y)] += 1
        for _, x, y in sh.power:
            spots[key(x, y)] += 1
        pin_spots = Counter(key(x, y) for _, _, x, y in sh.pins)
        for _, _, x, y in sh.pins:
            k = key(x, y)
            total += 1
            hits += spots[k] > 0 or pin_spots[k] > 1
    return hits / total if total else 1.0


class UnionFind:
    def __init__(self):
        self.parent: dict = {}

    def find(self, a):
        self.parent.setdefault(a, a)
        while self.parent[a] != a:
            self.parent[a] = self.parent[self.parent[a]]
            a = self.parent[a]
        return a

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[ra] = rb


def netlist_nets(cli: KiCadCli, sch: Path, tmp: Path) -> dict[str, list[tuple[str, str]]]:
    out = tmp / "netlist.net"
    cli("sch", "export", "netlist", "--format", "kicadsexpr", "-o", str(out), str(sch), quiet=True)
    t = parse_sexpr(out.read_text(encoding="utf-8"))
    nets: dict[str, list] = {}
    for n in children(child(t, "nets"), "net"):
        nets[child(n, "name")[1]] = [(child(nd, "ref")[1], child(nd, "pin")[1]) for nd in children(n, "node")]
    return nets


LABEL_KINDS = {"label": "L", "global_label": "G", "hierarchical_label": "H", "power": "P"}


def assign_wire_nets(sheets: list[Sheet], pin_net: dict, net_names: set[str]) -> tuple[list[list], list[list]]:
    """Per sheet: wires [[net, x1, y1, x2, y2], ...] whose net could be identified, and
    labels [[net or None, kind, text, x, y], ...] (net labels and power symbols)."""
    result, label_result = [], []
    for sh in sheets:
        uf = UnionFind()
        horiz, vert = defaultdict(list), defaultdict(list)
        for i, (x1, y1, x2, y2) in enumerate(sh.wires):
            uf.union(key(x1, y1), key(x2, y2))
            uf.union(("w", i), key(x1, y1))
            if round(y1, 2) == round(y2, 2):
                horiz[round(y1 * 100)].append((min(x1, x2), max(x1, x2), i))
            elif round(x1, 2) == round(x2, 2):
                vert[round(x1 * 100)].append((min(y1, y2), max(y1, y2), i))

        def on_wire(x: float, y: float):
            for lo, hi, i in horiz.get(round(y * 100), ()):
                if lo - 0.01 <= x <= hi + 0.01:
                    yield i
            for lo, hi, i in vert.get(round(x * 100), ()):
                if lo - 0.01 <= y <= hi + 0.01:
                    yield i

        points = [(x1, y1) for x1, y1, _, _ in sh.wires] + [(x2, y2) for _, _, x2, y2 in sh.wires]
        points += list(sh.junctions)
        for x, y in points:  # a wire end or junction on another wire connects to it
            for i in on_wire(x, y):
                uf.union(key(x, y), ("w", i))
        votes: dict = defaultdict(Counter)
        for ref, number, x, y in sh.pins:
            net = pin_net.get((ref, number))
            if net:
                for i in on_wire(x, y):
                    votes[uf.find(("w", i))][net] += 1
        path = "/" + "/".join(sh.names) + "/" if sh.names else "/"
        for kind, text, x, y in sh.labels:
            for cand in ((text,) if kind == "global_label" else (path + text, text)):
                if cand in net_names:
                    for i in on_wire(x, y):
                        votes[uf.find(("w", i))][cand] += 1
                    break
        for name, x, y in sh.power:
            if name in net_names:
                for i in on_wire(x, y):
                    votes[uf.find(("w", i))][name] += 1
        wires = []
        for i, (x1, y1, x2, y2) in enumerate(sh.wires):
            v = votes.get(uf.find(("w", i)))
            if v:
                wires.append([v.most_common(1)[0][0], x1, y1, x2, y2])
        result.append(wires)

        # labels: the net of the wire they sit on, else the net their name stands for
        labels, seen = [], set()
        for kind, text, x, y in sh.labels + [["power", n, x, y] for n, x, y in sh.power]:
            if (kind, text, key(x, y)) in seen:
                continue
            seen.add((kind, text, key(x, y)))
            net = None
            for i in on_wire(x, y):
                v = votes.get(uf.find(("w", i)))
                if v:
                    net = v.most_common(1)[0][0]
                    break
            if net is None:
                cands = (text,) if kind in ("global_label", "power") else (path + text, text)
                net = next((c for c in cands if c in net_names), None)
            labels.append([net, LABEL_KINDS[kind], text, x, y])
        label_result.append(labels)
    return result, label_result


# --------------------------------------------------------------------------
# Board
# --------------------------------------------------------------------------
def net_of(node: list, numbers: dict[str, str]) -> str | None:
    """The net name of a pad, track, via or zone. KiCad 10 writes (net "name"). Older versions
    write (net 5 "name") on pads but only (net 5) on tracks, vias and zones, and list the
    numbers once at the top of the file (numbers: number -> name)."""
    n = child(node, "net")
    if n is None or len(n) < 2 or not isinstance(n[1], str):
        return None
    if len(n) > 2:
        return n[2] if isinstance(n[2], str) else None
    return numbers.get(n[1], n[1])


def arc_length(p1: tuple, pm: tuple, p2: tuple) -> float:
    """Length of the arc from p1 through pm to p2."""
    (ax, ay), (bx, by), (cx, cy) = p1, pm, p2
    d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by))
    if abs(d) < 1e-12:  # the three points lie on a line
        return math.dist(p1, p2)
    ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d
    uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d
    a1 = math.atan2(ay - uy, ax - ux)
    to_mid, to_end = (math.atan2(by - uy, bx - ux) - a1) % math.tau, (math.atan2(cy - uy, cx - ux) - a1) % math.tau
    return math.hypot(ax - ux, ay - uy) * (to_end if to_mid <= to_end else math.tau - to_end)


Loose = dict[str, tuple[str, list[int]]]  # a part's reference: its footprint name, its pads' footprints


def loose_parts(board: dict, nets: dict[str, list], sch_to_board: list[int], parts: dict) -> Loose:
    """The schematic's parts that are missing on the board while their pads are there, each a
    footprint of its own without a reference (Altium leaves them so when a component is exploded
    into its primitives). A part gets its pads back only if each of its connected pins, on two
    nets or more, finds exactly one with its number on its net, all of them close together;
    numbered pads next to them that are on no net are its mounting pads."""
    fps, there = board["footprints"], {f["ref"] for f in board["footprints"]}
    loose = {i: f["pads"][0] for i, f in enumerate(fps) if f["ref"] == "?" and len(f["pads"]) == 1 and f["pads"][0][1]}
    if not loose:
        return {}
    by_pin = defaultdict(list)
    for i, p in loose.items():
        by_pin[(p[1], p[0])].append(i)
    by_name = {n.rsplit("/", 1)[-1]: i for i, n in enumerate(board["nets"])}
    pins: dict[str, dict[str, int]] = defaultdict(dict)
    for (name, nodes), on in zip(nets.items(), sch_to_board):
        for ref, pin in nodes:
            if ref in parts and ref not in there:
                pins[ref][pin] = on if on >= 0 else by_name.get(name.rsplit("/", 1)[-1], -1)
    out: Loose = {}
    for ref, of in pins.items():
        found = {pin: by_pin[(pin, net)] for pin, net in of.items() if net >= 0 or by_pin[(pin, net)]}
        if any(len(c) != 1 for c in found.values()) or len({n for n in of.values() if n >= 0}) < 2:
            continue
        mine = [c[0] for c in found.values()]
        at = [(loose[i][3], loose[i][4]) for i in mine]
        if len({fps[i]["side"] for i in mine}) > 1 or any(
                min(math.dist(a, b) for j, b in enumerate(at) if j != i) > 10 for i, a in enumerate(at)):
            continue
        x1, y1, x2, y2 = min(x for x, _ in at), min(y for _, y in at), max(x for x, _ in at), max(y for _, y in at)
        near = max(3.0, (x2 - x1) / 2, (y2 - y1) / 2)
        mine += [i for i, p in loose.items() if p[0] < 0 and p[1] not in of and fps[i]["side"] == fps[mine[0]]["side"]
                 and x1 - near <= p[3] <= x2 + near and y1 - near <= p[4] <= y2 + near]
        for i in mine:
            del loose[i]
        by_pin.clear()
        for i, p in loose.items():
            by_pin[(p[1], p[0])].append(i)
        out[ref] = (parts[ref].get("footprint", ""), mine)
    return out


def join_loose(fps: list[list], loose: Loose | None) -> list[list | None]:
    """The board's footprints with each of these parts as one footprint, in the place of its pad
    with the first number; None in the place of its other pads."""
    out: list[list | None] = list(fps)
    for ref, (name, members) in (loose or {}).items():
        def number(i: int) -> tuple:
            n = str(child(fps[i], "pad")[1])
            return (not n.isdigit(), int(n) if n.isdigit() else 0, n)
        first = min(members, key=number)
        at = child(fps[first], "at")
        X, Y, turn = float(at[1]), float(at[2]), math.radians(float(at[3]) if len(at) > 3 else 0.0)
        c, s = math.cos(turn), math.sin(turn)
        whole = ["footprint", name, ["layer", child(fps[first], "layer")[1]], at, ["property", "Reference", ref]]
        for i in members:
            fp, pad = fps[i], child(fps[i], "pad")
            fa, pa = child(fp, "at"), child(pad, "at")
            r = math.radians(float(fa[3]) if len(fa) > 3 else 0.0)
            px, py = float(pa[1]), float(pa[2])
            dx, dy = float(fa[1]) + px * math.cos(r) + py * math.sin(r) - X, float(fa[2]) - px * math.sin(r) + py * math.cos(r) - Y
            place = ["at", str(dx * c - dy * s), str(dx * s + dy * c), *pa[3:4]]  # into the first pad's footprint
            whole.append([place if x is pa else x for x in pad])
            out[i] = None
        out[first] = whole
    return out


def load_board(pcb: Path, loose: Loose | None = None) -> dict:
    """Footprints with pads, front/back tracks, vias and zone outlines, in board mm."""
    b = parse_sexpr(pcb.read_text(encoding="utf-8"))
    numbers = {n[1]: n[2] for n in children(b, "net") if len(n) > 2 and isinstance(n[2], str)}
    nets: dict[str, int] = {}

    def nid(name: str | None) -> int:
        if not name:
            return -1
        return nets.setdefault(name, len(nets))

    footprints, pad_net = [], {}
    in_file = list(children(b, "footprint"))
    for fp in join_loose(in_file, loose):
        if fp is None:
            continue
        ref = prop(fp, "Reference") or "?"
        side = "B" if child(fp, "layer")[1].startswith("B.") else "F"
        at = child(fp, "at")
        X, Y = float(at[1]), float(at[2])
        A = math.radians(float(at[3]) if len(at) > 3 else 0.0)
        c, s = math.cos(A), math.sin(A)
        place = lambda lx, ly: (X + lx * c + ly * s, Y - lx * s + ly * c)  # KiCad: CCW, y down
        pads, pts = [], []
        for p in children(fp, "pad"):
            pa, size = child(p, "at"), child(p, "size")
            px, py = place(float(pa[1]), float(pa[2]))
            ang = float(pa[3]) if len(pa) > 3 else 0.0  # pad angle in the file is absolute
            w, h = (float(size[1]), float(size[2])) if size else (0.5, 0.5)
            shape = p[3] if len(p) > 3 else "rect"
            layers = " ".join(child(p, "layers")[1:]) if child(p, "layers") else ""
            on = "FB" if "*.Cu" in layers or ("F.Cu" in layers and "B.Cu" in layers) else (
                "B" if "B.Cu" in layers else "F")
            net = net_of(p, numbers)
            if net:
                pad_net[(ref, p[1])] = net
            pads.append([nid(net), p[1], shape, r3(px), r3(py), r3(w), r3(h), round(ang, 1), on])
            rr = math.hypot(w, h) / 2
            pts += [(px - rr, py - rr), (px + rr, py + rr)]
        for g in fp[1:]:  # courtyard outline, if any, defines the part's extent
            if isinstance(g, list) and g and g[0] in ("fp_line", "fp_rect", "fp_poly", "fp_circle", "fp_arc"):
                layer = child(g, "layer")
                if layer is None or not layer[1].endswith("CrtYd"):
                    continue
                for k in ("start", "end", "mid", "center"):
                    if child(g, k):
                        pts.append(place(*xy(child(g, k))))
                if child(g, "pts"):
                    pts += [place(*xy(q)) for q in children(child(g, "pts"), "xy")]
        if not pts:
            pts = [(X - 0.5, Y - 0.5), (X + 0.5, Y + 0.5)]
        xs, ys = [q[0] for q in pts], [q[1] for q in pts]
        footprints.append({"ref": ref, "side": side, "x": r3(X), "y": r3(Y), "rot": round(math.degrees(A), 1),
                           "box": [r3(min(xs)), r3(min(ys)), r3(max(xs)), r3(max(ys))], "pads": pads})
        if loose and ref in loose:  # where its pads are placed, each on its own (see compare)
            places = [child(in_file[i], "at") for i in loose[ref][1]]
            footprints[-1]["loose"] = [[r3(float(a[1])), r3(float(a[2])), round(float(a[3]) if len(a) > 3 else 0.0, 1)] for a in places]

    tracks = []
    for s in children(b, "segment"):
        layer = child(s, "layer")[1]
        if layer in ("F.Cu", "B.Cu"):
            (x1, y1), (x2, y2) = xy(child(s, "start")), xy(child(s, "end"))
            tracks.append([nid(net_of(s, numbers)), layer[0], r3(x1), r3(y1), r3(x2), r3(y2), r3(float(child(s, "width")[1]))])
    for a in children(b, "arc"):
        layer = child(a, "layer")[1]
        if layer in ("F.Cu", "B.Cu"):
            p1, pm, p2 = xy(child(a, "start")), xy(child(a, "mid")), xy(child(a, "end"))
            w = r3(float(child(a, "width")[1]))
            for q1, q2 in ((p1, pm), (pm, p2)):  # coarse, good enough for highlighting
                tracks.append([nid(net_of(a, numbers)), layer[0], r3(q1[0]), r3(q1[1]), r3(q2[0]), r3(q2[1]), w])
    vias = []
    for v in children(b, "via"):
        x, y = xy(child(v, "at"))
        vias.append([nid(net_of(v, numbers)), r3(x), r3(y), r3(float(child(v, "size")[1]))])
    # routed copper per net, on every copper layer: track length per layer (mm) and the number of vias
    copper: dict[int, dict] = {}
    for s in [*children(b, "segment"), *children(b, "arc")]:
        layer, n = child(s, "layer")[1], nid(net_of(s, numbers))
        if n < 0 or not layer.endswith(".Cu"):
            continue
        p1, p2 = xy(child(s, "start")), xy(child(s, "end"))
        length = arc_length(p1, xy(child(s, "mid")), p2) if s[0] == "arc" else math.dist(p1, p2)
        per_layer = copper.setdefault(n, {"len": {}, "vias": 0})["len"]
        per_layer[layer] = per_layer.get(layer, 0.0) + length
    for n, *_ in vias:
        if n >= 0:
            copper.setdefault(n, {"len": {}, "vias": 0})["vias"] += 1
    for c in copper.values():
        c["len"] = {k: round(v, 2) for k, v in c["len"].items()}
    zones = []  # the poured copper as filled (with clearances), front and back only
    for z in children(b, "zone"):
        layers = [child(z, "layer")[1]] if child(z, "layer") else list(child(z, "layers")[1:]) if child(z, "layers") else []
        net = nid(net_of(z, numbers) or (child(z, "net_name") or [None, None])[1])
        for fill in children(z, "filled_polygon"):
            layer = child(fill, "layer")[1] if child(fill, "layer") else (layers[0] if layers else "")
            if layer in ("F.Cu", "B.Cu"):
                pts = [c for q in children(child(fill, "pts"), "xy") for c in (r3(float(q[1])), r3(float(q[2])))]
                zones.append([net, layer[0], pts])

    outline = board_outline(b)
    edge = []
    for g in b[1:]:
        if isinstance(g, list) and g and g[0].startswith("gr_") and child(g, "layer") and child(g, "layer")[1] == "Edge.Cuts":
            for k in ("start", "end", "mid", "center"):
                if child(g, k):
                    edge.append(xy(child(g, k)))
            if child(g, "pts"):
                edge += [xy(q) for q in children(child(g, "pts"), "xy")]
    if not edge:
        edge = [(f["box"][0], f["box"][1]) for f in footprints] + [(f["box"][2], f["box"][3]) for f in footprints]
    bbox = [r3(min(p[0] for p in edge)), r3(min(p[1] for p in edge)), r3(max(p[0] for p in edge)), r3(max(p[1] for p in edge))]
    return {"nets": list(nets), "footprints": footprints, "tracks": tracks, "vias": vias, "zones": zones,
            "bbox": bbox, "pad_net": pad_net, "outline": outline, "copper": copper, "look": board_look(b),
            "inner": inner_copper(b, lambda item: nid(net_of(item, numbers)))}


def inner_copper(b: list, net: Callable[[list], int]) -> dict | None:
    """The tracks on the inner copper layers, for the 3D view. Layers are numbered from the front
    (0: F.Cu) to the back; `depths` is where each lies in the board (0: front, 1: back), from the
    stackup or, without one, evenly spaced; `tracks` are [net, layer, x1, y1, x2, y2, width] and
    `spans` the blind and buried vias, [index in the vias, first layer, last layer]. None if the
    board has nothing there."""
    used = {child(s, "layer")[1] for s in [*children(b, "segment"), *children(b, "arc")]}
    used |= {str(x[1]) for x in (child(b, "layers") or []) if isinstance(x, list) and len(x) > 1}
    used |= {name for v in children(b, "via") for name in (child(v, "layers") or [])[1:]}
    names = ["F.Cu", *sorted((n for n in used if re.fullmatch(r"In\d+\.Cu", n)), key=lambda n: int(n[2:-3])), "B.Cu"]
    number = {n: i for i, n in enumerate(names)}
    tracks = []
    for s in [*children(b, "segment"), *children(b, "arc")]:
        layer = number.get(child(s, "layer")[1], 0)
        if 0 < layer < len(names) - 1 and net(s) >= 0:
            points = [xy(child(s, k)) for k in ("start", "mid", "end") if child(s, k)]
            for (x1, y1), (x2, y2) in zip(points, points[1:]):
                tracks.append([net(s), layer, *(round(v, 3) for v in (x1, y1, x2, y2, float(child(s, "width")[1])))])
    spans = []
    for i, v in enumerate(children(b, "via")):
        ends = sorted(number[n] for n in (child(v, "layers") or [])[1:] if n in number)
        if len(ends) > 1 and (ends[0], ends[-1]) != (0, len(names) - 1):
            spans.append([i, ends[0], ends[-1]])
    if not tracks and not spans:
        return None
    # how deep each layer lies: to the middle of its copper, between those of the outer layers
    at, middles = 0.0, {}
    stackup = child(child(b, "setup") or [], "stackup")
    for layer in children(stackup, "layer") if stackup else []:
        thick = sum(float(t[1]) for t in children(layer, "thickness") if len(t) > 1)
        if layer[1] in number:
            middles[layer[1]] = at + thick / 2
        at += thick
    if len(middles) == len(names) and middles["B.Cu"] > middles["F.Cu"]:
        depths = [(middles[n] - middles["F.Cu"]) / (middles["B.Cu"] - middles["F.Cu"]) for n in names]
    else:
        depths = [i / (len(names) - 1) for i in range(len(names))]
    return {"depths": [round(d, 4) for d in depths], "tracks": tracks, "spans": spans}


def board_look(b: list) -> dict:
    """How the board looks, from its stackup: solder mask and silkscreen colours per side (KiCad's
    names, as "Green", or "#RRGGBBAA"), the copper finish and the thickness in mm."""
    look: dict = {"mask": {}, "silk": {}, "finish": "", "thickness": 1.6}
    general = child(b, "general")
    thickness = child(general, "thickness") if general else None
    if thickness and len(thickness) > 1:
        look["thickness"] = float(thickness[1])
    setup = child(b, "setup")
    stackup = child(setup, "stackup") if setup else None
    if stackup:
        for layer in children(stackup, "layer"):
            kind = str((child(layer, "type") or ["", ""])[1])
            colour = str((child(layer, "color") or ["", ""])[1])
            side = "F" if kind.startswith("Top") else "B" if kind.startswith("Bottom") else ""
            if side and colour:
                if "Solder Mask" in kind:
                    look["mask"][side] = colour
                elif "Silk Screen" in kind:
                    look["silk"][side] = colour
        finish = child(stackup, "copper_finish")
        if finish and len(finish) > 1:
            look["finish"] = str(finish[1])
    return look


def board_outline(b: list) -> list[list[tuple[float, float]]]:
    """Closed loops of the Edge.Cuts outline (arcs as short segments), for filling the board."""
    segs = []
    for g in b[1:]:
        if not (isinstance(g, list) and g and g[0].startswith("gr_") and child(g, "layer") is not None
                and child(g, "layer")[1] == "Edge.Cuts"):
            continue
        if g[0] == "gr_line":
            segs.append([xy(child(g, "start")), xy(child(g, "end"))])
        elif g[0] == "gr_arc":
            (x1, y1), (xm, ym), (x2, y2) = xy(child(g, "start")), xy(child(g, "mid")), xy(child(g, "end"))
            d = 2 * (x1 * (ym - y2) + xm * (y2 - y1) + x2 * (y1 - ym))
            if abs(d) < 1e-9:
                segs.append([(x1, y1), (x2, y2)])
                continue
            ux = ((x1 * x1 + y1 * y1) * (ym - y2) + (xm * xm + ym * ym) * (y2 - y1) + (x2 * x2 + y2 * y2) * (y1 - ym)) / d
            uy = ((x1 * x1 + y1 * y1) * (x2 - xm) + (xm * xm + ym * ym) * (x1 - x2) + (x2 * x2 + y2 * y2) * (xm - x1)) / d
            r = math.hypot(x1 - ux, y1 - uy)
            a1, am, a2 = (math.atan2(y - uy, x - ux) for x, y in ((x1, y1), (xm, ym), (x2, y2)))
            span = (a2 - a1) % (2 * math.pi)
            if not ((am - a1) % (2 * math.pi) < span):  # the arc runs the other way round
                span -= 2 * math.pi
            n = max(4, int(abs(span) * r / 0.5))
            segs.append([(ux + r * math.cos(a1 + span * i / n), uy + r * math.sin(a1 + span * i / n)) for i in range(n + 1)])
        elif g[0] == "gr_rect":
            (x1, y1), (x2, y2) = xy(child(g, "start")), xy(child(g, "end"))
            segs.append([(x1, y1), (x2, y1), (x2, y2), (x1, y2), (x1, y1)])
        elif g[0] == "gr_circle":
            (cx, cy), (ex, ey) = xy(child(g, "center")), xy(child(g, "end"))
            r = math.hypot(ex - cx, ey - cy)
            segs.append([(cx + r * math.cos(i * math.pi / 32), cy + r * math.sin(i * math.pi / 32)) for i in range(65)])
        elif g[0] == "gr_poly" and child(g, "pts") is not None:
            pts = [xy(q) for q in children(child(g, "pts"), "xy")]
            segs.append(pts + pts[:1])
    loops, k = [], lambda p: (round(p[0], 2), round(p[1], 2))
    while segs:
        loop = list(segs.pop())
        while k(loop[0]) != k(loop[-1]):
            for i, s in enumerate(segs):
                if k(s[0]) == k(loop[-1]):
                    loop += s[1:]
                elif k(s[-1]) == k(loop[-1]):
                    loop += list(reversed(s))[1:]
                else:
                    continue
                segs.pop(i)
                break
            else:
                break  # open outline: keep what we have
        loops.append([(r3(x), r3(y)) for x, y in loop])
    return loops


# The CAD look's layers, bottom to top: (key in the page, KiCad layer, file name suffix that
# kicad-cli's --mode-multi gives it). The page stacks the ones switched on in its layer filter.
CAD_LAYERS = [("cu", "{s}.Cu", "{s}_Cu"), ("mask", "{s}.Mask", "{s}_Mask"), ("fab", "{s}.Fab", "{s}_Fab"),
              ("silk", "{s}.SilkS", "{s}_Silkscreen"), ("crtyd", "{s}.CrtYd", "{s}_Courtyard"),
              ("edge", "Edge.Cuts", "Edge_Cuts")]


def plain_layer_names(pcb: Path, tmp: Path) -> Path:
    """A copy of the board whose layers have KiCad's standard names.

    kicad-cli --mode-multi names each file after the layer's user name, which a board may
    have changed: an Altium import calls F.Cu "TOP" and F.SilkS "Board Layer Stack Top
    Overlay". Dropping the user names from the layer table brings back KiCad's defaults
    (F_Cu, F_Silkscreen, ...), so the files can be found. Nothing else changes.
    """
    text = pcb.read_text(encoding="utf-8")
    start = text.find("\n\t(layers")
    end = text.find("\n\t)", start + 1) if start >= 0 else -1
    if start < 0 or end < 0:
        return pcb
    table = re.sub(r'^(\s*\(\d+ "[^"]+" \w+) "[^"]*"\)', r"\1)", text[start:end], flags=re.M)
    if table == text[start:end]:
        return pcb  # no renamed layers
    out = tmp / f"plain_layers_{pcb.name}"
    out.write_text(text[:start] + table + text[end:], encoding="utf-8")
    return out


def board_layer_svgs(cli: KiCadCli, pcb: Path, side: str, tmp: Path) -> tuple[list[tuple[str, str]], float, float]:
    """The CAD layers of one side, each as its own SVG in KiCad's colours, all on the same page
    (one kicad-cli call): ([(key, svg text)], page width, page height)."""
    out = tmp / f"cad_{side}"
    out.mkdir()
    cli("pcb", "export", "svg", "--mode-multi", "--page-size-mode", "1", "--exclude-drawing-sheet",
        "--drill-shape-opt", "2", "-l", ",".join(layer.format(s=side) for _, layer, _ in CAD_LAYERS),
        "-o", str(out), str(plain_layer_names(pcb, tmp)), quiet=True)
    layers, size = [], (0.0, 0.0)
    for key, layer, suffix in CAD_LAYERS:
        found = [f for f in out.glob("*.svg") if f.stem.endswith("-" + suffix.format(s=side))]
        if not found:
            log(f"warning: kicad-cli wrote no file for {layer.format(s=side)}; it is left out of the CAD look")
            continue
        text = found[0].read_text(encoding="utf-8").replace("fill:#FFFFFF", "fill:#0B0D10")  # holes: dark
        vb = re.search(r'viewBox="([\d.\s-]+)"', text).group(1).split()
        size = (float(vb[2]), float(vb[3]))
        layers.append((key, text))
    if not layers:
        sys.exit(f"kicad-cli wrote no board layers for side {side}")
    return layers, size[0], size[1]


def layer_svg(cli: KiCadCli, pcb: Path, layer: str, tmp: Path) -> tuple[str, str]:
    """One layer as black-and-white SVG: (svg start tag, drawing)."""
    out = tmp / f"layer_{layer.replace('.', '_')}.svg"
    cli("pcb", "export", "svg", "--mode-single", "--page-size-mode", "1", "--exclude-drawing-sheet",
        "--black-and-white", "--drill-shape-opt", "2", "-l", layer, "-o", str(out), str(pcb), quiet=True)
    text = out.read_text(encoding="utf-8")
    start = text.index("<svg")
    head = text[start:text.index(">", start) + 1]
    body = re.sub(r"<title>.*?</title>|<desc>.*?</desc>", "", text[start + len(head):text.rindex("</svg>")], flags=re.S)
    return head, body


# --------------------------------------------------------------------------
# Stand-in 3D models for parts without one (used for the ray-traced pictures only)
# --------------------------------------------------------------------------
NO_BODY = re.compile(r"^(TP|M|MH|FID|LOGO|E)\d", re.I)            # test points, holes, fiducials, logos
NO_BODY_NAMES = re.compile(r"(One_pad|FIDUCIAL|SMDJP|HOLE|NetTie)", re.I)
CHIP = re.compile(r"^(CAP|RES|IND|LED|DIO|FUS)[A-Z]?(\d{2})(\d{2})X(\d+)", re.I)   # IPC chip names, e.g. CAPC1005X06N
IC_IPC = re.compile(r"^(QFN|DFN|SON|VSON|WSON|QFP|LQFP|TQFP|BGA|SOIC|SOP|SSOP|TSSOP|SOT|SOD)\d+P(\d+)X(\d+)X(\d+)", re.I)
RGB = {  # body colour, termination colour
    "C": ((0.78, 0.65, 0.44), (0.80, 0.80, 0.82)), "R": ((0.07, 0.07, 0.08), (0.80, 0.80, 0.82)),
    "L": ((0.22, 0.22, 0.24), (0.80, 0.80, 0.82)), "LED": ((0.93, 0.93, 0.88), (0.80, 0.80, 0.82)),
    "D": ((0.09, 0.09, 0.10), (0.80, 0.80, 0.82)), "IC": ((0.09, 0.09, 0.10), None),
    "Y": ((0.74, 0.75, 0.77), None), "FL": ((0.20, 0.20, 0.22), None), "J": ((0.90, 0.88, 0.80), None),
}


def _family(ref: str, name: str) -> str:
    p = re.match(r"[A-Za-z]+", ref).group(0).upper() if re.match(r"[A-Za-z]+", ref) else ""
    if name.upper().startswith("LED") or p == "LED":
        return "LED"
    return {"C": "C", "R": "R", "RN": "R", "L": "L", "FB": "L", "D": "D", "Y": "Y", "X": "Y", "FL": "FL",
            "J": "J", "CON": "J", "P": "J"}.get(p, "IC")


# Altium's mechanical layers 13 and 14 hold the parts' bodies, 15 and 16 their courtyards (front,
# back); KiCad's import keeps them as user layers when the board does not say what they are
OUTLINES = {"Fab": ("F.Fab", "B.Fab"), "CrtYd": ("F.CrtYd", "B.CrtYd"), "body": ("User.13", "User.14"), "court": ("User.15", "User.16")}


def _main_rectangle(lines: set, box: tuple) -> tuple | None:
    """The largest rectangle in an outline that has each side as a line of its own, if it is most
    of the outline: a connector's housing, without the latches or leads drawn on to it."""
    across: dict[tuple, list] = defaultdict(list)  # horizontal lines by where they begin and end
    for (x1, y1), (x2, y2) in lines:
        if y1 == y2 and x1 != x2:
            across[(x1, x2)].append(y1)
    found = [(x1, a, x2, b) for (x1, x2), ys in across.items() for a in ys for b in ys
             if a < b and ((x1, a), (x1, b)) in lines and ((x2, a), (x2, b)) in lines]

    def area(r: tuple) -> float:
        return (r[2] - r[0]) * (r[3] - r[1])
    best = max(found, key=area, default=None)
    return best if best and area(best) > area(box) / 2 else None


def _local_extents(fp: list) -> tuple[list, dict]:
    """Pad centres and the pad, fabrication-outline and courtyard boxes in the footprint's own
    (unrotated) frame."""
    at = child(fp, "at")
    rot = float(at[3]) if len(at) > 3 else 0.0
    centres, pts = [], []
    for p in children(fp, "pad"):
        pa, size = child(p, "at"), child(p, "size")
        x, y = float(pa[1]), float(pa[2])
        w, h = (float(size[1]), float(size[2])) if size else (0.0, 0.0)
        if round(((float(pa[3]) if len(pa) > 3 else 0.0) - rot) / 90) % 2:  # pad turned by 90° in the footprint
            w, h = h, w
        centres.append((x, y))
        pts += [(x - w / 2, y - h / 2), (x + w / 2, y + h / 2)]
    groups = {"pads": pts, **{k: [] for k in OUTLINES}}
    lines: dict[str, set] = defaultdict(set)
    for g in fp[1:]:
        if isinstance(g, list) and g and g[0] in ("fp_line", "fp_rect", "fp_poly", "fp_arc", "fp_circle") \
                and child(g, "layer") is not None:
            kind = next((k for k, names in OUTLINES.items() if child(g, "layer")[1] in names), None)
            if kind and g[0] == "fp_circle":
                (x, y), r = xy(child(g, "center")), math.dist(xy(child(g, "center")), xy(child(g, "end")))
                if r > 0.5:  # a round part; a smaller one marks pin 1
                    groups[kind] += [(x - r, y - r), (x + r, y + r)]
            elif kind:
                if g[0] in ("fp_line", "fp_rect"):
                    (x1, y1), (x2, y2) = ((round(x, 2), round(y, 2)) for x, y in (xy(child(g, "start")), xy(child(g, "end"))))
                    ends = [((x1, y1), (x2, y2))] if g[0] == "fp_line" else \
                        [((x1, y1), (x2, y1)), ((x1, y2), (x2, y2)), ((x1, y1), (x1, y2)), ((x2, y1), (x2, y2))]
                    lines[kind] |= {tuple(sorted(e)) for e in ends}
                for k in ("start", "mid", "end"):
                    if child(g, k):
                        groups[kind].append(xy(child(g, k)))
                if child(g, "pts"):
                    groups[kind] += [xy(q) for q in children(child(g, "pts"), "xy")]
    boxes = {}
    for k, q in groups.items():
        if len(q) >= 2:
            xs, ys = [a[0] for a in q], [a[1] for a in q]
            if max(xs) - min(xs) > 0.1 and max(ys) - min(ys) > 0.1:
                boxes[k] = (min(xs), min(ys), max(xs), max(ys))
    for k in ("Fab", "body"):
        if k in boxes:
            boxes[k] = _main_rectangle(lines[k], boxes[k]) or boxes[k]
    for k, altium in (("Fab", "body"), ("CrtYd", "court")):
        box = boxes.pop(altium, None)
        if box and k not in boxes:
            boxes[k] = box
    return centres, boxes


def body_spec(fp: list) -> dict | None:
    """Box(es) standing in for a part: from its IPC footprint name if it has one, else its outline."""
    name, ref = fp[1].split(":")[-1], prop(fp, "Reference") or ""
    if NO_BODY.match(ref) or NO_BODY_NAMES.search(name):
        return None
    if len({p[1] for p in children(fp, "pad") if p[1] and p[2] != "np_thru_hole"}) < 2:
        return None  # a hole (its ring of vias included), a single pad, a shield: no body to stand in for
    family = _family(ref, name)
    centres, boxes = _local_extents(fp)
    if not centres or "pads" not in boxes:
        return None
    # the body: the fabrication outline if drawn, else the courtyard less its clearance, else the pads
    ext, inset = (boxes["Fab"], 0.0) if "Fab" in boxes else (boxes["CrtYd"], 0.25) if "CrtYd" in boxes \
        else (boxes["pads"], 0.1)
    cx, cy = (ext[0] + ext[2]) / 2, (ext[1] + ext[3]) / 2
    m = CHIP.match(name)
    if m:
        length, width = int(m.group(2)) / 10, int(m.group(3)) / 10
        raw = int(m.group(4))
        # tenths of a mm in this library (X06 = 0.6 mm), hundredths in IPC-7351 (X55 = 0.55 mm)
        height = raw / 10 if len(m.group(4)) == 2 and raw / 10 <= max(length, width) else raw / 100
        xs, ys = [c[0] for c in centres], [c[1] for c in centres]
        along_x = (max(xs) - min(xs)) >= (max(ys) - min(ys))
        cx, cy = sum(xs) / len(xs), sum(ys) / len(ys)
        return {"kind": "chip", "family": family, "lx": length if along_x else width,
                "ly": width if along_x else length, "h": max(height, 0.2), "along_x": along_x, "cx": cx, "cy": cy}
    m = IC_IPC.match(name)
    if m and m.group(1).upper() not in ("SOIC", "SOP", "SSOP", "TSSOP", "SOT", "SOD"):  # these give lead span, not body
        lx, ly, h = int(m.group(2)) / 100, int(m.group(3)) / 100, int(m.group(4)) / 100
        return {"kind": "box", "family": family, "lx": lx, "ly": ly, "h": h, "cx": cx, "cy": cy}
    lx, ly = max(ext[2] - ext[0] - 2 * inset, 0.3), max(ext[3] - ext[1] - 2 * inset, 0.3)
    area = lx * ly
    h = {"Y": 0.7, "FL": 1.2, "L": 1.2, "D": 1.0, "C": 1.2, "R": 0.5, "J": 5.0}.get(
        family, 3.0 if area > 300 else 1.4 if area > 40 else 1.0)
    h = min(h, min(lx, ly) * (1 if family == "J" else 0.6))  # a small part is not a tower
    return {"kind": "box", "family": family, "lx": lx, "ly": ly, "h": h, "cx": cx, "cy": cy}


def seen_pads(fp: list, spec: dict) -> list[tuple[str, float, float, float, float, float]]:
    """The part's pads as seen on the part (y down), from its body's centre: number (K for a
    cathode), x, y, width, height, drill (0 for none)."""
    at, back = child(fp, "at"), child(fp, "layer")[1] == "B.Cu"
    turn = float(at[3]) if len(at) > 3 else 0.0
    pads = []
    for p in children(fp, "pad"):
        if not p[1] or p[2] == "np_thru_hole":
            continue
        a, size, says = child(p, "at"), child(p, "size"), str((child(p, "pinfunction") or ["", ""])[1]).upper()
        w, h = (float(size[1]), float(size[2])) if size else (0.0, 0.0)
        if round(((float(a[3]) if len(a) > 3 else 0.0) - turn) / 90) % 2:
            w, h = h, w
        drill = [float(v) for v in (child(p, "drill") or [])[1:] if isinstance(v, str) and re.fullmatch(r"[\d.]+", v)]
        # a bottom part's pads are mirrored in the file
        pads.append(("K" if says in ("K", "C", "CATHODE", "KATHODE") else str(p[1]), float(a[1]) - spec["cx"],
                     (float(a[2]) - spec["cy"]) * (-1 if back else 1), w, h, min(drill, default=0.6) if p[2] == "thru_hole" else 0.0))
    return pads


METAL, MARK, HOLLOW = (0.80, 0.80, 0.82), (0.62, 0.62, 0.64), (0.13, 0.13, 0.14)


def _details(spec: dict, pads: list) -> list[tuple]:
    """What the pads say of a body's looks, as boxes (x0, x1, y0, y1, z0, z1, colour; y up): leads to
    the pads beside it, terminals over those at its edge, pins through the board, a mark at pin 1,
    and a connector's opening, away from its pads."""
    lx, ly, h, family = spec["lx"], spec["ly"], spec["h"], spec["family"]
    ceramic = family in ("C", "R", "L", "FL") and min(lx, ly) < 3.5
    out, beside = [], defaultdict(list)
    for number, x, y, w, l, drill in pads:
        y = -y
        if drill:
            d = 0.35 * drill
            out.append((x - d, x + d, y - d, y + d, -2.6, 0.1, METAL))
            if abs(x) < lx / 2 and abs(y) < ly / 2:
                continue
        # the side it is on, and on that side: how far out, along the edge, its size both ways
        side, u, v, a, b, edge, half = max(
            ((s, s_x * x + s_y * y, x if s_y else y, l if s_y else w, w if s_y else l, (ly if s_y else lx) / 2, (lx if s_y else ly) / 2)
             for s, s_x, s_y in (("right", 1, 0), ("left", -1, 0), ("top", 0, 1), ("bottom", 0, -1))),
            key=lambda c: c[1] + c[3] / 2 - c[5])
        beside[side].append((u, v, a, b, edge, half))
    for side, there in beside.items():
        def put(u0, u1, v0, v1, z0, z1, rgb=METAL):
            if side in ("left", "bottom"):
                u0, u1 = -u1, -u0
            out.append((u0, u1, v0, v1, z0, z1, rgb) if side in ("left", "right") else (v0, v1, u0, u1, z0, z1, rgb))
        t = min(0.2, 0.15 * h)
        for u, v, a, b, edge, half in there:
            if u - edge > 0.2 and abs(v) < half + b / 2:  # a lead; one to a pad behind another leaves the body higher
                behind = sum(o[0] < u - 0.1 and abs(o[1] - v) < (o[3] + b) / 2 for o in there)
                z, wide = min(0.45 + 0.25 * behind, 0.85) * h, 0.35 * b
                knee = max(u - 0.25 * a, edge + 0.05)
                put(edge - 0.05, knee + t, v - wide, v + wide, z, z + t)
                put(knee, knee + t, v - wide, v + wide, 0, z)
                put(knee, u + 0.4 * a, v - wide, v + wide, 0, t)
            elif u + a / 2 > edge - 0.2 and u > 0:  # a terminal: of a ceramic part over its side and on to its top
                v0, v1 = max(v - 0.45 * b, -half - 0.01), min(v + 0.45 * b, half + 0.01)
                if v1 > v0:
                    put(max(edge - 0.4 * a, 0.05), edge + 0.01, v0, v1, 0, h + 0.01 if ceramic else min(0.2, 0.25 * h))
    least = min(lx, ly)
    if family == "IC":
        first = next((p for p in pads if p[0] in ("1", "A1")), None)
        if first and len(pads) > 2:
            d, inset = min(max(0.04 * least, 0.06), 0.4), min(max(0.14 * least, 0.2), 1.2)
            x = max(min(first[1], lx / 2 - inset), inset - lx / 2)
            y = max(min(-first[2], ly / 2 - inset), inset - ly / 2)
            out.append((x - d, x + d, y - d, y + d, h, h + 0.02, MARK))
    elif family == "J" and pads:
        usual = sorted(p[3] * p[4] for p in pads)[len(pads) // 2]
        signals = [p for p in pads if p[0].isdigit() and p[3] * p[4] < 2 * usual] or pads  # not the tabs that hold it
        x, y = (sum(p[k] for p in signals) / len(signals) for k in (1, 2))
        m, e = 0.12 * min(least, h), 0.02
        if max(abs(x) / lx, abs(y) / ly) < 0.2:
            out.append((m - lx / 2, lx / 2 - m, m - ly / 2, ly / 2 - m, h, h + e, HOLLOW))
        elif abs(y) / ly >= abs(x) / lx:  # y is down here: pads above it, its opening below
            out.append((m - lx / 2, lx / 2 - m, *((-ly / 2 - e, -ly / 2) if y < 0 else (ly / 2, ly / 2 + e)), m, h - m, HOLLOW))
        else:
            out.append((*((lx / 2, lx / 2 + e) if x < 0 else (-lx / 2 - e, -lx / 2)), m - ly / 2, ly / 2 - m, m, h - m, HOLLOW))
    return out


def vrml_model(spec: dict, pads: list = ()) -> str:
    """A VRML 2 model of the stand-in body, centred on the origin (KiCad: 1 VRML unit = 2.54 mm),
    with the leads and terminals its pads (see seen_pads) ask for."""
    u = lambda v: f"{v / 2.54:.5f}"
    body, ends = RGB.get(spec["family"], RGB["IC"])

    def box(x0, x1, y0, y1, z0, z1, rgb):
        pts = [(x, y, z) for z in (z0, z1) for y in (y0, y1) for x in (x0, x1)]
        faces = "0 2 3 1 -1 4 5 7 6 -1 0 1 5 4 -1 2 6 7 3 -1 0 4 6 2 -1 1 3 7 5 -1"
        return ("Shape { appearance Appearance { material Material { diffuseColor %.3f %.3f %.3f "
                "specularColor 0.25 0.25 0.25 shininess 0.3 } }\n geometry IndexedFaceSet { coord Coordinate { point [ %s ] }"
                " coordIndex [ %s ] } }\n" % (*rgb, ", ".join(f"{u(x)} {u(y)} {u(z)}" for x, y, z in pts), faces))

    lx, ly, h = spec["lx"], spec["ly"], spec["h"]
    out = "#VRML V2.0 utf8\n"
    if spec["kind"] == "chip" and ends:
        # body with metal terminations at both ends of its long axis
        e = 0.2 * (lx if spec["along_x"] else ly)
        if spec["along_x"]:
            out += box(-lx / 2 + e, lx / 2 - e, -ly / 2, ly / 2, 0, h, body)
            out += box(-lx / 2, -lx / 2 + e, -ly / 2, ly / 2, 0, h, ends) + box(lx / 2 - e, lx / 2, -ly / 2, ly / 2, 0, h, ends)
        else:
            out += box(-lx / 2, lx / 2, -ly / 2 + e, ly / 2 - e, 0, h, body)
            out += box(-lx / 2, lx / 2, -ly / 2, -ly / 2 + e, 0, h, ends) + box(-lx / 2, lx / 2, ly / 2 - e, ly / 2, 0, h, ends)
    else:
        out += box(-lx / 2, lx / 2, -ly / 2, ly / 2, 0, h, body)
        for x0, x1, y0, y1, z0, z1, rgb in _details(spec, pads):
            out += box(x0, x1, y0, y1, z0, z1, rgb)
    return out


def standard_model(fp: list, spec: dict) -> packages.Fit | None:
    """KiCad's model of the same package as this part, whose body is spec."""
    pads = seen_pads(fp, spec)
    drilled = sum(p[5] > 0 for p in pads)
    drawn = "Fab" in _local_extents(fp)[1]
    return packages.fit(fp[1].split(":")[-1], spec["family"], [p[:5] for p in pads], (spec["lx"], spec["ly"]) if drawn else None, drilled * 2 > len(pads))


def bodiless(pcb: Path, fps: list[list], loose: Loose | None, libs: list[Path], found: Callable[[str], bool] | None = None):
    """The board's placed parts without a 3D model (none named, or none KiCad can find): each
    footprint's index and body (see body_spec)."""
    found = found or (lambda path: model_found(path, pcb, libs))
    for i, fp in enumerate(join_loose(fps, loose)):
        if fp is None or any(found(str(m[1])) for m in children(fp, "model")
                             if len(m) > 1 and not any(isinstance(x, list) and x[:2] == ["hide", "yes"] for x in m)):
            continue
        if set((child(fp, "attr") or [])[1:]) & {"board_only", "exclude_from_pos_files", "dnp"}:
            continue  # not a part that is placed: stitching vias, test points, holes, logos, not fitted
        spec = body_spec(fp)
        if spec:
            yield i, fp, spec


def model_dirs() -> list[Path]:
    """Where KiCad's own 3D-model library may be installed (its path variables point there when
    they are not set): first that of the KiCad in use, which main names in $KICAD_BIN."""
    import shutil
    out = [Path(v) for k, v in os.environ.items() if re.fullmatch(r"KICAD\d*_3DMODEL_DIR", k)]
    cli = shutil.which("kicad-cli")
    for used in (os.environ.get("KICAD_BIN"), cli and Path(cli).resolve().parent):
        if not used:
            continue
        root = Path(used).parent
        out += [root / "share" / "kicad" / "3dmodels", root / "SharedSupport" / "3dmodels"]
    out += [Path("/usr/share/kicad/3dmodels"), Path("/usr/local/share/kicad/3dmodels"),
            Path("/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels")]
    out += sorted(Path("C:/Program Files/KiCad").glob("*/share/kicad/3dmodels"), reverse=True)
    return [d for d in out if d.is_dir()]


OLD_ALIAS = re.compile(r'\(model ":(KICAD\d*_3DMODEL_DIR):')  # an old way of writing ${KICAD6_3DMODEL_DIR}/

# KiCad's 3D model library: its old mirror on GitHub (generous limits; models up to 2021), then
# the library itself on gitlab.com (all models; few requests allowed without an account)
MODEL_SOURCES = ("https://raw.githubusercontent.com/KiCad/kicad-packages3D/master/{path}",
                 "https://gitlab.com/kicad/libraries/kicad-packages3D/-/raw/{major}.0/{path}",
                 "https://gitlab.com/kicad/libraries/kicad-packages3D/-/raw/master/{path}")


def fetch_models(pcb: Path, kicad_version: str = "", budget: float = 90, loose: Loose | None = None, picked: bool = True) -> int:
    """KiCad's standard 3D models the board names, and (with picked) those that standard_model picks
    for its parts without one, when KiCad's model library is not installed
    here (as in the server image): each STEP model fetched once from KiCad's public library into
    a cache, and KiCad's path variables pointed at the cache (a model named as .wrl is drawn from
    its STEP, see populated_board). Only the models' file names are sent. When gitlab.com says
    too many requests, it is not asked again until it allows; what is missing then comes with a
    later build. Off with BOARDATLAS_MODEL_DOWNLOAD=0. Returns how many of the models are here."""
    import threading
    import time as _time
    import urllib.error
    import urllib.parse
    import urllib.request
    from concurrent.futures import ThreadPoolExecutor
    if os.environ.get("BOARDATLAS_MODEL_DOWNLOAD", "1") == "0" or model_dirs():
        return 0
    text = OLD_ALIAS.sub(r'(model "${\1}/', pcb.read_text(encoding="utf-8", errors="replace"))
    wanted, variables = set(), set()
    for var, rel in re.findall(r'\(model "\$\{(KICAD\d*_3DMODEL_DIR)\}/([^"]+)"', text):
        if not re.fullmatch(r"[\w .+,()\-]+\.3dshapes/[\w .+,()\-]+\.(?:step|stp|wrl)", rel, re.I):
            continue  # only plain library paths
        variables.add(var)
        wanted.add(rel.rsplit(".", 1)[0] + ".step")  # the library has STEP models (no VRML any more)
    if picked:
        # a part that names one of KiCad's models has that one
        library = re.compile(r"^(\$\{|:)KICAD\d*_3DMODEL_DIR[}:]")
        fps = list(children(parse_sexpr(text), "footprint"))
        picks = {fit.path for _, fp, spec in bodiless(pcb, fps, loose, [], lambda path: bool(library.match(path)) or model_found(path, pcb, []))
                 if (fit := standard_model(fp, spec))}
        wanted |= picks
        variables |= {"KICAD10_3DMODEL_DIR"} if picks and not variables else set()
    if not wanted:
        return 0
    cache = Path(os.environ.get("BOARDATLAS_MODEL_CACHE") or Path.home() / ".cache" / "boardatlas" / "3dmodels")
    cache.mkdir(parents=True, exist_ok=True)
    gone_list = cache / "not-in-the-library.txt"  # asked for before and not there: not asked for again
    gone = set(gone_list.read_text(encoding="utf-8").splitlines()) if gone_list.exists() else set()
    wait_file = cache / "gitlab-asks-again-after.txt"  # when gitlab.com said too many: from when it allows
    try:
        gitlab_from = float(wait_file.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        gitlab_from = 0.0
    major = (re.match(r"(\d+)\.", kicad_version) or re.match("()", "")).group(1) or "10"
    deadline = _time.time() + budget
    state = {"gitlab_ok": _time.time() >= gitlab_from, "offline": False}
    one_at_a_time = threading.Lock()  # gitlab.com: one request at a time

    def get(url: str) -> bytes | int:  # the file, or the HTTP status that said no (0: no answer)
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "boardatlas"}), timeout=60) as r:
                return r.read(80_000_000)
        except urllib.error.HTTPError as e:
            if e.code == 429 and "gitlab.com" in url:
                state["gitlab_ok"] = False
                wait = min(int(e.headers.get("Retry-After") or 3600), 6 * 3600)
                wait_file.write_text(str(_time.time() + wait), encoding="utf-8")
            return e.code
        except (urllib.error.URLError, OSError):
            state["offline"] = True
            return 0

    def fetch(rel: str) -> bool | None:  # True: here; False: not in the library; None: not known
        target = cache / rel
        if target.is_file():
            return True
        if rel in gone:
            return False
        answers = []
        for source in MODEL_SOURCES:
            if state["offline"] or _time.time() > deadline:
                return None
            url = source.format(major=major, path=urllib.parse.quote(rel))
            if "gitlab.com" in url:
                if not state["gitlab_ok"]:
                    return None
                with one_at_a_time:
                    got = get(url) if state["gitlab_ok"] else 429
            else:
                got = get(url)
            if isinstance(got, bytes):
                target.parent.mkdir(parents=True, exist_ok=True)
                part = target.with_name(target.name + ".part")
                part.write_bytes(got)
                part.replace(target)
                return True
            answers.append(got)
        return False if all(a == 404 for a in answers) else None

    with ThreadPoolExecutor(4) as pool:
        results = dict(zip(sorted(wanted), pool.map(fetch, sorted(wanted))))
    new_gone = {rel for rel, ok in results.items() if ok is False}
    if new_gone - gone:
        gone_list.write_text("\n".join(sorted(gone | new_gone)), encoding="utf-8")
    for var in variables:
        os.environ[var] = str(cache)
    here = sum(1 for ok in results.values() if ok)
    later = sum(1 for ok in results.values() if ok is None)
    log(f"KiCad's 3D models: {here} of {len(results)} here (from KiCad's library, kept in {cache})"
        + (f"; {later} could not be fetched now ({'no connection' if state['offline'] else 'gitlab.com allows few requests'}),"
           " they come with a later build" if later else ""))
    return here


def model_found(path: str, pcb: Path, libs: list[Path], exact: bool = False) -> bool:
    """Whether KiCad will find a footprint's 3D model (else the part shows no body at all); with
    exact, only the file as named (else its other format counts too)."""
    if path.startswith("kicad-embed://"):  # stored in the board file itself
        return True
    path = re.sub(r"^:(KICAD\d*_3DMODEL_DIR):", r"${\1}/", path)
    def var(m: re.Match) -> str:
        name = m.group(1)
        if name == "KIPRJMOD":
            return str(pcb.parent)
        if name in os.environ:
            return os.environ[name]
        return "\0" + name if re.fullmatch(r"KICAD\d*_3DMODEL_DIR", name) else m.group(0)
    p = re.sub(r"\$\{([^}]+)\}", var, path)
    candidates = []
    if p.startswith("\0"):  # KiCad's library, wherever it is installed
        rest = p.split("/", 1)[1] if "/" in p else ""
        candidates = [d / rest for d in libs]
    elif "${" not in p:
        q = Path(p)
        candidates = [q if q.is_absolute() else pcb.parent / q]
    for q in candidates:  # KiCad takes the other format of the same model too
        if any(q.with_suffix(ext).is_file() for ext in ((q.suffix,) if exact else (q.suffix, ".step", ".stp", ".wrl", ".STEP", ".WRL"))):
            return True
    return False


def unzstd(data: bytes) -> bytes | None:
    """Zstandard data unpacked (KiCad packs a board's embedded files so), with the library KiCad
    brings or the system's: Python has none of its own before 3.14. None if there is none."""
    import ctypes
    import ctypes.util
    used = os.environ.get("KICAD_BIN")
    near = [p for d, names in ((".", "*zstd*.dll"), ("../Frameworks", "libzstd*.dylib")) for p in sorted((Path(used) / d).glob(names))] if used else []
    for name in (*map(str, near), "libzstd.so.1", ctypes.util.find_library("zstd")):
        try:
            lib = ctypes.CDLL(name) if name else None
        except OSError:
            continue
        if lib is None:
            continue
        lib.ZSTD_getFrameContentSize.restype = ctypes.c_ulonglong
        lib.ZSTD_getFrameContentSize.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
        lib.ZSTD_decompress.restype = ctypes.c_size_t
        lib.ZSTD_decompress.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_char_p, ctypes.c_size_t]
        size = lib.ZSTD_getFrameContentSize(data, len(data))
        if size > 1 << 30:  # not said, or no such data
            return None
        out = ctypes.create_string_buffer(max(size, 1))
        return out.raw[:size] if lib.ZSTD_decompress(out, size, data, len(data)) == size else None
    return None


def made_solid(step: bytes) -> bytes | None:
    """A STEP model of which every surface says it is wholly transparent, made opaque: some
    programs write that and mean the opposite, and KiCad then draws the part as clear glass.
    None for any other model (a clear lens or window among solid surfaces stays as it is)."""
    clear = re.compile(rb"SURFACE_STYLE_TRANSPARENT\s*\(\s*(?:1\.0*|0?\.99\d*)\s*\)")
    n = len(clear.findall(step))
    if not n or n < len(re.findall(rb"SURFACE_SIDE_STYLE\s*\(", step)):
        return None
    return clear.sub(b"SURFACE_STYLE_TRANSPARENT(0.)", step)


def solid_models(text: str, folder: Path) -> str:
    """The board file's text with its clear-glass models (see made_solid) replaced by solid ones,
    written to folder. Its own models only, embedded or named by their full path, not KiCad's."""
    named = sorted(set(re.findall(r'\(model "([^"]+\.(?:step|stp))"', text, re.I)))
    embedded = {}
    if any(p.startswith("kicad-embed://") for p in named):
        embedded = {m[1]: m[2] for m in re.finditer(r'\(file\s+\(name "([^"]+)"\)\s+\(type \w+\)\s+\(data\s+\|([^|]*)\|', text)}
    fixed = 0
    for path in named:
        name = path.removeprefix("kicad-embed://")
        try:
            step = unzstd(base64.b64decode(embedded[name])) if name != path and name in embedded \
                else Path(path).read_bytes() if name == path and "$" not in path and Path(path).is_file() else None
        except (OSError, ValueError):
            continue
        solid = made_solid(step) if step else None
        if solid:
            out = folder / f"solid_{fixed}.step"
            out.write_bytes(solid)
            text = text.replace(f'(model "{path}"', f'(model "{out.as_posix()}"')
            fixed += 1
    if fixed:
        log(f"{fixed} 3D model{'s' if fixed > 1 else ''} with nothing but wholly transparent surfaces drawn solid")
    return text


def populated_board(pcb: Path, tmp: Path, standins: list | None = None, loose: Loose | None = None) -> tuple[Path, int, int]:
    """A copy of the board in which every part without a 3D model (none named, or none KiCad can
    find, as when its model library is not installed) gets a stand-in: KiCad's model of the same
    package (see standard_model), else a simple body. Returned with how many got one, and how many
    of these are KiCad's models. Each stand-in is also listed in standins, for the 3D view: [ref, x, y (board mm, its centre), length, width, height,
    angle (degrees, KiCad's), side, colour]. The parts of `loose` get theirs over their pads."""
    text = pcb.read_text(encoding="utf-8")
    tree = parse_sexpr(text)
    # each stand-in goes right after its footprint's name: KiCad reads a footprint's items in any
    # order, and this needs no matching of parentheses (which a stray one in a file can upset)
    heads = list(re.finditer(r'\(footprint ("(?:\\.|[^"\\])*")', text))
    fps = list(children(tree, "footprint"))
    if len(heads) != len(fps):
        return pcb, 0, 0
    models_dir = tmp / "standin_models"
    models_dir.mkdir(exist_ok=True)
    files: dict[str, Path] = {}
    pieces, last, added, standard = [], 0, 0, 0
    libs = model_dirs()
    text = OLD_ALIAS.sub(r'(model "${\1}/', text)
    # the copy is elsewhere, so the project's own models are named by their full path (KiCad
    # reads ${KIPRJMOD} and relative paths from where the board file is)
    project = pcb.parent.resolve().as_posix()
    text = text.replace('(model "${KIPRJMOD}/', f'(model "{project}/')
    text = re.sub(r'\(model "(?![A-Za-z]:[/\\]|[/\\]|\$\{|kicad-embed://|:)([^"]+)"', lambda m: f'(model "{project}/{m.group(1)}"', text)
    for path in sorted(set(re.findall(r'\(model "([^"]+\.wrl)"', text, re.I))):  # VRML named, only STEP there
        if not model_found(path, pcb, libs, exact=True) and model_found(path[:-4] + ".step", pcb, libs, exact=True):
            text = text.replace(f'(model "{path}"', f'(model "{path[:-4]}.step"')
    text = solid_models(text, models_dir)
    heads = list(re.finditer(r'\(footprint ("(?:\\.|[^"\\])*")', text))
    for i, fp, spec in bodiless(pcb, fps, loose, libs):
        end = heads[i].end()
        back = child(fp, "layer")[1] == "B.Cu"
        fit = standard_model(fp, spec)
        path = next((d / fit.path for d in libs if (d / fit.path).is_file()), None) if fit else None
        mx, my, turned = 0.0, 0.0, 0
        if path:
            mx, my, turned = fit.x, fit.y, -fit.angle  # KiCad turns models clockwise
            standard += 1
        key = "" if path else vrml_model(spec, seen_pads(fp, spec))
        if key and key not in files:
            files[key] = models_dir / f"body_{len(files)}.wrl"
            files[key].write_text(key, encoding="utf-8")
        # model offsets have y pointing up; a bottom part's model is also flipped, which undoes that
        oy = (spec["cy"] if back else -spec["cy"]) - my
        if standins is not None:
            at = child(fp, "at")
            angle = float(at[3]) if len(at) > 3 else 0.0
            c, s = math.cos(math.radians(angle)), math.sin(math.radians(angle))
            x, y = float(at[1]) + spec["cx"] * c + spec["cy"] * s, float(at[2]) - spec["cx"] * s + spec["cy"] * c
            rgb = RGB.get(spec["family"], RGB["IC"])[0]
            standins.append([prop(fp, "Reference") or "?", round(x, 3), round(y, 3), round(spec["lx"], 3),
                             round(spec["ly"], 3), round(spec["h"], 3), angle,
                             "B" if back else "F",
                             "#%02x%02x%02x" % tuple(round(v * 255) for v in rgb)])
        pieces += [text[last:end], f'\n\t\t(model "{(path or files[key]).as_posix()}"\n\t\t\t(offset\n\t\t\t\t(xyz {spec["cx"] + mx:.4f} {oy:.4f} 0)\n'
                   f'\t\t\t)\n\t\t\t(scale\n\t\t\t\t(xyz 1 1 1)\n\t\t\t)\n\t\t\t(rotate\n\t\t\t\t(xyz 0 0 {turned})\n\t\t\t)\n\t\t)']
        last = end
        added += 1
    out = tmp / f"populated_{pcb.name}"
    out.write_text("".join(pieces) + text[last:], encoding="utf-8")
    return out, added, standard


def bare_board(pcb: Path, tmp: Path) -> Path | None:
    """A copy of the board that shows no parts: its 3D models named as files that do not exist.
    None if it names none."""
    text, n = re.subn(r'\(model "(?:\\.|[^"\\])*"', '(model "no-model"', pcb.read_text(encoding="utf-8"))
    out = tmp / f"bare_{pcb.name}"
    if n:
        out.write_text(text, encoding="utf-8")
    return out if n else None


def board_render(cli: KiCadCli, pcb: Path, side: str, size: int, tmp: Path) -> bytes:
    """KiCad's ray-traced picture of one side (real materials, 3D models where the footprints have
    them), transparent around the board so the viewer can find the board in it."""
    out = tmp / f"render_{side}.png"
    cli("pcb", "render", "--side", "top" if side == "F" else "bottom", "--quality", "basic", "-w", str(size),
        "-h", str(size), "--background", "transparent", "-o", str(out), str(pcb), quiet=True)
    return out.read_bytes()


def board_glb(cli: KiCadCli, pcb: Path, tmp: Path) -> bytes | None:
    """The board in 3D for the viewer: KiCad's glTF export of the board body and the parts' 3D
    models (STEP, and with KiCad 10 the stand-ins; else the viewer draws those). None if KiCad could not make it."""
    out = tmp / "board.glb"
    try:
        cli("pcb", "export", "glb", "--subst-models", "-f", "-o", str(out), str(pcb), quiet=True)
    except SystemExit as e:
        log(f"no 3D view: KiCad's 3D export failed ({e})")
        return None
    return out.read_bytes() if out.is_file() and out.stat().st_size else None


def coarser_balls(pos: list, idx: list) -> tuple[list, list]:
    """The same triangles with each small ball of a large BGA in 32 of them instead of hundreds:
    they are hidden under the package, and would be most of what the 3D view has to draw. A ball:
    a body of its own, of many triangles, about as wide as high and round, one of a hundred."""
    if len(idx) < 60000:
        return pos, idx
    # bodies: the triangles that share corners (a corner is in the list once per face)
    at: dict[tuple, int] = {}
    same = [at.setdefault((round(pos[i], 7), round(pos[i + 1], 7), round(pos[i + 2], 7)), i // 3) for i in range(0, len(pos), 3)]
    up = list(range(len(same)))

    def top(i: int) -> int:
        while up[i] != i:
            up[i] = up[up[i]]
            i = up[i]
        return i
    for i in range(0, len(idx), 3):
        a, b, c = (top(same[v]) for v in idx[i:i + 3])
        up[b] = up[top(c)] = a
    bodies: dict[int, list[int]] = defaultdict(list)
    for i in range(0, len(idx), 3):
        bodies[top(same[idx[i]])].append(i)
    balls = {}
    for body, faces in bodies.items():
        if len(faces) < 100:
            continue
        points = [pos[v * 3:v * 3 + 3] for v in {v for i in faces for v in idx[i:i + 3]}]
        lo, hi = [min(p[k] for p in points) for k in range(3)], [max(p[k] for p in points) for k in range(3)]
        mid, half = [(a + b) / 2 for a, b in zip(lo, hi)], [(b - a) / 2 for a, b in zip(lo, hi)]
        if max(half) < 1.7 * min(half) and max(sum(((p[k] - mid[k]) / half[k]) ** 2 for k in range(3)) for p in points) < 1.7:
            balls[body] = mid, half
    if len(balls) < 100:
        return pos, idx
    out_pos, out_idx, moved = [], [], {}
    for body, faces in bodies.items():
        if body not in balls:
            for v in (v for i in faces for v in idx[i:i + 3]):
                if v not in moved:
                    moved[v] = len(out_pos) // 3
                    out_pos += pos[v * 3:v * 3 + 3]
                out_idx.append(moved[v])
            continue
        mid, half = balls[body]
        first = len(out_pos) // 3  # its top, two rings of eight, its bottom
        ring = [(math.cos(k * math.pi / 4), math.sin(k * math.pi / 4)) for k in range(8)]
        shape = [(0, 1, 0), *((0.87 * c, y, 0.87 * s) for y in (0.5, -0.5) for c, s in ring), (0, -1, 0)]
        out_pos += (mid[k] + p[k] * half[k] for p in shape for k in range(3))
        for k in range(8):
            a, b = 1 + k, 1 + (k + 1) % 8
            out_idx += (first + v for v in (0, b, a, a, b, a + 8, b, b + 8, a + 8, a + 8, b + 8, 17))
    return out_pos, out_idx


def compact_3d(glb: bytes, footprints: list[dict], bbox: list[float]) -> bytes:
    """KiCad's glTF export as the viewer's own compact form, smaller in the page: its long index
    left out; a piece of model (in its own coordinates, positions as 16-bit steps, no normals:
    the viewer works them out from the faces) stored once however often it is placed (all
    the 100 nF capacitors); each placement a few numbers: the piece, where (a matrix stored
    once per place), its part and whether it is the board.

    Numbers are stored as the difference to the one before, which compresses well: a
    vertex's 16-bit steps per axis to the vertex before (wrapping at 16 bits); an index to
    the highest index so far plus one (0: the next new vertex), zigzag-coded (0, -1, 1, -2,
    ... as 0, 1, 2, 3, ...).

    Little-endian: "BA3D", version 4, the counts of colours, pieces, matrices and placements;
    the colours (sRGB r, g, b, 0); per piece its vertex and index counts, its colour, 1 if its
    indices are 16-bit (else 32-bit), the corner and step of its positions (3 + 3 floats), the
    positions (3 x 16-bit) and the indices, each padded to 4 bytes; the matrices in mm (the
    first three rows of a column-major 4 x 4, 12 floats each); per placement its piece, its
    matrix, its part (footprint index + 1, 0: none) and its flags (1: the board), 4 x 32-bit."""
    import hashlib
    import struct
    if glb[:4] != b"glTF":
        raise ValueError("not a glTF file")
    chunks, at = {}, 12
    while at + 8 <= len(glb):
        size, kind = struct.unpack_from("<II", glb, at)
        chunks[kind] = glb[at + 8: at + 8 + size]
        at += 8 + size
    doc, data = json.loads(chunks[0x4E4F534A]), chunks.get(0x004E4942, b"")
    accessors, views = doc.get("accessors", []), doc.get("bufferViews", [])
    width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}
    fmt = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}

    def read(ai: int) -> list:
        a = accessors[ai]
        v = views[a["bufferView"]]
        n, c = width[a["type"]], fmt[a["componentType"]]
        size = struct.calcsize(c)
        stride = v.get("byteStride") or n * size
        start = v.get("byteOffset", 0) + a.get("byteOffset", 0)
        if stride == n * size:
            return list(struct.unpack_from(f"<{a['count'] * n}{c}", data, start))
        out = []
        for i in range(a["count"]):
            out.extend(struct.unpack_from(f"<{n}{c}", data, start + i * stride))
        return out

    def mul(a: list, b: list) -> list:
        return [sum(a[k * 4 + r] * b[c * 4 + k] for k in range(4)) for c in range(4) for r in range(4)]

    def local(node: dict) -> list:
        if "matrix" in node:
            return list(node["matrix"])
        x, y, z, w = node.get("rotation", [0, 0, 0, 1])
        sx, sy, sz = node.get("scale", [1, 1, 1])
        tx, ty, tz = node.get("translation", [0, 0, 0])
        return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
                2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
                2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
                tx, ty, tz, 1]

    nodes, meshes, materials = doc.get("nodes", []), doc.get("meshes", []), doc.get("materials") or []
    refs = {f["ref"]: i for i, f in enumerate(footprints)}
    at_xy = {(round(f["x"], 2), round(f["y"], 2)): i for i, f in enumerate(footprints)}
    board_area = max((bbox[2] - bbox[0]) * (bbox[3] - bbox[1]), 1.0)
    colours: dict[tuple, int] = {}
    pieces: dict[bytes, int] = {}  # by what they hold: each stored once
    piece_data: list[bytes] = []
    matrices: dict[tuple, int] = {}
    placements: list[bytes] = []

    def srgb(c: float) -> int:
        return round(255 * min(1.0, max(0.0, c)) ** (1 / 2.2))

    def extent(ni: int, m: list) -> float:  # the area a node covers from above (mm²)
        n, area = nodes[ni], 0.0
        m = mul(m, local(n))
        if "mesh" in n:
            for prim in meshes[n["mesh"]]["primitives"]:
                a = accessors[prim["attributes"]["POSITION"]]
                if a.get("min") and a.get("max"):
                    area = max(area, abs((a["max"][0] - a["min"][0]) * m[0]) * abs((a["max"][2] - a["min"][2]) * m[10]))
        for c in n.get("children", []):
            area = max(area, extent(c, m))
        return area

    def piece(pos: list, idx: list, colour: int) -> int:
        nv = len(pos) // 3
        lo = [min(pos[k::3]) for k in range(3)]
        step = [((max(pos[k::3]) - lo[k]) or 1e-9) / 65535 for k in range(3)]
        q = [round((v - lo[i % 3]) / step[i % 3]) for i, v in enumerate(pos)]
        steps = [(q[i] - (q[i - 3] if i >= 3 else 0)) & 0xFFFF for i in range(len(q))]
        coded, top = [], -1
        for v in idx:
            d = v - (top + 1)
            coded.append(d * 2 if d >= 0 else -d * 2 - 1)
            top = max(top, v)
        small = max(coded, default=0) < 65536
        body = struct.pack("<4I6f", nv, len(idx), colour, 1 if small else 0, *lo, *step)
        body += struct.pack(f"<{len(steps)}H", *steps)
        body += b"\0" * (-len(body) % 4)
        body += struct.pack(f"<{len(coded)}{'H' if small else 'I'}", *coded)
        body += b"\0" * (-len(body) % 4)
        key = hashlib.sha1(body).digest()
        if key not in pieces:
            pieces[key] = len(piece_data)
            piece_data.append(body)
        return pieces[key]

    def place(ni: int, parent: list, part: int, flags: int) -> None:
        n = nodes[ni]
        m = mul(parent, local(n))
        # the node's pieces joined by colour, in the node's own coordinates
        by_colour: dict[int, tuple[list, list]] = {}
        for prim in meshes[n["mesh"]]["primitives"] if "mesh" in n else []:
            if prim.get("mode", 4) != 4 or "POSITION" not in prim.get("attributes", {}):
                continue
            mat = materials[prim["material"]] if "material" in prim and prim["material"] < len(materials) else {}
            rgb = tuple(srgb(c) for c in (mat.get("pbrMetallicRoughness", {}).get("baseColorFactor") or [0.6, 0.6, 0.6])[:3])
            pos = read(prim["attributes"]["POSITION"])
            idx = read(prim["indices"]) if "indices" in prim else list(range(len(pos) // 3))
            ps, ix = by_colour.setdefault(colours.setdefault(rgb, len(colours)), ([], []))
            base = len(ps) // 3
            ps += pos
            ix += (i + base for i in idx)
        if by_colour:
            key = tuple(round(v, 6) for v in (m[c * 4 + r] for c in range(4) for r in range(3)))
            where = matrices.setdefault(key, len(matrices))
            for colour, (ps, ix) in by_colour.items():
                placements.append(struct.pack("<4I", piece(*coarser_balls(ps, ix), colour), where, part, flags))
        for c in n.get("children", []):
            place(c, m, part, flags)

    # in mm; the scene's top node holds the parts (named by reference) and the board
    mm = [1000, 0, 0, 0, 0, 1000, 0, 0, 0, 0, 1000, 0, 0, 0, 0, 1]
    for r in doc.get("scenes", [{}])[doc.get("scene", 0)].get("nodes", []):
        top = nodes[r]
        base, tops = (mul(mm, local(top)), top.get("children", [])) if "mesh" not in top and top.get("name") not in refs else (mm, [r])
        for ni in tops:
            n = nodes[ni]
            fp = refs.get(n.get("name", ""))
            if fp is None and "translation" in n:
                x, y = n["translation"][0] * 1000, n["translation"][2] * 1000
                fp = at_xy.get((round(x, 2), round(y, 2)))
                if fp is None:  # the stand-in of a part whose pads lie loose: over them, without a name
                    fp = next((i for i, f in enumerate(footprints) if f.get("loose") and
                               f["box"][0] <= x <= f["box"][2] and f["box"][1] <= y <= f["box"][3]), None)
            board = fp is None and extent(ni, base) > board_area * 0.4
            place(ni, base, 0 if fp is None else fp + 1, 1 if board else 0)

    return b"".join([struct.pack("<4s5I", b"BA3D", 4, len(colours), len(piece_data), len(matrices), len(placements)),
                     *(struct.pack("<4B", *rgb, 0) for rgb in colours), *piece_data,
                     *(struct.pack("<12f", *m) for m in matrices), *placements])


def git_version(where: Path) -> str:
    """The tag of the checked-out commit, or the latest tag plus the commits since it
    (v1.2-3-gabc1234), as git describe gives it; empty outside a repository."""
    try:
        r = subprocess.run(["git", "-C", str(where), "describe", "--tags", "--always"],
                           capture_output=True, text=True, timeout=20)
        return r.stdout.strip() if r.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


# --------------------------------------------------------------------------
# Assembly
# --------------------------------------------------------------------------
def gz64(data: str | bytes) -> str:
    raw = data.encode("utf-8") if isinstance(data, str) else data
    return base64.b64encode(gzip.compress(raw, 9, mtime=0)).decode("ascii")


# findings kept per kind of check (all are counted): on the board, and per page in the schematic
DRC_PER_TYPE, ERC_PER_TYPE_AND_PAGE = 300, 50


def design_checks(cli: KiCadCli, sch: Path, pcb: Path, tmp: Path, sheets: list[Sheet]) -> dict:
    """KiCad's DRC and ERC, every severity, without excluded findings:
    {"drc": [[severity, type, text, [[x, y, item], ...]], ...],
     "erc": [[severity, type, text, sheet, [[x, y, item], ...]], ...],
     "counts": {"drc": {type: n}, "erc": {type: n}}}, positions in board / sheet mm."""
    out: dict = {"drc": [], "erc": [], "counts": {"drc": {}, "erc": {}}}
    kept: Counter = Counter()

    def keep(kind: str, v: dict, row: list, where: object = None) -> None:
        counts = out["counts"][kind]
        counts[v["type"]] = counts.get(v["type"], 0) + 1
        kept[(kind, v["type"], where)] += 1
        if kept[(kind, v["type"], where)] <= (DRC_PER_TYPE if kind == "drc" else ERC_PER_TYPE_AND_PAGE):
            out[kind].append(row)

    def items(v: dict, scale: float = 1.0) -> list:
        return [[r3(i["pos"]["x"] * scale), r3(i["pos"]["y"] * scale), i.get("description", "")]
                for i in v.get("items", []) if "pos" in i]

    drc_file, erc_file = tmp / "drc.json", tmp / "erc.json"
    cli("pcb", "drc", "--format", "json", "--severity-all", "-o", str(drc_file), str(pcb), quiet=True)
    drc = json.loads(drc_file.read_text(encoding="utf-8"))
    for v in [*drc.get("violations", []), *drc.get("unconnected_items", [])]:
        if not v.get("excluded"):
            keep("drc", v, [v.get("severity", "error"), v.get("type", "?"), v.get("description", ""), items(v)])

    cli("sch", "erc", "--format", "json", "--severity-all", "-o", str(erc_file), str(sch), quiet=True)
    erc = json.loads(erc_file.read_text(encoding="utf-8"))
    found = [(s, v) for s in erc.get("sheets", []) for v in s.get("violations", []) if not v.get("excluded")]
    # KiCad 10 writes ERC positions in 1/100 of the stated mm (41.91 mm as 0.4191); scale them
    # when every position is far too small for the pages, so a fixed KiCad still reads right
    biggest = max((abs(c) for _, v in found for i in v.get("items", []) for c in i.get("pos", {}).values()), default=0)
    scale = 100.0 if found and biggest < 20 else 1.0
    by_path = {sh.inst_path: i for i, sh in enumerate(sheets)}
    root = sheets[0].inst_path if sheets else ""
    for s, v in found:
        path = s.get("uuid_path", "").rstrip("/") or root
        sheet = by_path.get(path, 0)
        keep("erc", v, [v.get("severity", "error"), v.get("type", "?"), v.get("description", ""), sheet, items(v, scale)], sheet)
    return out


def svg_for_sheet(svg_dir: Path, root_stem: str, sh: Sheet) -> Path | None:
    def norm(s: str) -> str:
        return re.sub(r"[^A-Za-z0-9]+", "", s).lower()

    want = norm("-".join([root_stem] + sh.names))
    for f in svg_dir.glob("*.svg"):
        if norm(f.stem) == want:
            return f
    return None


def main() -> None:
    ap = argparse.ArgumentParser(prog="boardatlas", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--version", action="version", version=f"boardatlas {__version__}")
    ap.add_argument("project", type=Path, help=".kicad_pro (with .kicad_sch and .kicad_pcb next to it)")
    ap.add_argument("-o", "--output", type=Path, required=True, help="HTML file to write")
    ap.add_argument("--kicad-bin", help="folder containing kicad-cli (auto-detected)")
    ap.add_argument("--title", help="title shown in the viewer (default: project name)")
    ap.add_argument("--version-label", default=None,
                    help="shown next to the title (default: the git tag, from git describe --tags)")
    ap.add_argument("--no-render", action="store_true", help="skip the ray-traced board pictures (faster)")
    ap.add_argument("--no-3d", action="store_true", help="leave out the 3D view of the board (smaller page)")
    ap.add_argument("--no-model-download", action="store_true",
                    help="do not fetch KiCad's standard 3D models from its public library when they are not installed")
    ap.add_argument("--no-standins", action="store_true",
                    help="render only the 3D models the footprints have (none picked by package and no simple bodies for the rest)")
    ap.add_argument("--render-size", type=int, default=2400, help="size of the ray-traced pictures in px")
    ap.add_argument("--no-checks", action="store_true", help="skip KiCad's DRC and ERC (their findings are listed in the page)")
    ap.add_argument("--compare", type=Path, metavar="OLD.html",
                    help="an atlas of an earlier version: the page shows what changed since")
    ap.add_argument("--changes", type=Path, metavar="FILE.md",
                    help="with --compare: also write the changes as Markdown (for release notes)")
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")
    if not TEMPLATE.exists():
        sys.exit(f"{TEMPLATE} missing: build the app first (cd app && npm ci && npm run build)")

    pro = args.project.resolve().with_suffix(".kicad_pro")
    sch, pcb = pro.with_suffix(".kicad_sch"), pro.with_suffix(".kicad_pcb")
    for f in (sch, pcb):
        if not f.exists():
            sys.exit(f"{f} not found")
    if args.compare and not args.compare.exists():
        sys.exit(f"{args.compare} not found")
    if args.changes and not args.compare:
        sys.exit("--changes needs --compare")
    os.environ["KICAD_BIN"] = str(find_kicad_bin(args.kicad_bin))
    cli = KiCadCli(Path(os.environ["KICAD_BIN"]))
    started = time.time()

    with tempfile.TemporaryDirectory(prefix="kv") as tmp_s:
        tmp = Path(tmp_s)
        log("reading the schematic")
        aliases: dict = {}
        sheets, parts = load_schematic(sch, aliases)
        aliases.update(project_bus_aliases(pro))
        log(f"{len(sheets)} sheets, {len(parts)} parts; {check_placement(sheets):.1%} of pins land on "
            "a wire, label or pin")
        nets = netlist_nets(cli, sch, tmp)
        pin_net = {node: name for name, nodes in nets.items() for node in nodes}
        wires, labels = assign_wire_nets(sheets, pin_net, set(nets))
        log(f"{len(nets)} schematic nets; {sum(map(len, wires))} of {sum(len(s.wires) for s in sheets)} "
            "wires assigned to a net")

        checks = None
        if not args.no_checks:
            log("running KiCad's DRC and ERC")
            checks = design_checks(cli, sch, pcb, tmp, sheets)
            log(f"{sum(checks['counts']['drc'].values())} DRC and {sum(checks['counts']['erc'].values())} ERC findings")

        log("reading the board")

        def matched(board: dict) -> list[int]:  # per schematic net the board's net, -1: none
            index = {n: i for i, n in enumerate(board["nets"])}
            counts = (Counter(board["pad_net"][n] for n in nodes if n in board["pad_net"]) for nodes in nets.values())
            return [index[c.most_common(1)[0][0]] if c else -1 for c in counts]

        board = load_board(pcb)
        sch_to_board = matched(board)
        loose = loose_parts(board, nets, sch_to_board, parts)
        if loose:
            log(f"put back together from pads lying loose on the board: {', '.join(sorted(loose))}")
            board = load_board(pcb, loose)
            sch_to_board = matched(board)
        board_to_sch = defaultdict(list)
        for i, bn in enumerate(sch_to_board):
            if bn >= 0:
                board_to_sch[bn].append(i)
        log(f"{len(board['footprints'])} footprints, {len(board['tracks'])} front/back track pieces, "
            f"{len(board['vias'])} vias; {sum(b >= 0 for b in sch_to_board)} schematic nets matched to board nets")

        log("exporting SVGs")
        svg_dir = tmp / "svg"
        cli("sch", "export", "svg", "-o", str(svg_dir), "-D", f"CURRENTTIME={time.strftime('%H:%M:%S')}",
            str(sch), quiet=True)
        net_index = {n: i for i, n in enumerate(nets)}
        svgs, sch_sheets = [], []
        for sh, sw, sl in zip(sheets, wires, labels):
            f = svg_for_sheet(svg_dir, sch.stem, sh)
            if f is None:
                sys.exit(f"no SVG found for sheet {'/'.join(sh.names) or 'top'}")
            text = f.read_text(encoding="utf-8")
            vb = re.search(r'viewBox="([\d.\s-]+)"', text).group(1).split()
            sch_sheets.append({
                "name": sh.name, "file": Path(sh.file).stem, "path": "/" + "/".join(sh.names), "page": sh.page,
                "parent": sh.parent,
                "w": float(vb[2]), "h": float(vb[3]), "svg": len(svgs),
                "symbols": [[r, r3(a), r3(b), r3(c), r3(d)] for r, a, b, c, d in sh.symbols],
                "pins": [[net_index[pin_net[(r, n)]], r3(x), r3(y)] for r, n, x, y in sh.pins if (r, n) in pin_net],
                "wires": [[net_index[n], r3(a), r3(b), r3(c), r3(d)] for n, a, b, c, d in sw],
                "sheetsyms": [[i, r3(a), r3(b), r3(c), r3(d)] for i, a, b, c, d in sh.sheetsyms],
                "labels": [[net_index.get(n, -1), k, text, r3(x), r3(y)] for n, k, text, x, y in sl],
            })
            svgs.append(gz64(text))
        sides, renders, bare, images = {}, {}, {}, []
        for side in ("F", "B"):
            layers, w, h = board_layer_svgs(cli, pcb, side, tmp)
            sides[side] = {"layers": [], "w": w, "h": h}
            for key, text in layers:
                sides[side]["layers"].append([key, len(svgs)])
                svgs.append(gz64(text))
        shown, standins, glb = pcb, [], None
        if not (args.no_render and args.no_3d):
            if not args.no_model_download:
                fetch_models(pcb, cli("version", quiet=True), loose=loose, picked=not args.no_standins)
            if not args.no_standins:
                shown, added, standard = populated_board(pcb, tmp, standins, loose)
                log(f"3D bodies for {added} parts without a model: {standard} with KiCad's model of their package, {added - standard} simple ones")
        if not args.no_render:
            log("ray-tracing the board (front and back, with its parts and without)")
            for which, drawn in ((renders, shown), (bare, bare_board(shown, tmp))):
                for side in ("F", "B") if drawn else ():
                    which[side] = len(images)
                    images.append(base64.b64encode(board_render(cli, drawn, side, args.render_size, tmp)).decode("ascii"))
        if not args.no_3d:
            log("the board in 3D")
            glb = board_glb(cli, shown, tmp)
            if glb:
                try:
                    glb = compact_3d(glb, board["footprints"], board["bbox"])
                except (ValueError, KeyError, IndexError, struct_error) as e:
                    log(f"no 3D view: KiCad's 3D export could not be read ({e})")
                    glb = None

    for fp in board["footprints"]:
        parts.setdefault(fp["ref"], {"value": "", "footprint": ""})["side"] = fp["side"]
    data = {
        "title": args.title or pro.stem, "version": git_version(pro.parent) if args.version_label is None else args.version_label,
        "generated": time.strftime("%Y-%m-%d %H:%M"),
        "parts": parts,
        "schematic": {"nets": list(nets), "sheets": sch_sheets, "busAliases": aliases},
        "board": {"nets": board["nets"], "bbox": board["bbox"], "sides": sides, "renders": renders, **({"bare": bare} if bare else {}),
                  "footprints": board["footprints"], "tracks": board["tracks"], "vias": board["vias"],
                  "zones": board["zones"], "copper": {str(k): c for k, c in sorted(board["copper"].items())},
                  "look": board["look"], **({"standins": standins} if glb else {}),
                  **({"inner": board["inner"]} if glb and board["inner"] else {})},
        "netMap": {"schToBoard": sch_to_board, "boardToSch": board_to_sch},
        **({"checks": checks} if checks else {}),
    }
    if args.compare:
        old = read_atlas(args.compare)
        changes = compare(old, data)
        changes["drawings"] = drawing_changes(old, svgs_of(args.compare.read_text(encoding="utf-8")), data, svgs)
        data["changes"] = changes
        log(f"compared with {args.compare.name}: " + ("no changes" if is_empty(changes) else "changes listed in the page"))
        if args.changes:
            args.changes.write_text(changes_markdown(changes), encoding="utf-8")
    payload = ("<script>window.KV_DATA=\"" + gz64(json.dumps(data, separators=(",", ":"))) + "\";"
               "window.KV_SVGS=" + json.dumps(svgs) + ";window.KV_IMGS=" + json.dumps(images) + ";"
               + ("window.KV_3D=\"" + gz64(glb) + "\";" if glb else "") + "</script>")
    page = TEMPLATE.read_text(encoding="utf-8")
    if PLACEHOLDER not in page:
        sys.exit(f"{TEMPLATE} has no {PLACEHOLDER} placeholder")
    page = page.replace(PLACEHOLDER, payload, 1)
    title = html_text.escape(args.title or pro.stem)
    page = re.sub(r"<title>.*?</title>", lambda _: f"<title>{title}</title>", page, count=1, flags=re.S)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(page, encoding="utf-8")
    log(f"wrote {args.output} ({args.output.stat().st_size / 1e6:.1f} MB) in {time.time() - started:.0f}s")


if __name__ == "__main__":
    main()
