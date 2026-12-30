"""Questions about atlases, and the MCP server that answers them (made-up boards, no KiCad needed)."""
from __future__ import annotations

import asyncio
import base64
import gzip
import io
import json
import sys

import pytest
from PIL import Image

from boardatlas import atlases as at
from boardatlas.altium import fit, read_variants
from boardatlas.atlases import Atlases
from boardatlas.system import Board, Joined, parse_system

PROJECT = r"""[Design]
Version=1.0

[ProjectVariant1]
Description=Default
VariationCount=4
Variation1=Designator=R2|UniqueId=\AB\CD|Kind=1|AlternatePart= 
Variation2=Designator=R3|UniqueId=\AB\CE|Kind=0|AlternatePart= 
ParamVariation1=ParameterName=Value|VariantValue=DNI
ParamDesignator1=R3
Variation3=Designator=R77|UniqueId=\AB\CF|Kind=1|AlternatePart= 
Variation4=Designator=U1|UniqueId=\AB\D0|Kind=2|AlternatePart=OTHER-1

[GeneratedDocument1]
Description=not a variant
"""


def packed(text: str) -> str:
    return base64.b64encode(gzip.compress(text.encode())).decode()


def svg(w: float, h: float, body: str = "") -> str:
    return packed(f'<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="{w}mm" height="{h}mm" viewBox="0 0 {w} {h}">{body}</svg>')


def page(parts: dict[str, dict], title: str = "Demo", version: str = "v1") -> str:
    """parts: {ref: {"pads": {pad: net}, "side": "F", field: value}}: a board 100 x 50 mm, parts
    10 mm apart, and a schematic sheet with the same nets, where board net N is called N too."""
    nets: list[str] = []
    fps, symbols, pins = [], [], []
    for i, (ref, p) in enumerate(parts.items()):
        x, side, pads = 5.0 + 10 * i, p.get("side", "F"), []
        for j, (pad, net) in enumerate(p["pads"].items()):
            if net and net not in nets:
                nets.append(net)
            n = nets.index(net) if net else -1
            pads.append([n, pad, "rect", x + j, 10.0, 0.8, 0.8, 0, side])
            pins.append([n, x + j, 20.0])
        fps.append({"ref": ref, "side": side, "x": x, "y": 10.0, "rot": 0.0, "box": [x - 1, 8, x + 4, 12], "pads": pads})
        symbols.append([ref, x - 1, 18, x + 4, 22])
    ident = list(range(len(nets)))
    picture = io.BytesIO()
    img = Image.new("RGBA", (220, 120))
    img.paste("#0000ff", (10, 10, 210, 110))  # the board, with room around it: 2 pixels per mm
    img.paste("#00ff00", (10, 10, 30, 110))  # its left 10 mm in the picture
    img.save(picture, "PNG")
    data = {"title": title, "version": version, "generated": "2026-01-01",
            "parts": {r: {"value": f"{r}-value", "footprint": "FP", **{k: v for k, v in p.items() if k not in ("pads", "side")}, "side": p.get("side", "F")}
                      for r, p in parts.items()},
            "schematic": {"nets": nets, "sheets": [
                {"name": "Top", "file": "demo_top", "path": "/", "page": "1", "parent": -1, "w": 100, "h": 50, "svg": 0, "symbols": symbols, "pins": pins,
                 "wires": [[0, 5, 20, 25, 20]], "sheetsyms": [], "labels": []},
                {"name": "Notes", "path": "/notes", "page": "2", "parent": 0, "w": 100, "h": 50, "svg": 0, "symbols": [], "pins": [], "wires": [], "sheetsyms": [], "labels": []}]},
            "board": {"nets": nets, "bbox": [0, 0, 100, 50], "footprints": fps, "tracks": [[0, "F", 5, 10, 15, 10, 0.5]], "vias": [[0, 15, 10, 0.6]],
                      "zones": [], "copper": {"0": {"len": {"F.Cu": 10.0}, "vias": 1}},
                      "sides": {s: {"layers": [["cu", 1], ["edge", 0]], "w": 100, "h": 50} for s in "FB"}, "renders": {"F": 0, "B": 0}},
            "netMap": {"schToBoard": ident, "boardToSch": {str(i): [i] for i in ident}}}
    red = '<rect x="0" y="0" width="20" height="50" fill="#ff0000"/>'  # the left 20 mm
    b64 = base64.b64encode(gzip.compress(json.dumps(data).encode())).decode()
    return (f'<!DOCTYPE html><script>window.KV_DATA="{b64}";window.KV_SVGS={json.dumps([svg(100, 50), svg(100, 50, red)])};'
            f'window.KV_IMGS={json.dumps([base64.b64encode(picture.getvalue()).decode()])};</script>')


