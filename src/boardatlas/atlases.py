"""Atlases opened for questions about them: parts, nets, traces across boards, differences and
pictures. What the MCP server (mcp_server.py) offers, without MCP: every method returns plain
data, and a ValueError says what is wrong with a request."""
from __future__ import annotations

import difflib
import json
import os
import re
from collections import Counter
from pathlib import Path
from urllib.parse import quote

from boardatlas import altium
from boardatlas.compare import compare, page_data, svgs_of
from boardatlas.portal import Portal, gh
from boardatlas.system import MAPPINGS, Board, Connection, Joined, System, _end, _natural, leaf, mate, parse_system, suggest

RELEASE = re.compile(r"([A-Za-z0-9][\w.-]*/[A-Za-z0-9_][\w.-]*)@([\w][\w./+-]*)")
VIEWER = re.compile(r"viewer\.html$|atlas\.html$", re.I)
CACHE = Path(os.environ.get("BOARDATLAS_CACHE") or Path.home() / ".cache" / "boardatlas")
_IMGS = re.compile(r"window\.KV_IMGS=(\[.*?\]);", re.S)
_MPN = re.compile(r"(?:manufacturer part number|mpn|manufacturer_part_number)\s*(\d*)", re.I)
SERVER = re.compile(r"server:\s*([^@]+?)\s*(?:@\s*(.+?))?\s*", re.I)  # server:PROJECT or server:PROJECT@VERSION
SIDES = {"F": "front", "B": "back"}


# ------------------------------------------------------------------ GitHub releases
def _gh(*args: str) -> bytes:
    return gh("api", *args)


def fetch_release(repo: str, tag: str) -> tuple[str, str]:
    """The atlas page of a release, and the release's tag. Kept by the file's number at GitHub:
    a file replaced under the same tag is fetched again."""
    release = json.loads(_gh(f"repos/{repo}/releases/" + ("latest" if tag == "latest" else f"tags/{quote(tag, safe='')}")))
    found = [a for a in release["assets"] if VIEWER.search(a["name"])]
    if len(found) != 1:
        names = ", ".join(a["name"] for a in release["assets"]) or "none"
        raise ValueError(f"{repo}@{tag}: {'several atlases' if found else 'no atlas'} among its files ({names})")
    kept = CACHE / f"{repo.replace('/', '_')}_{found[0]['id']}.html"
    if not kept.exists():
        page = _gh("-H", "Accept: application/octet-stream", f"repos/{repo}/releases/assets/{found[0]['id']}")
        kept.parent.mkdir(parents=True, exist_ok=True)
        tmp = kept.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_bytes(page)
        tmp.replace(kept)
    return kept.read_text(encoding="utf-8"), release["tag_name"]


def fetch_altium_project(repo: str, tag: str) -> tuple[str, str] | None:
    """(name, text) of the Altium project in a repository at a tag; None if there is not one."""
    tree = json.loads(_gh(f"repos/{repo}/git/trees/{quote(tag, safe='')}?recursive=1"))
    found = [t["path"] for t in tree["tree"] if t["path"].lower().endswith(".prjpcb")]
    if len(found) != 1:
        return None
    text = _gh("-H", "Accept: application/vnd.github.raw", f"repos/{repo}/contents/{quote(found[0])}?ref={quote(tag, safe='')}")
    return found[0].rsplit("/", 1)[-1], text.decode("utf-8", "replace")


