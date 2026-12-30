"""Several boards as one system: which connectors mate, a signal traced across the boards, and
checks of the connections. The boards are atlases; how they connect is the one thing no design
file says, so a system file states it:

    {
      "name": "Camera stack",
      "boards": {
        "MAIN":   {"atlas": "main.html"},                         # an atlas file, or on the
        "SENSOR": {"project": "owner/sensor", "version": "latest"}  # server: a project's version
      },
      "connections": [
        {"a": "MAIN.J3", "b": "SENSOR.J1"},                         # pin n to pin n
        {"a": "MAIN.J4", "b": "SENSOR.J2", "pins": "reverse"},      # pin n to pin N+1-n
        {"a": "MAIN.J6", "b": "SENSOR.J4", "pins": "swap"},         # rows swapped: 1-2, 3-4
        {"a": "MAIN.J5", "b": "SENSOR.P1", "pins": {"1": "3"}}      # pin by pin
      ],
      "through": ["R", "FB", "L"]     # two-pad parts a trace goes through (reference prefixes)
    }

    boardatlas-system SYSTEM.json trace MAIN:U1.A7       # a pin, or MAIN:NET_NAME
    boardatlas-system SYSTEM.json check
    boardatlas-system SYSTEM.json suggest
    boardatlas-system SYSTEM.json mate MAIN.J3 SENSOR.J1  # which mapping fits, pin by pin
    boardatlas-system SYSTEM.json pins > pins.csv          # every connection, pin by pin
    boardatlas-system SYSTEM.json map SENSOR:U1 MAIN:U5
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter, defaultdict, deque
from dataclasses import dataclass, field
from pathlib import Path

from boardatlas.compare import _auto_name, read_atlas

DEFAULT_THROUGH = ["R", "FB", "L"]
CONNECTOR_PREFIXES = {"CON", "CN", "J", "P", "X", "H", "JP"}
PINS_SHOWN = 40  # pins listed per net in a trace (a ground net has hundreds)
_POWER = re.compile(r"^(A|D|P|S)?GND|^(VCC|VDD|VEE|VSS|VIN|VBUS|VBAT)|^\+?\d+V\d*|^V_?\+?\d", re.I)
_SUPPLY_WORDS = {"gnd", "agnd", "dgnd", "pgnd", "sgnd", "vcc", "vdd", "vee", "vss", "vin", "vbus", "vbat"}
# Words that make a supply's name a signal about it: EN_VDD_IO, VBUS_DET, 3V3_PG, VIN_SENSE.
_CONTROL_WORDS = {"en", "enable", "pg", "pgood", "good", "ok", "sense", "sns", "det", "detect", "fb", "fault",
                  "flt", "mon", "ctrl", "sel", "on", "off", "adc", "meas"}
# A voltage written after a name: 1V8, 3V3, 5V, V33, or 18 / 33 for 1.8 V / 3.3 V (UART_RX_18).
_LEVEL = re.compile(r"^(\d+v\d*|v\d+|12|15|18|25|33)$")


def prefix(ref: str) -> str:
    return re.match(r"[A-Za-z_]*", ref).group(0).upper()


def leaf(net: str) -> str:
    return net.rsplit("/", 1)[-1]


def is_power(net: str) -> bool:
    """A supply or ground: named like one (GND, VCC_IO, 3V3, V_5) or with a supply word among its
    words (SYS_VIN_1), but not a signal about one (EN_VDD, VBUS_DET)."""
    words = tokens(net)
    if any(t in _CONTROL_WORDS for t in words):
        return False
    return bool(_POWER.match(leaf(net))) or any(t in _SUPPLY_WORDS for t in words)


def tokens(net: str) -> list[str]:
    return [t for t in re.split(r"[^A-Za-z0-9]+", leaf(net).lower()) if t]


def _share(ta: list[str], tb: list[str]) -> float:
    """The share of the shorter word list's words found in the longer."""
    short, long_ = (ta, tb) if len(ta) <= len(tb) else (tb, ta)
    pool = list(long_)
    hits = 0
    for t in short:
        if t in pool:
            pool.remove(t)
            hits += 1
    return hits / len(short)


