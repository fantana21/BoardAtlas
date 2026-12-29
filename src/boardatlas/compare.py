"""What changed between two atlases (two versions of a design), for the page and for release notes.

    python -m boardatlas.compare OLD.html NEW.html     # the changes as Markdown

Parts are compared by reference; connections by the pads each net joins, not by net names, so
renamed nets and sheets do not show up as rewiring (they are listed as renamed).
"""
from __future__ import annotations

import base64
import gzip
import json
import math
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

MOVED_MM, ROUTED_MM = 0.01, 0.5  # smaller differences are noise


_DATA = re.compile(r'window\.KV_DATA="([A-Za-z0-9+/=]+)"')


def page_data(page: str) -> dict | None:
    """The design data inside the text of an atlas page, or None if it is not one."""
    m = _DATA.search(page)
    return json.loads(gzip.decompress(base64.b64decode(m.group(1)))) if m else None


def with_data(page: str, data: dict) -> str:
    """The atlas page with its design data replaced (the drawings and pictures stay)."""
    m = _DATA.search(page)
    if not m:
        raise ValueError("not a BoardAtlas page")
    packed = base64.b64encode(gzip.compress(json.dumps(data, separators=(",", ":")).encode("utf-8"), 9, mtime=0))
    return page[:m.start(1)] + packed.decode("ascii") + page[m.end(1):]


TEMPLATE = Path(__file__).resolve().parent / "template" / "index.html"
PLACEHOLDER = "<!--KV_DATA-->"


def _payload(page: str) -> str:
    """The script of an atlas page that carries its data, drawings and pictures."""
    start = page.find("<script>window.KV_DATA=")
    end = page.find("</script>", start)
    if start < 0 or end < 0:
        raise ValueError("not a BoardAtlas page")
    return page[start:end + len("</script>")]


def on_viewer(page: str, extra: str = "") -> str:
    """An atlas page on this package's viewer, whatever viewer it was made with: its data,
    drawings and pictures put into the viewer template that ships with the package."""
    return TEMPLATE.read_text(encoding="utf-8").replace(PLACEHOLDER, _payload(page) + extra, 1)


def diff_page(new_page: str, old_page: str, data: dict, old_label: str, new_label: str = "", extra: str = "") -> str:
    """A comparison as one page, on this package's viewer (whatever viewer the atlases carry): the
    newer atlas with `data` (its design data, with "changes"), plus the older atlas's drawings, so
    the viewer can overlay the two versions' schematic sheets and board sides (window.KV_OLD)."""
    old = page_data(old_page) or {}
    m = re.search(r"window\.KV_SVGS=(\[.*?\]);window\.KV_IMGS=", old_page, re.S)
    sheets = [{k: s.get(k) for k in ("name", "file", "path", "page", "w", "h", "svg", "symbols", "labels")}
              for s in old.get("schematic", {}).get("sheets", [])]
    board = old.get("board", {})
    old_part = {"label": old_label, "newer": new_label or data.get("version", ""), "sheets": sheets, "board": {"bbox": board.get("bbox"), "sides": board.get("sides")},
                "footprints": [[f["ref"], f["side"], f["box"]] for f in board.get("footprints", [])]}
    script = ("<script>window.KV_OLD=" + json.dumps(old_part, separators=(",", ":")).replace("</", "<\\/")[:-1]
              + ',"svgs":' + (m.group(1) if m else "[]") + "};</script>")
    return with_data(on_viewer(new_page, script + extra), data)


def read_atlas(path: Path) -> dict:
    """The design data inside an atlas page written by boardatlas."""
    data = page_data(path.read_text(encoding="utf-8"))
    if data is None:
        sys.exit(f"{path} is not a BoardAtlas page (no design data in it)")
    return data


def _auto_name(name: str) -> bool:
    """Net names a tool made up (KiCad's Net-(...), unconnected-(...); Altium's NetC10_1)."""
    leaf = name.rsplit("/", 1)[-1]
    return leaf.startswith(("Net-(", "unconnected-(")) or re.fullmatch(r"Net[A-Za-z]+\d+_\w+", leaf) is not None


