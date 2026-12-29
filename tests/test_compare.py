"""Comparing two versions of a design: routing, copper pours, drawings (no KiCad needed)."""
from __future__ import annotations

import base64
import copy
import gzip

from boardatlas.compare import compare, drawing_changes, is_empty, markdown


def design(tracks: list, zones: list, vias: list | None = None) -> dict:
    return {"title": "Demo", "version": "v1", "parts": {"R1": {"value": "10k"}, "R2": {"value": "1k"}},
            "board": {"nets": ["GND", "SIG"], "footprints": [
                {"ref": "R1", "side": "F", "x": 0, "y": 0, "rot": 0, "box": [0, 0, 1, 1],
                 "pads": [[0, "1", "rect", 0, 0, 1, 1, 0, "F"], [1, "2", "rect", 2, 0, 1, 1, 0, "F"]]},
                {"ref": "R2", "side": "F", "x": 9, "y": 0, "rot": 0, "box": [9, 0, 10, 1],
                 "pads": [[1, "1", "rect", 9, 0, 1, 1, 0, "F"], [0, "2", "rect", 11, 0, 1, 1, 0, "F"]]}],
                "tracks": tracks, "vias": vias or [], "zones": zones}}


SIG = [[1, "F", 2, 0, 9, 0, 0.2]]
POUR = [[0, "B", [0, 0, 20, 0, 20, 10, 0, 10]]]


def test_same_routing_split_differently_is_no_change():
    a = design(SIG, POUR)
    b = design([[1, "F", 2, 0, 5, 0, 0.2], [1, "F", 5, 0, 9, 0, 0.2]], [[0, "B", [20, 10, 0, 10, 0, 0, 20, 0]]])
    ch = compare(a, b)  # the same track in two pieces, the same pour from another corner
    assert ch["routing"] == [] and ch["pours"] == [] and is_empty(ch)


def test_routing_laid_differently_with_the_same_length():
    a = design(SIG, POUR)
    b = design([[1, "F", 2, 1, 9, 1, 0.2]], POUR)  # moved 1 mm, as long as before
    assert compare(a, b)["routing"] == [["SIG", 7.0, 7.0]]
    assert "laid differently" in markdown(compare(a, b))


def test_copper_pours():
    a = design(SIG, POUR)
    b = design(SIG, [[0, "B", [0, 0, 18, 0, 18, 10, 0, 10]], [1, "F", [3, 3, 6, 3, 6, 6, 3, 6]]])
    # where: the ends of the edge that moved; a new pour as a whole
    assert compare(a, b)["pours"] == [["GND", "B", 200.0, 180.0, [[18, 0, 20, 0], [18, 10, 20, 10]]],
                                      ["SIG", "F", 0, 9.0, [[3, 3, 6, 6]]]]


def drawing(*elements: str) -> str:
    svg = '<svg viewBox="0 0 10 10"><title>exported 2026-01-01</title>' + "".join(elements) + "</svg>"
    return base64.b64encode(gzip.compress(svg.encode())).decode()


def test_drawings_changed():
    def sides(first: int) -> dict:
        return {s: {"layers": [[k, first + i + (0 if s == "F" else 3)] for i, k in enumerate(("cu", "silk", "edge"))]}
                for s in ("F", "B")}
    old, new = design(SIG, POUR), design(SIG, POUR)
    old["schematic"] = {"sheets": [{"path": "/", "svg": 0}]}
    new["schematic"] = copy.deepcopy(old["schematic"])
    old["board"]["sides"], new["board"]["sides"] = sides(1), sides(1)
    hole = '<circle cx="1.0" cy="1.0" r="{}" />'
    invisible = '<text x="{}" y="1" opacity="0">R1</text>'
    old_svgs = [drawing('<path d="M0 0 L1 1" />')] + [drawing(hole.format(0.175), invisible.format(1)) for _ in range(6)]
    new_svgs = [drawing('<path d="M0 0 L1 1" />', '<path d="M2 2 L3 3" />')] + [
        drawing(hole.format(0.1875), invisible.format(5)) for _ in range(6)]
    new_svgs[2] = drawing(hole.format(0.1875), '<text x="3" y="3">J9</text>')  # front silkscreen: a new text too
    changes = drawing_changes(old, old_svgs, new, new_svgs)
    assert changes == [[["sheet", "/"], 0, 1, "", [[2, 2, 3, 3]]],  # where: the new line
                       [["board", "*", "*"], 1, 1, "1 circles (holes) Ø0.35 → Ø0.375 mm", [[0.81, 0.81, 1.19, 1.19]]],  # on every layer: once
                       [["board", "F", "silk"], 0, 1, "", [[3, 3, 3, 3]]]]  # invisible texts placed anew are no change


