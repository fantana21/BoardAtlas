"""Boards joined by connectors: tracing, checks, suggestions, on the command line and the server."""
from __future__ import annotations

import base64
import gzip
import json
from pathlib import Path

import pytest

from boardatlas.system import (Board, Connection, Joined, agreement, is_power, mate, parse_system, pin_pairs, ranges,
                               similar, suggest)


def board_data(title: str, parts: dict[str, dict[str, str]]) -> dict:
    """parts: {ref: {pad: net}}; every part gets a footprint, nets are numbered as they come."""
    nets: list[str] = []
    fps = []
    for i, (ref, pads) in enumerate(parts.items()):
        row = []
        for pad, net in pads.items():
            if net and net not in nets:
                nets.append(net)
            row.append([nets.index(net) if net else -1, pad, "rect", 0, 0, 1, 1, 0, "F"])
        fps.append({"ref": ref, "side": "F", "x": 5.0 * i, "y": 0.0, "rot": 0.0, "box": [0, 0, 1, 1], "pads": row})
    return {"title": title, "version": "v1", "parts": {r: {"value": f"{r}-value", "footprint": ""} for r in parts},
            "board": {"nets": nets, "footprints": fps}}


# the main board: U1 drives a clock and a data pair to J1 (pin 3 unused here), R1 in series on the clock
MAIN = board_data("Main", {
    "U1": {"1": "CLK_SRC", "2": "DATA0_P", "3": "DATA0_N", "4": "GND"},
    "R1": {"1": "CLK_SRC", "2": "SENSOR.CLK"},
    "J1": {"1": "SENSOR.CLK", "2": "SENSOR.DATA0_P", "3": "SENSOR.DATA0_N", "4": "GND", "5": "SENSOR.SPARE",
           "6": "SENSOR.I2C.SDA", "7": "SENSOR.I2C.SCL"},
})
# the sensor board: its J2 mates J1 pin for pin; it swaps the data pair by mistake
SENSOR = board_data("Sensor", {
    "J2": {"1": "CLK", "2": "DATA0_N", "3": "DATA0_P", "4": "GND", "5": "", "6": "SDA", "7": "SCL"},
    "U7": {"A1": "CLK", "B2": "DATA0_P", "B3": "DATA0_N", "C1": "GND"},
})


def joined() -> Joined:
    system = parse_system({"boards": {"MAIN": {"atlas": "m.html"}, "SENSOR": {"atlas": "s.html"}},
                           "connections": [{"a": "MAIN.J1", "b": "SENSOR.J2"}]})
    return Joined(system, {"MAIN": Board("MAIN", MAIN), "SENSOR": Board("SENSOR", SENSOR)})


def test_trace_crosses_connector_and_series_part():
    t = joined().trace("SENSOR:U7.A1")
    path = [(n["board"], n["net"]) for n in t["nets"]]
    assert path == [("SENSOR", "CLK"), ("MAIN", "SENSOR.CLK"), ("MAIN", "CLK_SRC")]
    assert t["nets"][0]["pins"] == [{"ref": "U7", "pad": "A1", "value": "U7-value"}]  # J2.1 is the hop, not a pin
    hop = t["nets"][1]["from"]["via"]
    assert hop["kind"] == "connector" and (hop["from"]["pad"], hop["to"]["ref"]) == ("1", "J1")
    assert t["nets"][2]["from"]["via"]["ref"] == "R1"
    assert [p["ref"] + "." + p["pad"] for p in t["nets"][2]["pins"]] == ["U1.1"]
    assert joined().trace("MAIN:CLK_SRC")["nets"][-1]["net"] == "CLK"  # by net name, the other way round
    with pytest.raises(ValueError):
        joined().trace("MAIN:NOPE")


def test_checks():
    issues = joined().check()
    kinds = sorted((i["kind"], i["pins"]) for i in issues)
    assert ("pair", "2 ↔ 2") in kinds and ("pair", "3 ↔ 3") in kinds  # P and N cross over
    assert ("one-sided", "5 ↔ 5") in kinds  # only MAIN connects the spare pin
    assert not [i for i in issues if i["kind"] == "power"]  # GND meets GND


def test_suggest_and_mappings():
    boards = {"MAIN": Board("MAIN", MAIN), "SENSOR": Board("SENSOR", SENSOR)}
    found = suggest(boards)
    assert [(s["a"], s["b"], s["pins"]) for s in found] == [("MAIN.J1", "SENSOR.J2", "direct")]
    assert suggest(boards, [Connection(("MAIN", "J1"), ("SENSOR", "J2"))]) == []  # already connected
    c = Connection(("MAIN", "J1"), ("SENSOR", "J2"), "reverse")
    assert pin_pairs(c, boards["MAIN"], boards["SENSOR"])[:2] == [("1", "7"), ("2", "6")]
    assert similar("FPGA_SPI.SCK", "SPI_SCK") == 1.0 and similar("VIN_2_SENSOR_1", "VIN_2_SENSOR_2") == 0.0


