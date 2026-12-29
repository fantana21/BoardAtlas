"""Which of KiCad's standard 3D models fits a part that has none, by its package: size, pins and
their spacing, as its footprint shows them. Never by part number, and none if nothing fits closely.

KiCad names its models by those measures ("TSSOP-8_4.4x3mm_P0.65mm"), so a list of the names
(kicad_packages.txt) is all that is needed here; the models come from KiCad's library (see
viewer.fetch_models). To make the list anew: python -m boardatlas.packages <KiCad's 3dmodels folder>"""
from __future__ import annotations

import math
import re
import sys
from collections import Counter
from functools import lru_cache
from pathlib import Path
from typing import NamedTuple

NAMES = Path(__file__).with_name("kicad_packages.txt")
FOLDERS = ("Package_SO", "Package_QFP", "Package_DFN_QFN", "Package_SON", "Package_CSP", "Package_BGA", "Package_DIP",
           "Crystal", "Capacitor_SMD", "Capacitor_Tantalum_SMD", "Resistor_SMD", "Inductor_SMD", "LED_SMD", "Diode_SMD", "Fuse")

# a chip's length and width in 0.1 mm and its size code: the two halves of KiCad's names
CHIPS = {"0402": "01005", "0603": "0201", "1005": "0402", "1608": "0603", "2012": "0805", "3216": "1206",
         "3225": "1210", "4532": "1812", "5025": "2010", "6332": "2512", "2520": "1008", "4516": "1806", "4520": "1808",
         "4564": "1825", "5750": "2220", "5664": "2225"}
MOULDED = {"3528": "3528-21_Kemet-B", "6032": "6032-28_Kemet-C", "7343": "7343-31_Kemet-D"}  # the usual heights
CHIP_KINDS = {"C": ("Capacitor_SMD", "C"), "R": ("Resistor_SMD", "R"), "L": ("Inductor_SMD", "L"),
              "LED": ("LED_SMD", "LED"), "D": ("Diode_SMD", "D"), "F": ("Fuse", "Fuse")}
IPC_CHIP = re.compile(r"^(CAPMP|CAPM|CAPC?|RESC?|INDC?|LEDC?|DIOC?|FUSC?)_?(\d{4})X(\d+)", re.I)
IPC_KINDS = {"CAP": "C", "RES": "R", "IND": "L", "LED": "LED", "DIO": "D", "FUS": "F"}
CODE = re.compile(r"(?<!\d)(01005|0201|0402|0603|0805|1008|1206|1210|1806|1808|1812|1825|2010|2220|2225|2512)(?!\d)")

# packages whose names do not say their measures: the pads on the left (from the top) and on the
# right as heights in mm, the body, how far out the pads' middles may be, the overall length
SMALL = [
    ("Package_TO_SOT_SMD", "SOT-23", (-0.95, 0.95), (0,), (1.3, 2.9), (0.8, 1.35)),
    ("Package_TO_SOT_SMD", "SOT-23-5", (-0.95, 0, 0.95), (-0.95, 0.95), (1.6, 2.9), (1.0, 1.5)),
    ("Package_TO_SOT_SMD", "SOT-23-6", (-0.95, 0, 0.95), (-0.95, 0, 0.95), (1.6, 2.9), (1.0, 1.5)),
    ("Package_TO_SOT_SMD", "SOT-23-8", (-0.975, -0.325, 0.325, 0.975), (-0.975, -0.325, 0.325, 0.975), (1.6, 2.9), (1.0, 1.5)),
    ("Package_TO_SOT_SMD", "SOT-323_SC-70", (-0.65, 0.65), (0,), (1.25, 2.0), (0.75, 1.2)),
    ("Package_TO_SOT_SMD", "SOT-353_SC-70-5", (-0.65, 0, 0.65), (-0.65, 0.65), (1.25, 2.0), (0.75, 1.2)),
    ("Package_TO_SOT_SMD", "SOT-363_SC-70-6", (-0.65, 0, 0.65), (-0.65, 0, 0.65), (1.25, 2.0), (0.75, 1.2)),
    ("Package_TO_SOT_SMD", "SOT-553", (-0.5, 0, 0.5), (-0.5, 0.5), (1.2, 1.6), (0.6, 0.95)),
    ("Package_TO_SOT_SMD", "SOT-563", (-0.5, 0, 0.5), (-0.5, 0, 0.5), (1.2, 1.6), (0.6, 0.95)),
    ("Package_TO_SOT_SMD", "SOT-223", (-2.3, 0, 2.3), (0,), (3.5, 6.5), (2.7, 3.5)),
]
DIODES = [  # name, body, overall length
    ("D_SOD-923", (0.8, 0.6), 1.0), ("D_SOD-523", (1.2, 0.8), 1.6), ("D_SOD-323", (1.7, 1.25), 2.5), ("D_SOD-123", (2.7, 1.6), 3.7),
    ("D_SOD-128", (3.8, 2.5), 4.7), ("D_SMA", (4.3, 2.6), 5.1), ("D_SMB", (4.3, 3.6), 5.3), ("D_SMC", (6.8, 5.9), 7.9)]