def test_inner_layers_and_vias():
    a, b = design(SIG, POUR), design(SIG, POUR)
    a["board"]["copper"] = {"1": {"len": {"F.Cu": 7.0, "In2.Cu": 4.0}, "vias": 2}}
    b["board"]["copper"] = {"1": {"len": {"F.Cu": 7.0, "In3.Cu": 4.0}, "vias": 2}}  # moved to another inner layer
    assert compare(a, b)["routing"] == [["SIG", 11.0, 11.0]]
    b["board"]["copper"] = {"1": {"len": {"F.Cu": 7.0, "In2.Cu": 4.0}, "vias": 4}}  # two more vias
    assert compare(a, b)["routing"] == [["SIG", 11.0, 11.0]]
    b["board"]["copper"] = {"1": {"len": {"F.Cu": 7.0, "In2.Cu": 4.01}, "vias": 2}}  # rounding: no change
    assert compare(a, b)["routing"] == []


def test_where_a_drawing_changed():
    """The spots of a change: only where a shape's points moved (not the whole shape), close ones
    joined; arcs and relative paths read right."""
    from boardatlas.compare import _changed_at, _element_points, _path_points
    assert _path_points("M 1,2 3,4 L 5,0 A 1 1 0 0 1 9,9 Z") == [(1, 2), (3, 4), (5, 0), (9, 9)]
    assert _path_points("m 1 1 l 2 2 h 3 v -10") == [(1, 1), (3, 3), (6, 3), (6, -7)]
    outline = '<path d="M 0,0 50,0 50,{} 0,30 Z" />'
    spots = _changed_at([_element_points(outline.format(30))], [_element_points(outline.format(31))], 1.0)
    assert spots == [[50, 30, 50, 31]]  # one corner moved: there, not the whole 50 x 30 outline
    far = _changed_at([[(0, 0)], [(100, 100)]], [[(0.5, 0)], [(100, 101)]], 1.0)
    assert far == [[0, 0, 0.5, 0], [100, 100, 100, 101]] or far == [[100, 100, 100, 101], [0, 0, 0.5, 0]]
    assert len(_changed_at([[(i * 10.0, 0)] for i in range(500)], [], 1.0, most=20)) <= 20  # few enough to step through


def netlist(nets: dict[str, list[str]]) -> dict:
    """A design of one part per letter, its pins on these nets."""
    names = list(nets)
    pins = {}
    for i, name in enumerate(names):
        for pin in nets[name]:
            pins.setdefault(pin[0], []).append([i, pin[1:], "rect", 0, 0, 1, 1, 0, "F"])
    return {"title": "Demo", "version": "v1", "parts": {ref: {"value": ""} for ref in pins},
            "board": {"nets": names, "tracks": [], "vias": [], "zones": [], "footprints": [
                {"ref": ref, "side": "F", "x": 0, "y": 0, "rot": 0, "box": [0, 0, 1, 1], "pads": pads} for ref, pads in pins.items()]}}


