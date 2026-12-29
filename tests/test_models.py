"""KiCad's standard 3D models, fetched when they are not installed: from where, how often, and what
is remembered between builds. A local web server plays KiCad's two libraries (no network)."""
import base64
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from boardatlas import viewer
from boardatlas.compare import compare, is_empty

BOARD = """(kicad_pcb
\t(footprint "R:R_0603"
\t\t(model "${KICAD9_3DMODEL_DIR}/Resistor_SMD.3dshapes/R_0603_1608Metric.wrl")
\t)
\t(footprint "U:New"
\t\t(model "${KICAD9_3DMODEL_DIR}/Package_SO.3dshapes/Brand_New_Package.step")
\t)
\t(footprint "U:Gone"
\t\t(model ":KICAD6_3DMODEL_DIR:Package_SO.3dshapes/Never_Was.step")
\t)
\t(footprint "U:Own"
\t\t(model "${KIPRJMOD}/models/own.step")
\t)
)
"""


class Library(BaseHTTPRequestHandler):
    """/old/...: the old mirror (has only the resistor); /gitlab.com/...: the library itself, which
    has the new package and, when told to, answers too many requests."""
    asked: list = []
    busy = False

    def do_GET(self):
        Library.asked.append(self.path)
        if self.path.startswith("/old/") and "R_0603_1608Metric.step" in self.path:
            return self.reply(200, b"ISO-10303-21; resistor")
        if self.path.startswith("/gitlab.com/"):
            if Library.busy:
                self.send_response(429)
                self.send_header("Retry-After", "600")
                self.end_headers()
                return
            if "Brand_New_Package.step" in self.path:
                return self.reply(200, b"ISO-10303-21; new package")
        self.reply(404, b"")

    def reply(self, code: int, body: bytes):
        self.send_response(code)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


@pytest.fixture
def library(monkeypatch, tmp_path):
    server = ThreadingHTTPServer(("127.0.0.1", 0), Library)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    monkeypatch.setattr(viewer, "MODEL_SOURCES", (base + "/old/{path}", base + "/gitlab.com/{major}.0/{path}"))
    monkeypatch.setattr(viewer, "model_dirs", lambda: [])  # as if KiCad's library were not installed
    monkeypatch.setenv("BOARDATLAS_MODEL_CACHE", str(tmp_path / "cache"))
    monkeypatch.delenv("BOARDATLAS_MODEL_DOWNLOAD", raising=False)
    for name in ("KICAD9_3DMODEL_DIR", "KICAD6_3DMODEL_DIR"):
        monkeypatch.delenv(name, raising=False)
    Library.asked, Library.busy = [], False
    pcb = tmp_path / "b.kicad_pcb"
    pcb.write_text(BOARD, encoding="utf-8")
    yield pcb, tmp_path / "cache"
    server.shutdown()


def test_fetched_once_from_where_they_are(library):
    pcb, cache = library
    assert viewer.fetch_models(pcb, "9.0.2") == 2
    assert (cache / "Resistor_SMD.3dshapes/R_0603_1608Metric.step").read_bytes().endswith(b"resistor")
    assert (cache / "Package_SO.3dshapes/Brand_New_Package.step").is_file()
    assert os.environ["KICAD9_3DMODEL_DIR"] == str(cache) == os.environ["KICAD6_3DMODEL_DIR"]
    # the old mirror first; the library on gitlab.com only for what the mirror lacks, for this KiCad
    assert not any("R_0603" in a for a in Library.asked if a.startswith("/gitlab.com/"))
    assert "/gitlab.com/9.0/Package_SO.3dshapes/Brand_New_Package.step" in Library.asked
    assert not any("own.step" in a for a in Library.asked)  # the project's own models are not looked for
    # not in the library: remembered, and nothing is asked again
    assert "Package_SO.3dshapes/Never_Was.step" in (cache / "not-in-the-library.txt").read_text()
    Library.asked = []
    assert viewer.fetch_models(pcb, "9.0.2") == 2
    assert Library.asked == []