def test_names_agree():
    # a voltage after a name is left off, but only when the rest then ends alike
    assert similar("UART_RX", "UART_RX_18") == 1.0 and similar("UART_TX_1V8", "UART_TX") == 1.0
    assert similar("DATA_18", "DATA_33") == 0.0 and similar("GPIO_1", "GPIO_2") == 0.0
    assert similar("I2C-SDA", "I2C0_SCL") == 0.0
    # supplies: by their first word or a supply word anywhere; one's words all in the other's agree
    assert is_power("SYS_VIN_1") and is_power("/power/3V3") and not is_power("UART_RX_18")
    assert not is_power("EN_VDD_IO") and not is_power("VBUS_DET") and not is_power("3V3_PG")
    assert agreement("VIN", "SYS_VIN_2") == (1.0, True) and agreement("3V3", "+3V3") == (1.0, True)
    assert agreement("VIN_1", "VIN_2") == (0.0, True) and agreement("3V3", "SYS_VIN_1") == (0.0, True)
    assert agreement("GND", "GND") == (1.0, True) and agreement("SPI_SCK", "GND") == (0.0, False)


def test_mate_counts_supplies_apart():
    head = {"H1": {"1": "GND", "2": "VIN", "3": "UART_RX", "4": "I2C_SDA", "5": "GND"}}
    other = {"H1": {"1": "GND", "2": "SYS_VIN_2", "3": "UART_RX_18", "4": "I2C_SCL", "5": "3V3"}}
    fits = mate(Board("A", board_data("A", head)), "H1", Board("B", board_data("B", other)), "H1")
    direct = next(f for f in fits if f["pins"] == "direct")
    assert (direct["score"], direct["compared"]) == (0.5, 2)  # UART_RX agrees, SDA meets SCL
    assert (direct["supplies"], direct["supplies_agree"]) == (3, 2)  # GND, VIN agree; GND meets 3V3
    assert ranges(["1", "2", "3", "7", "G1"]) == "1–3, 7, G1"


def test_pin_table():
    table = joined().pin_table("SENSOR:U7", "MAIN:U1")
    rows = {r["pin"]: r for r in table["rows"]}
    assert rows["A1"]["to"] == ["1"] and rows["A1"]["kind"] == "signal" and rows["A1"]["to_net"] == "CLK_SRC"
    assert rows["A1"]["hops"] == ["SENSOR J2.1 ⇄ MAIN J1.1", "MAIN R1"]
    assert [r["board"] for r in rows["A1"]["route"]] == ["SENSOR", "MAIN", "MAIN"]
    assert rows["B2"]["kind"] == "elsewhere" and rows["C1"]["kind"] == "supply"
    assert table["counts"] == {"signal": 1, "elsewhere": 2, "supply": 1}
    with pytest.raises(ValueError):
        joined().pin_table("SENSOR:U99", "MAIN:U1")
    with pytest.raises(ValueError):
        joined().pin_table("U7", "MAIN:U1")


def test_bad_files():
    with pytest.raises(ValueError):
        parse_system({"boards": {}})
    with pytest.raises(ValueError):
        parse_system({"boards": {"A": {"atlas": "a.html"}}, "connections": [{"a": "A.J1", "b": "B.J2"}]})
    with pytest.raises(ValueError):
        parse_system({"boards": {"A": {"atlas": "a.html"}}, "connections": [{"a": "A.J1", "b": "A.J2", "pins": "crossed"}]})


def page(data: dict) -> bytes:
    packed = base64.b64encode(gzip.compress(json.dumps(data).encode())).decode()
    return f'<html><body><script>window.KV_DATA="{packed}";window.KV_SVGS=[];window.KV_IMGS=[];</script></body></html>'.encode()