class Package(NamedTuple):
    path: str  # in KiCad's library
    kind: str  # gull (leads to the sides), flat (leads underneath), ball, through
    pins: int
    w: float  # across: from the pins on the left to those on the right
    l: float
    pitch: float
    pad: bool  # with a pad under it
    plain: bool  # a standard name, not one maker's


class Fit(NamedTuple):
    path: str
    angle: int  # how far KiCad's model is turned in this footprint: counter-clockwise, seen on the part
    x: float = 0  # where its origin goes, from the body's middle (y down)
    y: float = 0


def _read(name: str, folder: str) -> Package | None:
    path = f"{folder}.3dshapes/{name}.step"
    m = re.fullmatch(r"((?:\w+_)?)(TSOP-I|[A-Z0-9a-z]*(?:SO|SOIC|SOP|SSO|QFP|QFN|DFN|SON|CSP|MLF|BGA))-(\d+)W?(-1EP)?_"
                     r"([\d.]+)x([\d.]+)mm(?:_Layout(\d+)x(\d+)(?:x\d+)?)?_P([\d.]+)mm(?:_(EP|Ball)[\w.]*)?", name)
    if m:
        kind = {"Package_SO": "gull", "Package_QFP": "gull", "Package_BGA": "ball"}.get(folder, "flat")
        if "WLCSP" in name:
            return None
        return Package(path, kind, int(m[3]), float(m[5]), float(m[6]), float(m[9]), bool(m[4]), not m[1])
    m = re.fullmatch(r"DIP-(\d+)_W([\d.]+)mm", name)
    if m:
        return Package(path, "through", int(m[1]), float(m[2]), 0, 2.54, False, True)
    m = re.fullmatch(r"Crystal_SMD_\d{4}-(\d)Pin_([\d.]+)x([\d.]+)mm", name)
    if m:
        return Package(path, "crystal", int(m[1]), float(m[2]), float(m[3]), 0, False, True)
    return None


@lru_cache(maxsize=1)
def library() -> tuple[tuple[Package, ...], frozenset[str]]:
    """KiCad's packages that say their measures in their names, and all paths in the list."""
    found, paths, folder = [], set(), ""
    for line in NAMES.read_text(encoding="utf-8").splitlines():
        if line and not line.startswith((" ", "#")):
            folder = line
        elif line.startswith(" "):
            paths.add(f"{folder}.3dshapes/{line.strip()}.step")
            package = _read(line.strip(), folder)
            if package:
                found.append(package)
    return tuple(found), frozenset(paths)


def _turn(x: float, y: float, angle: int) -> tuple[float, float]:
    """A point turned counter-clockwise as seen (y points down)."""
    c, s = {0: (1, 0), 90: (0, 1), 180: (-1, 0), 270: (0, -1)}[angle]
    return x * c + y * s, y * c - x * s