def test_too_many_requests_waits_for_a_later_build(library):
    pcb, cache = library
    Library.busy = True
    assert viewer.fetch_models(pcb, "9.0") == 1  # the resistor, from the mirror
    gitlab = [a for a in Library.asked if a.startswith("/gitlab.com/")]
    assert len(gitlab) == 1  # one "too many", then gitlab.com is left alone
    assert not (cache / "not-in-the-library.txt").exists()  # not known to be missing
    Library.asked = []
    viewer.fetch_models(pcb, "9.0")
    assert not any(a.startswith("/gitlab.com/") for a in Library.asked)  # still waiting, as it asked
    (cache / "gitlab-asks-again-after.txt").write_text("0")
    Library.busy = False
    assert viewer.fetch_models(pcb, "9.0") == 2


def test_off(library, monkeypatch):
    pcb, cache = library
    monkeypatch.setenv("BOARDATLAS_MODEL_DOWNLOAD", "0")
    assert viewer.fetch_models(pcb, "9.0") == 0 and Library.asked == []


def test_stand_ins_only_for_placed_parts(tmp_path, monkeypatch):
    monkeypatch.setattr(viewer, "model_dirs", lambda: [])
    pad = '(pad "{n}" smd rect (at {x} 0) (size 0.8 0.9) (layers "F.Cu"))'
    board = "(kicad_pcb\n" + "".join(
        f'\t(footprint "Lib:{name}" (layer "F.Cu") (at 10 20 90) {attr}\n'
        f'\t\t(property "Reference" "{ref}")\n\t\t{pad.format(n=1, x=-0.8)} {pad.format(n=2, x=0.8)}\n\t)\n'
        for ref, name, attr in [("R1", "R_0603_1608Metric", "(attr smd)"),
                                ("V1", "StitchingVia", "(attr through_hole board_only exclude_from_pos_files exclude_from_bom)"),
                                ("TP1", "TestPoint", "(attr exclude_from_pos_files dnp)")]) + ")\n"
    pcb = tmp_path / "b.kicad_pcb"
    pcb.write_text(board, encoding="utf-8")
    standins: list = []
    out, added, _ = viewer.populated_board(pcb, tmp_path, standins)
    assert added == 1 and [s[0] for s in standins] == ["R1"]
    ref, x, y, length, width, height, angle, side, colour = standins[0]
    assert (x, y, angle, side) == (10, 20, 90, "F") and length > width and colour.startswith("#")
    assert out.read_text(encoding="utf-8").count("(model ") == 1


def test_no_stand_ins_on_holes_and_single_pads():
    pad = '(pad "{n}" {kind} circle (at {x} 0) (size 6 6) (layers "*.Cu"))'

    def body(ref, *pads):
        text = f'(footprint "Lib:Part" (layer "F.Cu") (at 0 0) (property "Reference" "{ref}") {" ".join(pads)})'
        return viewer.body_spec(viewer.parse_sexpr(text))
    ring = [pad.format(n="1", kind="thru_hole", x=x) for x in (0, 3, 6)]
    assert body("", pad.format(n="", kind="thru_hole", x=0)) is None  # a plated hole without a number
    assert body("", pad.format(n="3", kind="smd", x=0)) is None  # a loose pad
    assert body("H1", *ring) is None  # a mounting hole with its ring of vias
    assert body("U1", pad.format(n="1", kind="smd", x=0), pad.format(n="2", kind="np_thru_hole", x=5)) is None
    assert body("H1", pad.format(n="1", kind="thru_hole", x=0), pad.format(n="2", kind="thru_hole", x=9))["lx"] > 9


