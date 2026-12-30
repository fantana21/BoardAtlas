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


# ------------------------------------------------------------------ the BoardAtlas server as a source
MEMBER, OUTSIDER = "gho_member0123456789abcdef", "gho_outsider0123456789abcdef"  # made up
# the member's too, but made out to other sites: one that asked who they are, one for their profile
SIGN_IN_ELSEWHERE, PROFILE_ELSEWHERE = "gho_signin0123456789abcdef", "gho_profile0123456789abcdef"
FINE_GRAINED = "github_pat_member0123456789abcdef"  # may read the organisation's members; names no scopes
SERVERS_OWN = "github_pat_server0123456789abcdef"


@pytest.fixture
def github():
    """A made-up GitHub that knows two people, one of them in the organisation o."""
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer
    people = {MEMBER: ("ann", "gist, read:org, repo"), OUTSIDER: ("bob", "gist, read:org, repo"), SIGN_IN_ELSEWHERE: ("ann", ""),
              PROFILE_ELSEWHERE: ("ann", "user"), FINE_GRAINED: ("ann", None), SERVERS_OWN: ("robot", None)}
    asked: list = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            token = self.headers.get("Authorization", "").removeprefix("Bearer ")
            who, scopes = people.get(token, (None, None))
            asked.append((self.path, who))
            if self.path == "/moved":
                self.send_response(302)
                self.send_header("Location", "/stolen")
                return self.end_headers()
            if self.path == "/orgs/o/members/ann" and token == SERVERS_OWN:
                self.send_response(204)
                return self.end_headers()
            found = {"/user": {"login": who}, "/user/memberships/orgs/o": {"state": "active"} if who == "ann" else None}.get(self.path)
            refused = self.path.startswith("/user/memberships/") and scopes == ""
            self.send_response(401 if who is None else 403 if refused else 200 if found else 404)
            if scopes is not None:
                self.send_header("X-OAuth-Scopes", scopes)
            self.end_headers()
            self.wfile.write(json.dumps({} if refused else found or {}).encode())

        def log_message(self, *_args):
            pass
    server = HTTPServer(("127.0.0.1", 0), Handler)
    server.url, server.asked = f"http://127.0.0.1:{server.server_port}", asked
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server
    server.shutdown()


@pytest.fixture
def portal(tmp_path, monkeypatch, github):
    """A BoardAtlas server that asks for a sign-in, running, with two projects and a system."""
    import socket
    import threading
    import time

    import uvicorn
    from boardatlas import portal as client
    from boardatlas.server.config import Settings
    from boardatlas.server.sources import scan_folder
    from boardatlas.server.web import create_app
    folder = tmp_path / "in" / "demo"
    for name, label, parts in (("main", "v1", MAIN), ("main", "v2", {**MAIN, "R8": {"pads": {"1": "CLK"}}}), ("sensor", "v1", SENSOR)):
        (folder / name).mkdir(parents=True, exist_ok=True)
        (folder / name / f"{label}.html").write_text(page(parts, name, label), encoding="utf-8")
    s = Settings()
    s.data, s.folder, s.repos, s.no_auth, s.builds, s.uploads = tmp_path / "data", tmp_path / "in", [], False, False, True
    s.org, s.client_id, s.client_secret, s.secret = "o", "id", "secret", "x" * 40
    s.github_api, s.github_token, s.asked = github.url, "", github.asked
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    s.public_url = f"http://127.0.0.1:{sock.getsockname()[1]}"
    app = create_app(s, poll=False)
    scan_folder(app.state.store, s)
    (s.data / "systems" / "camera.json").write_text(json.dumps({
        "name": "Camera", "boards": {"MAIN": {"project": "demo/main", "version": "v1"}, "SENSOR": {"project": "demo/sensor"}},
        "connections": [{"a": "MAIN.J1", "b": "SENSOR.J2", "pins": "reverse"}, {"a": "MAIN.J5", "b": "SENSOR.J2"}]}), encoding="utf-8")
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    thread = threading.Thread(target=server.run, args=([sock],), daemon=True)
    thread.start()
    while not server.started:
        assert thread.is_alive()
        time.sleep(0.02)
    monkeypatch.setenv("BOARDATLAS_SERVER", s.public_url + "/")
    monkeypatch.setattr(client, "github_token", lambda: MEMBER)
    monkeypatch.delenv("BOARDATLAS_SERVER_CA", raising=False)
    monkeypatch.setattr(at, "CACHE", tmp_path / "cache")
    yield s
    server.should_exit = True
    thread.join(10)