def _pads(data: dict, refs: set[str]) -> dict[str, str]:
    """Pad ("REF.number") -> board net name, for the connected pads of these parts."""
    nets = data["board"]["nets"]
    return {f"{fp['ref']}.{p[1]}": nets[p[0]] for fp in data["board"]["footprints"] if fp["ref"] in refs
            for p in fp["pads"] if p[0] >= 0}


def _unnamed(footprints: list) -> set[str]:
    """References that do not name one footprint: empty or "?" (logos, test pads), or used twice."""
    seen = Counter(f["ref"] for f in footprints)
    return {r for r, n in seen.items() if n > 1 or r in ("", "?")}


def _pair_nets(old_sets: dict[str, set], new_sets: dict[str, set], old_pad: dict[str, str]) -> tuple[dict, dict]:
    """The old net each new net was: the one most of its pads were on. Where several share as many,
    the one of the same name, else one that no other net was, else the most alike. Returns it by
    the new net, and by the old net the one new net that carries it on (a net split in two was the
    same net twice); neither depends on the order the files list things in."""
    likely = {}
    for name, pads in new_sets.items():
        votes = Counter(old_pad[p] for p in pads if p in old_pad)
        if votes:
            most = max(votes.values())
            # shared pads, and those out of all the pads of both
            likely[name] = most, {was: most / len(pads | old_sets[was]) for was, n in votes.items() if n == most}
    was_net: dict[str, str] = {}
    carried_on: dict[str, str] = {}
    # the surest first, so that the others see which old nets are taken
    for name in sorted(likely, key=lambda n: (-likely[n][0], n not in likely[n][1], -max(likely[n][1].values()), n)):
        alike = likely[name][1]
        was = min(alike, key=lambda w: (w != name, w in carried_on, -alike[w], w))
        was_net[name] = was
        carried_on.setdefault(was, name)
    return was_net, carried_on


def _length(data: dict, name: str, index: dict[str, int]) -> float | None:
    c = data["board"].get("copper", {}).get(str(index.get(name, -1)))
    return sum(c["len"].values()) if c else None


def _routes(data: dict) -> dict[str, frozenset]:
    """Each board net's copper as a shape: its tracks with collinear pieces joined (so a track
    split in two is the same track), and its vias; to tell routing that moved from routing that
    did not, also when its length stayed the same."""
    names = data["board"]["nets"]
    lines: dict[tuple, dict[tuple, list]] = defaultdict(lambda: defaultdict(list))
    for n, side, x1, y1, x2, y2, w in data["board"].get("tracks", []):
        if n < 0:
            continue
        dx, dy = x2 - x1, y2 - y1
        length = math.hypot(dx, dy)
        if length < 1e-6:
            continue
        dx, dy = dx / length, dy / length
        if dx < -1e-9 or (abs(dx) <= 1e-9 and dy < 0):
            dx, dy = -dx, -dy
        key = (side, round(w, 3), round(math.degrees(math.atan2(dy, dx)) % 180, 2), round(x1 * dy - y1 * dx, 2))
        a, b = sorted((x1 * dx + y1 * dy, x2 * dx + y2 * dy))
        lines[names[n]][key].append([a, b])
    out: dict[str, set] = defaultdict(set)
    for net, keyed in lines.items():
        for key, spans in keyed.items():
            spans.sort()
            joined = [spans[0][:]]
            for a, b in spans[1:]:
                if a <= joined[-1][1] + 0.01:
                    joined[-1][1] = max(joined[-1][1], b)
                else:
                    joined.append([a, b])
            out[net].update((key, round(a, 2), round(b, 2)) for a, b in joined)
    for n, x, y, d in data["board"].get("vias", []):
        if n >= 0:
            out[names[n]].add(("via", round(x, 2), round(y, 2), round(d, 2)))
    return {k: frozenset(v) for k, v in out.items()}