def test_stand_ins_from_altium_outlines():
    """Without a fabrication outline the body is the one on Altium's mechanical layer 13 (its small
    circle marks pin 1), not the box around the pads beside it."""
    def outline(*corners):
        return "".join(f'(fp_line (start {a} {b}) (end {c} {d}) (layer "User.13"))' for a, b, c, d in corners)
    lines = outline((-7, -2.6, 7, -2.6), (7, -2.6, 7, 5.6), (7, 5.6, -7, 5.6), (-7, 5.6, -7, -2.6))
    text = ('(footprint "Lib:HEADER" (layer "F.Cu") (at 50 50) (property "Reference" "J4")'
            '(pad "1" smd rect (at 4 -6.85) (size 1 1.5) (layers "F.Cu")) (pad "2" smd rect (at -4 -6.85) (size 1 1.5) (layers "F.Cu"))'
            f'(fp_circle (center 4 -8.25) (end 4 -8.35) (layer "User.13")) {lines})')
    spec = viewer.body_spec(viewer.parse_sexpr(text))
    assert (spec["lx"], round(spec["ly"], 3), spec["cx"], round(spec["cy"], 3)) == (14, 8.2, 0, 1.5)
    own = text.replace("User.13", "F.Fab").replace("5.6", "3.6")[:-1] + lines + ")"  # a fabrication outline wins
    assert round(viewer.body_spec(viewer.parse_sexpr(own))["ly"], 3) == 6.2
    # the housing, and latches in front of it drawn on to it: the body is the housing
    split = outline((-7, -2.6, 7, -2.6), (7, 2.6, 7, -2.6), (-7, 2.6, 7, 2.6), (-7, 2.6, -7, -2.6),
                    (7, 5.6, 7, 2.6), (-7, 5.6, 7, 5.6), (-7, 5.6, -7, 2.6))
    spec = viewer.body_spec(viewer.parse_sexpr(text.replace(lines, split)))
    assert (spec["lx"], round(spec["ly"], 3), spec["cy"]) == (14, 5.2, 0)
    # a bar across the body (a diode's cathode) does not cut it
    bar = viewer.body_spec(viewer.parse_sexpr(text.replace(lines, lines + outline((-7, 4, 7, 4)))))
    assert (bar["lx"], round(bar["ly"], 3)) == (14, 8.2)


def test_a_part_whose_pads_lie_loose(tmp_path, monkeypatch):
    """An exploded component: its pads are footprints of their own, found by number and net."""
    monkeypatch.setattr(viewer, "model_dirs", lambda: [])

    def fp(ref, x, y, pads, turn=0):
        return (f'\t(footprint "" (layer "F.Cu") (at {x} {y} {turn})\n\t\t(property "Reference" "{ref}")\n' + "".join(
            f'\t\t(pad "{n}" smd rect (at {px} 0 {turn}) (size 0.8 1.2) (layers "F.Cu"){f" (net {chr(34)}{net}{chr(34)})" if net else ""})\n'
            for n, px, net in pads) + "\t)\n")
    loose = [("3", 12.5, "GND"), ("1", 10, "RX"), ("2", 11.25, "TX")]
    board = "(kicad_pcb\n" + fp("U1", 30, 20, [("1", 0, "RX"), ("2", 2, "TX"), ("3", 4, "GND")]) \
        + "".join(fp("", x, 20, [(n, 0, net)], 90) for n, x, net in loose) \
        + fp("", 14.5, 22, [("4", 0, "")]) + fp("", 40, 40, [("4", 0, "")]) + fp("", 40, 45, [("1", 0, "GND")]) + ")\n"
    pcb = tmp_path / "b.kicad_pcb"
    pcb.write_text(board, encoding="utf-8")
    nets = {"/RX": [("U1", "1"), ("J3", "1")], "/TX": [("U1", "2"), ("J3", "2")], "GND": [("U1", "3"), ("J3", "3"), ("J9", "1")]}
    parts = {"U1": {"footprint": ""}, "J3": {"footprint": "Lib:DEBUG"}, "J9": {"footprint": ""}}
    before = viewer.load_board(pcb)
    on = [before["nets"].index(n) for n in ("RX", "TX", "GND")]
    found = viewer.loose_parts(before, nets, on, parts)
    assert found == {"J3": ("Lib:DEBUG", [2, 3, 1, 4])}  # its mounting pad too; not J9: one pin is not enough
    after = viewer.load_board(pcb, found)
    j3 = next(f for f in after["footprints"] if f["ref"] == "J3")
    assert (j3["x"], j3["y"], j3["rot"]) == (10, 20, 90)  # where its pad 1 is
    assert {p[1]: (p[3], p[4]) for p in j3["pads"]} == {"1": (10, 20), "2": (11.25, 20), "3": (12.5, 20), "4": (14.5, 22)}
    assert after["pad_net"][("J3", "2")] == "TX" and len(after["footprints"]) == len(before["footprints"]) - 3
    standins: list = []
    out, *_ = viewer.populated_board(pcb, tmp_path, standins, found)
    assert [s[0] for s in standins] == ["U1", "J3"]
    _, x, y, lx, ly, *_ = standins[1]
    assert abs(x - 12.25) < 0.4 and abs(y - 21) < 0.3 and min(lx, ly) > 2  # over all its pads
    assert out.read_text(encoding="utf-8").count("(model ") == 2
    # a page made before they were put back together shows the same pads
    page = lambda b: {"parts": parts, "schematic": {"nets": [], "sheets": []}, "netMap": {"schToBoard": [], "boardToSch": {}}, "board": b}
    assert is_empty(compare(page(before), page(after))) and is_empty(compare(page(after), page(before)))