MAIN = {
    "U1": {"pads": {"AL13": "CLK", "B1": "DATA", "B2": "RST", "C1": "GND"}, "MANUFACTURER 1": "Acme", "MANUFACTURER PART NUMBER 1": "FPGA-9"},
    "R1": {"pads": {"1": "CLK", "2": "CLK_OUT"}},
    "R2": {"pads": {"1": "DATA", "2": "DATA_OUT"}},  # left out in the Altium project above
    "R3": {"pads": {"1": "RST", "2": "GND"}},
    "J1": {"pads": {"1": "CLK_OUT", "2": "DATA_OUT", "3": "RST", "4": "GND"}},
    "J9": {"pads": {"1": "GND", "2": "OTHER"}, "side": "B"},
}
SENSOR = {
    "J2": {"pads": {"4": "CLK_OUT", "3": "DATA_OUT", "2": "RST", "1": "GND"}},  # turned around
    "U7": {"pads": {"A1": "CLK_OUT", "A2": "DATA_OUT", "A3": "RST", "A4": "GND"}},
}


@pytest.fixture
def boards(tmp_path) -> Atlases:
    (tmp_path / "main.html").write_text(page(MAIN), encoding="utf-8")
    (tmp_path / "sensor.html").write_text(page(SENSOR, "Sensor"), encoding="utf-8")
    (tmp_path / "main.PrjPcb").write_text(PROJECT, encoding="utf-8")
    a = Atlases()
    a.load("MAIN", str(tmp_path / "main.html"), str(tmp_path / "main.PrjPcb"))
    a.load("SENSOR", str(tmp_path / "sensor.html"))
    return a


# ------------------------------------------------------------------ parts that are not fitted
def test_altium_variants():
    v, = read_variants(PROJECT)
    assert (v.name, v.not_fitted, v.doubtful) == ("Default", ["R2", "R77"], ["R3"])
    assert v.notes == {"R3": "Value=DNI", "U1": "another part: OTHER-1"}
    data = {"parts": {r: {} for r in ("R1", "R2", "R3")}}
    f = fit(data, [v])
    assert data["parts"] == {"R1": {}, "R2": {"dnp": "yes"}, "R3": {}}
    assert f["not_fitted"] == 1 and f["unknown"] == ["R77"]  # a variant may name parts the design no longer has
    with pytest.raises(ValueError, match="several variants, name one: Default, Default"):
        fit(data, [v, v])
    with pytest.raises(ValueError, match="no variant 'Lab'"):
        fit(data, [v], "Lab")


def test_fitted_or_not_known(boards):
    assert [boards.part("MAIN", r)["fitted"] for r in ("R1", "R2", "R3")] == [True, False, None]
    assert boards.part("MAIN", "R3")["variant_says"] == "Value=DNI"
    assert boards.part("SENSOR", "U7")["fitted"] is None  # nothing says so: not taken for fitted


def test_a_trace_does_not_go_through_a_part_that_is_not_there():
    from boardatlas.compare import page_data
    data = page_data(page(MAIN))
    system = parse_system({"boards": {"MAIN": {"atlas": "m.html"}}})
    assert len(Joined(system, {"MAIN": Board("MAIN", data)}).trace("MAIN:DATA")["nets"]) == 2
    data["parts"]["R2"]["dnp"] = "yes"
    assert len(Joined(system, {"MAIN": Board("MAIN", data)}).trace("MAIN:DATA")["nets"]) == 1