def test_nets_paired_alike_whatever_the_order():
    # CLK's pads were on three nets, one each: it was the one of its name, not a part of GND
    old = {"GND": ["A1", "A2", "A3", "B1", "B2"], "CLK": ["C1", "C2"], "NetC3_1": ["C3"]}
    new = {"GND": ["A1", "A2", "A3", "B1"], "CLK": ["B2", "C1", "C3"], "NetC2_1": ["C2"]}
    want = {"rewired": [["CLK", ["B.2", "C.3"], ["C.2"]], ["GND", [], ["B.2"]], ["NetC2_1", [], ["C.1"], "CLK"]],
            "renamed": [], "added": [], "removed": ["NetC3_1"]}
    turned = {k: new[k][::-1] for k in reversed(new)}
    assert compare(netlist(old), netlist(new))["nets"] == compare(netlist(old), netlist(turned))["nets"] == want


def test_a_net_without_its_name_was_the_most_alike():
    # one pad from each: the small net, not GND with its many other pads
    old = {"GND": ["A1", "A2", "A3", "A4", "B1"], "NetB2_1": ["B2"], "SIG": ["C1", "C2"]}
    new = {"GND": ["A1", "A2", "A3", "A4"], "NetB1_1": ["B1", "B2"], "SIG": ["C1", "C2"]}
    assert compare(netlist(old), netlist(new))["nets"]["rewired"] == [
        ["GND", [], ["B.1"]], ["NetB1_1", ["B.1"], [], "NetB2_1"]]


def test_a_split_net_goes_on_under_its_name():
    old = {"SIG": ["A1", "B1"], "GND": ["A2", "B2"]}
    new = {"ASIG": ["A1"], "SIG": ["B1"], "GND": ["A2", "B2"]}
    a, b = netlist(old), netlist(new)
    a["board"]["tracks"] = [[0, "F", 0, 0, 9, 0, 0.2]]
    b["board"]["tracks"] = [[0, "F", 0, 0, 2, 0, 0.2], [1, "F", 4, 0, 9, 0, 0.2]]
    ch = compare(a, b)
    assert ch["routing"] == [["SIG", 9.0, 5.0]] and ch["nets"]["removed"] == []


def test_time_and_day_of_the_export_are_no_change():
    def text(s: str, at: int) -> str:
        return f'<g class="stroked-text"><desc>{s}</desc>\n<path d="M{at} 1 L{at} 2" />\n</g>'
    def page(made: str, time: str, name: str) -> dict:
        d = design(SIG, POUR)
        d["generated"], d["schematic"] = made + " 10:00", {"sheets": [{"path": "/", "page": "1", "svg": 0}]}
        return d, [drawing(text(made, 3 + len(time) % 7), text(time, int(time[-1])), text(name, len(name)))]
    a, b = page("2026-01-01", "09:59:01", "Amp"), page("2026-02-02", "11:12:13", "Amp")
    assert drawing_changes(*a, *b) == []
    c = page("2026-02-02", "11:12:13", "Filter")
    assert [d[0] for d in drawing_changes(*a, *c)] == [["sheet", "/"]]


def test_a_part_of_several_units_is_read_from_the_first(tmp_path):
    """The units of a part converted from Altium can differ, and the file has them in any order."""
    from boardatlas.viewer import load_schematic
    lib = '(lib_symbols (symbol "L:AMP" (symbol "AMP_1_1") (symbol "AMP_2_1")))'
    unit = '(symbol (lib_id "L:AMP") (at 0 0 0) (unit {}) (property "Reference" "U1") (property "Value" "AMP") (property "Footprint" "{}"))'
    units = [unit.format(1, "SO-8"), unit.format(2, "Lib:SO-8")]
    for i, order in enumerate((units, units[::-1])):
        sch = tmp_path / f"{i}.kicad_sch"
        sch.write_text(f'(kicad_sch (uuid "r") {lib} {" ".join(order)})', encoding="utf-8")
        assert load_schematic(sch)[1]["U1"]["footprint"] == "SO-8"