def test_the_projects_own_models_stay_found_in_the_copy(tmp_path, monkeypatch):
    """The stand-in copy is made elsewhere: models named from the project's folder still load."""
    monkeypatch.setattr(viewer, "model_dirs", lambda: [])
    project = tmp_path / "project"
    (project / "models").mkdir(parents=True)
    (project / "models" / "switch.step").write_text("ISO-10303-21;", encoding="utf-8")
    pad = '(pad "1" smd rect (at {x} 0) (size 0.8 0.9) (layers "F.Cu"))'
    board = "(kicad_pcb\n" + "".join(
        f'\t(footprint "Lib:{name}" (layer "F.Cu") (at 10 20) (attr smd)\n\t\t(property "Reference" "{ref}")\n'
        f'\t\t{pad.format(x=-1)} {pad.format(x=1)}\n\t\t(model "{model}")\n\t)\n'
        for ref, name, model in [("SW1", "SW_DIP", "${KIPRJMOD}/models/switch.step"), ("SW2", "SW_DIP", "models/switch.step")]) + ")\n"
    pcb = project / "b.kicad_pcb"
    pcb.write_text(board, encoding="utf-8")
    copy_dir = tmp_path / "elsewhere"
    copy_dir.mkdir()
    out, added, _ = viewer.populated_board(pcb, copy_dir)
    text = out.read_text(encoding="utf-8")
    assert added == 0 and "${KIPRJMOD}" not in text
    assert text.count(f'(model "{project.resolve().as_posix()}/models/switch.step")') == 2


def details(family, lx, ly, h, pads):
    """The boxes drawn beside a body, by colour."""
    boxes = viewer._details({"kind": "box", "family": family, "lx": lx, "ly": ly, "h": h}, pads)
    return {rgb: [b[:6] for b in boxes if b[6] == rgb] for rgb in (viewer.METAL, viewer.MARK, viewer.HOLLOW)}


def test_simple_bodies_get_leads_and_a_mark():
    pads = [("1", -2.8, -1, 1.4, 0.4, 0), ("2", -2.8, 1, 1.4, 0.4, 0), ("3", 2.8, 1, 1.4, 0.4, 0), ("4", 2.8, -1, 1.4, 0.4, 0), ("5", 0, 0, 2, 2, 0)]
    got = details("IC", 4, 3, 1, pads)
    assert len(got[viewer.METAL]) == 4 * 3  # each lead out of the body, down, and on its pad; none for the pad underneath
    for x, y in ((-2.8, 1), (2.8, -1)):  # y is up here
        assert any(b[0] < x < b[1] and b[2] < y < b[3] and b[4] == 0 for b in got[viewer.METAL])
    (x0, x1, y0, y1, z0, _), = got[viewer.MARK]
    assert -2 < x0 < x1 < 0 < y0 < y1 < 1.5 and z0 == 1  # at pin 1, top left