# ------------------------------------------------------------------ questions
def test_part_and_net(boards):
    p = boards.part("MAIN", "u1")
    assert (p["ref"], p["side"], p["mpn"]) == ("U1", "front", [{"mpn": "FPGA-9", "manufacturer": "Acme"}])
    assert p["position_mm"] == {"x": 5.0, "y": 10.0, "angle": 0.0} and p["sheets"] == ["1 demo_top"]
    assert {"pin": "AL13", "net": "CLK"} in p["pins"]["items"]
    assert boards.part("MAIN", "U1", "al13")["pins"]["items"] == [{"pin": "AL13", "net": "CLK"}]
    assert boards.part("MAIN", "U1", limit=2)["pins"] == {"items": p["pins"]["items"][:2], "total": 4}
    n = boards.net("MAIN", "gnd")
    assert n["net"] == "GND" and [x["ref"] for x in n["parts"]["items"]] == ["J1", "J9", "R3", "U1"]
    assert boards.net("MAIN", "CLK")["routed_mm"] == {"F.Cu": 10.0}
    with pytest.raises(ValueError, match="no part 'R9'"):
        boards.part("MAIN", "R9")
    with pytest.raises(ValueError, match="close: DATA, DATA_OUT"):
        boards.net("MAIN", "DAT")


def test_search(boards):
    found = boards.search("CLK*")
    assert [(n["board"], n["net"]) for n in found["nets"]["items"]] == [("MAIN", "CLK"), ("MAIN", "CLK_OUT"), ("SENSOR", "CLK_OUT")]
    assert boards.search("fpga-9", kind="part")["parts"]["items"][0] == {
        "board": "MAIN", "ref": "U1", "value": "U1-value", "fitted": True, "found_in": "MANUFACTURER PART NUMBER 1: FPGA-9"}
    assert boards.search("R1", "MAIN", "part")["parts"]["items"][0]["ref"] == "R1"


def test_schematic_only_part_and_names(tmp_path):
    from boardatlas.compare import page_data, with_data
    text = page(MAIN)
    data = page_data(text)
    data["board"]["footprints"] = [f for f in data["board"]["footprints"] if f["ref"] != "J9"]
    data["schematic"]["nets"] = [f"/fpga/{n}" if n == "CLK" else "SPARE" if n == "OTHER" else n for n in data["schematic"]["nets"]]
    (tmp_path / "m.html").write_text(with_data(text, data), encoding="utf-8")
    a = Atlases()
    a.load("M", str(tmp_path / "m.html"))
    j9 = a.part("M", "J9")
    assert j9["on_board"] is False and j9["fitted"] is False and "side" not in j9
    assert [n["net"] for n in a.search("CLK", kind="net")["nets"]["items"]] == ["CLK", "CLK_OUT"]  # each net once
    assert a.search("SPARE")["nets"]["items"] == [{"board": "M", "net": "OTHER", "pins": 0, "found_as": "SPARE"}]
    assert a.net("M", "/fpga/CLK")["net"] == "CLK"


def test_trace_across_boards(boards):
    c = boards.connect("MAIN.J1", "SENSOR.J2")
    assert c["pins"] == "reverse"  # told by the names
    t = boards.trace("MAIN:AL13")
    assert t["start"]["pin"] == "U1.AL13" and [n["net"] for n in t["nets"]] == ["CLK"]  # stops at R1
    t = boards.trace("MAIN:AL13", ["r"])
    assert [(n["board"], n["net"]) for n in t["nets"]] == [("MAIN", "CLK"), ("MAIN", "CLK_OUT"), ("SENSOR", "CLK_OUT")]
    assert t["nets"][2]["via"] == "MAIN J1.1 - SENSOR J2.4" and t["nets"][2]["ends_at"] == [{"pin": "U7.A1", "value": "U7-value"}]
    assert t["fitting_unknown_on"] == ["SENSOR"]
    t = boards.trace("MAIN:DATA", ["R"])  # R2 is not fitted
    assert [n["net"] for n in t["nets"]] == ["DATA"] and {"pin": "R2.1", "value": "R2-value", "fitted": False} in t["nets"][0]["ends_at"]
    t = boards.trace("MAIN:RST", ["R"])  # ends at the ground behind R3, does not go on to all on it
    assert [n["net"] for n in t["nets"]] == ["RST", "RST", "GND"] and t["nets"][2]["supply"]
    with pytest.raises(ValueError, match="U1 has no pin"):
        boards.trace("MAIN:U1.Z9")