def test_command_line(tmp_path: Path, capsys, monkeypatch):
    from boardatlas import system as cli
    (tmp_path / "m.html").write_bytes(page(MAIN))
    (tmp_path / "s.html").write_bytes(page(SENSOR))
    (tmp_path / "stack.json").write_text(json.dumps({"boards": {"MAIN": {"atlas": "m.html"}, "SENSOR": {"atlas": "s.html"}},
                                                     "connections": [{"a": "MAIN.J1", "b": "SENSOR.J2"}]}))
    monkeypatch.setattr("sys.argv", ["boardatlas-system", str(tmp_path / "stack.json"), "trace", "SENSOR:U7.A1"])
    cli.main()
    out = capsys.readouterr().out
    assert "J2.1 ⇄ MAIN J1.1" in out and "through R1" in out and "U1.1" in out
    monkeypatch.setattr("sys.argv", ["boardatlas-system", str(tmp_path / "stack.json"), "check"])
    with pytest.raises(SystemExit) as e:
        cli.main()
    assert e.value.code == 1 and "cross over" in capsys.readouterr().out
    monkeypatch.setattr("sys.argv", ["boardatlas-system", str(tmp_path / "stack.json"), "map", "SENSOR:U7", "MAIN:U1", "--csv"])
    cli.main()
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith("SENSOR:U7 pin,net,MAIN:U1 pins") and lines[1].startswith("A1,CLK,1,CLK_SRC,") and len(lines) == 2


def test_server_systems(tmp_path: Path):
    from fastapi.testclient import TestClient
    from boardatlas.server.config import Settings
    from boardatlas.server.web import create_app
    s = Settings()
    s.data, s.repos, s.no_auth = tmp_path / "data", [], True
    client = TestClient(create_app(s, poll=False))
    store = client.app.state.store
    store.add("o/main", "v1", "release", "v1", "", "2026-01-01T00:00:00Z", "m", page(MAIN))
    store.add("o/sensor", "v1", "release", "v1", "", "2026-01-01T00:00:00Z", "s", page(SENSOR))
    older = json.loads(json.dumps(SENSOR))  # an older sensor board: U7.A1 on the I2C data line instead of the clock
    older["board"]["footprints"][1]["pads"][0][0] = older["board"]["nets"].index("SDA")
    store.add("o/sensor", "v0", "release", "v0", "", "2025-06-01T00:00:00Z", "s0", page(older))

    r = client.post("/api/systems", json={"name": "Camera stack", "boards": {
        "MAIN": {"project": "o/main"}, "SENSOR": {"project": "o/sensor", "version": "release"}}})
    assert r.status_code == 200
    slug = r.json()["slug"]
    assert slug == "camera-stack" and r.json()["boards"]["MAIN"]["connectors"] == [["J1", 7, "J1-value"]]
    assert client.get(f"/api/systems/{slug}/suggest").json()[0]["b"] == "SENSOR.J2"

    definition = r.json()["definition"]
    definition["connections"] = [{"a": "MAIN.J1", "b": "SENSOR.J2"}]
    assert client.put(f"/api/systems/{slug}", json=definition).status_code == 200
    assert client.put(f"/api/systems/{slug}", json={"boards": {"X": {"atlas": "x.html"}}}).status_code == 422

    t = client.get(f"/api/systems/{slug}/trace", params={"start": "SENSOR:U7.A1"}).json()
    assert [n["board"] for n in t["nets"]] == ["SENSOR", "MAIN", "MAIN"] and set(t["versions"]) == {"MAIN", "SENSOR"}
    assert client.get(f"/api/systems/{slug}/trace", params={"start": "SENSOR:NOPE"}).status_code == 404
    assert any(i["kind"] == "pair" for i in client.get(f"/api/systems/{slug}/check").json())
    assert client.get(f"/api/systems/{slug}/find", params={"q": "data0_p"}).json()[0]["kind"] == "net"
    m = client.get(f"/api/systems/{slug}/map", params={"source": "SENSOR:U7", "target": "MAIN:U1"}).json()
    assert m["rows"][0]["to"] == ["1"] and m["versions"]["SENSOR"]["label"] == "v1"
    old = client.get(f"/api/systems/{slug}/map", params={"source": "SENSOR:U7", "target": "MAIN:U1", "at": "SENSOR=v0"}).json()
    assert old["rows"][0]["kind"] == "elsewhere" and old["versions"]["SENSOR"]["label"] == "v0"
    assert client.get(f"/api/systems/{slug}/map", params={"source": "SENSOR:U7", "target": "MAIN:U1", "at": "NOPE=v0"}).status_code == 409
    assert client.get(f"/api/systems/{slug}/map", params={"source": "SENSOR:U8", "target": "MAIN:U1"}).status_code == 404
    assert client.get(f"/api/systems/{slug}").json()["boards"]["SENSOR"]["parts"][0][0] == "J2"
    assert [x["slug"] for x in client.get("/api/systems").json()] == [slug]
    assert client.get(f"/s/{slug}").status_code == 200
    assert client.delete(f"/api/systems/{slug}").json() == {"ok": True}
    assert client.get(f"/api/systems/{slug}").status_code == 404