# ------------------------------------------------------------------ one atlas
class Atlas(Board):
    """A board with its schematic, drawings and pictures."""

    def __init__(self, name: str, page: str, source: str):
        data = page_data(page)
        if data is None:
            raise ValueError(f"{source} is not a BoardAtlas page (no design data in it)")
        super().__init__(name, data, source)
        self.svgs = svgs_of(page)
        m = _IMGS.search(page)
        self.images: list[str] = json.loads(m.group(1)) if m else []
        self.sheets = data["schematic"]["sheets"]
        self.sch_nets: list[str] = data["schematic"]["nets"]
        self.to_board: list[int] = data["netMap"]["schToBoard"]
        self.to_sch = {int(k): v for k, v in data["netMap"]["boardToSch"].items()}
        self.fitting_note = ""

    @property
    def fitting_known(self) -> bool:
        return "fitting" in self.data or any(p.get("dnp") for p in self.data["parts"].values())

    def is_fitted(self, ref: str) -> bool | None:
        """None: not known (the atlas does not say, or the part is fitted with a value like DNI)."""
        if not self.fitted(ref) or ref not in self.fps:  # in the schematic only: no place to be fitted at
            return False
        return True if self.fitting_known and ref not in self.data.get("fitting", {}).get("doubtful", []) else None

    def refs(self) -> list[str]:
        return sorted(self.data["parts"].keys() | {r for r in self.fps if r and r != "?"}, key=_natural)

    def part(self, ref: str) -> str:
        """A part's reference as the design writes it."""
        ref = ref.strip()
        if ref in self.data["parts"] or ref in self.fps:
            return ref
        same = [r for r in self.refs() if r.lower() == ref.lower()]
        if len(same) == 1:
            return same[0]
        raise ValueError(f"{self.name} has no part {ref!r}" + _like(ref, self.refs()))

    def net(self, name: str) -> tuple[int | None, list[int]]:
        """(board net, schematic nets) of a net by its name on the board or in the schematic; the
        last part of a path (SPI/CLK as CLK) is enough where only one net ends so."""
        def nets(match) -> set[tuple[int | None, tuple[int, ...]]]:
            found = {(b, tuple(self.to_sch.get(b, []))) for b, n in enumerate(self.nets) if match(n)}
            for s, n in enumerate(self.sch_nets):
                if match(n):
                    b = self.to_board[s]
                    found.add((b, tuple(self.to_sch.get(b, []))) if b >= 0 else (None, (s,)))
            return found
        low = name.strip().lower()
        for match in (lambda n: n == name.strip(), lambda n: n.lower() == low, lambda n: leaf(n).lower() == low):
            found = nets(match)
            if len(found) == 1:
                b, s = next(iter(found))
                return b, list(s)
            if found:
                raise ValueError(f"{self.name}: several nets are called {name!r}: "
                                 + ", ".join(sorted(self.net_name(b, list(s)) for b, s in found)[:10]))
        raise ValueError(f"{self.name} has no net {name!r}" + _like(name, sorted({*self.nets, *self.sch_nets} - {""})))

    def net_name(self, b: int | None, s: list[int]) -> str:
        return self.nets[b] if b is not None else self.sch_nets[s[0]]

    def sheet_name(self, i: int) -> str:
        s = self.sheets[i]
        return f"{s['page']} {s.get('file') or s['name']}"

    def sheets_of(self, ref: str) -> list[int]:
        return [i for i, s in enumerate(self.sheets) if any(x[0] == ref for x in s["symbols"])]

    def pads_of(self, ref: str) -> list[tuple[str, str | None]]:
        """(pad, net) of a part, each pair once; several pads may carry one number."""
        f = self.fps.get(ref)
        pairs = {(p[1], self.nets[p[0]] if p[0] >= 0 else None) for p in f["pads"]} if f else set()
        return sorted(pairs, key=lambda p: (_natural(p[0]), p[1] or ""))


def _like(name: str, names: list[str]) -> str:
    """"; close: ..." for a name that is not there."""
    low = name.strip().lower()
    near = [n for n in names if low and low in n.lower()][:8] or difflib.get_close_matches(name, names, 5, 0.7)
    return f"; close: {', '.join(near)}" if near else ""


def _some(items: list, limit: int) -> dict:
    """The first of a list, and how many there are if that is not all."""
    return {"items": items[:limit], **({"total": len(items)} if len(items) > limit else {})}