def test_connecting_needs_names_or_a_mapping(boards, tmp_path):
    (tmp_path / "x.html").write_text(page({"J1": {"pads": {"1": "A", "2": "B", "3": "C", "4": "D"}}}), encoding="utf-8")
    boards.load("X", str(tmp_path / "x.html"))
    with pytest.raises(ValueError, match="do not tell how the pins"):
        boards.connect("MAIN.J1", "X.J1")
    assert boards.connect("MAIN.J1", "X.J1", "direct")["names_differ"]["items"]
    assert boards.connect("MAIN.J1", "SENSOR.J2")["replaces"] == ["MAIN.J1 ↔ X.J1"]  # a connector mates once
    assert len(boards.overview()["connections"]) == 1
    boards.connect("MAIN.J1", "X.J1", {"1": "2"})
    assert boards.load("X", str(tmp_path / "main.html"))["connections_dropped"]  # another board under the name


def test_compare(boards, tmp_path):
    new = {**MAIN, "R1": {**MAIN["R1"], "value": "22R"}, "R8": {"pads": {"1": "CLK", "2": "GND"}}}
    del new["J9"]
    (tmp_path / "new.html").write_text(page(new, version="v2"), encoding="utf-8")
    boards.load("NEW", str(tmp_path / "new.html"))
    c = boards.compare("MAIN", "NEW")
    assert c["parts"]["added"]["items"] == [{"ref": "R8", "value": "R8-value"}] and c["parts"]["removed"]["items"][0]["ref"] == "J9"
    assert c["parts"]["changed"]["items"] == [{"ref": "R1", "changes": [{"field": "value", "old": "R1-value", "new": "22R"}]}]
    assert "not compared" in c["note"]  # R2: only MAIN's Altium project was given
    assert "warning" in boards.compare("MAIN", "SENSOR") and "warning" not in c


# ------------------------------------------------------------------ pictures
def image(png: bytes) -> Image.Image:
    return Image.open(io.BytesIO(png)).convert("RGB")


def test_board_pictures(boards):
    said, png = boards.draw_board("MAIN", whole=True, width=1000)
    img = image(png)
    assert img.size == (1000, 500) and img.getpixel((100, 400)) == (255, 0, 0) and img.getpixel((900, 400)) != (255, 0, 0)
    said, png = boards.draw_board("MAIN", whole=True, width=1000, side="back")
    assert image(png).getpixel((900, 400)) == (255, 0, 0) and "mirrored" in said["side"]  # as seen from the back
    assert image(boards.draw_board("MAIN", whole=True, width=1000, look="photo")[1]).getpixel((50, 400)) == (0, 255, 0)
    assert image(boards.draw_board("MAIN", whole=True, width=1000, look="photo", side="back")[1]).getpixel((50, 400)) == (0, 255, 0)

    said, png = boards.draw_board("MAIN", {"left out": ["R2"], "in": ["R1", "J9"]}, net="CLK", width=1000)
    assert said["side"] == "front" and said["marked"] == ["R1", "R2"] and said["marked_but_not_in_picture"] == {"J9": "back"}
    colours = {c for _, c in image(png).getcolors(1 << 20)}
    assert {(0xc0, 0x39, 0x2b), (0x1f, 0x6f, 0xb2)} <= colours  # both groups
    assert boards.draw_board("MAIN", ["J9"])[0]["side"].startswith("back")
    with pytest.raises(ValueError, match="more than one group"):
        boards.draw_board("MAIN", {"a": ["R1"], "b": ["R1"]})
    with pytest.raises(ValueError, match="x1 < x2"):
        boards.draw_board("MAIN", area=[10, 0, 5, 5])