def test_simple_bodies_get_terminals():
    pads = [("1", -0.6, -0.3, 0.5, 0.35, 0), ("2", 0.6, -0.3, 0.5, 0.35, 0), ("3", 0.6, 0.3, 0.5, 0.35, 0), ("4", -0.6, 0.3, 0.5, 0.35, 0)]
    filters = details("FL", 1.4, 1.1, 0.6, pads)[viewer.METAL]
    assert len(filters) == 4 and all(b[4] == 0 and b[5] > 0.6 for b in filters)  # over the sides and on to the top
    assert all(b[5] < 0.3 for b in details("IC", 1.4, 1.1, 0.6, pads)[viewer.METAL])  # of a leadless IC: low


def test_simple_connectors_open_away_from_their_pads():
    pads = [(str(i + 1), 2 * i - 4, y, 1, 1.5, 0) for y in (-6.8, -4.3) for i in range(5)] + [("SH1", -6, 2, 1.4, 1.4, 0.9)]
    got = details("J", 14, 5, 5, pads)
    (_, _, y0, y1, _, _), = got[viewer.HOLLOW]
    assert y0 < y1 <= -2.5  # its pads are above it
    out = {round(b[5], 2) for b in got[viewer.METAL] if b[4] > 0}
    assert len(out) == 2  # the leads to the row behind leave the body higher
    assert any(b[4] < -1.6 for b in got[viewer.METAL])  # a pin through the board
    tabs = [(str(i + 1), i - 2, -1.2, 0.5, 0.8, 0) for i in range(5)] + [("6", -4, 0.9, 1, 1.6, 0), ("7", 4, 0.9, 1, 1.6, 0)]
    assert details("J", 8, 3, 3, tabs)[viewer.HOLLOW][0][2:4] == (-1.52, -1.5)  # the tabs that hold it do not count
    upright = details("J", 14, 5, 5, [("1", -4, 0, 1, 1, 0.6), ("2", 4, 0, 1, 1, 0.6)])
    assert upright[viewer.HOLLOW][0][4] == 5


GLASS = b"#1=SURFACE_SIDE_STYLE('',(#2));\n#2=SURFACE_STYLE_RENDERING_WITH_PROPERTIES($,#3,(#4));\n#4=SURFACE_STYLE_TRANSPARENT(1.);\n"


def test_models_of_clear_glass_are_drawn_solid(tmp_path):
    assert viewer.made_solid(GLASS) == GLASS.replace(b"(1.)", b"(0.)")
    assert viewer.made_solid(GLASS + b"#5=SURFACE_SIDE_STYLE('',(#6));") is None  # a window in a solid part
    assert viewer.made_solid(GLASS.replace(b"(1.)", b"(0.5)")) is None
    model, plain = tmp_path / "glass.step", tmp_path / "plain.step"
    model.write_bytes(GLASS)
    plain.write_bytes(b"ISO-10303-21;")
    text = f'(model "{model.as_posix()}" (offset)) (model "{plain.as_posix()}") (model "${{KICAD10_3DMODEL_DIR}}/a.step") (model "kicad-embed://gone.step")'
    got = viewer.solid_models(text, tmp_path)
    assert got == text.replace(model.as_posix(), (tmp_path / "solid_0.step").as_posix())
    assert b"(0.)" in (tmp_path / "solid_0.step").read_bytes()


def test_embedded_models_are_unpacked(tmp_path):
    # the text above as KiCad embeds it: a Zstandard frame with one block stored as it is
    frame = b"\x28\xb5\x2f\xfd\x20" + bytes([len(GLASS)]) + (len(GLASS) << 3 | 1).to_bytes(3, "little") + GLASS
    if viewer.unzstd(frame) is None:
        pytest.skip("no Zstandard library here")
    data = base64.b64encode(frame).decode()
    text = f'(footprint (model "kicad-embed://a.STEP" (offset)))\n(embedded_files (file (name "a.STEP") (type other) (data |{data[:40]}\n{data[40:]}|) (checksum "0")))'
    assert "solid_0.step" in viewer.solid_models(text, tmp_path)
    assert viewer.unzstd(b"nothing") is None