def _chip(name: str, family: str, pads: list, body: tuple | None) -> str | None:
    """The chip (resistor, capacitor, ...) or moulded capacitor of this size; body: along the pads,
    and across."""
    if "MELF" in name.upper():  # a round one
        return None
    (_, xa, ya, wa, ha), (_, xb, yb, wb, hb) = pads
    apart = math.dist((xa, ya), (xb, yb))
    along = (wa + wb) / 2 if abs(xb - xa) > abs(yb - ya) else (ha + hb) / 2
    inner, outer = apart - along, apart + along  # between the pads, and over both

    def lies(size: str) -> bool:  # such a part ends on its two pads
        return inner < int(size[:2]) / 10 < outer + 0.15
    m = IPC_CHIP.match(name)
    if m and m[1].upper().startswith("CAPM"):  # moulded: by its height too
        height = int(m[3]) / (100 if len(m[3]) > 2 else 10)
        sizes = [(abs(int(k[2]) / 10 - height), p) for p in library()[1] if (k := re.search(r"CP_EIA-(\d{4})-(\d\d)_", p)) and k[1] == m[2]]
        return min(sizes)[1] if sizes and lies(m[2]) else None
    if m:
        family = IPC_KINDS[m[1][:3].upper()]
        size = min(CHIPS, key=lambda k: abs(int(k[:2]) - int(m[2][:2])) + abs(int(k[2:]) - int(m[2][2:])))
        if abs(int(size[:2]) - int(m[2][:2])) > 1 or abs(int(size[2:]) - int(m[2][2:])) > 1:
            return None
    else:
        # the size code in the name, if the pads agree (0402 and 0603 are sizes in both systems);
        # else the outline
        sizes = [k for code in CODE.findall(name) for k, v in CHIPS.items() if code in (v, k) and lies(k)]
        if sizes:
            size = max(sizes, key=lambda k: CODE.findall(name).count(CHIPS[k]))
        else:
            off, size = min((abs(int(k[:2]) / 10 - body[0]) + abs(int(k[2:]) / 10 - body[1]), k)
                            for k in (*CHIPS, *(MOULDED if family == "C" else ()))) if body else (9, "")
            if off > 0.1 + 0.08 * int(size[:2] or 0) / 10:
                return None
            if size in MOULDED:
                return f"Capacitor_Tantalum_SMD.3dshapes/CP_EIA-{MOULDED[size]}.step" if lies(size) else None
    if size not in CHIPS or family not in CHIP_KINDS or not lies(size):
        return None
    folder, letter = CHIP_KINDS[family]
    path = f"{folder}.3dshapes/{letter}_{CHIPS[size]}_{size}Metric.step"
    return path if path in library()[1] else None


def _sides(pads: list) -> dict[str, list] | None:
    """The pads by the side they are on, or None if they are not along two or four sides."""
    far_x, far_y = max(abs(p[1]) for p in pads), max(abs(p[2]) for p in pads)
    out: dict[str, list] = {"left": [], "right": [], "top": [], "bottom": []}
    for p in pads:
        _, x, y, w, h = p
        # a pad points outwards: along x at the left and right (small square pads: by where they are)
        if abs(abs(x) - far_x) < 0.3 and (w >= h or abs(abs(y) - far_y) >= 0.3):
            out["left" if x < 0 else "right"].append(p)
        elif abs(abs(y) - far_y) < 0.3:
            out["top" if y < 0 else "bottom"].append(p)
        else:
            return None
    return out


