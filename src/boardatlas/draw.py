"""Pictures (PNG) of an atlas's drawings: an area of a schematic sheet or of a board side, with
parts and nets marked. Needs resvg-py and Pillow (pip install "boardatlas[mcp]")."""
from __future__ import annotations

import base64
import gzip
import io
import re
from collections import defaultdict

import resvg_py
from PIL import Image, ImageDraw, ImageFont, ImageOps

Box = tuple[float, float, float, float]

PAPER, DARK = "#F5F4EF", "#15171c"
NET = "#ff9d00"
# groups of marked parts: told apart also with a colour vision deficiency, readable with white text
COLOURS = ["#c0392b", "#1f6fb2", "#7d3c98", "#1e8449", "#a04000", "#34495e"]
LAYERS = ("cu", "silk", "edge")
MIN_WIDTH, MAX_WIDTH, MAX_HEIGHT = 200, 4000, 4000


def union(boxes: list) -> Box:
    return (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))


def around(boxes: list, least: float, page: Box) -> Box:
    """An area that shows these boxes with some room, at least `least` mm wide and high, on the page."""
    x1, y1, x2, y2 = union(boxes)
    w, h = max((x2 - x1) * 1.3, least), max((y2 - y1) * 1.3, least)
    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
    return (max(cx - w / 2, page[0]), max(cy - h / 2, page[1]), min(cx + w / 2, page[2]), min(cy + h / 2, page[3]))


def meets(a, b) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