def test_schematic_pictures(boards):
    said, png = boards.draw_schematic("MAIN", ["U1"], net="CLK", width=800)
    assert said["sheet"] == "1 demo_top" and said["marked"] == ["U1"] and image(png).size[0] == 800
    said, _ = boards.draw_schematic("MAIN", ["U1"], sheet="2")
    assert said["marked_but_not_in_picture"] == {"U1": ["1 demo_top"]}
    with pytest.raises(ValueError, match="sheets: 1 demo_top, 2 Notes"):
        boards.draw_schematic("MAIN", sheet="7")


# ------------------------------------------------------------------ releases (GitHub made up)
def test_release(monkeypatch, tmp_path):
    asked, asset = [], {"id": 5, "name": "main_viewer.html"}

    def gh(*args):
        asked.append(args[-1])
        if "/releases/tags/" in args[-1] or args[-1].endswith("/latest"):
            return json.dumps({"tag_name": "v1", "assets": [asset, {"id": 6, "name": "bom.csv"}]}).encode()
        if "/releases/assets/" in args[-1]:
            return page(MAIN).encode()
        if "/git/trees/" in args[-1]:
            return json.dumps({"tree": [{"path": "Altium Files/main.PrjPCB"}, {"path": "Altium Files/main.PrjPCBVariants"}]}).encode()
        assert args[-1] == "repos/o/main/contents/Altium%20Files/main.PrjPCB?ref=v1"
        return PROJECT.encode()
    monkeypatch.setattr(at, "_gh", gh)
    monkeypatch.setattr(at, "CACHE", tmp_path / "cache")
    a = Atlases()
    f = a.load("M", "o/main@latest")
    assert f["source"] == "o/main@v1" and f["fitting"]["not_fitted"] == 1 and f["fitting"]["source"] == "main.PrjPCB"
    a.load("M", "o/main@v1")
    assert sum("/assets/" in x for x in asked) == 1  # kept
    asset["id"] = 7  # the file was replaced under the same tag
    a.load("M", "o/main@v1")
    assert sum("/assets/" in x for x in asked) == 2
    with pytest.raises(ValueError, match="no such file"):
        a.load("M", "not a release")


# ------------------------------------------------------------------ the server itself
def test_server_on_stdio(tmp_path):
    from mcp.client import Client
    from mcp.client.stdio import StdioServerParameters, stdio_client
    (tmp_path / "main.html").write_text(page(MAIN), encoding="utf-8")
    (tmp_path / "sensor.html").write_text(page(SENSOR), encoding="utf-8")
    (tmp_path / "system.json").write_text(json.dumps({
        "boards": {"MAIN": {"atlas": "main.html"}, "SENSOR": {"atlas": "sensor.html"}},
        "connections": [{"a": "MAIN.J1", "b": "SENSOR.J2", "pins": "reverse"}]}), encoding="utf-8")

    async def talk():
        async with Client(stdio_client(StdioServerParameters(
                command=sys.executable, args=["-m", "boardatlas.mcp_server", str(tmp_path / "system.json")]))) as c:
            tools = (await c.list_tools()).tools
            assert {"load_board", "trace", "render_board"} <= {t.name for t in tools}
            assert all(t.annotations.read_only_hint and t.description for t in tools)
            r = await c.call_tool("trace", {"start": "MAIN:CLK_OUT"})
            assert json.loads(r.content[0].text)["nets"][1]["ends_at"][0]["pin"] == "U7.A1"
            r = await c.call_tool("render_board", {"board": "MAIN", "mark": ["R1"], "width": 400})
            assert base64.b64decode(r.content[1].data).startswith(b"\x89PNG") and not r.is_error
            r = await c.call_tool("get_part", {"board": "MAIN", "ref": "X1"})
            assert r.is_error and "MAIN has no part 'X1'" in r.content[0].text  # the reason reaches the client
    asyncio.run(talk())