def test_versions_from_the_server(portal, monkeypatch, tmp_path):
    a = Atlases()
    listed = a.on_server()
    assert {p["project"]: [v["version"] for v in p["versions"]["items"]] for p in listed["projects"]} == {"demo/main": ["v2", "v1"], "demo/sensor": ["v1"]}
    assert listed["systems"][0]["system"] == "camera"
    assert a.load("NEW", "server:demo/main")["source"] == "server:demo/main@v2"  # the latest
    assert a.load("OLD", "server:MAIN@V1")["source"] == "server:demo/main@v1"  # without the owner
    assert [p["ref"] for p in a.compare("OLD", "NEW")["parts"]["added"]["items"]] == ["R8"]
    assert a.draw_board("NEW", ["R8"], look="photo")[1].startswith(b"\x89PNG")
    assert len(list((tmp_path / "cache").iterdir())) == 2
    with pytest.raises(ValueError, match="no version 'v9' on the server; versions: v2, v1"):
        a.load("X", "server:demo/main@v9")
    with pytest.raises(ValueError, match="projects: demo/main, demo/sensor"):
        a.load("X", "server:nothing")
    assert len(portal.asked) == 1  # the server asked GitHub once, not at each question
    from boardatlas import portal as client
    monkeypatch.setattr(client, "github_token", lambda: OUTSIDER)
    with pytest.raises(ValueError, match="does not accept your GitHub login") as e:
        a.on_server()
    assert OUTSIDER not in str(e.value)
    monkeypatch.setenv("BOARDATLAS_SERVER", "http://atlas.example")  # not in the clear
    with pytest.raises(ValueError, match="has to be an https"):
        a.on_server()
    monkeypatch.delenv("BOARDATLAS_SERVER")
    with pytest.raises(ValueError, match="no BoardAtlas server is set up"):
        a.load("X", "server:demo/main")


def test_system_from_the_server(portal):
    a = Atlases()
    s = a.load_system("Camera")
    assert [b["source"] for b in s["boards"]] == ["server:demo/main@v1", "server:demo/sensor@v1"]
    assert s["connections"] == [{"a": "MAIN.J1", "b": "SENSOR.J2", "pins": "reverse", "agreement": 1.0}]
    assert "MAIN has no part 'J5'" in s["connections_failed"][0]
    assert a.trace("MAIN:CLK_OUT")["nets"][1]["ends_at"][0]["pin"] == "U7.A1"
    with pytest.raises(ValueError, match="systems: camera"):
        a.load_system("other")


def test_a_members_github_token_only_reads_atlases(portal):
    import httpx
    with httpx.Client(base_url=portal.public_url, headers={"Authorization": f"Bearer {MEMBER}"}) as http:
        for path in ("/api/versions", "/api/systems", "/api/systems/camera", "/v/1"):
            assert http.get(path).status_code == 200, path
        for path in ("/api/log", "/api/sources", "/api/status", "/api/explore", "/api/builds/1/log", "/api/projects", "/api/systems/camera/check", "/api/versions/1"):
            assert http.get(path).status_code == 401, path
        assert http.get("/").status_code == 307  # to the sign-in
        for method, path in (("POST", "/api/systems"), ("PUT", "/api/systems/camera"), ("DELETE", "/api/systems/camera"),
                             ("DELETE", "/api/versions/1"), ("POST", "/api/refresh"), ("POST", "/api/upload?project=a/b")):
            assert http.request(method, path, content="{}").status_code == 401, path
        before = len(portal.asked)
        for bad in ("Bearer", "Bearer short", f"Basic {MEMBER}", MEMBER, "Bearer a b" * 5):  # GitHub is not even asked
            assert http.get("/api/versions", headers={"Authorization": bad}).status_code == 401, bad
        assert len(portal.asked) == before
        for bad in (OUTSIDER, MEMBER + "x"):  # not in the organisation; unknown to GitHub
            assert http.get("/api/versions", headers={"Authorization": f"Bearer {bad}"}).status_code == 401
        portal.github_api = "http://127.0.0.1:9"  # GitHub is away
        assert http.get("/api/versions", headers={"Authorization": f"Bearer {MEMBER}y"}).status_code == 401
        assert http.get("/api/versions").status_code == 200  # known for ten minutes


@pytest.mark.parametrize("servers_own", ["", SERVERS_OWN])
def test_a_token_made_out_to_another_site_does_not_open_the_server(portal, servers_own):
    """Also where the server's own token could tell that its owner is a member."""
    import httpx
    portal.github_token = servers_own
    with httpx.Client(base_url=portal.public_url) as http:
        for token, status in ((SIGN_IN_ELSEWHERE, 401), (PROFILE_ELSEWHERE, 401), (OUTSIDER, 401), (MEMBER, 200), (FINE_GRAINED, 200)):
            assert http.get("/api/versions", headers={"Authorization": f"Bearer {token}"}).status_code == status, token


def test_the_login_does_not_follow_a_redirect(github, monkeypatch):
    from boardatlas import portal as client
    monkeypatch.setattr(client, "github_token", lambda: MEMBER)
    with pytest.raises(ValueError, match="does not accept"):
        client.Portal(github.url)._get("/moved")
    assert [path for path, _ in github.asked] == ["/moved"]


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