def similar(a: str, b: str) -> float:
    """How alike two net names from different boards are: 0 unless they end in the same word,
    then the share of the shorter name's words found in the longer (FPGA_SPI.SCK ~ SPI_SCK). A
    voltage after one name is left off when the rest then ends alike (UART_RX ~ UART_RX_18)."""
    ta, tb = tokens(a), tokens(b)
    if not ta or not tb:
        return 0.0
    if ta[-1] != tb[-1]:
        if len(ta) > 1 and _LEVEL.match(ta[-1]) and ta[-2] == tb[-1]:
            ta = ta[:-1]
        elif len(tb) > 1 and _LEVEL.match(tb[-1]) and tb[-2] == ta[-1]:
            tb = tb[:-1]
        else:
            return 0.0
    return _share(ta, tb)


def agreement(a: str, b: str) -> tuple[float, bool]:
    """How well the nets that two meeting pins are on agree (1 the same, 0 nothing alike), and
    whether both are supplies. Two supplies agree when one's words are all among the other's
    (VIN ~ SYS_VIN_2, 3V3 ~ +3V3); signals as similar() says."""
    if is_power(a) and is_power(b):
        ta, tb = tokens(a), tokens(b)
        same = leaf(a).upper() == leaf(b).upper() or (ta and tb and _share(ta, tb) == 1)
        return (1.0 if same else similar(a, b)), True
    return similar(a, b), False


def _pair_polarity(net: str) -> tuple[str, str] | None:
    """("DATA0", "P") for DATA0_P / DATA0+ / DATA0P-like differential pair members."""
    m = re.match(r"^(.*?)[_.-]?(P|N|\+|-)$", leaf(net), re.I)
    if not m or not m.group(1):
        return None
    return m.group(1), {"+": "P", "-": "N"}.get(m.group(2), m.group(2).upper())


# ------------------------------------------------------------------ one board
class Board:
    """An atlas's board seen as pins and nets."""

    def __init__(self, name: str, data: dict, source: str = ""):
        self.name, self.data, self.source = name, data, source
        self.nets: list[str] = data["board"]["nets"]
        self.fps = {f["ref"]: f for f in data["board"]["footprints"]}
        self.net_of: dict[tuple[str, str], int] = {}
        self.pins_of: dict[int, list[tuple[str, str]]] = defaultdict(list)
        for f in data["board"]["footprints"]:
            for p in f["pads"]:
                if p[0] >= 0:
                    self.net_of[(f["ref"], p[1])] = p[0]
                    self.pins_of[p[0]].append((f["ref"], p[1]))

    def fitted(self, ref: str) -> bool:
        """False for a part marked "do not populate"."""
        return (self.data["parts"].get(ref) or {}).get("dnp") != "yes"

    def value(self, ref: str) -> str:
        return (self.data["parts"].get(ref) or {}).get("value", "")

    def pads(self, ref: str) -> list[str]:
        f = self.fps.get(ref)
        return [p[1] for p in f["pads"]] if f else []

    def connectors(self) -> list[tuple[str, int]]:
        """(reference, number of numbered pins) of the parts that look like connectors."""
        out = []
        for ref, f in self.fps.items():
            numbered = {p[1] for p in f["pads"] if p[1].isdigit()}
            if prefix(ref) in CONNECTOR_PREFIXES and len(numbered) >= 2:
                out.append((ref, len(numbered)))
        return sorted(out, key=lambda c: _natural(c[0]))