def _layers(data: dict, name: str, index: dict[str, int]) -> tuple | None:
    """A net's routed copper per layer (to 0.05 mm) and its via count, or None without the summary."""
    c = data["board"].get("copper", {}).get(str(index.get(name, -1)))
    if not c:
        return None
    return tuple(sorted((k, round(v / 0.05)) for k, v in c["len"].items() if v > 0.05)), c.get("vias", 0)


def _lengths(data: dict) -> dict[str, float]:
    """Each net's track length (for atlases without the routed-copper summary)."""
    names, out = data["board"]["nets"], defaultdict(float)
    for n, _side, x1, y1, x2, y2, _w in data["board"].get("tracks", []):
        if n >= 0:
            out[names[n]] += math.hypot(x2 - x1, y2 - y1)
    return out


def _area(points: list) -> float:
    xs, ys = points[0::2], points[1::2]
    return abs(sum(xs[i] * ys[i - 1] - xs[i - 1] * ys[i] for i in range(len(xs)))) / 2


def _pours(data: dict) -> dict[tuple[str, str], tuple[Counter, float]]:
    """Copper pours (filled zones) per (net, side): their outlines, whatever point they start at,
    and their area in mm²."""
    names = data["board"]["nets"]
    out: dict[tuple[str, str], list] = defaultdict(lambda: [Counter(), 0.0])
    for n, side, pts in data["board"].get("zones", []):
        if n < 0 or len(pts) < 6:
            continue
        ring = [(round(pts[i], 1), round(pts[i + 1], 1)) for i in range(0, len(pts) - 1, 2)]
        start = ring.index(min(ring))
        ring = ring[start:] + ring[:start]
        if len(ring) > 2 and ring[-1] < ring[1]:  # the same outline walked the other way
            ring = [ring[0]] + ring[:0:-1]
        entry = out[(names[n], side)]
        entry[0][tuple(ring)] += 1
        entry[1] += _area(pts)
    return {k: (v[0], v[1]) for k, v in out.items()}


_NUMBER = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")
_PATH = re.compile(r"[A-Za-z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")


def _attr(e: str, name: str) -> float | None:
    m = re.search(rf'\s{name}="\s*([-+.\deE]+)', e)
    return float(m.group(1)) if m else None


def _path_points(d: str) -> list[tuple[float, float]]:
    """The points a path's outline goes through (its arcs' and curves' end and control points)."""
    pts: list[tuple[float, float]] = []
    take = {"M": 2, "L": 2, "T": 2, "H": 1, "V": 1, "C": 6, "S": 4, "Q": 4, "A": 7}
    cmd, nums, at, first = "M", [], (0.0, 0.0), (0.0, 0.0)
    for t in _PATH.findall(d):
        if t.isalpha():
            cmd, nums = t, []
            if t in "Zz":
                at = first
            continue
        nums.append(float(t))
        n = take.get(cmd.upper(), 0)
        if not n or len(nums) < n:
            continue
        x0, y0 = at if cmd.islower() else (0.0, 0.0)
        if cmd.upper() == "H":
            at = (x0 + nums[0], at[1])
        elif cmd.upper() == "V":
            at = (at[0], y0 + nums[0])
        elif cmd.upper() == "A":
            at = (x0 + nums[5], y0 + nums[6])
        else:
            pts.extend((x0 + nums[i], y0 + nums[i + 1]) for i in range(0, n - 2, 2))  # control points
            at = (x0 + nums[n - 2], y0 + nums[n - 1])
        if cmd in "Mm":
            first = at
            cmd = "L" if cmd == "M" else "l"  # pairs after a move draw lines
        pts.append(at)
        nums = []
    return pts