# ------------------------------------------------------------------ all that are open
class Atlases:
    def __init__(self) -> None:
        self.open: dict[str, Atlas] = {}
        self.connections: list[Connection] = []

    def get(self, name: str) -> Atlas:
        if name in self.open:
            return self.open[name]
        raise ValueError(f"no board {name!r}; loaded: {', '.join(self.open) or 'none, use load_board first'}")

    # ------------------------------------------------------------ opening
    def load(self, name: str, source: str, altium_project: str = "", variant: str = "") -> dict:
        """Open an atlas: a file, a GitHub release as owner/repo@tag (or @latest), or a version on
        the BoardAtlas server as server:project@version."""
        if not re.fullmatch(r"[A-Za-z0-9_-]+", name):
            raise ValueError(f"{name!r}: board names may use letters, digits, - and _")
        project, note, path = None, "", Path(source).expanduser()
        server = SERVER.fullmatch(source.strip())
        release = None if server or path.is_file() else RELEASE.fullmatch(source.strip())
        if server:
            portal = Portal.from_environment()
            version = portal.find(server[1], server[2] or "latest")
            page = portal.page(version, CACHE)
            source = f"server:{version['project']}@{version['name'] or version['label']}"
            # its design is on GitHub, unless it was uploaded or put in the server's folder
            if not altium_project and version["kind"] != "file" and not version["uploaded"] and version["project"].count("/") == 1:
                try:
                    project = fetch_altium_project(version["project"], version["sha"] or version["ref"] or version["label"])
                except ValueError as e:
                    note = f"the version's Altium project could not be read: {e}"
        elif release:
            page, tag = fetch_release(*release.groups())
            source = f"{release[1]}@{tag}"
            if not altium_project:
                try:
                    project = fetch_altium_project(release[1], tag)
                except ValueError as e:  # the atlas is still good for everything else
                    note = f"the release's Altium project could not be read: {e}"
        elif path.is_file():
            page = path.read_text(encoding="utf-8", errors="replace")
        else:
            raise ValueError(f"{source}: no such file, and not a release (owner/repo@tag) or a version on the server (server:project@version)")
        atlas = Atlas(name, page, source)
        if altium_project:
            p = Path(altium_project).expanduser()
            if not p.is_file():
                raise ValueError(f"{altium_project}: no such file")
            text = p.read_text(encoding="utf-8", errors="replace")
            if "[Design]" not in text:
                raise ValueError(f"{altium_project} is not an Altium project (.PrjPcb)")
            project = (p.name, text)
        if project:
            try:
                altium.fit(atlas.data, altium.read_variants(project[1]), variant, project[0])
            except ValueError as e:
                if altium_project or variant:
                    raise
                note = str(e)
        elif variant:
            raise ValueError("a variant needs the Altium project it is in")
        atlas.fitting_note = note
        old = self.open.get(name)
        self.open[name] = atlas
        kept = self.connections
        if old:  # another version keeps its connections, another board does not
            same = old.source.split("@")[0] == atlas.source.split("@")[0]
            self.connections = [c for c in kept if all(end[0] != name or same and end[1] in atlas.fps for end in (c.a, c.b))]
        dropped = [c.label for c in kept if c not in self.connections]
        return {**self.about(atlas), **({"connections_dropped": dropped} if dropped else {})}

    def on_server(self, project: str = "", limit: int = 10) -> dict:
        """The server's projects with their versions, newest first, and its systems."""
        portal = Portal.from_environment()
        projects: dict[str, list[dict]] = {}
        for v in portal.versions():
            if project.strip().lower() in v["project"].lower():
                projects.setdefault(v["project"], []).append(
                    {"version": v["name"] or v["label"], "kind": "built here" if v["built"] else v["kind"], "created": v["created"],
                     **({"tags": v["tags"]} if v["tags"] else {})})
        return {"server": portal.url, "projects": [{"project": p, "versions": _some(vs, limit)} for p, vs in projects.items()],
                "systems": [{"system": s["slug"], "name": s["name"], "boards": {n: f"{b['project']}@{b.get('version') or 'latest'}" for n, b in s["boards"].items()},
                             "connections": s["connections"]} for s in portal.systems()]}

    def load_system(self, name: str) -> dict:
        """Open a system of the server: its boards under its names for them, and its connections.
        What was connected to boards of these names is let go."""
        found = Portal.from_environment().system(name)
        system = parse_system(found["definition"])
        missing = [n for n, b in found["boards"].items() if not b["resolved"]]
        if missing:
            raise ValueError(f"the server has no version for {', '.join(missing)}")
        fresh = Atlases()  # all of it, or nothing
        boards = [fresh.load(n, "server:{project}@{at}".format(project=b["project"], at=b["resolved"]["name"] or b["resolved"]["label"]))
                  for n, b in found["boards"].items()]
        links, failed = [], []
        for c in system.connections:
            try:
                links.append(fresh.connect(".".join(c.a), ".".join(c.b), c.pins))
            except ValueError as e:  # a connector that this version does not have: the rest is still good
                failed.append(f"{c.label}: {e}")
        self.connections = [c for c in self.connections if not {c.a[0], c.b[0]} & fresh.open.keys()] + fresh.connections
        self.open.update(fresh.open)
        return {"system": system.name, "boards": [{k: v for k, v in b.items() if k != "sheets"} for b in boards],
                "connections": [{"a": x["a"], "b": x["b"], "pins": x["pins"], "agreement": next((m["score"] for m in x["agreement"] if m["pins"] == x["pins"]), None)}
                                for x in links], **({"connections_failed": failed} if failed else {})}

    def about(self, atlas: Atlas) -> dict:
        d, fitting = atlas.data, atlas.data.get("fitting")
        if fitting:
            fitted = {k: v for k, v in fitting.items() if v and k != "notes"}
            fitted["not_fitted"] = fitting["not_fitted"]
        elif atlas.fitting_known:
            fitted = {"source": "the atlas", "not_fitted": sum(1 for r in d["parts"] if not atlas.fitted(r))}
        else:
            fitted = {"known": False, "why": atlas.fitting_note or "the atlas marks no part as not fitted; for a design from "
                      "Altium give load_board its .PrjPcb"}
        x1, y1, x2, y2 = d["board"]["bbox"]
        return {"board": atlas.name, "title": d.get("title", ""), "version": d.get("version", ""), "source": atlas.source,
                "generated": d.get("generated", ""), "parts": len(atlas.refs()), "nets": len(atlas.nets),
                "area_mm": [x1, y1, x2, y2], "fitting": fitted, "sheets": [atlas.sheet_name(i) for i in range(len(atlas.sheets))]}

    def overview(self) -> dict:
        boards = [{k: v for k, v in self.about(a).items() if k != "sheets"} for a in self.open.values()]
        return {"boards": boards, "connections": [{"a": ".".join(c.a), "b": ".".join(c.b), "pins": c.pins} for c in self.connections]}

    # ------------------------------------------------------------ parts and nets
    def search(self, text: str, board: str = "", kind: str = "", limit: int = 40) -> dict:
        """Parts (by reference, or a word in any field) and nets (by name) with a text in them; *
        stands for anything."""
        if not text.strip():
            raise ValueError("say what to look for")
        if kind not in ("", "part", "net"):
            raise ValueError("kind is \"part\", \"net\" or empty for both")
        pattern = re.compile(".*".join(re.escape(t) for t in text.strip().split("*")), re.I)
        parts, nets = [], []
        for a in [self.get(board)] if board else self.open.values():
            for ref in a.refs() if kind != "net" else []:
                p = a.data["parts"].get(ref, {})
                field = "" if pattern.search(ref) else next((k for k, v in p.items() if k != "side" and pattern.search(str(v))), None)
                if field is not None:
                    exact = pattern.fullmatch(ref) is not None
                    parts.append((not exact, field != "", {
                        "board": a.name, "ref": ref, "value": p.get("value", ""), "fitted": a.is_fitted(ref),
                        **({"found_in": f"{field}: {p[field]}"} if field not in ("", "value") else {})}))
            if kind != "part":
                listed = {b for b, n in enumerate(a.nets) if n and pattern.search(n)}
                names = {a.nets[b]: self._net_row(a, b, []) for b in listed}
                for s, n in enumerate(a.sch_nets):  # names that only the schematic has
                    if n and pattern.search(n) and n not in names and a.to_board[s] not in listed:
                        b = a.to_board[s] if a.to_board[s] >= 0 else None
                        names[n] = {**self._net_row(a, b, a.to_sch.get(b, [s]) if b is not None else [s]), "found_as": n}
                nets += [(pattern.fullmatch(leaf(n)) is None, _natural(n), row) for n, row in names.items()]
        parts.sort(key=lambda x: x[:2])
        nets.sort(key=lambda x: x[:2])
        return {**({"parts": _some([p[-1] for p in parts], limit)} if kind != "net" else {}),
                **({"nets": _some([n[-1] for n in nets], limit)} if kind != "part" else {})}

    @staticmethod
    def _net_row(a: Atlas, b: int | None, s: list[int]) -> dict:
        return {"board": a.name, "net": a.net_name(b, s), "pins": len(set(a.pins_of.get(b, []))) if b is not None else 0}

    def part(self, board: str, ref: str, pin: str = "", limit: int = 100) -> dict:
        a = self.get(board)
        ref = a.part(ref)
        p, f = a.data["parts"].get(ref, {}), a.fps.get(ref)
        maker = {k.lower(): v for k, v in p.items()}
        mpns = [{"mpn": v, "manufacturer": maker.get(f"manufacturer {m[1]}".strip(), "")}
                for k, v in p.items() if (m := _MPN.fullmatch(k.strip())) and v]
        shown = {"value", "footprint", "side", "dnp", "Description", "Datasheet"}
        out = {"board": a.name, "ref": ref, "value": p.get("value", ""), "description": p.get("Description", ""), "mpn": mpns,
               "footprint": p.get("footprint", ""), "fitted": a.is_fitted(ref)}
        if note := a.data.get("fitting", {}).get("notes", {}).get(ref):
            out["variant_says"] = note
        if f:
            out |= {"side": SIDES[f["side"]], "position_mm": {"x": f["x"], "y": f["y"], "angle": f["rot"]}, "box_mm": f["box"]}
        else:
            out["on_board"] = False  # in the schematic only
        out["sheets"] = [a.sheet_name(i) for i in a.sheets_of(ref)]
        pads = a.pads_of(ref)
        if pin:
            pads = [x for x in pads if x[0].lower() == pin.strip().lower()]
            if not pads:
                raise ValueError(f"{a.name}: {ref} has no pin {pin!r}")
        out["pins"] = _some([{"pin": n, "net": net} for n, net in pads], limit)
        out["fields"] = {k: v for k, v in p.items() if v and k not in shown and not _MPN.fullmatch(k.strip())
                         and not re.fullmatch(r"manufacturer\s*\d*", k, re.I)}
        return out

    def net(self, board: str, net: str, limit: int = 100) -> dict:
        a = self.get(board)
        b, s = a.net(net)
        pins = sorted(set(a.pins_of.get(b, [])), key=lambda x: (_natural(x[0]), _natural(x[1]))) if b is not None else []
        by_part: dict[str, list[str]] = {}
        for ref, pad in pins:
            by_part.setdefault(ref, []).append(pad)
        rows = [{"ref": r, "pins": pads, "value": a.value(r), "fitted": a.is_fitted(r)} for r, pads in by_part.items()]
        copper = a.data["board"].get("copper", {}).get(str(b))
        on = sorted({i for i, sh in enumerate(a.sheets) for x in (*sh["wires"], *sh["pins"]) if x[0] in s})
        return {"board": a.name, "net": a.net_name(b, s), "schematic_names": sorted({a.sch_nets[x] for x in s}), "parts": _some(rows, limit),
                "pins": len(pins), "sheets": [a.sheet_name(i) for i in on],
                **({"routed_mm": {k: round(v, 2) for k, v in copper["len"].items()}, "vias": copper["vias"]} if copper else {})}

    # ------------------------------------------------------------ boards joined
    def _connector(self, spec: str) -> tuple[str, str]:
        board, ref = _end(spec, self.open)
        ref = self.open[board].part(ref)
        if ref not in self.open[board].fps:
            raise ValueError(f"{spec} is in the schematic only, not on the board")
        return board, ref

    def suggest(self) -> list[dict]:
        return suggest(dict(self.open), self.connections)

    def connect(self, a: str, b: str, pins: str | dict[str, str] = "auto") -> dict:
        """Say that two connectors mate; "auto" takes the pin mapping under which the most signal
        names agree, if one is clearly right."""
        ea, eb = self._connector(a), self._connector(b)
        if ea[0] == eb[0]:
            raise ValueError("both connectors are on the same board")
        if not isinstance(pins, dict) and pins not in ("auto", *MAPPINGS):
            raise ValueError(f"pins is auto, {', '.join(MAPPINGS)} or {{pin: pin}}")
        fits = mate(self.open[ea[0]], ea[1], self.open[eb[0]], eb[1])
        shown = [{k: m[k] for k in ("pins", "score", "compared", "supplies", "supplies_agree")} for m in fits]
        if pins == "auto":
            best = fits[0]
            if not best["score"] or best["score"] < 0.5 or best["compared"] < 3 or best["score"] - (fits[1]["score"] or 0) < 0.2:
                raise ValueError(f"the net names do not tell how the pins of {a} and {b} meet; give pins. "
                                 f"Agreement per mapping: {json.dumps(shown)}")
            pins = best["pins"]
        others = [c for c in self.connections if not {c.a, c.b} & {ea, eb}]
        dropped = [c.label for c in self.connections if c not in others and {c.a, c.b} != {ea, eb}]
        self.connections = [*others, Connection(ea, eb, pins)]
        chosen = next((m for m in fits if m["pins"] == pins), None)
        disagree = [{k: r[k] for k in ("a", "a_net", "b", "b_net")} for r in chosen["rows"]
                    if r["agree"] is not None and r["agree"] < 0.5] if chosen else []
        return {"a": ".".join(ea), "b": ".".join(eb), "pins": pins, "agreement": shown, "names_differ": _some(disagree, 20),
                **({"replaces": dropped} if dropped else {})}

    def _start(self, spec: str) -> str:
        """BOARD:PIN as BOARD:PART.PIN, where one part alone has a pin so named (an FPGA's ball)."""
        name, _, what = spec.partition(":")
        a = self.get(name)
        what = what.strip()
        if "." in what:
            ref, pad = what.rsplit(".", 1)
            if ref in a.fps:
                pads = {p for p in a.pads(ref) if p.lower() == pad.lower()}
                if len(pads) == 1:
                    pad = pads.pop()
                    if (ref, pad) in a.net_of:
                        return f"{name}:{ref}.{pad}"
                    raise ValueError(f"{name}: {ref}.{pad} is not connected")
                if not pads and what not in a.nets:
                    raise ValueError(f"{name}: {ref} has no pin {pad!r}")
        elif re.fullmatch(r"[A-Za-z]{1,2}\d{1,2}", what) and what not in a.nets and what not in a.sch_nets:
            having = sorted({r for r, p in a.net_of if p.upper() == what.upper()}, key=_natural)
            if len(having) == 1:
                return f"{name}:{having[0]}.{what.upper()}"
            if having:
                raise ValueError(f"{name}: several parts have a pin {what}: {', '.join(having)}; write {name}:{having[0]}.{what}")
        b, s = a.net(what)
        if b is None:
            raise ValueError(f"{name}: {what} is in the schematic only, not on the board")
        return f"{name}:{a.nets[b]}"

    def trace(self, start: str, through: list[str] | None = None, limit: int = 60) -> dict:
        """Where a pin or net goes: across the connected boards, and through two-pin parts of the
        prefixes in `through`. Ends at supplies, and at parts that are not fitted."""
        if ":" not in start:
            raise ValueError("start from BOARD:PART.PIN, BOARD:NET or BOARD:BALL")
        system = System("open", {n: {} for n in self.open}, self.connections, [t.strip().upper() for t in through or []])
        joined = Joined(system, dict(self.open))
        t = joined.trace(self._start(start), past_supplies=False)
        rows = []
        for i, n in enumerate(t["nets"][:limit]):
            a = self.open[n["board"]]
            row: dict = {"step": i, "board": n["board"], "net": n["net"]}
            if n["from"]:
                v = n["from"]["via"]
                row["from_step"] = n["from"]["net"]
                row["via"] = (f"{v['from']['board']} {v['from']['ref']}.{v['from']['pad']} - {v['to']['board']} {v['to']['ref']}.{v['to']['pad']}"
                              if v["kind"] == "connector" else f"{v['board']} {v['ref']} ({v['value']})")
            row["ends_at"] = [{"pin": f"{p['ref']}.{p['pad']}", "value": p["value"],
                               **({"fitted": False} if not a.fitted(p["ref"]) else {})} for p in n["pins"]]
            if n["more"]:
                row["more_pins"] = n["more"]
            if n["power"]:
                row["supply"] = True
            rows.append(row)
        unknown = [b for b in t["boards"] if not self.open[b].fitting_known]
        return {"start": t["start"], "nets": rows, **({"total": len(t["nets"])} if len(t["nets"]) > limit else {}),
                **({"fitting_unknown_on": unknown} if unknown else {})}

    # ------------------------------------------------------------ two versions
    def compare(self, old: str, new: str, routing: bool = False, limit: int = 60) -> dict:
        a, b = self.get(old), self.get(new)
        da, db = a.data, b.data
        same_basis = a.fitting_known == b.fitting_known
        if not same_basis:  # one says which parts are fitted, the other cannot: no change of the design
            da, db = ({**d, "parts": {r: {k: v for k, v in p.items() if k != "dnp"} for r, p in d["parts"].items()}} for d in (da, db))
        ch = compare(da, db)
        shared = len({r for r in da["parts"] if r in db["parts"] and da["parts"][r].get("value") == db["parts"][r].get("value")})
        parts, nets = ch["parts"], ch["nets"]
        changed = [{"ref": r, "changes": [{"field": "not fitted" if k == "dnp" else k, "old": x, "new": y} for k, x, y in rows]}
                   for r, rows in sorted(parts["changed"].items(), key=lambda kv: _natural(kv[0]))]
        listed = lambda refs, at: _some([{"ref": r, "value": at.value(r)} for r in refs], limit)  # noqa: E731
        out = {"old": f"{a.name}: {da.get('title', '')} {da.get('version', '')}", "new": f"{b.name}: {db.get('title', '')} {db.get('version', '')}",
               "parts": {"added": listed(parts["added"], b), "removed": listed(parts["removed"], a), "changed": _some(changed, limit),
                         "moved": _some([{"ref": r, "how": how} for r, how in parts["moved"]], limit)},
               "nets": {"rewired": _some([{"net": n[0], "joined": n[1], "left": n[2], **({"was": n[3]} if len(n) > 3 else {})}
                                          for n in nets["rewired"]], limit),
                        "renamed": _some([{"old": x, "new": y} for x, y in nets["renamed"]], limit),
                        "added": _some(nets["added"], limit), "removed": _some(nets["removed"], limit)},
               "rerouted_nets": len(ch["routing"]), "changed_pours": len(ch["pours"])}
        if routing:
            out["routing"] = _some([{"net": n, "old_mm": x, "new_mm": y} for n, x, y in ch["routing"]], limit)
        if not same_basis:
            out["note"] = "only one of the two says which parts are fitted, so that is not compared"
        if shared < 0.3 * min(len(da["parts"]), len(db["parts"])):
            out["warning"] = "few parts are the same: are these two versions of one board?"
        return out

    # ------------------------------------------------------------ pictures
    def _marks(self, a: Atlas, mark: list[str] | dict[str, list[str]] | None) -> dict[str, list[str]]:
        groups = mark if isinstance(mark, dict) else {"": mark or []}
        out, seen = {}, Counter()
        for name, refs in groups.items():
            out[name] = list(dict.fromkeys(a.part(r) for r in refs))
            seen.update(out[name])
        twice = [r for r, n in seen.items() if n > 1]
        if twice:
            raise ValueError(f"in more than one group: {', '.join(twice)}")
        return out

    def draw_schematic(self, board: str, mark: list[str] | dict[str, list[str]] | None = None, net: str = "", sheet: str = "",
                       area: list[float] | None = None, whole: bool = False, width: int = 1600) -> tuple[dict, bytes]:
        from boardatlas import draw
        a = self.get(board)
        groups = self._marks(a, mark)
        refs = {r for g in groups.values() for r in g}
        nets = set(a.net(net)[1]) if net else set()
        if net and not nets:
            raise ValueError(f"{a.name}: {net} is on the board only, not in the schematic")
        if sheet:
            low = str(sheet).strip().lower()
            found = [i for i, s in enumerate(a.sheets) if low in (str(s["page"]).lower(), s["name"].lower(), (s.get("file") or "").lower(), a.sheet_name(i).lower())]
            if len(found) != 1:
                raise ValueError(f"{a.name}: {'several sheets are' if found else 'no sheet is'} called {sheet!r}; sheets: "
                                 + ", ".join(a.sheet_name(i) for i in range(len(a.sheets))))
            i = found[0]
        else:
            count = {i: (len({x[0] for x in s["symbols"]} & refs), sum(1 for x in (*s["wires"], *s["pins"]) if x[0] in nets))
                     for i, s in enumerate(a.sheets)}
            i = max(count, key=lambda k: count[k])
            if count[i] == (0, 0):
                raise ValueError("say what to draw: a sheet, or parts or a net that are in the schematic")
        s = a.sheets[i]
        page = (0.0, 0.0, s["w"], s["h"])
        boxes = [x[1:] for x in s["symbols"] if x[0] in refs]
        if not boxes and nets:
            boxes = [[min(w[1], w[3]), min(w[2], w[4]), max(w[1], w[3]), max(w[2], w[4])] for w in s["wires"] if w[0] in nets]
            boxes += [[x, y, x, y] for n, x, y in s["pins"] if n in nets]
        view = _area(area) if area else page if whole or not boxes else draw.around(boxes, 80, page)
        png = draw.schematic(a.data, a.svgs, i, view, groups, nets, width, a.net_name(*a.net(net)) if net else "")
        shown = {x[0] for x in s["symbols"] if x[0] in refs and draw.meets(x[1:], view)}
        others = {r: [a.sheet_name(j) for j in a.sheets_of(r)] for r in sorted(refs - shown, key=_natural)}
        also = [a.sheet_name(j) for j, o in enumerate(a.sheets) if j != i and any(x[0] in nets for x in (*o["wires"], *o["pins"]))]
        return {"board": a.name, "sheet": a.sheet_name(i), "area_mm": [round(v, 2) for v in view], "marked": sorted(shown, key=_natural),
                **({"marked_but_not_in_picture": others} if others else {}), **({"net_also_on_sheets": also} if also else {})}, png

    def draw_board(self, board: str, mark: list[str] | dict[str, list[str]] | None = None, net: str = "", side: str = "",
                   area: list[float] | None = None, whole: bool = False, look: str = "cad", width: int = 1600) -> tuple[dict, bytes]:
        from boardatlas import draw
        a = self.get(board)
        if look not in ("cad", "photo"):
            raise ValueError("look is \"cad\" (copper and silkscreen) or \"photo\" (ray-traced)")
        sides = {"": "", "f": "F", "front": "F", "top": "F", "b": "B", "back": "B", "bottom": "B"}
        if side.strip().lower() not in sides:
            raise ValueError("side is \"front\" or \"back\"")
        groups = self._marks(a, mark)
        refs = {r for g in groups.values() for r in g}
        b = a.net(net)[0] if net else None
        if net and b is None:
            raise ValueError(f"{a.name}: {net} is in the schematic only, not on the board")
        on = [a.fps[r] for r in refs if r in a.fps]
        at = sides[side.strip().lower()] or Counter(f["side"] for f in sorted(on, key=lambda f: f["side"] != "F")).most_common(1)[0][0] \
            if on or side.strip() else "F"
        page = tuple(a.data["board"]["bbox"])
        boxes = [f["box"] for f in on if f["side"] == at]
        if not boxes and b is not None:
            boxes = [f["box"] for f in a.data["board"]["footprints"] if f["side"] == at and any(p[0] == b for p in f["pads"])]
        # parts may stand over the board's edge: the picture may too
        edge = draw.union([page, *boxes]) if boxes else page
        view = _area(area) if area else page if whole or not boxes else draw.around(boxes, 12, edge)
        png = draw.board(a.data, a.svgs, a.images, at, view, groups, {b} if b is not None else set(), width, look == "photo",
                         a.nets[b] if b is not None else "")
        shown = {f["ref"] for f in on if f["side"] == at and draw.meets(f["box"], view)}
        others = {r: (SIDES[a.fps[r]["side"]] + (", outside the area" if a.fps[r]["side"] == at else "")) if r in a.fps else "not on the board"
                  for r in sorted(refs - shown, key=_natural)}
        return {"board": a.name, "side": SIDES[at] + (" (seen from the back, mirrored)" if at == "B" else ""),
                "area_mm": [round(v, 2) for v in view], "marked": sorted(shown, key=_natural),
                **({"marked_but_not_in_picture": others} if others else {})}, png


def _area(area: list[float]) -> tuple[float, float, float, float]:
    if len(area) != 4 or area[0] >= area[2] or area[1] >= area[3]:
        raise ValueError("area is [x1, y1, x2, y2] in mm, with x1 < x2 and y1 < y2")
    return tuple(area)  # type: ignore[return-value]