class Canvas:
    """A picture of an area (mm), and where a place on it lies in the picture."""

    def __init__(self, area: Box, width: int, mirrored: bool = False):
        w, h = area[2] - area[0], area[3] - area[1]
        if w <= 0 or h <= 0:
            raise ValueError("the area is empty: give it as x1, y1, x2, y2 in mm")
        self.k = min(min(max(width, MIN_WIDTH), MAX_WIDTH) / w, MAX_HEIGHT / h)  # pixels per mm
        self.area, self.mirrored = area, mirrored
        self.size = (max(1, round(w * self.k)), max(1, round(h * self.k)))
        self.image = Image.new("RGB", self.size)

    def at(self, x: float, y: float) -> tuple[float, float]:
        px = (x - self.area[0]) * self.k
        return (self.size[0] - px if self.mirrored else px), (y - self.area[1]) * self.k

    def box(self, b) -> tuple[float, float, float, float]:
        (x1, y1), (x2, y2) = self.at(b[0], b[1]), self.at(b[2], b[3])
        return min(x1, x2), y1, max(x1, x2), y2

    def drawing(self, packed: str) -> Image.Image:
        """The area of one of the atlas's SVG drawings (gzip, base64), as wide as the picture."""
        svg = gzip.decompress(base64.b64decode(packed)).decode("utf-8")
        start = svg.index("<svg")
        end = svg.index(">", start)
        x1, y1, x2, y2 = self.area
        head = re.sub(r'\s(width|height|viewBox)="[^"]*"', "", svg[start:end])
        head += f' width="{self.size[0]}" height="{self.size[1]}" viewBox="{x1} {y1} {x2 - x1} {y2 - y1}" preserveAspectRatio="none"'
        png = resvg_py.svg_to_bytes(svg_string=svg[:start] + head + svg[end:])
        return Image.open(io.BytesIO(bytes(png))).convert("RGBA")

    def put(self, layer: Image.Image) -> None:
        self.image.paste(layer, (0, 0), layer)

    def flip(self) -> None:
        """Turn what is drawn so far to the mirrored view (at() places everything after it so)."""
        if self.mirrored:
            self.image = ImageOps.mirror(self.image)

    # ------------------------------------------------------------ marks
    def nets(self, lines: list, dots: list, areas: list, boxes: list) -> None:
        """A net over the drawing, see-through: lines [x1, y1, x2, y2, width], dots [x, y,
        diameter], areas (flat outlines) and boxes, in mm."""
        layer = Image.new("L", self.size)
        d = ImageDraw.Draw(layer)
        for pts in areas:
            d.polygon([self.at(pts[i], pts[i + 1]) for i in range(0, len(pts) - 1, 2)], fill=90)
        for x1, y1, x2, y2, w in lines:
            px = max(3, round(w * self.k))
            a, b = self.at(x1, y1), self.at(x2, y2)
            d.line([a, b], fill=170, width=px)
            for x, y in (a, b):  # round ends, so that the pieces of a track join
                d.ellipse([x - px / 2, y - px / 2, x + px / 2, y + px / 2], fill=170)
        for x, y, dia in dots:
            (cx, cy), r = self.at(x, y), max(3, dia * self.k / 2)
            d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=200)
        for b in boxes:
            d.rectangle(self.box(b), fill=200)
        self.image.paste(Image.new("RGB", self.size, NET), (0, 0), layer)

    def parts(self, marks: list[tuple[str, list, str, bool]]) -> None:
        """Frames with labels: (label, box in mm, colour, dashed)."""
        d = ImageDraw.Draw(self.image)
        W, H = self.size
        text = min(max(round(W / 75), 12), 32)
        font, line = ImageFont.load_default(text), max(2, round(W / 400))
        frames = [self.box(b) for _, b, _, _ in marks]
        taken: list = []
        for (label, _, colour, dashed), f in zip(marks, frames):
            edge = max(1, line // 2)  # white on both sides of the line: it shows on any colour
            d.rectangle((f[0] - edge, f[1] - edge, f[2] + edge, f[3] + edge), outline="white", width=line + 2 * edge)
            _frame(d, f, colour, line, dashed)
        for (label, _, colour, _), f in zip(marks, frames):
            w, h = d.textlength(label, font=font) + text * 0.6, text * 1.35
            cx, cy, gap = (f[0] + f[2]) / 2, (f[1] + f[3]) / 2, 2 * line
            places = [(cx - w / 2, f[1] - gap - h), (cx - w / 2, f[3] + gap), (f[2] + gap, cy - h / 2), (f[0] - gap - w, cy - h / 2)]
            spots = [(x, y, x + w, y + h) for x, y in places]
            inside = [s for s in spots if s[0] >= 0 and s[1] >= 0 and s[2] <= W and s[3] <= H]
            others = [g for g in frames if g is not f]
            own = (cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2)
            if w < f[2] - f[0] and h < f[3] - f[1] and own[0] >= 0 and own[1] >= 0 and own[2] <= W and own[3] <= H:
                inside.insert(1, own)  # above, else in the middle of the part, where no other part is meant
            spot = next((s for s in inside if not any(meets(s, t) for t in taken + others)),
                        next((s for s in inside if not any(meets(s, t) for t in taken)), None))
            if spot is None:  # no free place: over the part itself, kept in the picture
                x, y = min(max(cx - w / 2, 0), max(W - w, 0)), min(max(cy - h / 2, 0), max(H - h, 0))
                spot = (x, y, x + w, y + h)
            taken.append(spot)
            d.rectangle(spot, fill=colour, outline="white")
            d.text(((spot[0] + spot[2]) / 2, (spot[1] + spot[3]) / 2), label, font=font, fill="white", anchor="mm")

    def legend(self, entries: list[tuple[str, str]]) -> None:
        """Colours and what they mean, in a strip below the picture."""
        if not entries:
            return
        W, H = self.size
        text = min(max(round(W / 70), 13), 34)
        font, d = ImageFont.load_default(text), ImageDraw.Draw(self.image)
        rows, x = [[]], text
        for colour, label in entries:
            w = text * 1.5 + d.textlength(label, font=font) + text * 1.5
            if rows[-1] and x + w > W:
                rows.append([])
                x = text
            rows[-1].append((x, colour, label))
            x += w
        row = round(text * 1.9)
        out = Image.new("RGB", (W, H + row * len(rows) + text // 2), "white")
        out.paste(self.image, (0, 0))
        d = ImageDraw.Draw(out)
        for i, entry in enumerate(rows):
            y = H + text // 4 + row * i + row / 2
            for x, colour, label in entry:
                d.rectangle([x, y - text / 2, x + text, y + text / 2], fill=colour)
                d.text((x + text * 1.5, y), label, font=font, fill="black", anchor="lm")
        self.image = out

    def png(self) -> bytes:
        out = io.BytesIO()
        self.image.save(out, "PNG", optimize=True)
        return out.getvalue()


def _frame(d: ImageDraw.ImageDraw, f, colour: str, width: int, dashed: bool) -> None:
    if not dashed:
        d.rectangle(f, outline=colour, width=width)
        return
    dash = width * 4
    for x1, y1, x2, y2 in ((f[0], f[1], f[2], f[1]), (f[0], f[3], f[2], f[3]), (f[0], f[1], f[0], f[3]), (f[2], f[1], f[2], f[3])):
        length, at = max(x2 - x1, y2 - y1), 0.0
        dx, dy = (1, 0) if x2 > x1 else (0, 1)
        while at < length:
            to = min(at + dash, length)
            d.line([x1 + dx * at, y1 + dy * at, x1 + dx * to, y1 + dy * to], fill=colour, width=width)
            at += 2 * dash


def _groups(mark: dict[str, list[str]]) -> tuple[dict[str, str], list[tuple[str, str]]]:
    """Each part's colour, and the legend (none for a single group without a name)."""
    colour, legend = {}, []
    for i, (name, refs) in enumerate(mark.items()):
        c = COLOURS[i % len(COLOURS)]
        colour.update({r: c for r in refs})
        if name:
            legend.append((c, name))
    return colour, legend


def _label(data: dict, ref: str) -> tuple[str, bool]:
    out = (data["parts"].get(ref) or {}).get("dnp") == "yes"
    return ref + (" not fitted" if out else ""), out


def schematic(data: dict, svgs: list[str], sheet: int, area: Box, mark: dict[str, list[str]], nets: set[int],
              width: int, net_label: str = "") -> bytes:
    """An area of a schematic sheet; `nets` are schematic net numbers."""
    s = data["schematic"]["sheets"][sheet]
    c = Canvas(area, width)
    c.image.paste(PAPER, (0, 0, *c.size))
    c.put(c.drawing(svgs[s["svg"]]))
    if nets:
        c.nets([[*w[1:5], 0.6] for w in s["wires"] if w[0] in nets], [[p[1], p[2], 1.2] for p in s["pins"] if p[0] in nets], [], [])
    colour, legend = _groups(mark)
    c.parts([(_label(data, ref)[0], box, colour[ref], _label(data, ref)[1])
             for ref, *box in s["symbols"] if ref in colour and meets(box, area)])
    c.legend(legend + ([(NET, net_label)] if nets and net_label else []))
    return c.png()


def board(data: dict, svgs: list[str], images: list[str], side: str, area: Box, mark: dict[str, list[str]], nets: set[int],
          width: int, photo: bool = False, net_label: str = "") -> bytes:
    """An area of a board side as seen when looking at that side (the back is mirrored); `nets`
    are board net numbers. photo: the ray-traced picture instead of the copper and silkscreen."""
    b = data["board"]
    c = Canvas(area, width, mirrored=side == "B")
    c.image.paste(DARK, (0, 0, *c.size))
    if photo:
        c.put(_photo(b, images, side, c))
    else:
        layers = dict(b["sides"][side]["layers"])
        for key in LAYERS:
            if key in layers:
                c.put(c.drawing(svgs[layers[key]]))
    c.flip()
    footprints = [f for f in b["footprints"] if meets(f["box"], area)]
    if nets:
        dots: dict[str, list] = defaultdict(list)
        for f in b["footprints"]:
            for p in f["pads"]:
                if p[0] in nets and side in p[8]:
                    dots["round" if p[2] in ("circle", "oval") and p[5] == p[6] else "box"].append(p)
        turned = [[p[3] - w / 2, p[4] - h / 2, p[3] + w / 2, p[4] + h / 2] for p in dots["box"]
                  for w, h in [(p[6], p[5]) if round(p[7] / 90) % 2 else (p[5], p[6])]]
        c.nets([t[2:7] for t in b.get("tracks", []) if t[0] in nets and t[1] == side],
               [v[1:4] for v in b.get("vias", []) if v[0] in nets] + [[p[3], p[4], p[5]] for p in dots["round"]],
               [z[2] for z in b.get("zones", []) if z[0] in nets and z[1] == side], turned)
    colour, legend = _groups(mark)
    c.parts([(_label(data, f["ref"])[0], f["box"], colour[f["ref"]], _label(data, f["ref"])[1])
             for f in footprints if f["ref"] in colour and f["side"] == side])
    c.legend(legend + ([(NET, net_label)] if nets and net_label else []))
    return c.png()


def _photo(b: dict, images: list[str], side: str, c: Canvas) -> Image.Image:
    """The area out of the ray-traced picture, in board directions. The board is found in it by
    its transparency, as the viewer does (renderedPicture in app/src/data.ts)."""
    if side not in (b.get("renders") or {}):
        raise ValueError("this atlas has no ray-traced picture of that side; use look \"cad\"")
    img = Image.open(io.BytesIO(base64.b64decode(images[b["renders"][side]]))).convert("RGBA")
    if side == "B":
        img = ImageOps.mirror(img)  # drawn as seen from below
    seen = img.getchannel("A").point(lambda a: 255 if a > 8 else 0).getbbox()
    if seen is None:
        raise ValueError("the ray-traced picture is empty")
    x1, y1, x2, y2 = b["bbox"]
    kx, ky = (seen[2] - seen[0]) / (x2 - x1), (seen[3] - seen[1]) / (y2 - y1)
    a = c.area
    part = (seen[0] + (a[0] - x1) * kx, seen[1] + (a[1] - y1) * ky, seen[0] + (a[2] - x1) * kx, seen[1] + (a[3] - y1) * ky)
    return img.transform(c.size, Image.Transform.EXTENT, part, Image.Resampling.BICUBIC)