def _element_points(e: str) -> list[tuple[float, float]]:
    """The points that place a drawn shape, in the drawing's units (mm): its corners, ends and
    vertices (a circle's by its box); [] if not known."""
    tag = e[1:].split(None, 1)[0].rstrip("/>")
    try:
        if tag in ("circle", "ellipse"):
            x, y = _attr(e, "cx"), _attr(e, "cy")
            rx = _attr(e, "r") if tag == "circle" else _attr(e, "rx")
            ry = _attr(e, "r") if tag == "circle" else _attr(e, "ry")
            if x is None or y is None:
                return []
            rx, ry = rx or 0, ry or 0
            return [(x - rx, y - ry), (x + rx, y + ry)]
        if tag == "rect":
            x, y, w, h = _attr(e, "x") or 0, _attr(e, "y") or 0, _attr(e, "width") or 0, _attr(e, "height") or 0
            return [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
        if tag == "line":
            x1, y1, x2, y2 = (_attr(e, k) or 0 for k in ("x1", "y1", "x2", "y2"))
            return [(x1, y1), (x2, y2)]
        if tag in ("polyline", "polygon"):
            m = re.search(r'\spoints="([^"]*)"', e)
            v = [float(n) for n in _NUMBER.findall(m.group(1))] if m else []
            return list(zip(v[0::2], v[1::2]))
        if tag == "path":
            m = re.search(r'\sd="([^"]*)"', e)
            return _path_points(m.group(1)) if m else []
        if tag == "text":
            x, y = _attr(e, "x"), _attr(e, "y")
            return [(x, y)] if x is not None and y is not None else []
    except (ValueError, IndexError):
        pass
    return []


def _changed_at(gone: list[list[tuple[float, float]]], added: list[list[tuple[float, float]]], gap: float,
                most: int = 150) -> list[list[float]]:
    """Where shapes changed: the points of the shapes before that none after has, and the other
    way round (a pour whose outline moved in one place shows there, not as the whole pour), joined
    into spots; the whole shapes where they are only new, only gone, or only look different."""
    def key(p):
        return (round(p[0], 2), round(p[1], 2))
    before = {key(p) for pts in gone for p in pts}
    after = {key(p) for pts in added for p in pts}
    moved = before ^ after
    if moved and before and after:
        return _spots([[x, y, x, y] for x, y in moved], gap, most)
    return _spots([[min(x for x, _ in pts), min(y for _, y in pts), max(x for x, _ in pts), max(y for _, y in pts)]
                   for pts in (*gone, *added) if pts], gap, most)


def _spots(boxes: list[list[float]], gap: float, most: int = 150) -> list[list[float]]:
    """Boxes that lie close together, joined into the spots a change shows at: at most `most`
    of them (else joined from farther apart), largest first."""
    boxes = [b for b in boxes if len(b) == 4 and all(math.isfinite(v) for v in b)]
    while True:
        cell = max(gap * 4, 1.0)
        grid: dict[tuple[int, int], list[float]] = {}
        for b in boxes:  # first by cell: few boxes left to join pairwise
            k = (int((b[0] + b[2]) / 2 // cell), int((b[1] + b[3]) / 2 // cell))
            g = grid.get(k)
            grid[k] = list(b) if g is None else [min(g[0], b[0]), min(g[1], b[1]), max(g[2], b[2]), max(g[3], b[3])]
        out = list(grid.values())
        joined = True
        while joined:
            joined = False
            out.sort()
            merged: list[list[float]] = []
            for b in out:
                for m in merged:
                    if m[0] - gap <= b[2] and b[0] - gap <= m[2] and m[1] - gap <= b[3] and b[1] - gap <= m[3]:
                        m[0], m[1], m[2], m[3] = min(m[0], b[0]), min(m[1], b[1]), max(m[2], b[2]), max(m[3], b[3])
                        joined = True
                        break
                else:
                    merged.append(list(b))
            out = merged
        if len(out) <= most:
            out.sort(key=lambda b: -(b[2] - b[0]) * (b[3] - b[1]))
            return [[round(v, 2) for v in b] for b in out]
        gap *= 2


def compare(old: dict, new: dict) -> dict:
    """The changes from `old` to `new` (both as read_atlas gives them)."""
    unnamed = _unnamed(old["board"]["footprints"]) | _unnamed(new["board"]["footprints"])
    po = {r: p for r, p in old["parts"].items() if r not in unnamed}
    pn = {r: p for r, p in new["parts"].items() if r not in unnamed}
    changed = {}
    for ref in sorted(po.keys() & pn.keys()):
        diff = [[k, po[ref].get(k, ""), pn[ref].get(k, "")] for k in sorted((po[ref].keys() | pn[ref].keys()) - {"side"})
                if po[ref].get(k, "") != pn[ref].get(k, "")]
        if diff:
            changed[ref] = diff

    fo = {f["ref"]: f for f in old["board"]["footprints"] if f["ref"] not in unnamed}
    moved = []
    for f in new["board"]["footprints"]:
        o = fo.get(f["ref"]) if f["ref"] not in unnamed else None
        if not o:
            continue
        what = []
        if o["side"] != f["side"]:
            what.append("to the back" if f["side"] == "B" else "to the front")
        d = ((f["x"] - o["x"]) ** 2 + (f["y"] - o["y"]) ** 2) ** 0.5
        if d > MOVED_MM:
            what.append(f"moved {d:.2f} mm")
        turn = (f["rot"] - o["rot"]) % 360
        if min(turn, 360 - turn) > 0.05:
            what.append(f"turned {turn:g}°")
        if what:
            moved.append([f["ref"], ", ".join(what)])

    # footprints without a reference of their own: the same places, in any order, or not (a part
    # put back together from loose pads counts as those pads where the other page has them loose)
    refs_o, refs_n = {f["ref"] for f in old["board"]["footprints"]}, {f["ref"] for f in new["board"]["footprints"]}

    def spots(data: dict, other: set) -> Counter:
        fps = data["board"]["footprints"]
        places = [(f["side"], f["x"], f["y"], f["rot"]) for f in fps if f["ref"] in unnamed]
        places += [(f["side"], *p) for f in fps if f["ref"] not in other for p in f.get("loose", [])]
        return Counter((side, round(x, 2), round(y, 2), round(rot % 360, 1)) for side, x, y, rot in places)
    so, sn = spots(old, refs_n), spots(new, refs_o)
    if so != sn:
        moved.append(["(no reference)", f"{max(sum((sn - so).values()), sum((so - sn).values()))} placed differently"])

    # connections: each new net against the old net most of its pads were on; the pads of parts
    # added or removed, or without a reference of their own, are left out (the parts are listed),
    # and so are those of a part that only one of the pages has put back together
    joined_up = {f["ref"] for data, other in ((old, refs_n), (new, refs_o)) for f in data["board"]["footprints"]
                 if f.get("loose") and f["ref"] not in other}
    kept = (po.keys() & pn.keys()) - joined_up
    old_pad, new_pad = _pads(old, kept), _pads(new, kept)
    old_sets: dict[str, set] = {}
    for p, n in old_pad.items():
        old_sets.setdefault(n, set()).add(p)
    new_sets: dict[str, set] = {}
    for p, n in new_pad.items():
        new_sets.setdefault(n, set()).add(p)
    was_net, matched = _pair_nets(old_sets, new_sets, old_pad)
    rewired, renamed, added_nets = [], [], []
    for name, pads in sorted(new_sets.items()):
        was = was_net.get(name)
        if was is None:
            added_nets.append(name)
            continue
        joined, left = sorted(pads - old_sets[was]), sorted(old_sets[was] - pads)
        if joined or left:
            rewired.append([name, joined, left] + ([was] if was != name else []))
        elif was != name and not (_auto_name(was) and _auto_name(name)):
            renamed.append([was, name])
    removed_nets = sorted(n for n in old_sets if n not in matched)

    # routing: a net whose length changed, or whose tracks and vias lie elsewhere
    routing = []
    oi = {n: i for i, n in enumerate(old["board"]["nets"])}
    ni = {n: i for i, n in enumerate(new["board"]["nets"])}
    lo, ln = _lengths(old), _lengths(new)
    ro, rn = _routes(old), _routes(new)
    for was, name in sorted(matched.items(), key=lambda kv: kv[1]):
        a = _length(old, was, oi) if old["board"].get("copper") else lo.get(was)
        b = _length(new, name, ni) if new["board"].get("copper") else ln.get(name)
        if (a or 0) and (b or 0) and abs(a - b) > ROUTED_MM:
            routing.append([name, round(a, 2), round(b, 2)])
        elif bool(a) != bool(b):
            routing.append([name, round(a or 0, 2), round(b or 0, 2)])
        elif ro.get(was, frozenset()) != rn.get(name, frozenset()) or _layers(old, was, oi) != _layers(new, name, ni):
            # the same length, laid differently: other outer tracks, or other inner layers or vias (inner
            # layers are known by their lengths and via count only)
            routing.append([name, round(a or 0, 2), round(b or 0, 2)])

    # copper pours: per net and side, outlines that changed (with the areas before and after)
    renamed_to = dict(matched)
    po_, pn_ = _pours(old), _pours(new)
    pours = []
    for (net, side) in sorted({(renamed_to.get(n, n), s) for n, s in po_} | set(pn_)):
        was = next((w for w, nw in matched.items() if nw == net), net)
        a, b = po_.get((was, side)), pn_.get((net, side))
        ra, rb = (a[0] if a else Counter()), (b[0] if b else Counter())
        if ra != rb:
            spots = _changed_at([list(r) for r in ra - rb], [list(r) for r in rb - ra], 2.5, 20)
            pours.append([net, side, round(a[1], 1) if a else 0, round(b[1], 1) if b else 0, spots])

    return {
        "since": old.get("version") or old.get("generated", ""),
        "parts": {"added": sorted(pn.keys() - po.keys(), key=_natural), "removed": sorted(po.keys() - pn.keys(), key=_natural),
                  "changed": changed, "moved": sorted(moved, key=lambda m: _natural(m[0]))},
        "nets": {"rewired": rewired, "renamed": renamed, "added": added_nets, "removed": removed_nets},
        "routing": routing,
        "pours": pours,  # [net, side, area before, area after (mm²), where the outline changed]
    }


_ELEMENT = re.compile(r"<(path|circle|rect|polyline|polygon|line|text|ellipse)\b[^>]*?(/>|>.*?</\1>)", re.S)
LAYER_NAMES = {"cu": "copper", "mask": "solder mask", "silk": "silkscreen", "fab": "fabrication drawing",
               "crtyd": "courtyards", "edge": "board outline"}


def _shapes(b64: str, made: str = "") -> Counter:
    """What a drawing shows, as a set of its elements: not their order, not the export's title
    and date, not invisible texts (KiCad places hidden designators anew on each export), and not
    the time and day it was made (`made`) where a title block prints them."""
    svg = gzip.decompress(base64.b64decode(b64)).decode("utf-8")
    now = r"\d\d:\d\d:\d\d" + (f"|{re.escape(made)}" if made else "")
    svg = re.sub(rf'<g class="stroked-text"><desc>(?:{now})</desc>.*?</g>', "", svg, flags=re.S)
    svg = re.sub(r"<title>.*?</title>|<desc>.*?</desc>", "", svg, flags=re.S)
    return Counter(m.group(0) for m in _ELEMENT.finditer(svg) if 'opacity="0"' not in m.group(0))


def svgs_of(page: str) -> list[str]:
    """The drawings of an atlas page (gzip, base64), as the data's "svg" indexes count them."""
    m = re.search(r"window\.KV_SVGS=(\[.*?\]);window\.KV_IMGS=", page, re.S)
    return json.loads(m.group(1)) if m else []


_CIRCLE = re.compile(r'<circle cx="([-\d.]+)" cy="([-\d.]+)" r="([-\d.]+)"')


def _describe(gone: Counter, added: Counter) -> str:
    """A change of drawing in words, where it is simple enough: circles (holes) that kept their
    place but changed in size."""
    def circles(c: Counter) -> dict:
        found = {}
        for e in c:
            m = _CIRCLE.match(e)
            if m:
                found[(m.group(1), m.group(2))] = float(m.group(3))
        return found
    a, b = circles(gone), circles(added)
    pairs = Counter((round(2 * a[k], 3), round(2 * b[k], 3)) for k in a.keys() & b.keys())
    if not pairs or sum(pairs.values()) < 0.8 * max(sum(gone.values()), sum(added.values())):
        return ""
    (was, now), n = pairs.most_common(1)[0]
    return f"{n} circles (holes) Ø{was:g} → Ø{now:g} mm"


def _shared(diffs: list) -> tuple[Counter, Counter]:
    """What most of a group's drawings have in common among their differences: the title block of
    every sheet, the drill holes drawn on every board layer."""
    if len(diffs) < 3:
        return Counter(), Counter()
    seen_g, seen_a = Counter(), Counter()
    for _, gone, added in diffs:
        seen_g.update(set(gone))
        seen_a.update(set(added))
    least = max(3, len(diffs) / 2)
    return (Counter({e: 1 for e, k in seen_g.items() if k >= least}), Counter({e: 1 for e, k in seen_a.items() if k >= least}))


def drawing_changes(old: dict, old_svgs: list[str], new: dict, new_svgs: list[str]) -> list[list]:
    """The schematic sheets and board layers whose drawing changed: [where, shapes gone, shapes
    added, the change in words if it is simple, the spots it changed at ([x1, y1, x2, y2] in mm,
    largest first)], where is ["sheet", path] or ["board", side, layer]; a change most sheets or most
    board layers share is listed once, as ["sheet", "*"] (e.g. the title block) or
    ["board", "*", "*"] (e.g. drill holes, drawn on every layer). Catches what the other lists do
    not cover: text, graphics, silkscreen, drills, pour outlines."""
    made_old, made_new = (d.get("generated", "")[:10] for d in (old, new))

    def diff(a: str, b: str):
        x, y = _shapes(a, made_old), _shapes(b, made_new)
        return x - y, y - x

    sheets, layers = [], []
    olds = {s["path"]: s for s in old.get("schematic", {}).get("sheets", [])}
    for s in sorted(new.get("schematic", {}).get("sheets", []), key=lambda s: _natural(str(s.get("page", "")))):
        o = olds.get(s["path"])
        if o is not None and o["svg"] < len(old_svgs) and s["svg"] < len(new_svgs):
            sheets.append((["sheet", s["path"]], *diff(old_svgs[o["svg"]], new_svgs[s["svg"]])))
    for side in ("F", "B"):
        la = dict(old.get("board", {}).get("sides", {}).get(side, {}).get("layers", []))
        lb = dict(new.get("board", {}).get("sides", {}).get(side, {}).get("layers", []))
        for key in lb:
            if key in la and la[key] < len(old_svgs) and lb[key] < len(new_svgs):
                layers.append((["board", side, key], *diff(old_svgs[la[key]], new_svgs[lb[key]])))
    out = []
    for group, everywhere, gap in ((sheets, ["sheet", "*"], 2.54), (layers, ["board", "*", "*"], 1.0)):
        gone_all, added_all = _shared(group)
        if gone_all or added_all:
            out.append([everywhere, sum(gone_all.values()), sum(added_all.values()), _describe(gone_all, added_all),
                        _changed_at([_element_points(e) for e in gone_all], [_element_points(e) for e in added_all], gap)])
        for where, gone, added in group:
            g = Counter({e: n for e, n in gone.items() if e not in gone_all})
            a = Counter({e: n for e, n in added.items() if e not in added_all})
            if g or a:
                out.append([where, sum(g.values()), sum(a.values()), _describe(g, a),
                            _changed_at([_element_points(e) for e in g], [_element_points(e) for e in a], gap)])
    return out


def _natural(s: str) -> list:
    return [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", s)]


def is_empty(ch: dict) -> bool:
    p, n = ch["parts"], ch["nets"]
    return not (p["added"] or p["removed"] or p["changed"] or p["moved"] or n["rewired"] or n["renamed"]
                or n["added"] or n["removed"] or ch["routing"] or ch.get("pours") or ch.get("drawings"))


def markdown(ch: dict, limit: int = 25) -> str:
    """The changes as Markdown for release notes (long lists cut at `limit`)."""
    def cut(items: list) -> str:
        more = f", and {len(items) - limit} more" if len(items) > limit else ""
        return ", ".join(items[:limit]) + more

    def show(v: str) -> str:
        return f"`{v}`" if v else "(empty)"

    def count(n: int, one: str, many: str) -> str:
        return f"{n} {one if n == 1 else many}"

    p, n = ch["parts"], ch["nets"]
    out = [f"### Changes since {ch['since']}" if ch["since"] else "### Changes", ""]
    if is_empty(ch):
        return "\n".join(out + ["No changes in parts, connections, routing or copper pours.", ""])
    if p["added"]:
        out.append(f"- **{count(len(p['added']), 'part', 'parts')} added:** {cut(p['added'])}")
    if p["removed"]:
        out.append(f"- **{count(len(p['removed']), 'part', 'parts')} removed:** {cut(p['removed'])}")
    if p["changed"]:
        out.append(f"- **{count(len(p['changed']), 'part', 'parts')} changed:**")
        for ref, diff in list(p["changed"].items())[:limit]:
            out.append(f"  - {ref}: " + "; ".join(f"{k} {show(a)} → {show(b)}" for k, a, b in diff))
        if len(p["changed"]) > limit:
            out.append(f"  - and {len(p['changed']) - limit} more")
    if n["rewired"]:
        out.append(f"- **{count(len(n['rewired']), 'net connects', 'nets connect')} differently:**")
        for name, joined, left, *was in n["rewired"][:limit]:
            parts = ([f"now also {cut(joined)}"] if joined else []) + ([f"no longer {cut(left)}"] if left else [])
            out.append(f"  - `{name}`" + (f" (was `{was[0]}`)" if was else "") + ": " + "; ".join(parts))
        if len(n["rewired"]) > limit:
            out.append(f"  - and {len(n['rewired']) - limit} more")
    if n["added"]:
        out.append(f"- **{count(len(n['added']), 'new net', 'new nets')}:** {cut([f'`{x}`' for x in n['added']])}")
    if n["removed"]:
        out.append(f"- **{count(len(n['removed']), 'net', 'nets')} gone:** {cut([f'`{x}`' for x in n['removed']])}")
    if n["renamed"]:
        out.append(f"- **{count(len(n['renamed']), 'net', 'nets')} renamed** (same connections): "
                   + cut([f"`{a}` → `{b}`" for a, b in n["renamed"]]))
    if p["moved"]:
        out.append(f"- **{count(len(p['moved']), 'part', 'parts')} moved on the board:** {cut([f'{r} ({w})' for r, w in p['moved']])}")
    if ch["routing"]:
        out.append(f"- **{count(len(ch['routing']), 'net', 'nets')} routed differently:** "
                   + cut([f"`{x}` {a:.1f} → {b:.1f} mm" if abs(a - b) >= 0.05 else f"`{x}` (same length, laid differently)"
                          for x, a, b in ch["routing"]]))
    if ch.get("drawings"):
        def where(w: list) -> str:
            if w[0] == "sheet":
                return "every sheet (e.g. the title block)" if w[1] == "*" else f"sheet {w[1]}"
            if w[1] == "*":
                return "every board layer (e.g. drill holes)"
            return f"{'front' if w[1] == 'F' else 'back'} {LAYER_NAMES.get(w[2], w[2])}"
        out.append(f"- **Drawings changed:** " + cut([f"{where(d[0])} ({d[3] or f'{d[1]} shapes gone, {d[2]} new'})"
                                                     for d in ch["drawings"]]))
    if ch.get("pours"):
        sides = {"F": "front", "B": "back"}
        out.append(f"- **{count(len(ch['pours']), 'copper pour', 'copper pours')} changed:** "
                   + cut([f"`{x}` {sides.get(s, s)} {a:.0f} → {b:.0f} mm²" for x, s, a, b, *_ in ch["pours"]]))
    return "\n".join(out + [""])


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    sys.stdout.reconfigure(encoding="utf-8")
    print(markdown(compare(read_atlas(Path(sys.argv[1])), read_atlas(Path(sys.argv[2])))))


if __name__ == "__main__":
    main()