def _natural(s: str) -> list:
    return [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", s)]


# ------------------------------------------------------------------ the system file
@dataclass
class Connection:
    a: tuple[str, str]  # (board, connector reference)
    b: tuple[str, str]
    pins: str | dict[str, str] = "direct"

    @property
    def label(self) -> str:
        return f"{self.a[0]}.{self.a[1]} ↔ {self.b[0]}.{self.b[1]}"


@dataclass
class System:
    name: str
    boards: dict[str, dict]  # name -> {"atlas": path} or {"project": ..., "version": ...}
    connections: list[Connection] = field(default_factory=list)
    through: list[str] = field(default_factory=lambda: list(DEFAULT_THROUGH))

    def to_json(self) -> dict:
        return {"name": self.name, "boards": self.boards,
                "connections": [{"a": f"{c.a[0]}.{c.a[1]}", "b": f"{c.b[0]}.{c.b[1]}",
                                 **({} if c.pins == "direct" else {"pins": c.pins})} for c in self.connections],
                "through": self.through}


def _end(text: object, boards: dict) -> tuple[str, str]:
    if not isinstance(text, str) or "." not in text:
        raise ValueError(f"{text!r}: write a connector as BOARD.REFERENCE")
    board, ref = text.split(".", 1)
    if board not in boards:
        raise ValueError(f"{text}: there is no board {board!r}")
    return board, ref


def parse_system(obj: object) -> System:
    """A system from its JSON; ValueError says what is wrong."""
    if not isinstance(obj, dict) or not isinstance(obj.get("boards"), dict) or not obj["boards"]:
        raise ValueError("a system needs \"boards\": {name: {...}, ...}")
    boards = {}
    for name, b in obj["boards"].items():
        if not re.fullmatch(r"[A-Za-z0-9_-]+", name):
            raise ValueError(f"{name!r}: board names may use letters, digits, - and _")
        if not isinstance(b, dict) or not (b.get("atlas") or b.get("project")):
            raise ValueError(f"board {name}: give \"atlas\" (a file) or \"project\" (on the server)")
        boards[name] = {k: v for k, v in b.items() if k in ("atlas", "project", "version")}
    connections = []
    for c in obj.get("connections") or []:
        if not isinstance(c, dict):
            raise ValueError(f"{c!r}: a connection is {{\"a\": ..., \"b\": ...}}")
        pins = c.get("pins", "direct")
        if not (pins in MAPPINGS or (isinstance(pins, dict) and all(
                isinstance(k, str) and isinstance(v, str) for k, v in pins.items()))):
            raise ValueError(f"{c.get('a')} ↔ {c.get('b')}: \"pins\" is one of {', '.join(MAPPINGS)} or {{pin: pin}}")
        connections.append(Connection(_end(c.get("a"), boards), _end(c.get("b"), boards), pins))
    through = obj.get("through", DEFAULT_THROUGH)
    if not isinstance(through, list) or not all(isinstance(t, str) for t in through):
        raise ValueError("\"through\" is a list of reference prefixes, e.g. [\"R\", \"FB\"]")
    return System(str(obj.get("name") or "System"), boards, connections, [t.upper() for t in through])


# How two connectors' pins meet. For a connector with two rows (pins 1, 3, 5, ... in one, 2, 4,
# 6, ... in the other) these are the four ways a rectangle can lie on another: as it is, turned
# half around, mirrored across its length (the rows swap) and mirrored across its width. For a
# cable: straight, or turned around.
MAPPINGS = ("direct", "reverse", "swap", "reverse-swap")


def mapped(mode: str, n: int, top: int) -> int:
    """Pin n of N=top, met by the other connector's pin under a mapping."""
    if mode in ("reverse", "reverse-swap"):
        n = top + 1 - n  # 1 -> N
    if mode in ("swap", "reverse-swap"):
        n = n + 1 if n % 2 else n - 1  # 1 <-> 2, 3 <-> 4
    return n


def pin_pairs(c: Connection, a: Board, b: Board) -> list[tuple[str, str]]:
    """Which pin of connector a meets which pin of connector b."""
    pa, pb = list(dict.fromkeys(a.pads(c.a[1]))), set(b.pads(c.b[1]))
    if isinstance(c.pins, dict):
        return [(x, y) for x, y in c.pins.items()]
    if c.pins == "direct":
        return [(p, p) for p in pa if p and p in pb]  # unnumbered pads (mounting, shield) meet nothing
    numbered = sorted({int(p) for p in pa if p.isdigit()})
    top = max(numbered, default=0)
    return [(str(n), str(mapped(c.pins, n, top))) for n in numbered if str(mapped(c.pins, n, top)) in pb]


def mate(a: Board, ra: str, b: Board, rb: str) -> list[dict]:
    """How well each mapping fits two connectors, best first: for each, the pins that meet and
    whether their net names agree (1 the same, 0 nothing alike), and the share of signal pins
    that agree. Supplies and grounds do not count towards that share (they meet under most
    mappings); how many of them meet and agree is given apart."""
    out = []
    for mode in MAPPINGS:
        rows, scores, supplies = [], [], []
        for pa, pb in pin_pairs(Connection((a.name, ra), (b.name, rb), mode), a, b):
            x, y = a.net_of.get((ra, pa)), b.net_of.get((rb, pb))
            na, nb = (a.nets[x] if x is not None else None), (b.nets[y] if y is not None else None)
            agree = None
            if na and nb:
                agree, power = agreement(na, nb)
                agree = round(agree, 2)
                (supplies if power else scores).append(agree)
            rows.append({"a": pa, "a_net": na, "b": pb, "b_net": nb, "agree": agree})
        one = next((r["b"] for r in rows if r["a"] == "1"), None)
        out.append({"pins": mode, "score": round(sum(scores) / len(scores), 2) if scores else None,
                    "compared": len(scores), "supplies": len(supplies),
                    "supplies_agree": sum(1 for s in supplies if s >= 0.5),
                    "example": f"1→{one}" if one else "", "rows": rows})
    return sorted(out, key=lambda m: (-(m["score"] or 0), MAPPINGS.index(m["pins"])))


PIN_COLUMNS = ["connection", "mapping", "board A", "connector A", "pin A", "net A",
               "board B", "connector B", "pin B", "net B", "names agree"]


def connection_pins(system: System, boards: dict[str, Board]) -> list[list[str]]:
    """Every connection's pins, as table rows (PIN_COLUMNS): which pin meets which, the nets on
    both sides, and whether their names agree (yes, no, or empty for an open pin)."""
    out = []
    for c in system.connections:
        if c.a[0] not in boards or c.b[0] not in boards:
            continue
        a, b = boards[c.a[0]], boards[c.b[0]]
        if c.a[1] not in a.fps or c.b[1] not in b.fps:
            continue
        mapping = c.pins if isinstance(c.pins, str) else "pin list"
        for pa, pb in pin_pairs(c, a, b):
            x, y = a.net_of.get((c.a[1], pa)), b.net_of.get((c.b[1], pb))
            na, nb = (a.nets[x] if x is not None else ""), (b.nets[y] if y is not None else "")
            agree = ("yes" if agreement(na, nb)[0] >= 0.5 else "no") if na and nb else ""
            out.append([c.label, mapping, c.a[0], c.a[1], pa, na, c.b[0], c.b[1], pb, nb, agree])
    return out


def footprint_view(board: Board, ref: str) -> dict:
    """A part as drawn on its board, for a picture of it: where it is, its pads with their nets."""
    f = board.fps[ref]
    return {"board": board.name, "ref": ref, "value": board.value(ref), "side": f["side"], "x": f["x"], "y": f["y"],
            "rot": f["rot"], "box": f["box"], "bbox": board.data["board"].get("bbox"),
            "renders": sorted((board.data["board"].get("renders") or {}).keys()),
            # number, x, y, w, h, shape, angle, net (board mm)
            "pads": [[p[1], p[3], p[4], p[5], p[6], p[2], p[7], board.nets[p[0]] if p[0] >= 0 else None] for p in f["pads"]]}


# ------------------------------------------------------------------ boards, joined
class Joined:
    """The boards of a system joined through their connections (and optionally through parts)."""

    def __init__(self, system: System, boards: dict[str, Board]):
        self.system, self.boards = system, boards
        self.links: dict[tuple[str, int], list[tuple[tuple[str, int], dict]]] = defaultdict(list)
        self.problems: list[str] = []
        for c in system.connections:
            a, b = boards[c.a[0]], boards[c.b[0]]
            missing = [f"{c.label}: {board} has no {ref}" for board, ref in (c.a, c.b) if ref not in boards[board].fps]
            self.problems += missing
            if missing:
                continue
            for pa, pb in pin_pairs(c, a, b):
                na, nb = a.net_of.get((c.a[1], pa)), b.net_of.get((c.b[1], pb))
                if na is None or nb is None:
                    continue
                via = {"kind": "connector", "label": c.label,
                       "from": {"board": c.a[0], "ref": c.a[1], "pad": pa}, "to": {"board": c.b[0], "ref": c.b[1], "pad": pb}}
                self.links[(c.a[0], na)].append(((c.b[0], nb), via))
                self.links[(c.b[0], nb)].append(((c.a[0], na), {**via, "from": via["to"], "to": via["from"]}))
        through = set(system.through)
        for name, board in boards.items():
            for ref, f in board.fps.items():
                nets = [p[0] for p in f["pads"] if p[0] >= 0]
                if not board.fitted(ref):
                    continue  # nothing goes through a part that is not there
                if prefix(ref) in through and len(f["pads"]) == 2 and len(nets) == 2 and nets[0] != nets[1]:
                    via = {"kind": "part", "board": name, "ref": ref, "value": board.value(ref)}
                    self.links[(name, nets[0])].append(((name, nets[1]), via))
                    self.links[(name, nets[1])].append(((name, nets[0]), via))

    def find(self, spec: str) -> tuple[str, int, str | None]:
        """BOARD:REF.PAD or BOARD:NET -> (board, net, pin)."""
        if ":" not in spec:
            raise ValueError(f"{spec!r}: start from BOARD:REFERENCE.PIN or BOARD:NET")
        name, what = spec.split(":", 1)
        board = self.boards.get(name)
        if board is None:
            raise ValueError(f"no board {name!r} (boards: {', '.join(self.boards)})")
        if "." in what:
            ref, pad = what.rsplit(".", 1)
            if (ref, pad) in board.net_of:
                return name, board.net_of[(ref, pad)], f"{ref}.{pad}"
        for i, net in enumerate(board.nets):
            if net == what:
                return name, i, None
        matches = [i for i, net in enumerate(board.nets) if leaf(net) == leaf(what)]
        if len(matches) == 1:
            return name, matches[0], None
        raise ValueError(f"{name} has no pin or net {what!r}" + (" (several nets end so)" if matches else ""))

    def trace(self, spec: str, past_supplies: bool = True) -> dict:
        """Everything a pin or net reaches across the boards: its nets in the order they are
        reached, each with its pins, and the connectors and parts that join them. Without
        `past_supplies` it ends at a supply or ground it reaches (a pull-up's, say), rather than
        going on to everything else on it."""
        board, net, pin = self.find(spec)
        start = (board, net)
        order, came = [start], {start: None}
        queue = deque([start])
        while queue:
            node = queue.popleft()
            if not past_supplies and node != start and is_power(self.boards[node[0]].nets[node[1]]):
                continue
            for other, via in self.links.get(node, []):
                if other not in came:
                    came[other] = (node, via)
                    order.append(other)
                    queue.append(other)
        index = {node: i for i, node in enumerate(order)}
        hops: dict[tuple[str, int], set[tuple[str, str]]] = defaultdict(set)  # pins used to go on
        for node in order:
            for other, via in self.links.get(node, []):
                if via["kind"] == "connector":
                    hops[node].add((via["from"]["ref"], via["from"]["pad"]))
                else:
                    hops[node].update((via["ref"], p) for p in self.boards[node[0]].pads(via["ref"]))
        nets = []
        for node in order:
            b = self.boards[node[0]]
            pins = [{"ref": r, "pad": p, "value": b.value(r)} for r, p in sorted(b.pins_of.get(node[1], []),
                                                                                key=lambda x: (_natural(x[0]), _natural(x[1])))
                    if (r, p) not in hops[node]]
            parent = came[node]
            nets.append({"board": node[0], "net": b.nets[node[1]], "power": is_power(b.nets[node[1]]),
                         "pins": pins[:PINS_SHOWN], "more": max(0, len(pins) - PINS_SHOWN),
                         "from": None if parent is None else {"net": index[parent[0]], "via": parent[1]}})
        return {"start": {"board": board, "net": self.boards[board].nets[net], "pin": pin}, "nets": nets,
                "boards": sorted({n["board"] for n in nets})}

    def _reach(self, start: tuple[str, int], targets: dict[tuple[str, int], list[str]]) -> dict:
        """From one net: the target pads it reaches, the shortest way to the first one, and
        whether the way is a supply (a supply's name, or a net with very many pins)."""
        came = {start: None}
        queue, found, pins = deque([start]), [], 0
        while queue:
            node = queue.popleft()
            pins += len(self.boards[node[0]].pins_of.get(node[1], []))
            if node in targets:
                found.append(node)
            for other, via in self.links.get(node, []):
                if other not in came:
                    came[other] = (node, via)
                    queue.append(other)
        route, hops = [], []
        if found:
            node = found[0]
            while node is not None:
                route.append({"board": node[0], "net": self.boards[node[0]].nets[node[1]]})
                step = came[node]
                if step:
                    v = step[1]
                    hops.append(f"{v['from']['board']} {v['from']['ref']}.{v['from']['pad']} ⇄ {v['to']['board']} "
                                f"{v['to']['ref']}.{v['to']['pad']}" if v["kind"] == "connector" else f"{v['board']} {v['ref']}")
                node = step[0] if step else None
            route.reverse()
            hops.reverse()
        supply = pins > 64 or any(is_power(self.boards[b].nets[n]) for b, n in came)
        return {"to": sorted((p for node in found for p in targets[node]), key=_natural),
                "to_net": self.boards[found[0][0]].nets[found[0][1]] if found else None,
                "route": route, "hops": hops, "supply": supply}

    def pin_table(self, source: str, target: str) -> dict:
        """Every pin of one part and where it lands on another part, across the boards
        (e.g. a sensor's pins on an FPGA): BOARD:REFERENCE for both."""
        ends = []
        for spec in (source, target):
            if ":" not in spec:
                raise ValueError(f"{spec!r}: name a part as BOARD:REFERENCE")
            name, ref = spec.split(":", 1)
            if name not in self.boards or ref not in self.boards[name].fps:
                raise ValueError(f"{spec}: no such part")
            ends.append((name, ref))
        (sb, sref), (tb, tref) = ends
        board, tboard = self.boards[sb], self.boards[tb]
        targets: dict[tuple[str, int], list[str]] = defaultdict(list)
        for pad in tboard.pads(tref):
            net = tboard.net_of.get((tref, pad))
            if net is not None:
                targets[(tb, net)].append(pad)
        rows, seen = [], {}
        for pad in sorted(dict.fromkeys(board.pads(sref)), key=_natural):
            net = board.net_of.get((sref, pad))
            if net is None:
                rows.append({"pin": pad, "net": None, "kind": "unconnected", "to": [], "to_net": None, "route": [], "hops": []})
                continue
            node = (sb, net)
            if node not in seen:
                seen[node] = self._reach(node, targets)
            r = seen[node]
            kind = "supply" if r["supply"] else "signal" if r["to"] else "elsewhere"
            rows.append({"pin": pad, "net": board.nets[net], "kind": kind, "to": r["to"], "to_net": r["to_net"],
                         "route": r["route"], "hops": r["hops"]})
        counts = Counter(r["kind"] for r in rows)
        return {"source": {"board": sb, "ref": sref, "value": board.value(sref)},
                "target": {"board": tb, "ref": tref, "value": tboard.value(tref)}, "rows": rows, "counts": dict(counts)}

    def check(self) -> list[dict]:
        """Pins of the connections worth a look: connected on one side only, a differential pair
        whose halves cross over, power meeting a signal."""
        issues = [{"kind": "missing", "connection": p.split(":")[0], "message": p} for p in self.problems]
        for c in self.system.connections:
            a, b = self.boards[c.a[0]], self.boards[c.b[0]]
            if c.a[1] not in a.fps or c.b[1] not in b.fps:
                continue
            for pa, pb in pin_pairs(c, a, b):
                na, nb = a.net_of.get((c.a[1], pa)), b.net_of.get((c.b[1], pb))
                where = {"connection": c.label, "pins": f"{pa} ↔ {pb}",
                         "a": a.nets[na] if na is not None else None, "b": b.nets[nb] if nb is not None else None}
                if (na is None) != (nb is None):
                    side = c.a if na is not None else c.b
                    issues.append({**where, "kind": "one-sided", "message": f"connected on {side[0]}'s side only"})
                    continue
                if na is None:
                    continue
                pol_a, pol_b = _pair_polarity(a.nets[na]), _pair_polarity(b.nets[nb])
                if pol_a and pol_b and pol_a[1] != pol_b[1] and similar(pol_a[0], pol_b[0]) > 0:
                    issues.append({**where, "kind": "pair", "message": "a differential pair's P and N cross over"})
                named = not _auto_name(a.nets[na]) and not _auto_name(b.nets[nb])  # a made-up name says nothing
                if named and is_power(a.nets[na]) != is_power(b.nets[nb]):
                    issues.append({**where, "kind": "power", "message": "a supply or ground meets a signal"})
        return issues


def suggest(boards: dict[str, Board], known: list[Connection] | None = None) -> list[dict]:
    """Connectors on different boards that look mated: the same number of pins, and signal names
    that agree pin by pin (under the mapping that fits best, see MAPPINGS)."""
    taken = {(c.a[0], c.a[1]) for c in known or []} | {(c.b[0], c.b[1]) for c in known or []}
    found = []
    names = sorted(boards)
    for i, an in enumerate(names):
        for bn in names[i + 1:]:
            a, b = boards[an], boards[bn]
            for ra, na in a.connectors():
                for rb, nb in b.connectors():
                    if na != nb or (an, ra) in taken or (bn, rb) in taken:
                        continue
                    for mode in MAPPINGS:
                        c = Connection((an, ra), (bn, rb), mode)
                        scores = []
                        for pa, pb in pin_pairs(c, a, b):
                            x, y = a.net_of.get((ra, pa)), b.net_of.get((rb, pb))
                            if x is not None and y is not None and not (is_power(a.nets[x]) and is_power(b.nets[y])):
                                scores.append(similar(a.nets[x], b.nets[y]))
                        if len(scores) >= 3:
                            score = sum(scores) / len(scores)
                            if score >= 0.5:
                                found.append({"a": f"{an}.{ra}", "b": f"{bn}.{rb}", "pins": mode, "score": round(score, 2),
                                              "compared": len(scores), "a_value": a.value(ra), "b_value": b.value(rb)})
    found.sort(key=lambda s: (-s["score"], MAPPINGS.index(s["pins"])))  # a tie: the plainer mapping
    chosen, used = [], set()
    for s in found:  # each connector mates once: the best match wins
        if s["a"] not in used and s["b"] not in used:
            chosen.append(s)
            used.update((s["a"], s["b"]))
    return chosen


# ------------------------------------------------------------------ command line
def load_files(system: System, base: Path) -> dict[str, Board]:
    boards = {}
    for name, b in system.boards.items():
        if not b.get("atlas"):
            sys.exit(f"board {name}: the command line reads atlas files; give \"atlas\": \"file.html\"")
        path = (base / b["atlas"]).resolve()
        boards[name] = Board(name, read_atlas(path), str(path))
    return boards


def _print_trace(t: dict) -> None:
    """The trace as a tree: each net under the net it was reached from, with the hop between."""
    nets = t["nets"]
    children: dict[int, list[int]] = defaultdict(list)
    for i, n in enumerate(nets):
        if n["from"]:
            children[n["from"]["net"]].append(i)

    def pins(n: dict) -> str:
        listed = ", ".join(f"{p['ref']}.{p['pad']}" for p in n["pins"]) + (f" … +{n['more']} more" if n["more"] else "")
        return f"   {listed}" if listed else ""

    def hop(v: dict) -> str:
        if v["kind"] == "connector":
            f, to = v["from"], v["to"]
            return f"{f['ref']}.{f['pad']} ⇄ {to['board']} {to['ref']}.{to['pad']}"
        return f"through {v['ref']} {v['value']}".rstrip()

    def walk(i: int, indent: str) -> None:
        kids = children.get(i, [])
        for k, c in enumerate(kids):
            last = k == len(kids) - 1
            n = nets[c]
            print(f"{indent}{'└─' if last else '├─'} {hop(n['from']['via'])}")
            print(f"{indent}{'   ' if last else '│  '}○ {n['board']}  {n['net']}{pins(n)}")
            walk(c, indent + ("   " if last else "│  "))

    first = nets[0]
    print(f"● {first['board']}  {first['net']}{pins(first)}")
    walk(0, "")


def ranges(pins: list[str]) -> str:
    """"1, 2, 3, 7, B4" -> "1–3, 7, B4"."""
    out, run = [], []
    for p in pins:
        if p.isdigit() and run and int(p) == int(run[-1]) + 1:
            run.append(p)
            continue
        if run:
            out.append(run[0] if len(run) == 1 else f"{run[0]}–{run[-1]}")
        run = [p] if p.isdigit() else []
        if not p.isdigit():
            out.append(p)
    if run:
        out.append(run[0] if len(run) == 1 else f"{run[0]}–{run[-1]}")
    return ", ".join(out)


def _print_issues(issues: list[dict]) -> None:
    """The findings grouped by connection and kind, with their pins."""
    groups: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for i in issues:
        groups[(i["connection"], i["message"])].append(i)
    for (conn, message), items in groups.items():
        pins = [i["pins"].split(" ")[0] for i in items if i.get("pins")]
        example = next((n for i in items for n in (i.get("a"), i.get("b")) if n), "")
        print(f"{conn}: {message}" + (f", {len(pins)} pin{'s' if len(pins) != 1 else ''}: {ranges(pins)}"
                                       f"  (e.g. {example})" if pins else ""))


def main() -> None:
    ap = argparse.ArgumentParser(prog="boardatlas-system", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("system", type=Path, help="system file (JSON); its atlas paths are relative to it")
    sub = ap.add_subparsers(dest="cmd", required=True)
    tr = sub.add_parser("trace", help="where a pin or net goes, across the boards")
    tr.add_argument("start", help="BOARD:REFERENCE.PIN or BOARD:NET")
    tr.add_argument("--json", action="store_true")
    ck = sub.add_parser("check", help="pins of the connections worth a look (exit code 1 if any)")
    ck.add_argument("--json", action="store_true")
    mp = sub.add_parser("map", help="every pin of one part and where it lands on another (e.g. a sensor on an FPGA)")
    mp.add_argument("source", help="BOARD:REFERENCE, e.g. SENSOR:U1")
    mp.add_argument("target", help="BOARD:REFERENCE, e.g. MAIN:U5")
    mp.add_argument("--all", action="store_true", help="also supplies and pins that end elsewhere")
    mp.add_argument("--csv", action="store_true", help="as CSV")
    pn = sub.add_parser("pins", help="every connection's pins as CSV: which pin meets which, the nets on both sides")
    mt = sub.add_parser("mate", help="how two connectors' pins meet under each mapping, and which fits best")
    mt.add_argument("a", help="BOARD.REFERENCE, e.g. MAIN.J3")
    mt.add_argument("b", help="BOARD.REFERENCE, e.g. SENSOR.J1")
    mt.add_argument("--pins", choices=MAPPINGS, help="list the pins under this mapping (default: the best)")
    sg = sub.add_parser("suggest", help="connectors that look mated, not yet in the file")
    sg.add_argument("--json", action="store_true")
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        system = parse_system(json.loads(args.system.read_text(encoding="utf-8")))
    except (ValueError, json.JSONDecodeError) as e:
        sys.exit(f"{args.system}: {e}")
    boards = load_files(system, args.system.parent)
    if args.cmd == "suggest":
        found = suggest(boards, system.connections)
        if args.json:
            print(json.dumps(found, indent=2))
        for s in [] if args.json else found:
            print(f"{s['a']:>14} ↔ {s['b']:<14} {s['pins']:8} {s['score']:.0%} of {s['compared']} signal pins agree")
        return
    joined = Joined(system, boards)
    if args.cmd == "pins":
        import csv
        w = csv.writer(sys.stdout)
        w.writerow(PIN_COLUMNS)
        w.writerows(connection_pins(system, boards))
        return
    if args.cmd == "mate":
        ends = []
        for spec in (args.a, args.b):
            name, _, ref = spec.partition(".")
            if name not in boards or ref not in boards[name].fps:
                sys.exit(f"{spec}: no such part (BOARD.REFERENCE)")
            ends.append((boards[name], ref))
        fits = mate(ends[0][0], ends[0][1], ends[1][0], ends[1][1])
        for m in fits:
            score = f"{m['score']:.0%} of {m['compared']} signals agree" if m["score"] is not None else "no signals to compare"
            if m["supplies"]:
                score += f", {m['supplies_agree']} of {m['supplies']} supplies"
            print(f"{m['pins']:<13} {m['example']:<8} {score}")
        shown = next((m for m in fits if m["pins"] == args.pins), fits[0])
        print(f"\n{args.a} ⇄ {args.b}, {shown['pins']}:")
        for r in shown["rows"]:
            mark = "  " if r["agree"] is None else "✓ " if r["agree"] >= 0.5 else "✗ "
            print(f"  {mark}{r['a']:>4} {r['a_net'] or '-':<30} ⇄ {r['b']:>4} {r['b_net'] or '-'}")
        return
    if args.cmd == "map":
        try:
            table = joined.pin_table(args.source, args.target)
        except ValueError as e:
            sys.exit(str(e))
        rows = [r for r in table["rows"] if args.all or r["kind"] == "signal"]
        if args.csv:
            import csv
            w = csv.writer(sys.stdout)
            w.writerow([f"{args.source} pin", "net", f"{args.target} pins", "net there", "via", "kind"])
            for r in rows:
                w.writerow([r["pin"], r["net"] or "", " ".join(r["to"]), r["to_net"] or "", " | ".join(r["hops"]), r["kind"]])
            return
        for r in rows:
            print(f"{r['pin']:>6}  {r['net'] or '-':<28} → {' '.join(r['to']) or '-':<12} {r['to_net'] or '':<28} {r['kind']}")
        c = table["counts"]
        print(f"{c.get('signal', 0)} pins reach {args.target}; {c.get('supply', 0)} supply, {c.get('elsewhere', 0)} end "
              f"elsewhere, {c.get('unconnected', 0)} unconnected" + ("" if args.all else " (--all lists them)"))
        return
    if args.cmd == "trace":
        try:
            t = joined.trace(args.start)
        except ValueError as e:
            sys.exit(str(e))
        if args.json:
            print(json.dumps(t, indent=2, ensure_ascii=False))
        else:
            _print_trace(t)
        return
    issues = joined.check()
    if args.json:
        print(json.dumps(issues, indent=2, ensure_ascii=False))
    if not args.json:
        _print_issues(issues)
        print(f"{len(issues)} pin(s) worth a look" if issues else "the connections look fine")
    sys.exit(1 if issues else 0)


if __name__ == "__main__":
    main()
