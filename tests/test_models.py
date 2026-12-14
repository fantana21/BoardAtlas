"""KiCad's standard 3D models, fetched when they are not installed: from where, how often, and what
is remembered between builds. A local web server plays KiCad's two libraries (no network)."""
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from boardatlas import viewer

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
    pad = '(pad "1" smd rect (at {x} 0) (size 0.8 0.9) (layers "F.Cu"))'
    board = "(kicad_pcb\n" + "".join(
        f'\t(footprint "Lib:{name}" (layer "F.Cu") (at 10 20 90) {attr}\n'
        f'\t\t(property "Reference" "{ref}")\n\t\t{pad.format(x=-0.8)} {pad.format(x=0.8)}\n\t)\n'
        for ref, name, attr in [("R1", "R_0603_1608Metric", "(attr smd)"),
                                ("V1", "StitchingVia", "(attr through_hole board_only exclude_from_pos_files exclude_from_bom)"),
                                ("TP1", "TestPoint", "(attr exclude_from_pos_files dnp)")]) + ")\n"
    pcb = tmp_path / "b.kicad_pcb"
    pcb.write_text(board, encoding="utf-8")
    standins: list = []
    out, added = viewer.populated_board(pcb, tmp_path, standins)
    assert added == 1 and [s[0] for s in standins] == ["R1"]
    ref, x, y, length, width, height, angle, side, colour = standins[0]
    assert (x, y, angle, side) == (10, 20, 90, "F") and length > width and colour.startswith("#")
    assert out.read_text(encoding="utf-8").count("(model ") == 1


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
    out, added = viewer.populated_board(pcb, copy_dir)
    text = out.read_text(encoding="utf-8")
    assert added == 0 and "${KIPRJMOD}" not in text
    assert text.count(f'(model "{project.resolve().as_posix()}/models/switch.step")') == 2