def fit(name: str, family: str, pads: list[tuple[str, float, float, float, float]], body: tuple[float, float] | None,
        through: bool = False) -> Fit | None:
    """KiCad's model for a footprint: its name, what it is by its reference ("C", "R", "IC", ...),
    its pads as (number, x, y, width, height) from the body's middle, seen on the part (y down),
    and the body's size if the footprint draws it. through: its pads are drilled."""
    if len(pads) == 2 and len({p[0] for p in pads}) == 2 and not through:
        first, second = sorted(pads, key=lambda p: (p[0].upper() not in ("K", "C", "+", "P"), p[0]))
        dx, dy = second[1] - first[1], second[2] - first[2]
        angle = (0 if dx > 0 else 180) if abs(dx) > abs(dy) else (270 if dy > 0 else 90)
        size = (body if angle in (0, 180) else body[::-1]) if body else None
        path = _chip(name, family, [first, second], size)
        coded = IPC_CHIP.match(name) or CODE.search(name)
        # a diode without a chip's name that is this long is a moulded one, about never a chip
        if family == "D" and size and not coded and (not path or size[0] > 3.5):
            apart, along = math.hypot(dx, dy), (first[3] if angle in (0, 180) else first[4])
            fits = [(abs(size[1] - l) + min(abs(size[0] - w), abs(size[0] - overall)), model) for model, (w, l), overall in DIODES
                    if abs(size[1] - l) < 0.15 * l + 0.05 and min(abs(size[0] - w), abs(size[0] - overall)) < 0.1 * w
                    and apart - along < overall < apart + along + 0.3]
            path = f"Diode_SMD.3dshapes/{min(fits)[1]}.step" if fits else path
        if not path and family == "Y" and size:
            path = _crystal(2, size)
        return Fit(path, angle) if path else None

    # a pad under the middle (and vias of the same number) is not one of the pins
    sizes = sorted(p[3] * p[4] for p in pads)
    usual = sizes[len(sizes) // 2]
    under = {p[0] for p in pads if (p[3] * p[4] > 2.5 * usual or p[3] * p[4] < 0.1 * usual)
             and abs(p[1]) + abs(p[2]) < 0.35 * max(p[3], p[4]) + 0.3}
    pins = [p for p in pads if p[0] not in under]
    n = len(pins)
    if family == "Y" and n == 4 and body:
        path, first = _crystal(4, (max(body), min(body))), next((p for p in pins if p[0] == "1"), pins[0])
        for angle in (90, 270) if body[0] < body[1] else (0, 180):
            x, y = _turn(first[1], first[2], -angle % 360)
            if path and x < 0 and y > 0:  # as KiCad has them: pin 1 at the bottom left
                return Fit(path, angle)
        return Fit(path, 90 if body[0] < body[1] else 0) if path else None
    if n < 3:
        return None
    if all(re.fullmatch(r"[A-Z]{1,2}\d{1,2}", p[0]) for p in pins):
        return _balls(pins, body)
    for angle in (0, 90, 180, 270):
        # as KiCad's footprint has it: pin 1 at the top of the left side
        at = [(p[0], *_turn(p[1], p[2], -angle % 360), *((p[4], p[3]) if angle % 180 else p[3:])) for p in pins]
        sides = _sides(at)
        if not sides or not sides["left"] or not sides["right"]:
            continue
        left, right = sorted(sides["left"], key=lambda p: p[2]), sorted(sides["right"], key=lambda p: p[2])
        size = (body if angle % 180 == 0 else body[::-1]) if body else None
        path = None
        if not through and (left[0][0] == "1" or len(left) != len(right)):  # else its shape says which way round it is
            path = _small(left, right, sides, size)
        if left[0][0] == "1":
            path = path or _rows(name, left, right, sides, n, size, bool(under), through)
        if path and through:  # KiCad's have pin 1 at their origin
            return Fit(path, angle, *next(p[1:3] for p in pins if p[0] == "1"))
        if path:
            return Fit(path, angle)
    return None


def _crystal(pins: int, size: tuple[float, float]) -> str | None:
    fits = [(abs(p.w - size[0]) + abs(p.l - size[1]), p.path) for p in library()[0]
            if p.kind == "crystal" and p.pins == pins and abs(p.w - size[0]) < 0.2 and abs(p.l - size[1]) < 0.2]
    return min(fits)[1] if fits else None


def _balls(pins: list, body: tuple | None) -> Fit | None:
    if not body:
        return None
    xs, ys = sorted({round(p[1], 2) for p in pins}), sorted({round(p[2], 2) for p in pins})
    steps = [round(b - a, 2) for q in (xs, ys) for a, b in zip(q, q[1:]) if b - a > 0.2]
    if not steps:
        return None
    pitch = Counter(steps).most_common(1)[0][0]
    corner = min(pins, key=lambda p: (len(p[0].rstrip("0123456789")), p[0].rstrip("0123456789"), int(p[0].lstrip("ABCDEFGHIJKLMNOPQRSTUVWXYZ"))))
    for angle in (0, 90, 180, 270):
        x, y = _turn(corner[1], corner[2], -angle % 360)
        if x < 0 and y < 0:  # A1 at the top left
            w, l = body if angle % 180 == 0 else body[::-1]
            fits = [(abs(p.w - w) + abs(p.l - l), not p.plain, p.path) for p in library()[0] if p.kind == "ball" and p.pins == len(pins)
                    and abs(p.pitch - pitch) < 0.03 and abs(p.w - w) < 0.3 and abs(p.l - l) < 0.3]
            return Fit(min(fits)[2], angle) if fits else None
    return None


def _small(left: list, right: list, sides: dict, size: tuple | None) -> str | None:
    if sides["top"] or sides["bottom"]:
        return None
    fits = [(sum(abs(a - b) for a, b in zip(size, body)) if size else 0, f"{folder}.3dshapes/{name}.step")
            for folder, name, l, r, body, (near, far) in SMALL
            if len(l) == len(left) and len(r) == len(right) and all(abs(a - p[2]) < 0.08 for a, p in zip((*l, *r), (*left, *right)))
            and near <= (right[0][1] - left[0][1]) / 2 <= far and (not size or all(abs(a - b) < 0.35 for a, b in zip(size, body)))]
    return min(fits)[1] if fits else None


def _rows(name: str, left: list, right: list, sides: dict, n: int, size: tuple | None, pad: bool, through: bool) -> str | None:
    """A package with its pins along two or four sides."""
    steps = [b[2] - a[2] for a, b in zip(left, left[1:])]
    if not steps or max(steps) - min(steps) > 0.06 or [p[0] for p in left] != [str(i + 1) for i in range(len(left))]:
        return None
    pitch, reach = sum(steps) / len(steps), (right[0][1] - left[0][1]) / 2
    four = bool(sides["top"] or sides["bottom"])
    if not four and (len(left) != len(right) or right[0][0] != str(n)):
        return None
    best = None
    for p in library()[0]:
        if p.pins != n or abs(p.pitch - pitch) > 0.03 or (p.kind == "through") != through or p.kind in ("ball", "crystal"):
            continue
        if through:
            # a DIP's body lies between its rows and is about as long as they are; without a body
            # drawn it could as well be a relay, a switch or a display
            if four or abs(p.w - 2 * reach) > 0.2 or not size or not 0.3 <= p.w - size[0] <= 4.1 or not -0.5 <= n * 1.27 - size[1] <= 1.5:
                continue
            off = 0.0
        else:
            if four != ("QFP" in p.path or ("QFN" in p.path or "LFCSP" in p.path or "MLF" in p.path) and "DFN-" not in p.path.split("/")[1]):
                continue
            out = reach - p.w / 2  # the pads' middles past the body's edge
            if not (0.25 <= out <= 1.6 if p.kind == "gull" else -0.6 <= out < 0.25):
                continue
            if size:
                off = abs(p.w - size[0]) + abs(p.l - size[1])
                if abs(p.w - size[0]) > 0.3 or abs(p.l - size[1]) > 0.35:
                    continue
            else:  # no body drawn: only if the footprint's name says the package, and the pins fit along it
                kind = re.match(r"(?:.*_)?([A-Z]+)-\d", p.path.split("/")[1])
                if not kind or not re.search(rf"(?<![A-Z]){kind[1]}(?![A-Z])", name.upper()) or p.l < pitch * (len(left) - 1):
                    continue
                off = abs(out - (0.65 if p.kind == "gull" else 0))
        score = (round(off, 2) + 0.1 * (p.pad != pad) + 0.05 * (not p.plain), len(p.path), p.path)
        if best is None or score < best:
            best = score
    return best[2] if best else None


def main() -> None:
    """Write the list of names from an installed library: only those that can be chosen."""
    root = Path(sys.argv[1])
    out = ["# KiCad's 3D models that boardatlas.packages can choose (made by python -m boardatlas.packages)"]
    for folder in FOLDERS:
        names = sorted(p.stem for p in (root / f"{folder}.3dshapes").glob("*.step"))
        if folder in ("Capacitor_SMD", "Resistor_SMD", "Inductor_SMD", "LED_SMD", "Fuse", "Diode_SMD"):
            names = [n for n in names if re.fullmatch(r"[A-Za-z]+_\d{4,5}_\d{4}Metric", n)]
        elif folder == "Capacitor_Tantalum_SMD":
            names = [n for n in names if re.match(r"CP_EIA-\d{4}-\d\d_", n)]
        else:
            names = [n for n in names if _read(n, folder)]
        out += [folder, *(f" {n}" for n in names)]
    NAMES.write_text("\n".join(out) + "\n", encoding="utf-8", newline="\n")
    print(f"{NAMES}: {sum(x.startswith(' ') for x in out)} models")


if __name__ == "__main__":
    main()
